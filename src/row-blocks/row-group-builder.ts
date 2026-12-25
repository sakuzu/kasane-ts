// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Builds the row groups of one table (`createPageBuilder`)
 *
 * The rows are added in any order. `finish` puts them in the order of the table
 * (`compareRowKeys`), cuts them into groups as every page of the tables is cut (`pageCuts`, the
 * end of the rows taken as the end of the table), and computes for every group what the main
 * thread would otherwise compute: the hashes of the ids, the bbox of every row, and the form of
 * every column of the `keyed` column (dense or sparse).
 * The values of a `whole` column are written as their canonical bytes, each different value once
 * in a group; the main thread numbers those of a column the tables keep (`'tables'`) in their
 * table.
 *
 * Rows that come in runs of the order of the table are given in pages as they are decided
 * (`finishReady`): the pages that end at the ready cuts of the rows held (`readyCuts`), the rest
 * held for the next run. The rows are held as they were added (`HeldRows`), and each page is built
 * of its own rows alone, so that the work of a run follows its rows and the rows still held, not
 * the rows given before.
 *
 * A pure module: it depends on neither WebGL nor the DOM, so a Worker builds the
 * groups and sends them with `blockTransferList`.
 */

import type {
  ByteColumn,
  CoordinateDimensions,
  KeyValues,
  Shape,
  StructValues,
} from '@sakuzu/tabane';
import {
  ByteColumnBuilder,
  byteColumnFromStrings,
  KeyValuesBuilder,
  strideOf,
} from '@sakuzu/tabane/columns';
import { type CoordinateSystem, planarCoordinates } from '../coordinate-system.js';
import { hashUtf8 } from '../hashes.js';
import { KasaneError, kasaneErrorOf } from '../kasane-error.js';
import type { TableColumns } from '../tables/row-values.js';
import type { GroupRef } from '../tables/types.js';
import { checkWellFormed, hasOwnKey, ValueChecks } from '../tables/value-checks.js';
import { HeldRows, WholeInput } from './page-carry.js';
import { cutsAfterHead, type PageCutHead, pageCuts, readyCuts } from './page-cuts.js';
import { keptRowBounds } from './row-bounds.js';
import { type RowColumnLayout, rowColumnLayoutOf } from './row-columns.js';
import {
  bitsOfDimensions,
  dimensionsOfBits,
  givenRowDimensionsOf,
  type RowDimensions,
} from './row-dimensions.js';
import { type Page, type PageData, type PageWhole, ROW_FLAG_DELETED } from './row-group-types.js';
import { compareRowKeys, type GroupKeySource, type RowKeySource } from './row-keys.js';
import {
  copyPoints,
  pointPlaces,
  type RowGeometry,
  type RowPoints,
  rowPointsOfShape,
} from './row-shape.js';
import { keptShapeRows, type ShapeColumn, type ShapeForm } from './shape-reader.js';

/**
 * The target number of rows of a page
 *
 * A page is the unit that is built again when its rows change, so a smaller page costs less
 * to build again and a larger one gives fewer draws. The pages are cut around the targets
 * (`pageCuts`): a page holds at least half of one of them (but for the last page of a table), and
 * at most 1.25 times the target rows and the target coordinates themselves (but for a page that
 * holds a row of more than half of the target coordinates). It starts from the target of a chunk of a
 * large dataset (`LARGE_CHUNK_TARGET_SIZE`), to be set from measured data.
 */
export const DEFAULT_TARGET_ROWS = 4096;

/**
 * The target number of coordinates of a page
 *
 * Cutting by the rows alone would make a page of polygons of 50 coordinates hold 200,000
 * coordinates, and building it again would take about a second. It starts from the target of a
 * chunk (`CHUNK_TARGET_VERTICES`), the coordinates a page holds at most (`pageCuts`), to be set
 * from measured data.
 */
export const DEFAULT_TARGET_VERTICES = 40_000;

/**
 * A group the rows can belong to: its reference, its id and the key of its order, which the rows of
 * the group are put in order by. The tables are given the group itself by `TablesWriter.writeGroups`,
 * before the pages are added
 */
