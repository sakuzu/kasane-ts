// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Merges rows of row groups into new row groups (`mergePages`)
 *
 * The next version of a row group is the rows of the group that stay, and the rows that come into
 * its range, in the order of the table. Both are rows of groups already built: the rows of the
 * group itself, and rows built on their own (the rows changed since). The merge copies their
 * columns as they are, so nothing is computed again for a row that did not change: its bbox is
 * copied, its attributes are copied as their bytes (no value is decoded and written again). The
 * rows are cut into groups where the merge says (`PageMerge.ends`), or else as every page of the
 * tables is cut (`pageCuts`, the end of the rows taken as the end of the table).
 *
 * The rows of the sources must hold the numbers of the table of styles of the document (a group
 * built in a Worker gets them when it is taken in), so a merge keeps the numbers as they are.
 *
 * A pure module: it depends on nothing outside `/table`, so it runs in a Worker as well, the
 * same function the main thread runs.
 */

import {
  ByteColumnBuilder,
  type CoordinateDimensions,
  type KeyValues,
  KeyValuesBuilder,
  type StructValues,
  VALUE_ABSENT,
  valueEntryOf,
} from '@sakuzu/tabane/columns';
import { KasaneError } from '../kasane-error.js';
import {
  checkColumns,
  ROW_FIXED_FIELDS,
  type TableColumns,
  type ValueDictionary,
} from '../tables/row-values.js';
import { pageCuts } from './page-cuts.js';
import { checkWholeForm, PageValuesBuilder } from './page-values.js';
import { keptRowBounds, pageRowBox } from './row-bounds.js';
import { rowColumnLayoutOf } from './row-columns.js';
import {
  bitsOfDimensions,
  dimensionsOfBits,
  hasShapeInPage,
  MOST_DIMENSION_BITS,
} from './row-dimensions.js';
import {
  ChildBuilder,
  DEFAULT_TARGET_ROWS,
  DEFAULT_TARGET_VERTICES,
  type GroupEntry,
  groupKeySource,
} from './row-group-builder.js';
import {
  type Page,
  type PageData,
  type PageDictionary,
  type PageValues,
  type PageWhole,
  ROW_FLAG_DELETED,
} from './row-group-types.js';
import { compareRowKeys, type GroupKeySource } from './row-keys.js';
import { INT8_FORMS, keptShapeRows, type ShapeColumn, shapeRowOf } from './shape-reader.js';

/**
 * What {@link mergePages} merges
 */
export interface PageMerge {
  /**
   * The columns of the rows, as the pages were built with them (`createPageBuilder`): what kind
   * each column of a page is. A plain object, so a merge sent to a Worker (`structuredClone`) takes
   * them along
   */
  readonly columns: TableColumns;
  /**
   * The pages the rows are taken from (the values of their columns kept by the tables
   * numbered: no `dictionary`)
   */
  readonly sources: readonly Page[];
  /**
   * The rows taken, two numbers each: the source and the row there (`[source, row, ...]`). A row
   * is taken once
   */
  readonly sourceRows: Int32Array;
  /** The groups the rows name (their keys order their members) */
  readonly groups?: readonly GroupEntry[] | null;
  /**
   * Whether the rows are given in the order the pages hold them in already, and are not put in the
   * order of the table (false when omitted)
   */
  readonly isSorted?: boolean;
  /**
   * The target number of rows of a page ({@link DEFAULT_TARGET_ROWS} when omitted), as the builder
   * takes it (`PageBuilderOptions.targetRows`); not read when `ends` is given
   */
  readonly targetRows?: number;
  /**
   * The target number of coordinates of a page ({@link DEFAULT_TARGET_VERTICES} when omitted), as
   * the builder takes it (`PageBuilderOptions.targetVertices`); not read when `ends` is given
   */
  readonly targetVertices?: number;
  /**
   * Where the rows are cut into pages: the end of each page (the row after its last), as a place
   * among the rows in the order they are merged in (sorted, or as given when `isSorted` is true).
   * Every end is above 0 and above the one before it, and the last is the number of rows. When
   * omitted, the rows are cut as the builder cuts them, the end of the rows being the end of the
   * table and a deleted row not live
   */
  readonly ends?: Int32Array;
  /**
   * The dimensions of each row taken, in the order of `sourceRows`: 1 for a z and 2 for an m, added
   * (0 for `xy`). A new page has the dimensions of its rows together, NaN where a row has none of
   * them, so a merge may make a page of fewer dimensions than its sources, or of more. When
   * omitted, a new page has the dimensions of the forms its rows are taken from. An array, as the
   * function that gives the dimensions of a row (`RowDimensions`) cannot be sent to a Worker
   */
  readonly rowDimensionMasks?: Uint8Array;
}

