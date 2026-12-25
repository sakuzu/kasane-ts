// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Reading the values of a row of a row group, as the tables hold it
 *
 * Every read looks first at what was written of the row in place since its group was built
 * (`value-overrides.ts`), then at the columns. A row is read back as the builder takes it
 * (`rowInputOfGroup`) when it is built again on its own: a row of the delta made again, a row
 * moved, a row of a next version. A field of a row is read on its own (`rowFieldValue`), the way
 * to read it worked out once for many rows (`rowFieldReadOf`).
 */

import type { ShapeForm, StructValues, Value } from '@sakuzu/tabane';
import {
  type CoordinateDimensions,
  holdsNumber,
  readNumberValue,
  readValue,
  utf8String,
  VALUE_ABSENT,
  type ValueStringCache,
  valueEntryOf,
} from '@sakuzu/tabane/columns';
import { setOwnProperty } from '../own-property.js';
import { type FreshPageValues, pageValue } from '../row-blocks/page-values.js';
import type { RowColumnLayout } from '../row-blocks/row-columns.js';
import { dimensionsOfBits, type RowDimensionReads } from '../row-blocks/row-dimensions.js';
import type { RowInput } from '../row-blocks/row-group-builder.js';
import {
  type PageData,
  type PageDictionary,
  type PageValues,
  ROW_FLAG_DELETED,
} from '../row-blocks/row-group-types.js';
import type { RowRead, RowShape } from '../row-blocks/row-read-type.js';
import type { ShapeDepth } from '../row-blocks/row-shape.js';
import {
  type ShapeColumn,
  type ShapeFormReader,
  shapeColumnReaderOf,
  shapeRowOf,
} from '../row-blocks/shape-reader.js';
import { geometryAt, KEYED_COLUMN, type RowGroup, SHAPE_COLUMN } from './row-group.js';
import type { StyleTable } from './style-table.js';
import { decodeOverrideValue } from './value-overrides.js';

/** The keys of a page none of whose rows holds a key of the keyed column */
const NO_KEYS: StructValues = Object.freeze({
  keys: Object.freeze([]),
  columns: Object.freeze([]),
});

/**
 * The value of a `whole` column of a row, as it is read again and again: a value of a column each
 * page keeps is made once per value of the page (`pageValue`), shared and frozen
 *
 * @param at The place of the column in `PageData.wholes`
 * @param kept The values of the column the tables keep, or null for a column each page keeps
 * @internal
 */
export function sharedWholeValue(
  data: PageData,
  row: number,
  at: number,
  kept: StyleTable | null,
): unknown {
  const column = data.wholes[at];
  if (kept) return kept.get((column as PageDictionary).indexes[row]);
  return column ? pageValue(column as PageValues, row) : undefined;
}

/**
 * The value of a key of the `keyed` column of a row (undefined when the row does not hold the
 * key)
 */
export function rowValue(
  group: RowGroup,
  row: number,
  key: string,
  strings?: ValueStringCache,
): unknown {
  const written = group.values?.get(row, key);
  if (written) return decodeOverrideValue(written);
  const column = group.propertyIndex.get(key);
  if (column === undefined) return undefined;
  return readValue((group.data.keyed[KEYED_COLUMN] as StructValues).columns[column], row, strings);
}

/**
 * Whether a row holds a value under a key of the `keyed` column, as it is read now (what was
 * written in place first), without reading the value
 *
 * @internal
 */
export function rowHoldsKey(group: RowGroup, row: number, key: string): boolean {
  const written = group.values?.get(row, key);
  if (written) return written.tag !== VALUE_ABSENT;
  const column = group.propertyIndex.get(key);
  if (column === undefined) return false;
  const values = (group.data.keyed[KEYED_COLUMN] as StructValues).columns[column];
  const entry = valueEntryOf(values, row);
  return entry >= 0 && values.tags[entry] !== VALUE_ABSENT;
}