export interface GroupEntry {
  /** The reference of the group (`GroupRef`), which a row names (`RowInput.group`) */
  readonly group: GroupRef;
  /** The id of the group */
  readonly id: string;
  /** The key of the order of the group among the items of its table */
  readonly key: string;
}

/**
 * What the tables give `TablesWorker.build` with the rows. It holds no function, so it can be
 * posted to a Worker as it is
 */
export interface TablesWorkerBuildOptions {
  /** The groups the rows can belong to (none when omitted) */
  readonly groups?: readonly GroupEntry[];
  /**
   * The target number of rows of a page ({@link DEFAULT_TARGET_ROWS} when omitted): a page holds at
   * least half of it or of the target coordinates (but for the last page), and at most 1.25 times
   * it (but for a page that holds a row of more than half of the target coordinates)
   */
  readonly targetRows?: number;
  /**
   * The target number of coordinates of a page ({@link DEFAULT_TARGET_VERTICES} when omitted): a
   * page holds at most as many (but for a page that holds a row of more than half of them)
   */
  readonly targetVertices?: number;
}

/**
 * The options of {@link createPageBuilder}: what the tables give `TablesWorker.build`, with what
 * the user of the tables declares to them (the columns, the dimensions of the rows and the system
 * of the coordinates)
 */
export interface PageBuilderOptions extends TablesWorkerBuildOptions {
  /**
   * The columns of the rows, by their names: a value of a row added is written to the column of
   * its name, and a value no column is declared for is not held
   */
  readonly columns: TableColumns;
  /**
   * Where the dimensions of the rows come from, as the tables are given it
   * (`TablesOptions.rowDimensions`; every row is `xy` when omitted). A page has the dimensions of
   * its rows together. It holds a function: it is given in the Worker that builds the rows
   */
  readonly rowDimensions?: RowDimensions;
  /**
   * The system of the coordinates the bbox of the rows is made in (the plane when omitted). It
   * holds functions: it is given in the Worker that builds the rows
   */
  readonly coordinateSystem?: CoordinateSystem;
}

/**
 * One row given to the builder
 */
export interface RowInput {
  /** The id of the row (unique in the tables) */
  readonly id: string;
  /**
   * The key of the order of the row: among the members of its group when it is in
   * one, among the items of its table otherwise
   */
  readonly key: string;
  /**
   * The reference of the group of the row (`GroupEntry.group`; outside a group when
   * omitted or negative)
   */
  readonly group?: GroupRef;
  /**
   * The values of the row by the names of their columns: a shape of Tabane (`Shape`) in a
   * `shape` column (none for undefined and null), `true` in a `flag` column for a row that has the
   * flag (none for any other value), a value in a `value` column (none for undefined, `null` being a
   * value), an object of keys and values in a `struct` column (none for undefined, null and the
   * empty object; a key whose value is undefined is none, `null` being a value). A row that gives
   * a column no value holds none of it. A point of the shape has as many values as the dimensions
   * of the row (`PageBuilderOptions.rowDimensions`), NaN for a value it does not have
   */
  readonly values: Readonly<Record<string, unknown>>;
  /** Whether the row is deleted (false when omitted) */
  readonly deleted?: boolean;
}

/**
 * Builds the pages of one table
 */
export interface PageBuilder {
  /** The number of rows added (those given in pages included) */
  readonly length: number;
  /**
   * Adds a row. A row refused is not added, and the builder stays as it was. A row may be added
   * after pages are given (`finishReady`), and may come before their rows in the order of the
   * table
   *
   * @throws `KasaneError` with the code `invalidInput` when the id was already added (to a page
   *   given or not), when the shape is not one of a depth of a shape, when a point has another
   *   number of values than the dimensions of the row, when the id, the key, a key
   *   of a `struct` column or a string in a value is a string with a lone surrogate, or when a
   *   value of a `value` or a `struct` column is not one the canonical form of Tabane holds (a
   *   function, a value nested deeper than 32 levels)
   */
  addRow(row: RowInput): void;
  /**
   * Gives the pages of the rows held that end where no row that comes after the rows in the order
   * of the table can move their ends: the rows held are put in the order of the table and cut as
   * rows that may not end the table (the ready cuts), and the rows up to the last ready cut are
   * given in pages and held no more. The rest stay held, for the next `finishReady` or `finish`
   * with the rows added meanwhile. So rows added in runs, each after the rows before in the order
   * of the table, give the pages the rows would be cut into at once, each run its pages as they
   * are decided. The pages of a table are so made by one builder given every group of the table,
   * the rows of the table and of its groups added to it in the order of the table. None when no cut
   * is ready
   *
   * @throws `KasaneError` with the code `notFound` when a row names a group the options do not
   *   give
   */
  finishReady(): Page[];
  /** The ids of the rows added that no page given holds yet (in no set order) */
  listHeldRowIds(): string[];
  /**
   * Puts the rows not given in a page yet (`finishReady`) in the order of the table and cuts them
   * into pages, the end of the rows the end of the table; the builder holds no row afterwards
   *
   * @throws `KasaneError` with the code `notFound` when a row names a group the options do not
   *   give
   */
  finish(): Page[];
}

