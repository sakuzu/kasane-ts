// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The checks of what is written to the tables, made before anything is changed: the values of rows
 * written (`checkPatchShape`, `checkRowValues`), the pages taken in (`checkPages`) and the
 * values of groups written (`checkGroupPatch`). A write refused
 * changes nothing. Nothing here changes anything: what the checks read of the tables is given to
 * them
 */

import type { ByteColumn, Shape } from '@sakuzu/tabane';
import { byteColumnLength, strideOf, utf8String } from '@sakuzu/tabane/columns';
import { KasaneError } from '../kasane-error.js';
import { checkByteValues, checkWholeForm } from '../row-blocks/page-values.js';
import { holdsOnlyPoints } from '../row-blocks/row-bounds.js';
import type { RowColumnLayout } from '../row-blocks/row-columns.js';
import {
  bitsOfDimensions,
  dimensionsOfBits,
  GivenRowDimensions,
  pageDimensionBits,
} from '../row-blocks/row-dimensions.js';
import type { RowInput } from '../row-blocks/row-group-builder.js';
import {
  type PageData,
  type PageDictionary,
  type PageValues,
  type PageWhole,
  ROW_FLAG_DELETED,
} from '../row-blocks/row-group-types.js';
import { holdsValuesOutside, isShapeValue } from '../row-blocks/row-shape.js';
import { shapeRowOf } from '../row-blocks/shape-reader.js';
import type { GroupReads, TableGroupKeys } from './group-table.js';
import type { IdIndex } from './id-index.js';
import type { RowGroup } from './row-group.js';
import { rowShapeReader } from './row-group-read.js';
import type { RowTable } from './row-table.js';
import type { ValueDictionary } from './row-values.js';
import {
  checkNoFieldTwice,
  checkSelection,
  checkShapeValues,
  type RowValues,
  type ShapeValues,
  writesTo,
} from './row-values.js';
import type { StyleTable } from './style-table.js';
import type { TableDefinition } from './table-definition.js';
import type { TableGroupField, TableGroupPatch } from './tables-writer.js';
import type { RowRef } from './types.js';
import { checkShapeOf, checkWellFormed, isWellFormedString, ValueChecks } from './value-checks.js';

/** What the checks read of the ids of the rows */
export type IdChecks = Pick<IdIndex, 'has' | 'idOf' | 'mainGroup' | 'deltaTable' | 'handleOfEntry'>;

/** What the checks of the values of rows read of the tables */
export interface RowCheckReads {
  readonly ids: IdChecks;
  readonly groups: GroupReads;
  /** The values the tables keep, which the dimensions of a row may be read from */
  readonly styles: StyleTable;
}

/** Where a row of a patch is read now, in a row group or in the delta of a table */
export interface PlaceNow {
  readonly table: RowTable;
  readonly group: RowGroup;
  readonly row: number;
}

/** A row of a patch read from the new rows not taken in yet: their table, and its input there */
export interface NewRowNow {
  readonly table: RowTable;
  inputOf(handle: RowRef): RowInput | undefined;
}

/** What the checks of the values of rows give the write */
export interface CheckedRows<P extends PlaceNow, N extends NewRowNow> {
  /** The handle of the group of each row, when the patch writes them */
  readonly groupHandles: number[] | undefined;
  /** The table each row is written to, when the patch writes the parents */
  readonly tableIds: Array<string | undefined> | undefined;
  /** Where each row is read now, as the checks were given it */
  readonly places: Array<P | undefined>;
  /** The rows read from the new rows not taken in yet, as the checks were given them */
  readonly news: Array<N | undefined> | undefined;
  /** The checks of the values, which keep the canonical bytes of the objects checked */
  readonly values: ValueChecks;
  /**
   * The dimensions of each row once written, a number each (`bitsOfDimensions`): undefined when
   * every row is `xy`, or the patch writes neither a shape nor what the dimensions are read from
   */
  readonly dimensions: Uint8Array | undefined;
}

/**
 * Checks the shape of a patch: one value per row in every field, a selection of the fields given
 * of one entry per row, and a geometry of the shape column that is one where it is written (the
 * values are checked by `checkRowValues`, once the rows are found)
 *
 * @throws `KasaneError` with the code `invalidInput` when it is not so
 */
