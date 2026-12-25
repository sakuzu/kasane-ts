// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The values of rows (`RowValues`), the columns the user of the tables names (`TableColumns`),
 * and the check of the names of the fields of values against those columns
 *
 * A field of the values of rows is a fixed field of every row (its place) or a column the user
 * declared: a `shape`, `flag` or `value` column by its name, a key of a `struct` column as
 * `<column>:<key>`. `createRowValues` checks the shape of values only; the writer checks their
 * names against the columns declared (`RowFields`).
 */

import type { CoordinateDimensions, ShapeForm } from '@sakuzu/tabane';
import { isCoordinateDimensions, strideOf } from '@sakuzu/tabane/columns';
import { KasaneError } from '../kasane-error.js';

/**
 * A field of the values of rows: a fixed field of every row (`parent`, `key`), or a column
 * declared (a key of a `struct` column as `<column>:<key>`)
 */
export type RowField = string;

/**
 * The values of a field, one per row of {@link RowValues}. A value given is written to its row
 * (to a row the field selects, when it is selected: `RowValues.selected`); `undefined` is no value
 * and takes the value off the row, whatever the column (`null` too, in a `shape` or a `flag`
 * column; `null` is a value of a `value` column and of a key of a `struct` column). The fixed
 * fields cannot be taken off: a `parent` written is a non-empty string and a `key` a string
 * (`undefined` and `null` are refused); a row keeps them when they are not given or not selected
 */
export type RowFieldValues = readonly unknown[];

/**
 * The values of a `shape` column for rows, held as columns: the shapes of each form (a name and a
 * depth) with their points and offsets, as a `shape` column of Tabane holds them, and the form
 * and the row there of each row
 *
 * The points of row `i` are those of form `formIndex[i]` at its row `formRow[i]`, from the
 * offsets of the form followed level by level (as `ShapeForm` reads them). Read from the
 * rows, the forms come in the order of their first row, and the rows of a form in the order of
 * the rows.
 */
export interface ShapeValues {
  /**
   * The dimensions of the points: read from the rows, those of the rows read together (a point
   * of fewer dimensions has NaN at the others)
   */
  readonly dimensions: CoordinateDimensions;
  /** The forms: their points are interleaved by the dimensions above */
  readonly forms: readonly ShapeForm[];
  /**
   * The form of each row, as an index into `forms` (-1 for a row without a shape: read, a row
   * that has none or is not there; written, the shape is taken off the row)
   */
  readonly formIndex: Int16Array;
  /** The row of each row within its form (not read for a row of -1) */
  readonly formRow: Int32Array;
  /**
   * The bytes of the typed arrays held: those of `formIndex`, `formRow`, and the points and
   * offsets of every form
   */
  readonly byteLength: number;
}

/**
 * Values of rows: the rows by their references, and the values of fields, one per row. Read from
 * the rows, they are the values the rows have (none, `undefined`, for a value a row does not hold);
 * written to them, they put the values there, a field to every row given, or to the rows it
 * selects (`selected`). What is read of a row that is there can be written back as it is: a row
 * written what another row reads holds what that row holds, the values it has none of included. A
 * `struct` column read as a whole (by its name) is not written back: it is written by its keys.
 */
export interface RowValues {
  /** The rows (`RowRef`) */
  readonly rows: Int32Array;
  /** The values of each field, one per row */
  readonly fields: ReadonlyMap<RowField, RowFieldValues>;
  /**
   * The values of a `shape` column held as columns, by the name of the column (a field given here
   * is not given in `fields`); absent when none is
   */
  readonly shapes?: ReadonlyMap<RowField, ShapeValues>;
  /**
   * Non-zero for a row deleted, zero for a row not deleted; absent when the deletion is not read
   * or written. Written to a deleted row: zero brings it back at its place, as it was, with the
   * fields given written over; non-zero keeps it deleted, with the fields given written to it.
   * A deleted row written without `deleted` is made again as a new row, of the fields given
   * alone (its reference kept; it needs its `parent` and its `key`), and no token keeps it any more
   */
  readonly deleted?: Uint8Array;
  /**
   * The rows each field is written to, by the name of a field given (in `fields` or in `shapes`):
   * non-zero for a row the field is written to. A field of a row not selected is not written,
   * read or checked, so its value may be anything; a field without a selection is written to every
   * row. The deletion is not selected (`deleted` is given to every row or to none). Absent from
   * values read, and when every field is written to every row
   */
  readonly selected?: ReadonlyMap<RowField, Uint8Array>;
}