/**
 * What the tables merge: pages with every column, and the groups as the tables
 * read them
 *
 * @internal
 */
export interface PageDataMerge extends Omit<PageMerge, 'sources' | 'groups'> {
  readonly sources: readonly PageData[];
  readonly groups?: readonly GroupEntry[] | GroupKeySource | null;
}

/**
 * Merges rows of pages into new pages, in the order of the table
 *
 * @returns The new pages (none for no row); their references are those of the rows
 * @throws `KasaneError` with the code `invalidInput` when a source holds styles not numbered yet,
 *   or the dimensions of the rows are not one number of dimensions per row, or `notFound` when a row names a group the keys do not give
 */
export function mergePages(merge: PageMerge): Page[] {
  return mergePageData(merge as PageDataMerge);
}

/**
 * Merges rows of pages into new pages, as the tables merge them
 *
 * @internal
 */
export function mergePageData(merge: PageDataMerge): PageData[] {
  const { sources, sourceRows: rows } = merge;
  const dictionaries = checkSources(merge);
  const count = rows.length / 2;
  checkEnds(merge.ends, count);
  checkRowDimensions(merge.rowDimensionMasks, count);
  if (count === 0) return [];
  const shape: MergeShape = {
    rowDimensions: merge.rowDimensionMasks ?? null,
    shapes: sources[0].shapes.length,
    dictionaries,
    keyed: sources[0].keyed.length,
  };
  const keys = isKeySource(merge.groups)
    ? merge.groups
    : groupKeySource((merge.groups as readonly GroupEntry[] | null | undefined) ?? []);
  // The rows in the order of the table
  const order = new Int32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;
  if (merge.isSorted !== true) {
    order.sort((a, b) =>
      compareRowKeys(
        sources[rows[a * 2]],
        rows[a * 2 + 1],
        sources[rows[b * 2]],
        rows[b * 2 + 1],
        keys,
      ),
    );
  }
  const vertices = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    vertices[i] = vertexCountOf(sources[rows[i * 2]], rows[i * 2 + 1]);
  }
  const ends = merge.ends ?? cutsOf(merge, order, vertices);
  const out: PageData[] = [];
  let start = 0;
  for (const end of ends) {
    out.push(copyRows(sources, rows, order.subarray(start, end), vertices, shape));
    start = end;
  }
  return out;
}

/**
 * Checks the ends of the pages of a merge (`PageMerge.ends`) against its rows
 *
 * @throws `KasaneError` with the code `invalidInput` when they are not an `Int32Array` of ends
 *   above 0, each above the one before it, the last being the number of rows
 */
function checkEnds(ends: Int32Array | undefined, count: number): void {
  if (ends === undefined) return;
  if (!(ends instanceof Int32Array)) {
    throw new KasaneError('invalidInput', 'mergePages: the ends are not an Int32Array');
  }
  let before = 0;
  for (const end of ends) {
    if (end <= before) {
      throw new KasaneError(
        'invalidInput',
        `mergePages: the end ${end} of a page is not above the end before it (${before})`,
      );
    }
    before = end;
  }
  if (before !== count) {
    throw new KasaneError(
      'invalidInput',
      `mergePages: the last end of the pages is ${before}, the rows are ${count}`,
    );
  }
}

/**
 * Where the rows of a merge are cut into pages when it does not say (`pageCuts`): in the order they
 * are merged in, the end of the rows being the end of the table and a deleted row not live
 */