export function checkPatchShape(definition: TableDefinition, patch: RowValues): void {
  definition.fields.check(patch);
  const n = patch.rows.length;
  for (const [field, values] of patch.fields) {
    if (values.length !== n) {
      throw new KasaneError(
        'invalidInput',
        `Tables: "${field}" has ${values.length} values for ${n} rows`,
      );
    }
  }
  if (patch.shapes !== undefined && !(patch.shapes instanceof Map)) {
    throw new KasaneError('invalidInput', 'Tables: the shapes must be a Map');
  }
  for (const [field, shapes] of patch.shapes ?? []) checkShapeValues(shapes, n, field);
  checkNoFieldTwice(patch);
  if (patch.deleted && patch.deleted.length !== n) {
    throw new KasaneError('invalidInput', 'Tables: deleted has another length than the rows');
  }
  checkSelection(
    patch.selected,
    (field) => patch.fields.has(field) || !!patch.shapes?.has(field),
    n,
    'row',
  );
  const shapeName = definition.inputColumns.shape;
  const geometries = shapeName === null ? undefined : patch.fields.get(shapeName);
  const selection = shapeName === null ? undefined : patch.selected?.get(shapeName);
  geometries?.forEach((geometry, i) => {
    // `undefined` and `null` take the shape off the row; a row not selected is not written
    if (geometry === undefined || geometry === null || !writesTo(selection, i)) return;
    if (!isShapeValue(geometry)) {
      throw new KasaneError(
        'invalidInput',
        `Tables: the ${shapeName} of the row ${patch.rows[i]} is not a ${shapeName}`,
      );
    }
  });
}

/**
 * Checks the values of a patch whose shape is checked (`checkPatchShape`), before anything is
 * written: the groups and the tables of the parents, the keys, what a new row cannot be without (a deleted row written without its deletion is
 * a new row: `madeAgain`), and the values of the columns. A field of a row the patch does not
 * select is not written, and not checked
 *
 * @param places Where each row is read now (undefined for a new row, or no row)
 * @param news The rows read from the new rows not taken in yet (undefined for none)
 * @throws `KasaneError` with the code `invalidInput` or `notFound` for a value that is not so
 */
export function checkRowValues<P extends PlaceNow, N extends NewRowNow>(
  definition: TableDefinition,
  patch: RowValues,
  places: Array<P | undefined>,
  news: Array<N | undefined> | undefined,
  reads: RowCheckReads,
): CheckedRows<P, N> {
  const { rows: handles, fields, selected } = patch;
  const shapes = definition.shapesOf(patch);
  const parents = fields.get('parent');
  const parentSelection = selected?.get('parent');
  const keys = fields.get('key');
  const keySelection = selected?.get('key');
  /**
   * The table a row is read in (undefined for a new row, or no row, and for a deleted row written
   * without its deletion: it is made again as a new row)
   */
  const fromTables = Array.from(handles, (_, i) =>
    madeAgain(patch, places[i], news?.[i], handles[i])
      ? undefined
      : (places[i]?.table ?? news?.[i]?.table),
  );
  // The parent of a row is a group (of the table of the group) or a table; a row not written one
  // (not selected) stays in its own
  let groupHandles: number[] | undefined;
  let tableIds: Array<string | undefined> | undefined;
  if (parents) {
    groupHandles = [];
    tableIds = [];
    for (let i = 0; i < handles.length; i++) {
      const parent = parents[i];
      if (!writesTo(parentSelection, i)) {
        // A row not written one stays in its own (a new row is refused below)
        const place = places[i];
        const creation = news?.[i];
        groupHandles.push(
          place
            ? place.group.data.groups[place.row]
            : creation
              ? ((creation.inputOf(handles[i]) as RowInput).group ?? -1)
              : -1,
        );
        tableIds.push(undefined);
        continue;
      }
      if (typeof parent !== 'string' || parent === '') {
        throw new KasaneError(
          'invalidInput',
          `Tables: the parent of the row ${handles[i]} is not an id`,
        );
      }
      const group = reads.groups.handleOfId(parent);
      groupHandles.push(group);
      tableIds.push(group >= 0 ? (reads.groups.tableOf(group) as string) : parent);
    }
  }
  keys?.forEach((value, i) => {
    // A row not written its key keeps it (a new row is refused below)
    if (typeof value === 'string' || !writesTo(keySelection, i)) return;
    throw new KasaneError(
      'invalidInput',
      `Tables: the key of the row ${handles[i]} is not a string`,
    );
  });
  fromTables.forEach((from, i) => {
    if (from) return;
    if (!reads.ids.has(handles[i])) {
      throw new KasaneError('notFound', `Tables: no row has the handle ${handles[i]}`);
    }
    // A new row: what a new row cannot be without
    const missing = definition.createFields.filter((field) => !definition.gives(patch, field, i));
    if (missing.length > 0) {
      const what = places[i] || news?.[i] ? 'is deleted and written without its deletion' : '';
      throw new KasaneError(
        'invalidInput',
        what
          ? `Tables: the row ${handles[i]} ${what}, so it is made again as a new row, which needs ${missing.join(', ')}`
          : `Tables: no row has the handle ${handles[i]}, and a new row needs ${missing.join(', ')}`,
      );
    }
  });
  const values = checkValues(definition, patch);
  const { styles } = reads;
  const dimensions = dimensionsOfRows(definition, patch, places, news, fromTables, styles, values);
  checkShapes(definition, patch, dimensions);
  if (shapes) {
    const shapeSelection = selected?.get(definition.inputColumns.shape as string);
    checkShapeDimensions(handles, shapes, shapeSelection, dimensions);
  }
  return { groupHandles, tableIds, places, news, values, dimensions };
}