/**
 * How the values of rows are read (`Tables.readValues`)
 */
export interface ReadValuesOptions {
  /**
   * How a `shape` column is read: as a shape per row in `RowValues.fields` (`'values'`, the
   * default), or as columns in `RowValues.shapes` (`'columns'`)
   */
  readonly shapes?: 'values' | 'columns';
  /**
   * Whose the objects read from the `value` columns each page keeps (`'page'`) are: one of its own
   * for each row, to change (`'own'`, the default), or one object for the rows of a page that hold
   * the same value (`'shared'`), frozen with everything in it, made once for the read, whatever
   * the number of rows
   */
  readonly objects?: 'own' | 'shared';
}

/**
 * Where the values of a `value` column are kept: in one dictionary for all the tables
 * (`'tables'`), or in one per page (`'page'`)
 */
export type ValueDictionary = 'tables' | 'page';

/**
 * A column of the rows, as the user of the tables declares it: one of the four types of the
 * columns of Tabane (`shape`, `flag`, `value`, `struct`), and for a `value` column, where its
 * values are kept (`'page'` when only the type is given)
 */
export type ColumnDeclaration =
  | 'shape'
  | 'flag'
  | 'value'
  | 'struct'
  | {
      /** The type of the column */
      readonly type: 'value';
      /** Where its values are kept */
      readonly dictionary: ValueDictionary;
    };

/**
 * The columns of the rows of all the tables, by their names: declared once, so a row that moves
 * to another table keeps its columns
 */
export type TableColumns = Readonly<Record<string, ColumnDeclaration>>;

/**
 * The fixed fields of a row: its place, the id of its parent (a table or a group) and the key of
 * its order there (not columns, so not declared)
 *
 * @internal
 */
export const PLACE_FIELDS: readonly RowField[] = Object.freeze(['parent', 'key']);

/**
 * The field that reads the deletion of the rows (`Tables.readValues`): it is read into
 * `RowValues.deleted`, not into the fields
 *
 * @internal
 */
export const DELETED_FIELD: RowField = 'deleted';

/**
 * The type of a column declared
 *
 * @internal
 */
export function columnTypeOf(declared: ColumnDeclaration): 'shape' | 'flag' | 'value' | 'struct' {
  return typeof declared === 'string' ? declared : declared.type;
}

/** The types a column is declared with */
const COLUMN_TYPES: ReadonlySet<string> = new Set(['shape', 'flag', 'value', 'struct']);

/**
 * Checks the columns declared: each is declared with one of the types (`shape`, `flag`, `value`,
 * `struct`, or `{ type: 'value', dictionary: 'tables' | 'page' }`), and a name is not empty, holds
 * no `:` (what names a key of a `struct` column), and is not one of the fixed fields given
 *
 * @param columns - The columns declared
 * @param fixed - The fixed fields the names may not take (those of a row, or those of a group)
 * @throws `KasaneError` with the code `invalidInput` for a column of another type, or a name that
 *   is not one of a column
 * @internal
 */