/**
 * The builder as the tables use it: its pages with every column
 *
 * @internal
 */
export interface PageDataBuilder extends PageBuilder {
  finishReady(): PageData[];
  finish(): PageData[];
}

/**
 * The builder of a table of the tables (`createTablePageBuilder`), which also counts the pages its
 * rows would be cut into at other targets
 *
 * @internal
 */
export interface TablePageBuilder extends PageDataBuilder {
  /**
   * The number of pages the rows built last (`finish`) are cut into at the targets of the count the
   * builder was made with (`PageCount`), after its head, the end of the rows the end of the table:
   * counted as they are built, of the coordinates, the hashes and the deleted rows the builder cuts
   * with, in its order. -1 when no count was asked or the rows are not built yet
   */
  readonly pagesCounted: number;
}

/**
 * Targets and a head the rows a builder builds are cut at as well, only to count the pages they
 * would be (`TablePageBuilder.pagesCounted`), as a builder made with them cuts them: the pages built
 * are cut as the options say
 *
 * @internal
 */
export interface PageCount {
  /** The target number of rows of a page */
  readonly targetRows: number;
  /** The target number of coordinates of a page */
  readonly targetVertices: number;
  /** Live rows before the rows, cut with them (`createTablePageBuilder`), or null */
  readonly head: PageCutHead | null;
}

/**
 * Creates the builder of the pages of one table
 */
export function createPageBuilder(options: PageBuilderOptions): PageBuilder {
  return createPageDataBuilder(options);
}

/**
 * Creates the builder of the pages of one table, as the tables use it
 *
 * @param checked - Whether the rows added are rows the tables checked already (their own rows,
 *   and rows of a write checked before it changed anything): their values are not checked again
 * @internal
 */
export function createPageDataBuilder(
  options: PageBuilderOptions,
  checked = false,
): PageDataBuilder {
  return pageDataBuilder(options, checked, groupKeySource(options.groups ?? []));
}

/**
 * Creates the builder of the pages of a table of the tables: the groups the rows name are read as
 * the table reads them, as they are (no list of the groups is made). The rows added are rows the
 * tables checked already (their own rows, and rows of a write checked before it changed anything):
 * their values are not checked again
 *
 * @param groups - The keys of the groups as the table reads them
 * @param headRows - Live rows of the table before the rows added, from the cut their run of rows
 *   begins at (`PageCutHead`): the rows are cut with them before them, and they are in no page
 *   built (none: the rows are cut from the first)
 * @param count - Targets and a head the rows are counted at as pages as well, as they are built
 *   (`TablePageBuilder.pagesCounted`; none: not counted)
 * @internal
 */
export function createTablePageBuilder(
  options: Omit<PageBuilderOptions, 'groups'>,
  groups: GroupKeySource,
  headRows: PageCutHead | null = null,
  count: PageCount | null = null,
): TablePageBuilder {
  // The pages counted are read through this builder only, not through the public builders
  const counted = { pages: -1 };
  const builder = pageDataBuilder(options, true, groups, headRows, count, counted);
  return Object.defineProperty(builder, 'pagesCounted', {
    get: () => counted.pages,
  }) as TablePageBuilder;
}