/**
 * Whether a row of a patch is a deleted row written without its deletion (`RowValues.deleted`
 * absent): it is made again as a new row, of what the patch gives it alone
 *
 * @param place Where the row is read now (undefined for a new row, or no row)
 * @param creation The new rows not taken in yet the row is read from (undefined for none)
 * @internal
 */
export function madeAgain(
  patch: RowValues,
  place: PlaceNow | undefined,
  creation: NewRowNow | undefined,
  handle: RowRef,
): boolean {
  if (patch.deleted) return false;
  if (place) return (place.group.data.flags[place.row] & ROW_FLAG_DELETED) !== 0;
  return creation?.inputOf(handle)?.deleted === true;
}

/**
 * Whether a row has a shape now: in its page or the delta, or in the input of a new row not taken
 * in yet
 *
 * @param place Where the row is read now (undefined for a new row, or no row)
 * @param creation The new rows not taken in yet the row is read from (undefined for none)
 * @internal
 */
export function hasShapeNow(
  definition: TableDefinition,
  place: PlaceNow | undefined,
  creation: NewRowNow | undefined,
  handle: RowRef,
): boolean {
  if (place) return rowShapeReader(place.group, place.row) !== undefined;
  const shapeName = definition.inputColumns.shape;
  if (shapeName === null || !creation) return false;
  const shape = creation.inputOf(handle)?.values[shapeName];
  return shape !== undefined && shape !== null;
}

/**
 * The dimensions of each row of a patch once it is written (a number each, `RowDimensionReads`):
 * those of the value the patch gives the column they are read from, or of the value the row has.
 * Undefined when none are declared, or when the patch writes neither the column nor a shape
 *
 * @param checks The checks of the values, which keep their canonical bytes
 * @throws `KasaneError` with the code `invalidInput` when a row with a shape is given other
 *   dimensions and not its shape: its points would not be those of its dimensions
 */
function dimensionsOfRows<P extends PlaceNow, N extends NewRowNow>(
  definition: TableDefinition,
  patch: RowValues,
  places: ReadonlyArray<P | undefined>,
  news: ReadonlyArray<N | undefined> | undefined,
  fromTables: ReadonlyArray<RowTable | undefined>,
  styles: StyleTable,
  checks: ValueChecks,
): Uint8Array | undefined {
  const reads = definition.dimensions;
  if (!reads) return undefined;
  const shapeName = definition.inputColumns.shape;
  const values = patch.fields.get(reads.column);
  const selection = patch.selected?.get(reads.column);
  const shapesGiven =
    (shapeName !== null && patch.fields.has(shapeName)) || definition.shapesOf(patch) !== undefined;
  if (!values && !shapesGiven) return undefined;
  const shapeSelection = shapeName === null ? undefined : patch.selected?.get(shapeName);
  const given = new GivenRowDimensions(reads, (value) => checks.bytesOf(value));
  const { rows: handles } = patch;
  const out = new Uint8Array(handles.length);
  for (let i = 0; i < handles.length; i++) {
    // The dimensions it has now (a row made again, as a new one, has none yet)
    let now = -1;
    if (fromTables[i]) {
      const place = places[i];
      now = place
        ? reads.ofRow(place.group.data, place.row, styles)
        : given.of(news?.[i]?.inputOf(handles[i])?.values[reads.column]);
    }
    if (!values || !writesTo(selection, i)) {
      out[i] = now < 0 ? reads.ofNone() : now;
      continue;
    }
    out[i] = given.of(values[i]);
    if (now < 0 || now === out[i] || (shapesGiven && writesTo(shapeSelection, i))) continue;
    if (!hasShapeNow(definition, places[i], news?.[i], handles[i])) continue;
    throw new KasaneError(
      'invalidInput',
      `Tables: the row ${handles[i]} is given the dimensions ${dimensionsOfBits(out[i])} without its ${shapeName}, whose points are ${dimensionsOfBits(now)}`,
    );
  }
  return out;
}