export function checkColumns(columns: TableColumns, fixed: readonly string[]): void {
  for (const [name, declared] of Object.entries(columns)) {
    if (name === '' || name.includes(':') || fixed.includes(name)) {
      throw new KasaneError(
        'invalidInput',
        `${JSON.stringify(name)} cannot name a column: it is empty, holds a ":" or names a fixed field`,
      );
    }
    const known =
      typeof declared === 'string'
        ? COLUMN_TYPES.has(declared)
        : typeof declared === 'object' &&
          declared !== null &&
          declared.type === 'value' &&
          (declared.dictionary === 'tables' || declared.dictionary === 'page');
    if (!known) {
      throw new KasaneError(
        'invalidInput',
        `The column ${JSON.stringify(name)} is not declared with a type of a column: ${JSON.stringify(declared)}`,
      );
    }
  }
}

/**
 * The fixed fields of a row a column may not be named by: its place, and its deletion
 *
 * @internal
 */
export const ROW_FIXED_FIELDS: readonly string[] = Object.freeze([...PLACE_FIELDS, DELETED_FIELD]);

/**
 * The fixed fields of a group a group column may not be named by
 *
 * @internal
 */
export const GROUP_FIXED_FIELDS: readonly string[] = Object.freeze([
  'id',
  'parent',
  'key',
  'deleted',
]);

/**
 * The columns declared, read once: the names of the fields of the values of rows they allow
 *
 * @internal
 */
export class RowFields {
  /** The fields of a name: the fixed fields, and the columns other than `struct` ones */
  readonly #named: ReadonlySet<string>;
  /** The `struct` columns, each as the start of its fields (`<column>:`) */
  readonly #keyed: readonly string[];
  /** The `shape` columns */
  readonly #shapes: ReadonlySet<string>;

  constructor(columns: TableColumns) {
    const named = new Set<string>(PLACE_FIELDS);
    const keyed: string[] = [];
    const shapes = new Set<string>();
    for (const [name, declared] of Object.entries(columns)) {
      const type = columnTypeOf(declared);
      if (type === 'struct') keyed.push(`${name}:`);
      else named.add(name);
      if (type === 'shape') shapes.add(name);
    }
    this.#named = named;
    this.#keyed = keyed;
    this.#shapes = shapes;
  }