/**
 * The value of a key of the `keyed` column of a row when it is a number
 */
export function rowNumber(group: RowGroup, row: number, key: string): number | undefined {
  const written = group.values?.get(row, key);
  if (written) return holdsNumber(written.tag) ? written.number : undefined;
  const column = group.propertyIndex.get(key);
  if (column === undefined) return undefined;
  return readNumberValue((group.data.keyed[KEYED_COLUMN] as StructValues).columns[column], row);
}

/**
 * Every key of the `keyed` column of a row, with its value
 *
 * @internal
 */
export function rowProperties(
  group: RowGroup,
  row: number,
  strings?: ValueStringCache,
): Record<string, Value> {
  const keyed = group.data.keyed[KEYED_COLUMN];
  if (!keyed && !group.values) return {};
  const { keys, columns } = keyed ?? NO_KEYS;
  const out: Record<string, Value> = {};
  for (let i = 0; i < keys.length; i++) {
    // A column holds values only
    const value = readValue(columns[i], row, strings) as Value | undefined;
    if (value !== undefined) setOwnProperty(out, keys[i], value);
  }
  group.values?.forEach(row, (key, written) => {
    const value = decodeOverrideValue(written);
    if (value === undefined) delete out[key];
    else setOwnProperty(out, key, value);
  });
  return out;
}

/**
 * A row of a group as what the user of the tables gives reads it (`RowRead`): its values as they
 * are read now, what was written in place included
 *
 * @param readOf How a field is read (`TableDefinition.fieldReadOf`)
 * @param styles The values of the `whole` column the tables keep, numbered
 * @internal
 */
export function groupRowRead(
  group: RowGroup,
  row: number,
  readOf: (field: string) => RowFieldRead,
  styles: StyleTable,
): RowRead {
  return {
    row: group.data.rows[row],
    getValue: (field) => {
      const read = readOf(field);
      return read.kind === 'whole'
        ? sharedWholeValue(group.data, row, read.at, read.kept ? styles : null)
        : otherFieldValue(read, styles, group, row);
    },
    getShape: (): RowShape | null => {
      const geometry = geometryAt(group, row);
      if (!geometry) return null;
      const { reader, at } = geometry;
      return { form: formOfReader(reader), formRow: at, dimensions: reader.dimensions };
    },
  };
}

/** The form of shapes of each reader, as Tabane holds one, made once a reader */
const forms = new WeakMap<ShapeFormReader, ShapeForm>();

/** The form of shapes a reader reads, as Tabane holds one (its points not copied) */
function formOfReader(reader: ShapeFormReader): ShapeForm {
  let form = forms.get(reader);
  if (!form) {
    form = {
      name: reader.type,
      depth: reader.depth as ShapeDepth,
      rows: reader.length,
      offsets: reader.offsets,
      points: reader.coords,
    };
    forms.set(reader, form);
  }
  return form;
}

/**
 * The reader of the form of the shape of a row, what was written in place included, without
 * making an object (undefined for a row without a shape): its row there is `rowShapeAt`
 *
 * @internal
 */
export function rowShapeReader(group: RowGroup, row: number): ShapeFormReader | undefined {
  const written = group.geometries?.geometry(row);
  if (written) return written;
  const shape = group.data.shapes[SHAPE_COLUMN];
  if (!shape) return undefined;
  const form = shape.types[row];
  if (form < 0) return undefined;
  group.readers ??= shapeColumnReaderOf(shape);
  return group.readers.readers[form];
}

/**
 * The row of the shape of a row in the form `rowShapeReader` gives (for a row with a shape)
 *
 * @internal
 */
export function rowShapeAt(group: RowGroup, row: number): number {
  if (group.geometries?.geometry(row)) return 0;
  return shapeRowOf(group.data.shapes[SHAPE_COLUMN] as ShapeColumn, row);
}

/**
 * How a field of a row is read (`rowFieldReadOf`), worked out once for many rows
 *
 * @internal
 */