/**
 * Checks the values of a patch the checks of their shape and of their places do not: the
 * strings of the places and of the keys of the `struct` column hold no lone surrogate, and the
 * values of the `struct` and `value` columns are ones the canonical form holds (the shapes are
 * checked by `checkShapes`). Nothing is made per row
 *
 * @returns The checks, which keep the canonical bytes of the objects checked
 * @throws `KasaneError` with the code `invalidInput` for a value that is not so
 */
function checkValues(definition: TableDefinition, patch: RowValues): ValueChecks {
  const { rows: handles, fields, selected } = patch;
  const checks = new ValueChecks();
  const shapeName = definition.inputColumns.shape;
  const keyedStart = definition.keyedStart;
  for (const [field, list] of fields) {
    const selection = selected?.get(field);
    if (field === 'key' || field === 'parent') {
      for (let i = 0; i < list.length; i++) {
        const value = list[i];
        if (typeof value === 'string' && writesTo(selection, i)) {
          checkWellFormed(value, field, handles[i]);
        }
      }
      continue;
    }
    if (field === shapeName) continue;
    if (keyedStart !== null && field.startsWith(keyedStart)) {
      if (!isWellFormedString(field)) {
        throw new KasaneError(
          'invalidInput',
          `Tables: the field ${JSON.stringify(field)} names a key with a lone surrogate`,
        );
      }
    } else if (definition.flagBits.has(field)) {
      continue;
    }
    // A key of the `struct` column, or a `value` column (the tables keep its values, or each page)
    if (selection === undefined) {
      for (let i = 0; i < list.length; i++) checks.check(list[i], field, handles[i]);
    } else {
      for (let i = 0; i < list.length; i++) {
        if (selection[i] !== 0) checks.check(list[i], field, handles[i]);
      }
    }
  }
  return checks;
}

/**
 * Checks that the shapes a patch gives, a shape per row, are shapes of the dimensions of their
 * rows: every point of as many values
 *
 * @param dimensions The dimensions of each row (undefined: every row is `xy`)
 * @throws `KasaneError` with the code `invalidInput` for a shape that is not
 */
function checkShapes(
  definition: TableDefinition,
  patch: RowValues,
  dimensions: Uint8Array | undefined,
): void {
  const shapeName = definition.inputColumns.shape;
  const list = shapeName === null ? undefined : patch.fields.get(shapeName);
  if (shapeName === null || !list) return;
  const selection = patch.selected?.get(shapeName);
  for (let i = 0; i < list.length; i++) {
    const shape = list[i] as Shape | null | undefined;
    if (shape === undefined || shape === null || !writesTo(selection, i)) continue;
    const stride = strideOf(dimensionsOfBits(dimensions?.[i] ?? 0));
    checkShapeOf(shape, stride, shapeName, patch.rows[i]);
  }
}

/**
 * Checks that the shapes a patch gives as columns hold no value of a dimension their row does not
 * have (a dimension of the values the row has not, its values NaN, is left out); a row the shapes
 * are not written to (not selected) is not checked
 *
 * @param dimensions The dimensions of each row (undefined: every row is `xy`)
 * @throws `KasaneError` with the code `invalidInput` when a point of a row holds one
 */