/**
 * The builder of the pages of one table
 *
 * @param groupKeys - The keys of the groups the rows name, made once for the builder
 * @param headRows - Live rows before the rows, cut with them (`createTablePageBuilder`)
 * @param count - Targets and a head the rows are counted at (`createTablePageBuilder`)
 * @param counted - Where the pages counted at `count` are written as the rows are built
 */
function pageDataBuilder(
  options: Omit<PageBuilderOptions, 'groups'>,
  checked: boolean,
  groupKeys: GroupKeySource | null,
  headRows: PageCutHead | null = null,
  count: PageCount | null = null,
  counted: { pages: number } | null = null,
): PageDataBuilder {
  const targetRows = Math.max(1, options.targetRows ?? DEFAULT_TARGET_ROWS);
  const targetVertices = Math.max(1, options.targetVertices ?? DEFAULT_TARGET_VERTICES);
  const layout = rowColumnLayoutOf(options.columns);
  const shape: GroupShape = {
    coordinates: options.coordinateSystem ?? planarCoordinates,
    places: inputPlacesOf(layout),
  };
  // The dimensions of the rows given, by their values of the column they are read from
  const { rowDimensions } = options;
  const dimensions = rowDimensions && givenRowDimensionsOf(rowDimensions, layout);

  const places = shape.places;
  /** Rows held anew, none yet */
  const heldRows = (): HeldRows =>
    new HeldRows(
      places.wholes.map((name, w) => new WholeInput(w, places.kept[w], (row) => row.values[name])),
    );
  // Every id added, those given in pages as well: an id is added once
  const seen = new Set<string>();
  // The rows held (null: none since every row held was given in pages; made anew when a row is
  // added, as most builders build once)
  let current: HeldRows | null = heldRows();
  let added = 0;
  // The head the rows held are cut after, until a page of them is given
  let head = headRows;
  const shapeName = places.shape;
  // The values of a row are checked as they are added (an object is checked each time it is
  // given: one given again may have changed), so that what is added builds
  const checks = checked ? null : new ValueChecks(false);

  /**
   * The pages of the rows held: up to their ready cuts (`ready`), the rest held anew, or all of
   * them, the end of the rows the end of the table, none held afterwards
   */
  const pagesOf = (ready: boolean): PageData[] => {
    const held = current ?? heldRows();
    const n = held.length;
    const keys = held.keySource();
    const order = new Int32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    order.sort((a, b) => compareRowKeys(keys, a, keys, b, groupKeys));

    const { rows, geometries, wholes } = held;
    // What the cuts are made of, of every row: its hash, its coordinates and whether it is live
    const hashes = new Uint32Array(n);
    const vertexCounts = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      hashes[i] = hashUtf8(keys.ids, i);
      const geometry = geometries[i];
      vertexCounts[i] = geometry ? geometry.coords.length / geometry.stride : 0;
    }
    // The same in the order of the table
    const cutVertices = new Int32Array(n);
    const cutHashes = new Uint32Array(n);
    const live = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
      const i = order[k];
      cutVertices[k] = vertexCounts[i];
      cutHashes[k] = hashes[i];
      live[k] = rows[i].deleted === true ? 0 : 1;
    }
    const cutRows = { length: n, vertices: cutVertices, hashes: cutHashes, live };
    const ends = cutsAfterHead(cutRows, head, (cut) =>
      ready
        ? readyCuts(cut, targetRows, targetVertices)
        : pageCuts(cut, targetRows, targetVertices, 'tableEnd'),
    );
    if (!ready && count && counted) {
      // Cut as a builder made with the targets and the head of the count cuts them
      const countRows = Math.max(1, count.targetRows);
      const countVertices = Math.max(1, count.targetVertices);
      counted.pages = cutsAfterHead(cutRows, count.head, (cut) =>
        pageCuts(cut, countRows, countVertices, 'tableEnd'),
      ).length;
    }
    const made: Made = { hashes, vertexCounts };

    const out: PageData[] = [];
    let start = 0;
    for (const end of ends) {
      out.push(buildGroup(order.subarray(start, end), keys, rows, geometries, wholes, shape, made));
      start = end;
    }
    // The rows after the last page are held anew of themselves, the rest let go of; the rows held
    // after a page given begin at a cut, and are cut without the head
    current = ready ? held.carry(order.subarray(start), keys) : null;
    if (!ready || ends.length > 0) head = null;
    return out;
  };

  return {
    get length() {
      return added;
    },
    addRow(row: RowInput): void {
      if (seen.has(row.id))
        throw new KasaneError('invalidInput', `PageBuilder: the id "${row.id}" is added twice`);
      // Everything that may refuse the row comes before anything is changed
      if (checks) checkRowInput(row, places, checks);
      const value = shapeName === null ? null : row.values[shapeName];
      const geometry = value
        ? rowPointsOfShape(
            value as Shape,
            shapeName as string,
            dimensionsOfBits(
              rowDimensions && dimensions ? dimensions.of(row.values[rowDimensions.column]) : 0,
            ),
          )
        : null;
      current ??= heldRows();
      current.add(row, geometry, row.group !== undefined && row.group >= 0 ? row.group : -1);
      seen.add(row.id);
      added++;
    },
    finishReady: () => pagesOf(true),
    listHeldRowIds: () => current?.rows.map((row) => row.id) ?? [],
    finish: () => pagesOf(false),
  };
}