function cutsOf(merge: PageDataMerge, order: Int32Array, vertices: Int32Array): Int32Array {
  const { sources, sourceRows: rows } = merge;
  const count = order.length;
  const cutVertices = new Int32Array(count);
  const hashes = new Uint32Array(count);
  const live = new Uint8Array(count);
  for (let k = 0; k < count; k++) {
    const pair = order[k];
    const data = sources[rows[pair * 2]];
    const row = rows[pair * 2 + 1];
    cutVertices[k] = vertices[pair];
    hashes[k] = data.idHashes[row];
    live[k] = data.flags[row] & ROW_FLAG_DELETED ? 0 : 1;
  }
  return pageCuts(
    { length: count, vertices: cutVertices, hashes, live },
    Math.max(1, merge.targetRows ?? DEFAULT_TARGET_ROWS),
    Math.max(1, merge.targetVertices ?? DEFAULT_TARGET_VERTICES),
    'tableEnd',
  );
}

/**
 * Checks the columns of a merge and its sources: the columns are columns, every source holds the
 * columns of each kind they declare, and every source holds the numbers of a column the tables keep
 * (`'tables'`), numbered (no `dictionary`)
 *
 * @returns Where the values of each `value` column are kept, in the order of `PageData.wholes`
 * @throws `KasaneError` with the code `invalidInput` when one is not so
 */
function checkSources(merge: PageDataMerge): readonly ValueDictionary[] {
  const columns = merge.columns as TableColumns | undefined;
  if (typeof columns !== 'object' || columns === null) {
    throw new KasaneError('invalidInput', 'mergePages: the merge gives no columns');
  }
  checkColumns(columns, ROW_FIXED_FIELDS);
  const layout = rowColumnLayoutOf(columns);
  for (const source of merge.sources) {
    if (
      source.shapes.length !== layout.shapes.length ||
      source.wholes.length !== layout.wholes.length ||
      source.keyed.length !== layout.keyed.length
    ) {
      throw new KasaneError(
        'invalidInput',
        'mergePages: a source holds other columns than the ones the merge gives',
      );
    }
    layout.dictionaries.forEach((dictionary, w) => {
      const whole = source.wholes[w];
      checkWholeForm(whole, dictionary, source.length, `mergePages: wholes[${w}] of a source`);
      if (dictionary === 'tables' && (whole as PageDictionary).dictionary) {
        throw new KasaneError(
          'invalidInput',
          'mergePages: the values of a column of a source are not numbered',
        );
      }
    });
  }
  return layout.dictionaries;
}

/** What the new groups of a merge are made of */
interface MergeShape {
  /** The dimensions of each row taken (`PageMerge.rowDimensionMasks`; null: those of its form) */
  readonly rowDimensions: Uint8Array | null;
  /** The number of columns of each kind (the same in every source) */
  readonly shapes: number;
  /** Where the values of each `value` column are kept, in the order of `PageData.wholes` */
  readonly dictionaries: readonly ValueDictionary[];
  readonly keyed: number;
}

/**
 * Checks the dimensions of the rows of a merge (`PageMerge.rowDimensionMasks`)
 *
 * @throws `KasaneError` with the code `invalidInput` when they are not a `Uint8Array` of one
 *   number of dimensions per row
 */
function checkRowDimensions(dimensions: Uint8Array | undefined, count: number): void {
  if (dimensions === undefined) return;
  if (
    !(dimensions instanceof Uint8Array) ||
    dimensions.length !== count ||
    dimensions.some((bits) => bits > MOST_DIMENSION_BITS)
  ) {
    throw new KasaneError(
      'invalidInput',
      'mergePages: the dimensions of the rows are not a Uint8Array of the dimensions of each row',
    );
  }
}

/** The dimensions of a page of the rows `order` (indices into the pairs of `rows`) together */
function dimensionsOfPage(
  sources: readonly PageData[],
  rows: Int32Array,
  order: Int32Array,
  given: Uint8Array | null,
): CoordinateDimensions {
  let bits = 0;
  for (let r = 0; r < order.length && bits !== MOST_DIMENSION_BITS; r++) {
    const pair = order[r];
    const data = sources[rows[pair * 2]];
    const row = rows[pair * 2 + 1];
    if (given) {
      if ((given[pair] & ~bits) !== 0 && hasShapeInPage(data, row)) bits |= given[pair];
      continue;
    }
    for (const shape of data.shapes) {
      const form = shape ? shape.types[row] : -1;
      if (shape && form >= 0) bits |= bitsOfDimensions(shape.children[form].dimensions);
    }
  }
  return dimensionsOfBits(bits);
}