function checkShapeDimensions(
  handles: Int32Array,
  shapes: ShapeValues,
  selection: Uint8Array | undefined,
  dimensions: Uint8Array | undefined,
): void {
  const from = shapes.dimensions;
  for (let i = 0; i < handles.length; i++) {
    const f = shapes.formIndex[i];
    if (f < 0 || !writesTo(selection, i)) continue;
    const dims = dimensionsOfBits(dimensions?.[i] ?? 0);
    const form = shapes.forms[f];
    let first = shapes.formRow[i];
    let end = first + 1;
    for (const level of form.offsets) {
      first = level[first];
      end = level[end];
    }
    if (holdsValuesOutside(form.points, from, dims, first, end - first)) {
      throw new KasaneError(
        'invalidInput',
        `Tables: the shape of the row ${handles[i]} has values of ${from}, the row has the dimensions ${dims}`,
      );
    }
  }
}

/** What the checks of the pages taken in read of the tables */
export interface PageCheckReads {
  readonly ids: IdChecks;
  readonly groups: GroupReads;
  readonly styles: StyleTable;
}

/**
 * Checks pages given to be taken into a table before any is (`TablesWriter.addPages`): the
 * columns and their entries, the dimensions of its rows, that its groups are groups of the table, that none
 * of its ids is a row already, the handles a page given whole holds and the numbers of the styles
 * of a page numbered already; and that no id is a row of two of the pages
 *
 * @param keys The keys of the groups the table keeps (none for a table that holds no row yet)
 * @param givenHandles Whether the handles the pages hold are read (they are taken in as groups)
 * @throws `KasaneError` with the code `invalidInput`, `notFound` or `alreadyExists`
 */
export function checkPages(
  definition: TableDefinition,
  tableId: string,
  pages: readonly PageData[],
  keys: TableGroupKeys | undefined,
  givenHandles: boolean,
  reads: PageCheckReads,
): void {
  const { ids, groups } = reads;
  for (const data of pages) {
    checkShape(data, definition.layout);
    definition.layout.dictionaries.forEach((dictionary, w) => {
      checkWholeValues(data.wholes[w], dictionary, w);
    });
    if (data.length === 0) throw new KasaneError('invalidInput', 'Tables: an empty row group');
    for (let r = 0; r < data.length; r++) {
      const group = data.groups[r];
      if (group >= 0 && !groups.has(group)) {
        throw new KasaneError(
          'notFound',
          `Tables: a row names the group ${group}, which is unknown`,
        );
      }
      if (group >= 0 && groups.tableOf(group) !== tableId && !keys?.keeps(group)) {
        throw new KasaneError(
          'invalidInput',
          `Tables: a row names the group ${group}, which is not a group of the table "${tableId}"`,
        );
      }
      const handle = ids.handleOfEntry(data.ids, r, data.idHashes[r]);
      if (handle >= 0 && (ids.mainGroup(handle) >= 0 || ids.deltaTable(handle) >= 0)) {
        throw new KasaneError('alreadyExists', `Tables: "${ids.idOf(handle)}" is already a row`);
      }
    }
    if (givenHandles && !data.rows.some((handle) => handle < 0)) checkNoRows(data, ids);
    checkKeptNumbers(definition, data, reads.styles);
    checkPageDimensions(definition, data, reads.styles);
  }
  if (pages.length > 1) checkNoIdTwice(pages);
}

/**
 * Checks the form of a page the Worker of the user of the tables answered (`TablesWorker`) before
 * anything is changed for it: its columns, an entry of each for every row, and the column of the
 * values the tables keep, its values with it (built: they are not numbered yet) or as numbers of
 * their table (merged). The other contents are not checked: the Worker builds and merges with the
 * builder and the merge of the tables
 *
 * @param merged Whether the page is merged of pages of the tables (built of rows otherwise)
 * @throws `KasaneError` with the code `invalidInput` or `notFound`, or what reading it throws
 */
export function checkAnsweredPage(
  definition: TableDefinition,
  data: PageData,
  styles: StyleTable,
  merged: boolean,
): void {
  if (data.length === 0) throw new KasaneError('invalidInput', 'Tables: an empty row group');
  checkShape(data, definition.layout);
  if (definition.keptWhole < 0) return;
  const { dictionary } = data.wholes[definition.keptWhole] as PageDictionary;
  if (merged === Boolean(dictionary)) {
    throw new KasaneError(
      'invalidInput',
      `Tables: the Worker answered a page ${merged ? 'merged with' : 'built without'} the values of the column "${definition.keptName}"`,
    );
  }
  checkKeptNumbers(definition, data, styles);
}