  /** Whether a field is one of the rows */
  has(field: RowField): boolean {
    if (this.#named.has(field)) return true;
    for (const start of this.#keyed) {
      if (field.startsWith(start)) return true;
    }
    return false;
  }

  /**
   * Checks the names of the fields to read: the fields of the rows, their deletion (`deleted`),
   * and a `struct` column as a whole
   *
   * @throws `KasaneError` with the code `invalidInput` for a name that is none of them
   */
  checkRead(fields: readonly RowField[]): void {
    for (const field of fields) {
      if (field === DELETED_FIELD || this.has(field) || this.#keyed.includes(`${field}:`)) continue;
      throw new KasaneError('invalidInput', `${JSON.stringify(field)} is not a field of a row`);
    }
  }

  /**
   * Checks the names of the fields of values against the columns
   *
   * @throws `KasaneError` with the code `invalidInput` for a field that is not one of the rows,
   *   or a field held as columns (`RowValues.shapes`) that is not a `shape` column
   */
  check(values: RowValues): void {
    for (const field of values.fields.keys()) {
      if (!this.has(field)) {
        throw new KasaneError(
          'invalidInput',
          this.#keyed.includes(`${field}:`)
            ? `${JSON.stringify(field)} is a struct column: write its keys, each as "${field}:<key>"`
            : `${JSON.stringify(field)} is not a field of a row`,
        );
      }
    }
    for (const field of values.shapes?.keys() ?? []) {
      if (!this.#shapes.has(field)) {
        throw new KasaneError(
          'invalidInput',
          `${JSON.stringify(field)} is not a shape column, so its values are not held as columns`,
        );
      }
    }
  }
}

/**
 * The values checked: rows by their references, values of fields, one per row
 *
 * @throws `KasaneError` with the code `invalidInput` when they have another shape
 * @internal
 */
export function checkRowValues(values: unknown): RowValues {
  if (typeof values !== 'object' || values === null || Array.isArray(values)) {
    throw new KasaneError('invalidInput', 'The values must be an object');
  }
  const { rows, fields, shapes, deleted, selected } = values as Partial<RowValues>;
  if (!(rows instanceof Int32Array)) {
    throw new KasaneError('invalidInput', 'The rows must be an Int32Array');
  }
  if (!(fields instanceof Map)) throw new KasaneError('invalidInput', 'The fields must be a Map');
  const n = rows.length;
  for (const [field, list] of fields) {
    if (typeof field !== 'string' || field === '') {
      throw new KasaneError('invalidInput', `${JSON.stringify(field)} is not a name of a field`);
    }
    if (!Array.isArray(list) || list.length !== n) {
      throw new KasaneError(
        'invalidInput',
        `The values of ${field} must be an array of one value per row`,
      );
    }
  }
  if (shapes !== undefined) {
    if (!(shapes instanceof Map)) throw new KasaneError('invalidInput', 'The shapes must be a Map');
    for (const [field, columns] of shapes) {
      if (typeof field !== 'string' || field === '') {
        throw new KasaneError('invalidInput', `${JSON.stringify(field)} is not a name of a field`);
      }
      checkShapeValues(columns, n, field);
    }
  }
  checkNoFieldTwice(values as RowValues);
  if (deleted !== undefined && (!(deleted instanceof Uint8Array) || deleted.length !== n)) {
    throw new KasaneError(
      'invalidInput',
      'The deletions must be a Uint8Array of one value per row',
    );
  }
  checkSelection(selected, (field) => fields.has(field) || !!shapes?.has(field), n, 'row');
  return values as RowValues;
}

/**
 * Checks the selection of values written (`RowValues.selected`, `TableGroupPatch.selected`): a
 * Map, by fields given, of a `Uint8Array` of one entry per row (or group). The deletion is not
 * selected
 *
 * @param given - Whether a field is given by the values
 * @param n - The number of rows (or groups) of the values
 * @param what - What the values are of (`'row'` or `'group'`), for the message of an error
 * @throws `KasaneError` with the code `invalidInput` when it is not so
 * @internal
 */
export function checkSelection(
  selected: unknown,
  given: (field: string) => boolean,
  n: number,
  what: string,
): void {
  if (selected === undefined) return;
  if (!(selected instanceof Map)) {
    throw new KasaneError('invalidInput', 'The selection must be a Map');
  }
  for (const [field, rows] of selected as Map<unknown, unknown>) {
    if (typeof field !== 'string' || !given(field)) {
      throw new KasaneError(
        'invalidInput',
        `The selection names ${JSON.stringify(field)}, which the values do not give${field === DELETED_FIELD ? ' (the deletion is not selected)' : ''}`,
      );
    }
    if (!(rows instanceof Uint8Array) || rows.length !== n) {
      throw new KasaneError(
        'invalidInput',
        `The selection of ${field} must be a Uint8Array of one entry per ${what}`,
      );
    }
  }
}

/**
 * Whether values write a field to their row `i`: the field is given, and selected for the row
 * when it is selected
 *
 * @param selection - The selection of the field (undefined when the field is not selected)
 * @internal
 */
export function writesTo(selection: Uint8Array | undefined, i: number): boolean {
  return selection === undefined || selection[i] !== 0;
}

/**
 * The rows values write something to: a field given without a selection, or the deletion, is
 * written to every row (undefined); otherwise a row is written only the fields that select it, and
 * a row no field selects is not written (0)
 *
 * @internal
 */
export function writtenRows(values: RowValues): Uint8Array | undefined {
  const { fields, shapes, selected, deleted } = values;
  if (deleted !== undefined) return undefined;
  for (const field of fields.keys()) if (!selected?.has(field)) return undefined;
  for (const field of shapes?.keys() ?? []) if (!selected?.has(field)) return undefined;
  const written = new Uint8Array(values.rows.length);
  for (const selection of selected?.values() ?? []) {
    for (let i = 0; i < selection.length; i++) if (selection[i] !== 0) written[i] = 1;
  }
  return written;
}

/**
 * Checks that no field is given both as a value per row (`fields`) and as columns (`shapes`)
 *
 * @throws `KasaneError` with the code `invalidInput` for a field given both ways
 * @internal
 */
export function checkNoFieldTwice(values: RowValues): void {
  for (const field of values.shapes?.keys() ?? []) {
    if (values.fields.has(field)) {
      throw new KasaneError(
        'invalidInput',
        `${JSON.stringify(field)} is given both as a value per row and as columns`,
      );
    }
  }
}

/** The error of values of a shape column held as columns */
function shapeValuesError(field: string, what: string): KasaneError {
  return new KasaneError('invalidInput', `The shapes of ${field}: ${what}`);
}

/**
 * Checks values of a `shape` column held as columns: the dimensions, the forms (a name, a depth
 * of 0 to 3, the number of their rows, an offset array per level, from 0, never decreasing, of an
 * entry per entry of the level above and one more, and the points their last level counts), and
 * a form and a row there for each row, within them
 *
 * @param rows - The number of rows the values are for (unchecked when omitted)
 * @param field - The field of the values (for the message of an error)
 * @throws `KasaneError` with the code `invalidInput` when they are not so
 * @internal
 */
export function checkShapeValues(values: unknown, rows?: number, field = 'the shapes'): void {
  if (typeof values !== 'object' || values === null) {
    throw shapeValuesError(field, 'they must be an object');
  }
  const { dimensions, forms, formIndex, formRow } = values as Partial<ShapeValues>;
  if (!isCoordinateDimensions(dimensions)) {
    throw shapeValuesError(field, `${JSON.stringify(dimensions)} are not dimensions`);
  }
  if (!Array.isArray(forms)) throw shapeValuesError(field, 'the forms must be an array');
  if (!(formIndex instanceof Int16Array) || !(formRow instanceof Int32Array)) {
    throw shapeValuesError(field, 'formIndex must be an Int16Array, formRow an Int32Array');
  }
  if (formRow.length !== formIndex.length || (rows !== undefined && formIndex.length !== rows)) {
    throw shapeValuesError(field, 'formIndex and formRow must hold one entry per row');
  }
  const stride = strideOf(dimensions);
  const formRows: number[] = [];
  forms.forEach((form: unknown, f) => {
    formRows.push(checkShapeForm(form, stride, `${field}, form ${f}`));
  });
  for (let i = 0; i < formIndex.length; i++) {
    const f = formIndex[i];
    if (f === -1) continue;
    if (f < -1 || f >= forms.length) {
      throw shapeValuesError(field, `the row ${i} names the form ${f} of ${forms.length}`);
    }
    const at = formRow[i];
    if (at < 0 || at >= formRows[f]) {
      throw shapeValuesError(field, `the row ${i} names the row ${at} of a form of ${formRows[f]}`);
    }
  }
}

/**
 * Checks a form of values of a `shape` column held as columns
 *
 * @returns The number of its rows
 */
function checkShapeForm(form: unknown, stride: number, field: string): number {
  if (typeof form !== 'object' || form === null) {
    throw shapeValuesError(field, 'it must be an object');
  }
  const { name, depth, rows, offsets, points } = form as Partial<ShapeForm>;
  if (typeof name !== 'string') throw shapeValuesError(field, 'its name must be a string');
  if (depth !== 0 && depth !== 1 && depth !== 2 && depth !== 3) {
    throw shapeValuesError(field, `${JSON.stringify(depth)} is not a depth of a shape`);
  }
  if (typeof rows !== 'number' || !Number.isInteger(rows) || rows < 0) {
    throw shapeValuesError(field, 'its rows must be a number of rows');
  }
  if (!Array.isArray(offsets) || offsets.length !== depth) {
    throw shapeValuesError(field, `it must have ${depth} offset arrays`);
  }
  if (!(points instanceof Float64Array)) {
    throw shapeValuesError(field, 'its points must be a Float64Array');
  }
  let entries = rows;
  for (let level = 0; level < depth; level++) {
    const o: unknown = offsets[level];
    if (!(o instanceof Int32Array) || o.length !== entries + 1 || o[0] !== 0) {
      throw shapeValuesError(
        field,
        `its offsets of level ${level} must be an Int32Array of ${entries + 1} entries from 0`,
      );
    }
    for (let k = 1; k < o.length; k++) {
      if (o[k] < o[k - 1]) {
        throw shapeValuesError(field, `its offsets of level ${level} decrease at ${k}`);
      }
    }
    entries = o[entries];
  }
  if (points.length !== entries * stride) {
    throw shapeValuesError(
      field,
      `it has ${points.length} values of points for ${entries} points of ${stride} values`,
    );
  }
  return rows;
}

/**
 * The bytes of the typed arrays values of a `shape` column held as columns hold
 *
 * @internal
 */
export function shapeValuesBytes(values: {
  readonly forms: readonly ShapeForm[];
  readonly formIndex: Int16Array;
  readonly formRow: Int32Array;
}): number {
  let bytes = values.formIndex.byteLength + values.formRow.byteLength;
  for (const form of values.forms) {
    bytes += form.points.byteLength;
    for (const o of form.offsets) bytes += o.byteLength;
  }
  return bytes;
}

/**
 * Makes values of a `shape` column held as columns, checking them, with the bytes they hold
 * (`byteLength`). The arrays are kept as they are given, not copied
 *
 * @param values - The dimensions of the points, the forms, and the form and the row there of each
 *   row (-1 for a row whose shape is not written)
 * @returns The values
 * @throws `KasaneError` with the code `invalidInput` when they are not so: dimensions that are
 *   not dimensions, a form of offsets that do not start at 0, decrease or have another length
 *   than the entries of the level above, points of another length than its last level counts,
 *   `formIndex` and `formRow` of other lengths, or a row that names a form or a row there that
 *   is not one
 */
export function createShapeValues(values: {
  readonly dimensions: CoordinateDimensions;
  readonly forms: readonly ShapeForm[];
  readonly formIndex: Int16Array;
  readonly formRow: Int32Array;
}): ShapeValues {
  checkShapeValues(values);
  return {
    dimensions: values.dimensions,
    forms: values.forms,
    formIndex: values.formIndex,
    formRow: values.formRow,
    byteLength: shapeValuesBytes(values),
  };
}

/**
 * Makes values of rows, checking their shape only (the writer checks the names of their fields
 * against the columns declared)
 *
 * @param values - The rows by their references, the values of each field, one per row, the
 *   values of `shape` columns held as columns (`createShapeValues`), the deletion of each row
 *   (non-zero for a row deleted), and the rows each field selected is written to (`selected`)
 * @returns The values
 * @throws `KasaneError` with the code `invalidInput` when they have another shape: a field that
 *   is not a name, or not one value per row, values held as columns that are not so
 *   (`createShapeValues`) or not for every row, a field given both as a value per row and as
 *   columns, or a selection that is not a `Uint8Array` of one entry per row of a field given
 */
export function createRowValues(values: {
  readonly rows: Int32Array;
  readonly fields: ReadonlyMap<RowField, RowFieldValues>;
  readonly shapes?: ReadonlyMap<RowField, ShapeValues>;
  readonly deleted?: Uint8Array;
  readonly selected?: ReadonlyMap<RowField, Uint8Array>;
}): RowValues {
  const checked = checkRowValues(values);
  return {
    rows: checked.rows,
    fields: checked.fields,
    ...(checked.shapes && { shapes: checked.shapes }),
    ...(checked.deleted && { deleted: checked.deleted }),
    ...(checked.selected && checked.selected.size > 0 && { selected: checked.selected }),
  };
}