/**
 * Every buffer of the pages, for `postMessage` with transfer (each one once)
 *
 * @internal
 */
export function blockTransferList(groups: readonly PageData[]): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  const add = (array: ArrayBufferView | null | undefined): void => {
    if (array && array.buffer instanceof ArrayBuffer) buffers.add(array.buffer);
  };
  const addColumn = (column: ByteColumn | null): void => {
    if (!column) return;
    add(column.offsets);
    add(column.bytes);
  };
  for (const group of groups) {
    add(group.rows);
    addColumn(group.ids);
    add(group.idHashes);
    for (const shape of group.shapes) {
      if (!shape) continue;
      add(shape.types);
      add(shape.offsets);
      for (const child of shape.children) {
        add(child.coords);
        for (const offsets of child.offsets ?? []) add(offsets);
      }
    }
    for (const whole of group.wholes) {
      if (!whole) continue;
      // Every array of the column, whichever of the two it is
      const column = whole as {
        readonly values?: ByteColumn;
        readonly dictionary?: ByteColumn | null;
      };
      add(whole.indexes);
      addColumn(column.values ?? null);
      addColumn(column.dictionary ?? null);
    }
    addColumn(group.keys);
    add(group.groups);
    add(group.flags);
    for (const keyed of group.keyed) {
      for (const column of keyed?.columns ?? []) {
        add(column.rows);
        add(column.tags);
        add(column.numbers);
        add(column.byteIndexes);
        addColumn(column.dictionary);
      }
    }
    add(group.rowBounds);
  }
  return [...buffers];
}

// === Building one group ===

/**
 * The coordinates and offsets of one child column of a group, as it is filled
 *
 * @internal
 */
export class ChildBuilder {
  /** The coordinates added, in the first `size` values */
  private coords: Float64Array;
  private size = 0;
  level0: number[] = [0];
  level1: number[] = [0];
  level2: number[] = [0];
  rows = 0;
  /** The number of values of a point */
  readonly stride: number;

  /**
   * @param type The name of the form of the column
   * @param depth The depth of its shapes: the number of its offset arrays (0 to 3)
   * @param dims The dimensions of its coordinates: those of the rows added together (a row of
   *   fewer has NaN at the others)
   * @param values The values of the coordinates it is made for: they are held in an array of that
   *   many, grown when more are added, and not copied when it is finished full
   */
  constructor(
    readonly type: string,
    readonly depth: number,
    readonly dims: CoordinateDimensions = 'xy',
    values = 1024,
  ) {
    this.stride = strideOf(dims);
    this.coords = new Float64Array(values);
  }

  /** The coordinates added so far, in the first `points` points (the rest not written yet) */
  get values(): Float64Array {
    return this.coords;
  }

  /** The number of points added */
  get points(): number {
    return this.size / this.stride;
  }