/**
 * Checks the handles of the rows of a page: each is known, and none is a row already
 *
 * @throws `KasaneError` with the code `notFound` or `alreadyExists` when one is not so
 */
export function checkNoRows(data: PageData, ids: IdChecks): void {
  for (let r = 0; r < data.length; r++) {
    const handle = data.rows[r];
    if (!ids.has(handle))
      throw new KasaneError('notFound', `Tables: the handle ${handle} is unknown`);
    if (ids.mainGroup(handle) >= 0 || ids.deltaTable(handle) >= 0) {
      throw new KasaneError('alreadyExists', `Tables: "${ids.idOf(handle)}" is already a row`);
    }
  }
}

/**
 * Checks the numbers of the values of the column the tables keep of a page whose values are
 * numbered already (a page without its dictionary): each is one of their table, or 0 (a row that
 * holds no value)
 *
 * @throws `KasaneError` with the code `notFound` for a number that is not
 */
function checkKeptNumbers(definition: TableDefinition, data: PageData, styles: StyleTable): void {
  if (definition.keptWhole < 0) return;
  // Every page holds the column (`checkShape`)
  const column = data.wholes[definition.keptWhole] as PageDictionary;
  if (column.dictionary) return;
  for (let r = 0; r < data.length; r++) {
    // 0 is a row that holds no value
    if (column.indexes[r] !== 0 && !styles.has(column.indexes[r])) {
      throw new KasaneError(
        'notFound',
        `Tables: a row names the style ${column.indexes[r]}, which is unknown`,
      );
    }
  }
}

/**
 * Checks the numbers of the values of the column the tables keep of a page numbered: each is one
 * of their table, or 0 (a row that holds no value)
 *
 * @throws `KasaneError` with the code `notFound` for a number that is not
 */
export function checkStyleNumbers(numbers: Uint32Array, styles: StyleTable): void {
  for (let r = 0; r < numbers.length; r++) {
    if (numbers[r] !== 0 && !styles.has(numbers[r])) {
      throw new KasaneError(
        'notFound',
        `Tables: a row names the style ${numbers[r]}, which is unknown`,
      );
    }
  }
}

/**
 * Checks the values of groups written: each group is named once, the fields are fields of a group
 * with one value per group, a selection of fields given of one entry per group, the ids, keys and
 * parents written are strings without a lone surrogate, a parent a non-empty one (a group there
 * keeps those not written, and a new group is written each), and the `flag` columns written are booleans (`undefined` and `null`
 * lower the flag). A field of a group not selected is not checked
 *
 * @throws `KasaneError` with the code `invalidInput` for a value that is not so
 */