/** Whether the groups of a merge are given as the keys themselves */
function isKeySource(groups: PageDataMerge['groups']): groups is GroupKeySource {
  return groups !== null && groups !== undefined && !Array.isArray(groups);
}

/**
 * The number of coordinates of a row of a page, of its shapes (0 for a row without a shape): what
 * the rows are cut into pages by
 *
 * @internal
 */
export function vertexCountOf(data: PageData, row: number): number {
  let count = 0;
  for (const shape of data.shapes) {
    if (!shape) continue;
    const child = shape.types[row];
    if (child < 0) continue;
    const column = shape.children[child];
    const at = shapeRowOf(shape, row);
    const levels = column.offsets ?? [];
    let first = at;
    let end = at + 1;
    for (const level of levels) {
      first = level[first];
      end = level[end];
    }
    count += end - first;
  }
  return count;
}

/** Copies the rows `order` (indices into the pairs of `rows`) into one group */
function copyRows(
  sources: readonly PageData[],
  rows: Int32Array,
  order: Int32Array,
  vertices: Int32Array,
  shape: MergeShape,
): PageData {
  const length = order.length;
  const handles = new Int32Array(length);
  const ids = new ByteColumnBuilder(length);
  const idHashes = new Uint32Array(length);
  const keys = new ByteColumnBuilder(length);
  const groups = new Int32Array(length);
  const flags = new Uint8Array(length);
  const dims = dimensionsOfPage(sources, rows, order, shape.rowDimensions);
  const shapes = Array.from({ length: shape.shapes }, () => new ShapeCopy(length, dims));
  const wholes = shape.dictionaries.map((dictionary, w) =>
    wholeCopyOf(sources, w, dictionary, length),
  );
  const keyed = Array.from({ length: shape.keyed }, () => new Map<string, KeyValuesBuilder>());
  const rowBounds = new Float64Array(length * 4);
  let vertexCount = 0;

  for (let r = 0; r < length; r++) {
    const pair = order[r];
    const data = sources[rows[pair * 2]];
    const row = rows[pair * 2 + 1];
    handles[r] = data.rows[row];
    ids.addEntry(data.ids, row);
    idHashes[r] = data.idHashes[row];
    keys.addEntry(data.keys, row);
    groups[r] = data.groups[row];
    flags[r] = data.flags[row];
    for (let w = 0; w < wholes.length; w++) wholes[w]?.copy(r, data.wholes[w], row);

    // The values of the keyed columns, by key, copied as their bytes (no value is decoded)
    for (let k = 0; k < keyed.length; k++) {
      const from = data.keyed[k];
      if (!from) continue;
      const { keys, columns } = from;
      const builders = keyed[k];
      for (let c = 0; c < keys.length; c++) {
        const column = columns[c] as KeyValues;
        const entry = valueEntryOf(column, row);
        if (entry < 0 || column.tags[entry] === VALUE_ABSENT) continue;
        let builder = builders.get(keys[c]);
        if (!builder) {
          builder = new KeyValuesBuilder(length);
          builders.set(keys[c], builder);
        }
        builder.copy(r, column, entry);
      }
    }

    pageRowBox(data, row, rowBounds, r * 4);
    for (let k = 0; k < shapes.length; k++) shapes[k].copy(r, data.shapes[k], row);
    vertexCount += vertices[pair];
  }

  const finished = shapes.map((copy) => copy.finish());
  return {
    length,
    rows: handles,
    ids: ids.finish(),
    idHashes,
    shapes: finished,
    wholes: wholes.map((copy) => copy?.finish() ?? null),
    keyed: keyed.map((builders): StructValues | null => {
      if (builders.size === 0) return null;
      const keys = [...builders.keys()];
      return {
        keys,
        columns: keys.map((key) => (builders.get(key) as KeyValuesBuilder).finish()),
      };
    }),
    keys: keys.finish(),
    groups,
    flags,
    rowBounds: keptRowBounds(finished, rowBounds, length),
    vertexCount,
  };
}

/** The rows of a `shape` column copied into a new page (null when no row has a shape) */
class ShapeCopy {
  /** The form of each row: an `Int8Array`, made an `Int16Array` past `INT8_FORMS` forms */
  private types: Int8Array | Int16Array;
  private readonly rows: Int32Array;
  private readonly children: ChildBuilder[] = [];
  /** The place of each form in `children`, by its depth and its name */
  private readonly childIndex = new Map<string, number>();