export type RowFieldRead =
  /** The `shape` column, as a shape of Tabane, and the dimensions of its rows (null: `xy`) */
  | { readonly kind: 'shape'; readonly dimensions: RowDimensionReads | null }
  /** A `whole` column, by its place in `PageData.wholes` (`kept`: the tables keep its values) */
  | { readonly kind: 'whole'; readonly at: number; readonly kept: boolean }
  /** The `keyed` column, as an object of its keys */
  | { readonly kind: 'keyed' }
  /** A key of the `keyed` column */
  | { readonly kind: 'key'; readonly key: string }
  /** A `flag` column, by its bit in `PageData.flags` */
  | { readonly kind: 'flag'; readonly bit: number }
  /** A field that is none of the columns (read as undefined) */
  | { readonly kind: 'none' };

/** The read of a field that is none of the columns */
const NO_FIELD: RowFieldRead = Object.freeze({ kind: 'none' });

/**
 * How a field of the rows is read: a column declared by its name, or a key of the `keyed` column
 * as `<column>:<key>` (the fixed fields of a row are read by the tables)
 *
 * @param columns The columns of the rows (`rowInputColumnsOf`)
 * @internal
 */
export function rowFieldReadOf(columns: RowInputColumns, field: string): RowFieldRead {
  if (field === columns.shape) return { kind: 'shape', dimensions: columns.dimensions };
  const keyed = columns.keyed;
  if (keyed !== null) {
    if (field === keyed) return { kind: 'keyed' };
    const start = `${keyed}:`;
    if (field.startsWith(start)) {
      return { kind: 'key', key: field.slice(start.length) };
    }
  }
  const whole = columns.wholes.findIndex((w) => w.name === field);
  if (whole >= 0) return { kind: 'whole', at: whole, kept: columns.wholes[whole].kept };
  const flag = columns.flags.find((f) => f.name === field);
  if (flag) return { kind: 'flag', bit: flag.bit };
  return NO_FIELD;
}

/**
 * The value of one field of a row, as it is read now (what was written in place included), the
 * other fields not read: the value `rowInputOfGroup` gives the field (undefined for none, a
 * shape a row does not have included; `null` is a value), a key of the `keyed` column as its
 * value. A value of a `whole` column a page keeps is made afresh for the read (`fresh`)
 *
 * @param read How the field is read (`rowFieldReadOf`)
 * @param kept The values of the `whole` column the tables keep, numbered
 * @param fresh The values of the `whole` columns each page keeps, made for the read
 * @internal
 */
export function rowFieldValue(
  read: RowFieldRead,
  kept: StyleTable,
  fresh: FreshPageValues,
  group: RowGroup,
  row: number,
): unknown {
  if (read.kind !== 'whole') return otherFieldValue(read, kept, group, row);
  // Every page holds the numbers of a column the tables keep; a page none of whose rows holds a
  // value of a column it keeps has no array of it
  const column = group.data.wholes[read.at];
  if (read.kept) return kept.get((column as PageDictionary).indexes[row]);
  return column ? fresh.valueOf(column as PageValues, row) : undefined;
}

/** The value of one field of a row that is not a `whole` column (see `rowFieldValue`) */
function otherFieldValue(
  read: Exclude<RowFieldRead, { readonly kind: 'whole' }>,
  kept: StyleTable,
  group: RowGroup,
  row: number,
): unknown {
  const data = group.data;
  switch (read.kind) {
    case 'shape': {
      const reader = rowShapeReader(group, row);
      if (!reader) return undefined;
      return {
        name: reader.type,
        depth: reader.depth as ShapeDepth,
        points: reader.fullCoordinatesOf(
          rowShapeAt(group, row),
          rowDimensionsIn(read.dimensions, data, row, kept),
        ),
      };
    }
    case 'keyed':
      return rowProperties(group, row);
    case 'key':
      return rowValue(group, row, read.key);
    case 'flag':
      return (data.flags[row] & read.bit) !== 0;
    case 'none':
      return undefined;
  }
}