  /** Adds the geometry of a row; returns its row in the child */
  add(geometry: RowGeometry<ArrayLike<number>>): number {
    if (geometry.dims === this.dims) this.addCoords(geometry.coords);
    else {
      const count = geometry.coords.length / geometry.stride;
      this.addPoints(geometry.coords, geometry.dims, geometry.stride, 0, count);
    }
    const vertices = this.size / this.stride;
    switch (this.depth) {
      case 0:
        break;
      case 1:
        this.level0.push(vertices);
        break;
      case 2: {
        let at = this.level1[this.level1.length - 1];
        for (const size of geometry.parts) {
          at += size;
          this.level1.push(at);
        }
        this.level0.push(this.level1.length - 1);
        break;
      }
      default: {
        let ring = 0;
        let at = this.level2[this.level2.length - 1];
        for (const ringCount of geometry.polygons) {
          for (let r = 0; r < ringCount; r++) {
            at += geometry.parts[ring++];
            this.level2.push(at);
          }
          this.level1.push(this.level2.length - 1);
        }
        this.level0.push(this.level1.length - 1);
        break;
      }
    }
    return this.rows++;
  }

  /**
   * Adds the geometry of row `at` of a column as it is held there; returns its row in the column.
   * A dimension the column does not have is NaN, and one this does not have is left out (the row
   * has no value there: it is not one of its dimensions)
   */
  addOfColumn(column: ShapeForm, at: number): number {
    const levels = column.offsets ?? [];
    let first = at;
    let end = at + 1;
    for (const level of levels) {
      first = level[first];
      end = level[end];
    }
    const dims = column.dimensions ?? 'xy';
    if (dims === this.dims) {
      this.addCoords(column.coords.subarray(first * this.stride, end * this.stride));
    } else this.addPoints(column.coords, dims, strideOf(dims), first, end - first);
    const vertices = this.size / this.stride;
    const [l0, l1, l2] = levels;
    switch (this.depth) {
      case 0:
        break;
      case 1:
        this.level0.push(vertices);
        break;
      case 2: {
        let last = this.level1[this.level1.length - 1];
        for (let r = l0[at]; r < l0[at + 1]; r++) {
          last += l1[r + 1] - l1[r];
          this.level1.push(last);
        }
        this.level0.push(this.level1.length - 1);
        break;
      }
      default: {
        let last = this.level2[this.level2.length - 1];
        for (let p = l0[at]; p < l0[at + 1]; p++) {
          for (let r = l1[p]; r < l1[p + 1]; r++) {
            last += l2[r + 1] - l2[r];
            this.level2.push(last);
          }
          this.level1.push(this.level2.length - 1);
        }
        this.level0.push(this.level1.length - 1);
        break;
      }
    }
    return this.rows++;
  }

  /** Adds coordinates after the ones added */
  private addCoords(values: ArrayLike<number>): void {
    const end = this.size + values.length;
    this.reserve(end);
    this.coords.set(values, this.size);
    this.size = end;
  }

  /** Adds points of other dimensions after the ones added, each value at its place */
  private addPoints(
    source: ArrayLike<number>,
    dims: CoordinateDimensions,
    sourceStride: number,
    first: number,
    count: number,
  ): void {
    const end = this.size + count * this.stride;
    this.reserve(end);
    const places = pointPlaces(dims, this.dims);
    copyPoints(source, sourceStride, first, count, this.coords, this.points, places);
    this.size = end;
  }

  /** Grows the array of the coordinates to hold `end` values at least */
  private reserve(end: number): void {
    if (end <= this.coords.length) return;
    const grown = new Float64Array(Math.max(end, this.coords.length * 2));
    grown.set(this.coords.subarray(0, this.size));
    this.coords = grown;
  }

  finish(): ShapeForm {
    const coords = this.size === this.coords.length ? this.coords : this.coords.slice(0, this.size);
    const dims = this.dims;
    const type = this.type;
    switch (this.depth) {
      case 0:
        return { type, coords, dimensions: dims };
      case 1:
        return { type, coords, dimensions: dims, offsets: [new Int32Array(this.level0)] };
      case 2:
        return {
          type,
          coords,
          dimensions: dims,
          offsets: [new Int32Array(this.level0), new Int32Array(this.level1)],
        };
      default:
        return {
          type,
          coords,
          dimensions: dims,
          offsets: [
            new Int32Array(this.level0),
            new Int32Array(this.level1),
            new Int32Array(this.level2),
          ],
        };
    }
  }
}