export function checkGroupPatch(
  definition: TableDefinition,
  patch: TableGroupPatch,
  groups: GroupReads,
): void {
  const { groups: handles, fields, deleted, selected } = patch;
  const n = handles.length;
  for (const [field, values] of fields) {
    if (!definition.groupFields.has(field)) {
      throw new KasaneError(
        'invalidInput',
        `Tables: ${JSON.stringify(field)} is not a field of a group`,
      );
    }
    if (values.length !== n) {
      throw new KasaneError(
        'invalidInput',
        `Tables: "${field}" has ${values.length} values for ${n} groups`,
      );
    }
  }
  if (deleted && deleted.length !== n) {
    throw new KasaneError('invalidInput', 'Tables: deleted has another length than the groups');
  }
  checkSelection(selected, (field) => fields.has(field), n, 'group');
  if (new Set(handles).size !== n) {
    throw new KasaneError('invalidInput', 'Tables: the values of groups name a group twice');
  }
  /** Whether the patch writes a field of its group `i` */
  const writes = (field: TableGroupField, i: number) =>
    fields.has(field) && writesTo(selected?.get(field), i);
  /** The ids the patch writes, each to one group */
  const ids = new Set<string>();
  for (let i = 0; i < n; i++) {
    if (handles[i] < 0) {
      throw new KasaneError(
        'invalidInput',
        `Tables: ${handles[i]} is not the reference of a group`,
      );
    }
    if (deleted?.[i]) continue;
    for (const field of ['id', 'key', 'parent'] as const) {
      if (!writes(field, i)) {
        if (groups.has(handles[i])) continue;
        throw new KasaneError(
          'invalidInput',
          `Tables: the new group ${handles[i]} needs its ${field}`,
        );
      }
      const v = fields.get(field)?.[i];
      if (typeof v !== 'string') {
        throw new KasaneError(
          'invalidInput',
          `Tables: the ${field} of the group ${handles[i]} is not a string`,
        );
      }
      // The parent of a group is the id of a table, as the parent of a row is one
      if (field === 'parent' && v === '') {
        throw new KasaneError(
          'invalidInput',
          `Tables: the parent of the group ${handles[i]} is not an id`,
        );
      }
      if (!isWellFormedString(v)) {
        throw new KasaneError(
          'invalidInput',
          `Tables: the ${field} of the group ${handles[i]} is a string with a lone surrogate`,
        );
      }
      if (field === 'id') {
        const known = groups.idOf(handles[i]);
        if (known !== undefined && known !== v) {
          throw new KasaneError(
            'invalidInput',
            `Tables: the group ${handles[i]} has the id ${JSON.stringify(known)}, which cannot be changed`,
          );
        }
        const holder = groups.handleOfId(v);
        if (ids.has(v) || (holder >= 0 && holder !== handles[i])) {
          throw new KasaneError(
            'alreadyExists',
            `Tables: the id ${JSON.stringify(v)} is the id of another group`,
          );
        }
        ids.add(v);
      }
    }
    for (const field of definition.groupFlags) {
      if (!writes(field, i)) continue;
      const v = fields.get(field)?.[i];
      if (v !== undefined && v !== null && typeof v !== 'boolean') {
        throw new KasaneError(
          'invalidInput',
          `Tables: the ${field} of the group ${handles[i]} is not a boolean`,
        );
      }
    }
  }
}

/** Checks that the arrays of a group have one entry per row */
function checkShape(data: PageData, layout: RowColumnLayout): void {
  const n = data.length;
  if (
    data.shapes.length !== layout.shapes.length ||
    data.wholes.length !== layout.wholes.length ||
    data.keyed.length !== layout.keyed.length
  ) {
    throw new KasaneError(
      'invalidInput',
      'Tables: a row group holds other columns than the ones declared',
    );
  }
  layout.dictionaries.forEach((dictionary, w) => {
    checkWholeForm(data.wholes[w], dictionary, n, `Tables: wholes[${w}]`);
  });
  const perRow: Array<[string, number]> = [
    ['handles', data.rows.length],
    ['ids', byteColumnLength(data.ids)],
    ['idHashes', data.idHashes.length],
    ...data.shapes.flatMap(
      (shape, k): Array<[string, number]> =>
        shape
          ? [
              [`shapes[${k}].types`, shape.types.length],
              // A column whose every row is in form 0 at its own row may keep no rows
              [
                `shapes[${k}].offsets`,
                shape.offsets.length === 0 && shape.types.every((form) => form === 0)
                  ? n
                  : shape.offsets.length,
              ],
            ]
          : [],
    ),
    ['keys', byteColumnLength(data.keys)],
    ['groups', data.groups.length],
    ['flags', data.flags.length],
    // A page of points may keep no boxes (`keptRowBounds`)
    [
      'rowBounds',
      data.rowBounds.length === 0 && holdsOnlyPoints(data) ? n : data.rowBounds.length / 4,
    ],
  ];
  for (const [name, length] of perRow) {
    if (length !== n) {
      throw new KasaneError('invalidInput', `Tables: ${name} has ${length} entries for ${n} rows`);
    }
  }
  for (const keyed of data.keyed) {
    for (const column of keyed?.columns ?? []) {
      if (column.length !== n)
        throw new KasaneError('invalidInput', 'Tables: an attribute column has another length');
    }
  }
}

/**
 * Checks the values of a `value` column of a page of the form checked (`checkWholeForm`), as its
 * declaration says it holds them: the number of each row is one of its values or 0 (no value), and
 * each value is the canonical bytes of a value, no two the same. The numbers of a column the
 * tables keep, numbered already, are checked against their table (`checkKeptNumbers`)
 *
 * @throws `KasaneError` with the code `invalidInput` when they are not so
 */