/**
 * The columns of the rows as a row is read back as the builder takes it: the names of the columns
 * of each kind, and where a page holds them
 *
 * @internal
 */
export interface RowInputColumns {
  /** The name of the `shape` column (null for none) */
  readonly shape: string | null;
  /** The `whole` columns: their names, and whether the tables keep their values (`'tables'`) */
  readonly wholes: ReadonlyArray<{ readonly name: string; readonly kept: boolean }>;
  /** The name of the `keyed` column (null for none) */
  readonly keyed: string | null;
  /** The `flag` columns: their names and their bits in `PageData.flags` */
  readonly flags: ReadonlyArray<{ readonly name: string; readonly bit: number }>;
  /** The dimensions of the rows by their values (null: every row is `xy`) */
  readonly dimensions: RowDimensionReads | null;
}

/** The dimensions of a row of a page (`xy` when none are declared) */
function rowDimensionsIn(
  dimensions: RowDimensionReads | null,
  data: PageData,
  row: number,
  kept: StyleTable,
): CoordinateDimensions {
  return dimensions ? dimensionsOfBits(dimensions.ofRow(data, row, kept)) : 'xy';
}

/**
 * The columns of the rows as a row is read back, from the layout of the columns declared
 *
 * @param dimensions The dimensions of the rows declared (null: every row is `xy`)
 * @internal
 */
export function rowInputColumnsOf(
  layout: RowColumnLayout,
  dimensions: RowDimensionReads | null = null,
): RowInputColumns {
  return {
    shape: layout.shapes[0] ?? null,
    wholes: layout.wholes.map((name, w) => ({
      name,
      kept: layout.dictionaries[w] === 'tables',
    })),
    keyed: layout.keyed[0] ?? null,
    flags: layout.flags.map((name, f) => ({ name, bit: ROW_FLAG_DELETED << (f + 1) })),
    dimensions,
  };
}

/**
 * A row as the builder of the row groups takes it: its values as they are read now (what was
 * written in place included), to build it again on its own. The values the tables keep are shared;
 * those a page keeps are made of their bytes for the rows built again together (`reads`), and
 * nothing is kept on the page
 *
 * @param columns The columns of the rows (`rowInputColumnsOf`)
 * @param kept The values of the `whole` column the tables keep, numbered
 * @param reads The values made for the rows built again together (`rebuildReads`)
 * @internal
 */
export function rowInputOfGroup(
  columns: RowInputColumns,
  kept: StyleTable,
  group: RowGroup,
  row: number,
  reads: FreshPageValues,
): RowInput {
  const data = group.data;
  const flags = data.flags[row];
  const values: Record<string, unknown> = {};
  if (columns.shape !== null) {
    const geometry = geometryAt(group, row);
    values[columns.shape] = geometry
      ? {
          name: geometry.reader.type,
          depth: geometry.reader.depth as ShapeDepth,
          points: geometry.reader.fullCoordinatesOf(
            geometry.at,
            rowDimensionsIn(columns.dimensions, data, row, kept),
          ),
        }
      : null;
  }
  for (let w = 0; w < columns.wholes.length; w++) {
    const whole = columns.wholes[w];
    const column = data.wholes[w];
    if (whole.kept) values[whole.name] = kept.get((column as PageDictionary).indexes[row]);
    // A row of a page without the column holds no value
    else if (column) values[whole.name] = reads.valueOf(column as PageValues, row);
  }
  if (columns.keyed !== null) values[columns.keyed] = rowProperties(group, row);
  for (const flag of columns.flags) values[flag.name] = (flags & flag.bit) !== 0;
  return {
    id: utf8String(data.ids, row),
    key: utf8String(data.keys, row),
    group: data.groups[row],
    values,
    deleted: (flags & ROW_FLAG_DELETED) !== 0,
  };
}