/** What the coordinates of the groups are, and what they are read as */
interface GroupShape {
  readonly coordinates: CoordinateSystem;
  readonly places: InputPlaces;
}

/**
 * Where the values of a row added are written: the columns declared, by kind, in the order of
 * their places in a page
 */
interface InputPlaces {
  /** The name of the `shape` column (null for none) */
  readonly shape: string | null;
  /** The number of `shape` columns */
  readonly shapes: number;
  /** The names of the `whole` columns */
  readonly wholes: readonly string[];
  /** Whether the tables keep the values of each `whole` column (`'tables'`) */
  readonly kept: readonly boolean[];
  /** The name of the `keyed` column (null for none) */
  readonly keyed: string | null;
  /** The number of `keyed` columns */
  readonly keyedCount: number;
  /** The `flag` columns: their names and their bits in `PageData.flags` */
  readonly flags: ReadonlyArray<{ readonly name: string; readonly bit: number }>;
}

function inputPlacesOf(layout: RowColumnLayout): InputPlaces {
  return {
    shape: layout.shapes[0] ?? null,
    shapes: layout.shapes.length,
    wholes: layout.wholes,
    kept: layout.dictionaries.map((dictionary) => dictionary === 'tables'),
    keyed: layout.keyed[0] ?? null,
    keyedCount: layout.keyed.length,
    flags: layout.flags.map((name, f) => ({ name, bit: ROW_FLAG_DELETED << (f + 1) })),
  };
}

/**
 * Checks the values of a row given to the builder, changing nothing: its id, its key and the keys
 * of its `struct` column hold no lone surrogate, and the values of its `struct` column and of the
 * `value` columns each page keeps are ones the canonical form holds (those of a column the tables
 * keep are checked as they are found in its dictionary, `WholeInput.prepare`)
 */
function checkRowInput(row: RowInput, places: InputPlaces, checks: ValueChecks): void {
  if (typeof row.id === 'string') checkWellFormed(row.id, 'id', -1);
  if (typeof row.key === 'string') checkWellFormed(row.key, 'key', -1);
  for (let w = 0; w < places.wholes.length; w++) {
    if (!places.kept[w]) checks.check(row.values[places.wholes[w]], places.wholes[w], -1);
  }
  const keyed = places.keyed;
  const properties =
    keyed === null
      ? undefined
      : (row.values[keyed] as Readonly<Record<string, unknown>> | undefined);
  if (!properties) return;
  for (const key in properties) {
    if (!hasOwnKey(properties, key)) continue;
    checkWellFormed(key, `key of ${keyed}`, -1);
    checks.check(properties[key], `${keyed}:${key}`, -1);
  }
}

/** What is made of every row added before the rows are cut: by the indices of the rows added */
interface Made {
  /** The hash of the id of each row */
  readonly hashes: Uint32Array;
  /** The number of coordinates of each row (0 for a row without a shape) */
  readonly vertexCounts: Int32Array;
}