function checkWholeValues(whole: PageWhole | null, dictionary: ValueDictionary, w: number): void {
  if (!whole) return;
  const values =
    dictionary === 'page' ? (whole as PageValues).values : (whole as PageDictionary).dictionary;
  if (!values) return;
  const count = byteColumnLength(values);
  for (let r = 0; r < whole.indexes.length; r++) {
    if (whole.indexes[r] > count) {
      throw new KasaneError(
        'invalidInput',
        `Tables: a row of wholes[${w}] names the value ${whole.indexes[r]} of ${count}`,
      );
    }
  }
  checkByteValues(values, `Tables: the values of wholes[${w}]`);
}

/** The place of a row of one of the pages given, as one number: the page, then the row */
const PAGE_PLACE = 2 ** 32;

/**
 * Checks that no id is a row of two of the pages given (the rows of one page that share an id
 * are taken in as its first)
 *
 * @throws `KasaneError` with the code `alreadyExists` for an id that is
 */
function checkNoIdTwice(pages: readonly PageData[]): void {
  // The first row of each hash, and the others of a hash met again
  const first = new Map<number, number>();
  const more = new Map<number, number[]>();
  for (let p = 0; p < pages.length; p++) {
    const data = pages[p];
    for (let r = 0; r < data.length; r++) {
      const hash = data.idHashes[r];
      const place = p * PAGE_PLACE + r;
      const at = first.get(hash);
      if (at === undefined) {
        first.set(hash, place);
        continue;
      }
      const others = more.get(hash);
      for (const other of others ? [at, ...others] : [at]) {
        const q = Math.floor(other / PAGE_PLACE);
        if (q !== p && sameEntry(pages[q].ids, other % PAGE_PLACE, data.ids, r)) {
          throw new KasaneError(
            'alreadyExists',
            `Tables: "${utf8String(data.ids, r)}" is a row of two pages`,
          );
        }
      }
      if (others) others.push(place);
      else more.set(hash, [place]);
    }
  }
}

/** Whether two entries of columns of bytes hold the same bytes */
function sameEntry(a: ByteColumn, i: number, b: ByteColumn, j: number): boolean {
  const start = a.offsets[i];
  const length = a.offsets[i + 1] - start;
  const other = b.offsets[j];
  if (b.offsets[j + 1] - other !== length) return false;
  for (let k = 0; k < length; k++) if (a.bytes[start + k] !== b.bytes[other + k]) return false;
  return true;
}

/**
 * Checks the dimensions of the points of a page against those of its rows: every form of its
 * shapes has the same ones, they hold those of every row with a shape, and a row of fewer holds
 * no value at the others. The values of the column the tables keep are checked before
 *
 * @throws `KasaneError` with the code `invalidInput` when they are not so
 */
export function checkPageDimensions(
  definition: TableDefinition,
  data: PageData,
  styles: StyleTable,
): void {
  const held = pageDimensionBits(data);
  for (const shape of data.shapes) {
    for (const form of shape?.children ?? []) {
      if (bitsOfDimensions(form.dimensions) === held) continue;
      throw new KasaneError(
        'invalidInput',
        `Tables: a page has points of ${form.dimensions ?? 'xy'} and of ${dimensionsOfBits(held)}`,
      );
    }
  }
  const reads = definition.dimensions;
  if (!reads) {
    if (held === 0) return;
    throw new KasaneError(
      'invalidInput',
      `Tables: a page has points of ${dimensionsOfBits(held)}, and every row is xy (no rowDimensions)`,
    );
  }
  for (const shape of data.shapes) {
    if (!shape) continue;
    for (let r = 0; r < data.length; r++) {
      if (shape.types[r] < 0) continue;
      const bits = reads.ofRow(data, r, styles);
      if (bits === held) continue;
      const form = shape.children[shape.types[r]];
      let first = shapeRowOf(shape, r);
      let end = first + 1;
      for (const level of form.offsets ?? []) {
        first = level[first];
        end = level[end];
      }
      const from = dimensionsOfBits(held);
      const dims = dimensionsOfBits(bits);
      if (
        (bits & ~held) === 0 &&
        !holdsValuesOutside(form.coords, from, dims, first, end - first)
      ) {
        continue;
      }
      throw new KasaneError(
        'invalidInput',
        `Tables: a row of ${dims} of a page has points of ${from}`,
      );
    }
  }
}