  constructor(
    length: number,
    private readonly dims: CoordinateDimensions,
  ) {
    this.types = new Int8Array(length).fill(-1);
    this.rows = new Int32Array(length);
  }

  /** Copies the shape of a row of a source to row `r` */
  copy(r: number, from: ShapeColumn | null, row: number): void {
    if (!from) return;
    const child = from.types[row];
    if (child < 0) return;
    const column = from.children[child];
    const depth = column.offsets?.length ?? 0;
    const key = `${depth}:${column.type}`;
    let target = this.childIndex.get(key);
    if (target === undefined) {
      target = this.children.length;
      if (target === INT8_FORMS && this.types instanceof Int8Array) {
        const wide = new Int16Array(this.types.length);
        wide.set(this.types);
        this.types = wide;
      }
      this.children.push(new ChildBuilder(column.type, depth, this.dims));
      this.childIndex.set(key, target);
    }
    this.types[r] = target;
    this.rows[r] = this.children[target].addOfColumn(column, shapeRowOf(from, row));
  }

  finish(): ShapeColumn | null {
    if (this.children.length === 0) return null;
    return {
      types: this.types,
      offsets: keptShapeRows(this.types, this.rows),
      children: this.children.map((child) => child.finish()),
    };
  }
}

/**
 * The rows of a `whole` column copied into a new page: the numbers of the tables as they are (a
 * column the tables keep the values of, which every page holds), or the values each different one
 * once (a column each page keeps the values of; null when no source holds it)
 */
function wholeCopyOf(
  sources: readonly PageData[],
  w: number,
  dictionary: ValueDictionary,
  length: number,
): NumberCopy | ValueCopy | null {
  if (dictionary === 'tables') return new NumberCopy(length);
  if (!sources.some((source) => source.wholes[w] !== null)) return null;
  return new ValueCopy(length);
}

/**
 * The numbers of the tables of the rows of a `whole` column, copied as they are: every source
 * holds them (0 for a row that holds no value), and so does the new page
 */
class NumberCopy {
  private readonly indexes: Uint32Array;

  constructor(length: number) {
    this.indexes = new Uint32Array(length);
  }

  copy(r: number, from: PageWhole | null, row: number): void {
    this.indexes[r] = (from as PageDictionary).indexes[row];
  }

  finish(): PageDictionary {
    return { indexes: this.indexes, dictionary: null };
  }
}

/**
 * The values of the rows of a `whole` column, each different value once, copied as their bytes
 * (no value is made): a row of a source without the column holds no value, as a page built of rows
 * holds it, and a column no row holds a value of has no arrays
 */
class ValueCopy {
  private readonly numbers: Uint32Array;
  private readonly values = new PageValuesBuilder();
  /** The number in the copy of each value of the column of each source (0: not copied yet) */
  private readonly numbersOf = new Map<PageValues, Uint32Array>();
  /** The column copied from last, and its numbers (most rows follow a row of the same source) */
  private from: PageValues | null = null;
  private numbersOfFrom: Uint32Array = new Uint32Array(0);

  constructor(length: number) {
    this.numbers = new Uint32Array(length);
  }

  copy(r: number, from: PageWhole | null, row: number): void {
    if (!from) return;
    const column = from as PageValues;
    const number = column.indexes[row];
    if (number === 0) return;
    if (column !== this.from) {
      let numbers = this.numbersOf.get(column);
      if (!numbers) {
        numbers = new Uint32Array(column.values.offsets.length);
        this.numbersOf.set(column, numbers);
      }
      this.from = column;
      this.numbersOfFrom = numbers;
    }
    if (number >= this.numbersOfFrom.length) {
      throw new KasaneError(
        'invalidInput',
        `mergePages: a row of a source names the value ${number} of ${this.numbersOfFrom.length - 1}`,
      );
    }
    let copied = this.numbersOfFrom[number];
    if (copied === 0) {
      const { bytes, offsets } = column.values;
      copied = this.values.numberOf(bytes, offsets[number - 1], offsets[number]);
      this.numbersOfFrom[number] = copied;
    }
    this.numbers[r] = copied;
  }

  finish(): PageValues | null {
    return this.values.finish(this.numbers);
  }
}