/** Builds one group from its rows in order (`order` holds the indices of the rows added) */
function buildGroup(
  order: Int32Array,
  keys: RowKeySource,
  rows: readonly RowInput[],
  geometries: ReadonlyArray<RowPoints | null>,
  wholes: readonly WholeInput[],
  shape: GroupShape,
  made: Made,
): PageData {
  const places = shape.places;
  const length = order.length;
  const ids = new ByteColumnBuilder(length);
  const rowKeys = new ByteColumnBuilder(length);
  const idHashes = new Uint32Array(length);
  const groups = new Int32Array(length);
  const flags = new Uint8Array(length);
  const childTypes = new Int8Array(length);
  const childRows = new Int32Array(length);
  const children: ChildBuilder[] = [];
  const childIndex = new Map<string, number>();
  const rowBounds = new Float64Array(length * 4);
  const propertyBuilders = new Map<string, KeyValuesBuilder>();
  let vertexCount = 0;
  // A child of each form, in the order of their first rows, made for the coordinates of its rows:
  // every one of the dimensions of the rows of the page together
  let bits = 0;
  const points: number[] = [];
  const firsts: RowPoints[] = [];
  for (let r = 0; r < length; r++) {
    const geometry = geometries[order[r]];
    if (!geometry) continue;
    let child = childIndex.get(geometry.type);
    if (child === undefined) {
      child = points.length;
      childIndex.set(geometry.type, child);
      points.push(0);
      firsts.push(geometry);
    }
    points[child] += geometry.coords.length / geometry.stride;
    bits |= bitsOfDimensions(geometry.dims);
  }
  const dims = dimensionsOfBits(bits);
  const stride = strideOf(dims);
  firsts.forEach((first, c) => {
    children.push(new ChildBuilder(first.type, first.depth, dims, points[c] * stride));
  });

  for (let r = 0; r < length; r++) {
    const source = order[r];
    const row = rows[source];
    ids.addEntry(keys.ids, source);
    idHashes[r] = made.hashes[source];
    rowKeys.addEntry(keys.keys, source);
    groups[r] = keys.groups[source];

    let flagBits = row.deleted === true ? ROW_FLAG_DELETED : 0;
    for (const flag of places.flags) if (row.values[flag.name] === true) flagBits |= flag.bit;
    flags[r] = flagBits;

    const properties =
      places.keyed === null
        ? undefined
        : (row.values[places.keyed] as Readonly<Record<string, unknown>> | undefined);
    if (properties) {
      try {
        for (const key of Object.keys(properties)) {
          let builder = propertyBuilders.get(key);
          if (!builder) {
            builder = new KeyValuesBuilder(length);
            propertyBuilders.set(key, builder);
          }
          builder.set(r, properties[key]);
        }
      } catch (error) {
        throw kasaneErrorOf(error);
      }
    }

    const geometry = geometries[source];
    if (!geometry) {
      childTypes[r] = -1;
      setNaNBounds(rowBounds, r);
      continue;
    }
    const child = childIndex.get(geometry.type) as number;
    const builder = children[child];
    const from = builder.points;
    childTypes[r] = child;
    childRows[r] = builder.add(geometry);
    const to = builder.points;
    vertexCount += made.vertexCounts[source];
    shape.coordinates.writeBBox(builder.values, stride, from, to, rowBounds, r * 4);
  }

  const keysOfProperties = [...propertyBuilders.keys()];
  const columns: KeyValues[] = keysOfProperties.map((key) =>
    (propertyBuilders.get(key) as KeyValuesBuilder).finish(),
  );
  // A column no row holds a value of has no arrays
  const shapes: Array<ShapeColumn | null> = new Array(places.shapes).fill(null);
  if (children.length > 0) {
    shapes[0] = {
      types: childTypes,
      offsets: keptShapeRows(childTypes, childRows),
      children: children.map((child) => child.finish()),
    };
  }
  const keyed: Array<StructValues | null> = new Array(places.keyedCount).fill(null);
  if (keysOfProperties.length > 0) keyed[0] = { keys: keysOfProperties, columns };
  const wholeColumns: Array<PageWhole | null> = new Array(places.wholes.length).fill(null);
  for (const whole of wholes) wholeColumns[whole.place] = whole.build(order);

  return {
    length,
    rows: new Int32Array(length).fill(-1),
    ids: ids.finish(),
    idHashes,
    shapes,
    wholes: wholeColumns,
    keyed,
    keys: rowKeys.finish(),
    groups,
    flags,
    rowBounds: keptRowBounds(shapes, rowBounds, length),
    vertexCount,
  };
}

function setNaNBounds(bounds: Float64Array, row: number): void {
  bounds.fill(Number.NaN, row * 4, row * 4 + 4);
}

// === Groups and geometry ===

/**
 * The keys of the groups the rows name, by reference (null when there is none)
 *
 * @internal
 */
export function groupKeySource(groups: readonly GroupEntry[]): GroupKeySource | null {
  if (groups.length === 0) return null;
  const entries = new Map<number, number>();
  groups.forEach((entry, i) => {
    entries.set(entry.group, i);
  });
  return {
    ids: byteColumnFromStrings(groups.map((entry) => entry.id)),
    keys: byteColumnFromStrings(groups.map((entry) => entry.key)),
    entryOf: (group) => entries.get(group) ?? -1,
  };
}
