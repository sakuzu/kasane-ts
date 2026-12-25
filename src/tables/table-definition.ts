// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What the tables are made of, worked out once from what their user declares (`TableDefinition`):
 * the columns of the rows and their places in a page, the bits of the `flag` columns, the fields
 * that place a row again, the fields of the groups, and what a row is built with (the system of
 * its coordinates, the dimensions and the boxes the user gives). Nothing here changes once
 * the tables are made; the rest of the tables reads it, and reads the rows with it
 */

import type { CoordinateDimensions, Shape } from '@sakuzu/tabane';
import { byteColumnLength } from '@sakuzu/tabane/columns';
import { type CoordinateSystem, planarCoordinates } from '../coordinate-system.js';
import { KasaneError } from '../kasane-error.js';
import { type FreshPageValues, pageNumberOf } from '../row-blocks/page-values.js';
import type { RowBBoxes } from '../row-blocks/row-boxes.js';
import { type RowColumnLayout, rowColumnLayoutOf } from '../row-blocks/row-columns.js';
import {
  bitsOfDimensions,
  dimensionsOfBits,
  pageDimensionBits,
  RowDimensionReads,
  type RowDimensions,
} from '../row-blocks/row-dimensions.js';
import type { RowInput } from '../row-blocks/row-group-builder.js';
import {
  type PageData,
  type PageDictionary,
  type PageValues,
  ROW_FLAG_DELETED,
} from '../row-blocks/row-group-types.js';
import { rowGeometryOfColumn, shapeOfRowGeometry } from '../row-blocks/row-shape.js';
import type { RowGroup } from './row-group.js';
import {
  type RowFieldRead,
  type RowInputColumns,
  rowFieldReadOf,
  rowInputColumnsOf,
  rowInputOfGroup,
  rowShapeReader,
  sharedWholeValue,
} from './row-group-read.js';
import {
  checkColumns,
  GROUP_FIXED_FIELDS,
  ROW_FIXED_FIELDS,
  type RowField,
  RowFields,
  type RowValues,
  type ShapeValues,
  type TableColumns,
  writesTo,
} from './row-values.js';
import type { RowWriteContext } from './row-write.js';
import type { StyleTable } from './style-table.js';
import { ValueChecks } from './value-checks.js';

/** What the user of the tables declares of the rows, as `TablesOptions` gives it */
export interface TableDeclaration {
  readonly columns: TableColumns;
  readonly rowDimensions?: RowDimensions;
  readonly groupColumns?: TableColumns;
  readonly orderFields?: readonly RowField[];
  readonly rowBBoxes?: RowBBoxes;
  readonly coordinateSystem?: CoordinateSystem;
}

/**
 * A column of a patch a write in place reads: where it is written (a bit, a place, or a key), its
 * values, and the rows it is written to (undefined: every row; `RowValues.selected`)
 */
export type PatchColumn<T> = readonly [T, readonly unknown[], Uint8Array | undefined];

/** The columns of a patch a write in place reads, taken from it once */
export interface PatchColumns {
  readonly geometry: readonly unknown[] | undefined;
  /** The values of the `shape` column given as columns (undefined for none) */
  readonly shapes: ShapeValues | undefined;
  /** The rows the `shape` column is written to (undefined: every row) */
  readonly shapeSelection: Uint8Array | undefined;
  /** The rows the column the tables keep is written to (undefined: every row) */
  readonly keptSelection: Uint8Array | undefined;
  /** The `flag` columns written: their bits, values and selections */
  readonly flags: ReadonlyArray<PatchColumn<number>>;
  /** The `whole` columns whose values a page keeps written: their places, values and selections */
  readonly wholes: ReadonlyArray<PatchColumn<number>>;
  /** The attributes written: their keys, values and selections */
  readonly properties: ReadonlyArray<PatchColumn<string>>;
  /**
   * The canonical bytes of the values written, each value encoded once for the write: what a
   * value of a `whole` column a page keeps is found by in the page (`pageNumberOf`)
   */
  readonly bytes: ValueChecks;
}

/**
 * What the tables are made of: made once, when the tables are made, of what their user declares
 *
 * @throws `KasaneError` with the code `invalidInput` for columns the tables cannot hold
 */
export class TableDefinition {
  /** The fields of the values of rows the columns declared allow (`columns`) */
  readonly fields: RowFields;
  /** The columns of the rows (`columns`), and their places in a page */
  readonly columns: TableColumns;
  readonly layout: RowColumnLayout;
  /**
   * The `whole` columns whose values each page keeps, by their names: their places in
   * `PageData.wholes`. A value a page does not hold puts the row in the delta
   */
  readonly blockWholes: ReadonlyMap<string, number>;
  /** The bits of the `flag` columns in `PageData.flags`, by their names */
  readonly flagBits: ReadonlyMap<string, number>;
  /**
   * The place in `PageData.wholes` of the `whole` column whose values the tables keep
   * (`'tables'`, numbered in `styles`; -1 for none)
   */
  readonly keptWhole: number;
  /** The start of the fields of the keys of the `keyed` column (`<column>:`; null for none) */
  readonly keyedStart: string | null;
  /** The name of the `whole` column whose values the tables keep (null for none) */
  readonly keptName: string | null;
  /** The dimensions of the rows as declared (`rowDimensions`; undefined: every row is `xy`) */
  readonly rowDimensions: RowDimensions | undefined;
  /** The dimensions of the rows by their values (null: every row is `xy`) */
  readonly dimensions: RowDimensionReads | null;
  /** The columns of the rows as a row is read back as the builder takes it */
  readonly inputColumns: RowInputColumns;
  /**
   * The place in `PageData.wholes` of the column that tells which rows give their box
   * (`RowBBoxes.column`; -1 when no box is given)
   */
  private readonly boxColumnAt: number;
  /** How each field read of a row is read (`fieldReadOf`) */
  private readonly fieldReads = new Map<string, RowFieldRead>();
  /**
   * The fields a new row cannot be without (its parent and its key): a deleted row written without
   * its deletion is a new row too, made again of what it is written
   */
  readonly createFields: readonly RowField[];
  /** The fields a box of a row is made of, apart from what a box given for it reads */
  readonly boxFields: readonly RowField[];
  /**
   * The fields of the rows of a row group taken in, told as written (with the keys of the `keyed`
   * column)
   */
  readonly addedFields: readonly RowField[];
  /** The fields of the values of groups: the fixed ones, and the group columns (`groupColumns`) */
  readonly groupFields: ReadonlySet<string>;
  /** The `flag` columns of the groups, in the order of their bits */
  readonly groupFlags: readonly string[];
  /** The system of the coordinates of the rows (`coordinateSystem`) */
  readonly coordinates: CoordinateSystem;
  /** The boxes of the rows whose box comes from more than their points (`rowBBoxes`; null for none) */
  readonly givenBoxes: RowBBoxes | null;
  /** The fields whose new value places a row again (`orderFields`) */
  readonly relocating: ReadonlySet<string>;
  /** What a write in place reads of the tables besides the row */
  readonly writeContext: RowWriteContext;

  /**
   * @param declared What the user of the tables declares (its fields that place a row again are
   *   checked by `checkOrderFields`)
   */
  constructor(declared: TableDeclaration) {
    checkColumns(declared.columns, ROW_FIXED_FIELDS);
    checkColumns(declared.groupColumns ?? {}, GROUP_FIXED_FIELDS);
    // A plain copy, frozen: sent to a Worker with each merge (`PageMerge.columns`)
    const columns = plainColumns(declared.columns);
    this.fields = new RowFields(columns);
    this.columns = columns;
    const layout = rowColumnLayoutOf(columns);
    this.layout = layout;
    if (layout.shapes.length > 1 || layout.keyed.length > 1) {
      throw new KasaneError(
        'invalidInput',
        'Tables: the rows hold one shape column and one struct column at most',
      );
    }
    const blockWholes = new Map<string, number>();
    layout.wholes.forEach((name, w) => {
      if (layout.dictionaries[w] === 'page') blockWholes.set(name, w);
    });
    this.blockWholes = blockWholes;
    this.keptWhole = layout.dictionaries.indexOf('tables');
    if (layout.dictionaries.lastIndexOf('tables') !== this.keptWhole) {
      throw new KasaneError(
        'invalidInput',
        'Tables: the tables keep the values of one value column at most',
      );
    }
    this.keyedStart = layout.keyed.length > 0 ? `${layout.keyed[0]}:` : null;
    this.keptName = this.keptWhole < 0 ? null : layout.wholes[this.keptWhole];
    this.rowDimensions = declared.rowDimensions;
    this.dimensions = declared.rowDimensions
      ? new RowDimensionReads(declared.rowDimensions, layout)
      : null;
    this.inputColumns = rowInputColumnsOf(layout, this.dimensions);
    this.boxColumnAt = declared.rowBBoxes ? boxColumnPlaceOf(declared.rowBBoxes, layout) : -1;
    const shapeName = this.inputColumns.shape;
    const boxColumns = declared.rowBBoxes ? [declared.rowBBoxes.column] : [];
    const shapeFields = shapeName === null ? [] : [shapeName];
    this.createFields = ['parent', 'key'];
    this.boxFields = [...boxColumns, 'parent', ...shapeFields];
    this.addedFields = [
      ...layout.wholes.filter((_, w) => layout.dictionaries[w] === 'page'),
      'parent',
      'key',
      ...layout.shapes,
      ...layout.flags,
      ...layout.wholes.filter((_, w) => layout.dictionaries[w] === 'tables'),
    ];
    this.flagBits = new Map(layout.flags.map((name, f) => [name, ROW_FLAG_DELETED << (f + 1)]));
    this.groupFields = new Set([
      'id',
      'parent',
      'key',
      ...Object.keys(declared.groupColumns ?? {}),
    ]);
    this.groupFlags = rowColumnLayoutOf(declared.groupColumns ?? {}).flags;
    this.coordinates = declared.coordinateSystem ?? planarCoordinates;
    this.givenBoxes = declared.rowBBoxes ?? null;
    this.relocating = new Set(declared.orderFields);
    this.writeContext = {
      coordinates: this.coordinates,
      shapeName: this.inputColumns.shape ?? '',
    };
  }

  /**
   * The numbers of the values of the column the tables keep of the rows of a page, which every
   * page holds (null when the tables keep none)
   */
  keptNumbers(data: PageData): Uint32Array | null {
    return this.keptWhole < 0 ? null : (data.wholes[this.keptWhole] as PageDictionary).indexes;
  }

  /**
   * The dimensions of each row of a merge, as it takes them (`PageMerge.rowDimensionMasks`;
   * undefined when none are declared: every row, and every page, is `xy`)
   *
   * @param pairs The rows taken, two numbers each (`PageMerge.sourceRows`)
   */
  mergeDimensions(
    styles: StyleTable,
    sources: readonly PageData[],
    pairs: ArrayLike<number>,
  ): Uint8Array | undefined {
    if (!this.dimensions) return undefined;
    const out = new Uint8Array(pairs.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = this.dimensions.ofRow(sources[pairs[i * 2]], pairs[i * 2 + 1], styles);
    }
    return out;
  }

  /**
   * The dimensions of a row once the fields given are written to it: those of the value of the
   * column of the dimensions when they give it, those it has otherwise
   *
   * @param fields The values written, one row each
   * @param bytes The canonical bytes of the values (each value encoded once)
   */
  dimensionsWritten(
    styles: StyleTable,
    group: RowGroup,
    row: number,
    fields: ReadonlyMap<RowField, readonly unknown[]>,
    bytes: ValueChecks,
  ): CoordinateDimensions {
    const reads = this.dimensions;
    if (!reads) return 'xy';
    const given = fields.get(reads.column);
    if (!given) return dimensionsOfBits(reads.ofRow(group.data, row, styles));
    const value = given[0];
    return dimensionsOfBits(
      value === undefined ? reads.ofNone() : reads.ofBytes(bytes.bytesOf(value)),
    );
  }

  /**
   * The value of a row that tells whether it gives its box (`RowBBoxes.column`; for tables given
   * the boxes only)
   */
  boxValueOf(group: RowGroup, row: number, styles: StyleTable): unknown {
    const at = this.boxColumnAt;
    return sharedWholeValue(group.data, row, at, at === this.keptWhole ? styles : null);
  }

  /**
   * How a field of a row is read, worked out once a field
   *
   * @throws `KasaneError` with the code `invalidInput` for a field that is not one of the columns
   */
  readonly fieldReadOf = (field: string): RowFieldRead => {
    let read = this.fieldReads.get(field);
    if (!read) {
      read = rowFieldReadOf(this.inputColumns, field);
      if (read.kind === 'none') {
        throw new KasaneError('invalidInput', `${JSON.stringify(field)} is not a column of a row`);
      }
      this.fieldReads.set(field, read);
    }
    return read;
  };

  /** The values of the `shape` column a patch gives as columns (undefined for none) */
  shapesOf(patch: RowValues): ShapeValues | undefined {
    const shapeName = this.inputColumns.shape;
    return shapeName === null ? undefined : patch.shapes?.get(shapeName);
  }

  /**
   * Whether a patch writes a fixed field (`parent`, `key`) to its row `i`: the field is given, and
   * selected for the row when it is selected (a value written is checked to be one)
   */
  gives(patch: RowValues, field: RowField, i: number): boolean {
    return patch.fields.has(field) && writesTo(patch.selected?.get(field), i);
  }

  /**
   * Whether a write changes whether a row has a shape: it gives a shape to a row without one, or
   * takes the shape off a row that has one (`undefined` or `null` in `fields`, -1 in `formIndex`
   * of the shapes given as columns). Such a write is not written in place: the row goes to the
   * delta, and its box leaves the spatial index, or comes into it
   *
   * @param fields The values written
   * @param shapes The values of the `shape` column given as columns (undefined for none)
   * @param i The row of the values written
   * @param selection The rows the `shape` column is written to (undefined: every row)
   */
  changesShape(
    group: RowGroup,
    row: number,
    fields: ReadonlyMap<RowField, readonly unknown[]>,
    shapes: ShapeValues | undefined,
    i: number,
    selection?: Uint8Array,
  ): boolean {
    const shapeName = this.inputColumns.shape;
    if (shapeName === null || !writesTo(selection, i)) return false;
    let given: boolean;
    if (shapes) given = shapes.formIndex[i] >= 0;
    else {
      const values = fields.get(shapeName);
      if (!values) return false;
      given = values[i] !== undefined && values[i] !== null;
    }
    return given !== (rowShapeReader(group, row) !== undefined);
  }

  /**
   * The columns of a patch, as a write in place writes them
   *
   * @param bytes The canonical bytes of the values of the write (those its checks made, when it
   *   was checked)
   * @param selected The rows each field selected is written to (`RowValues.selected`)
   */
  patchColumns(
    fields: ReadonlyMap<RowField, readonly unknown[]>,
    shapes?: ShapeValues,
    bytes: ValueChecks = new ValueChecks(),
    selected?: ReadonlyMap<RowField, Uint8Array>,
  ): PatchColumns {
    const properties: Array<PatchColumn<string>> = [];
    const flags: Array<PatchColumn<number>> = [];
    const wholes: Array<PatchColumn<number>> = [];
    for (const [field, values] of fields) {
      const selection = selected?.get(field);
      if (this.keyedStart !== null && field.startsWith(this.keyedStart)) {
        properties.push([field.slice(this.keyedStart.length), values, selection]);
        continue;
      }
      const bit = this.flagBits.get(field);
      if (bit !== undefined) {
        flags.push([bit, values, selection]);
        continue;
      }
      const whole = this.blockWholes.get(field);
      if (whole !== undefined) wholes.push([whole, values, selection]);
    }
    const shapeName = this.inputColumns.shape;
    return {
      geometry: shapeName === null ? undefined : fields.get(shapeName),
      shapes,
      shapeSelection: shapeName === null ? undefined : selected?.get(shapeName),
      keptSelection: this.keptName === null ? undefined : selected?.get(this.keptName),
      flags,
      wholes,
      properties,
      bytes,
    };
  }

  /**
   * Whether the values of a row can be written in place: every value of a `value` column a page
   * keeps is one its page holds (the same canonical bytes; any value of the column the tables keep
   * fits), the write leaves whether the row has a shape as it is (`changesShape`), and a shape
   * written has no dimension its page does not hold. A value taken off always fits
   *
   * @param fields The values written, one row each (a shape among them as a shape of Tabane)
   * @param bytes The canonical bytes of the values (each value encoded once)
   */
  fitsInPlace(
    group: RowGroup,
    row: number,
    fields: ReadonlyMap<RowField, readonly unknown[]>,
    bytes: ValueChecks,
    styles: StyleTable,
  ): boolean {
    for (const [field, values] of fields) {
      const whole = this.blockWholes.get(field);
      if (whole === undefined || values[0] === undefined) continue;
      const column = group.data.wholes[whole] as PageValues | null;
      if (!column || pageNumberOf(column, bytes.bytesOf(values[0])) === 0) return false;
    }
    if (this.changesShape(group, row, fields, undefined, 0)) return false;
    const shape =
      this.inputColumns.shape === null ? null : fields.get(this.inputColumns.shape)?.[0];
    if (!this.dimensions || shape === undefined || shape === null) return true;
    const written = bitsOfDimensions(this.dimensionsWritten(styles, group, row, fields, bytes));
    return (written & ~pageDimensionBits(group.data)) === 0;
  }
}

/**
 * The shape of row `i` of values held as columns, as a shape of Tabane in the dimensions of the
 * row (what the builder of the pages takes): made for a row put in the delta, or written
 * again into a next version, only
 */
export function shapeOfColumns(shapes: ShapeValues, i: number, dims: CoordinateDimensions): Shape {
  const form = shapes.forms[shapes.formIndex[i]];
  const geometry = rowGeometryOfColumn(
    {
      type: form.name,
      coords: form.points,
      dimensions: shapes.dimensions,
      offsets: form.offsets,
    },
    shapes.formRow[i],
    dims,
    true,
  );
  return shapeOfRowGeometry(geometry);
}

/**
 * The place in `PageData.wholes` of the column that tells which rows give their box
 *
 * @throws `KasaneError` with the code `invalidInput` when it is not a `value` column, or the boxes
 *   have no `hasBBox` and `writeBBox`
 */
function boxColumnPlaceOf(boxes: RowBBoxes, layout: RowColumnLayout): number {
  const at = layout.wholes.indexOf(boxes.column);
  if (at < 0) {
    throw new KasaneError(
      'invalidInput',
      `Tables: the rows that give their box are told by ${JSON.stringify(boxes.column)}, which is not a value column`,
    );
  }
  if (typeof boxes.hasBBox !== 'function' || typeof boxes.writeBBox !== 'function') {
    throw new KasaneError('invalidInput', 'Tables: rowBBoxes has no hasBBox and writeBBox');
  }
  return at;
}

/**
 * Checks the fields declared to place a row again (`TablesOptions.orderFields`): each is a value
 * column whose values a page keeps, or a key of the struct column. Checked once the tables have
 * checked the state of the rows they declare, as before
 *
 * @throws `KasaneError` with the code `invalidInput` for a field that is not
 */
export function checkOrderFields(
  definition: TableDefinition,
  orderFields: readonly RowField[] | undefined,
): void {
  for (const field of orderFields ?? []) {
    if (
      !definition.blockWholes.has(field) &&
      !(definition.fields.has(field) && field.includes(':'))
    ) {
      throw new KasaneError(
        'invalidInput',
        `Tables: the field ${field} cannot place a row again (a value column whose values a page keeps and a key of a struct column can)`,
      );
    }
  }
}

/**
 * A row as the builder takes it, to build it again on its own (`rowInputOfGroup`): the values a
 * page keeps made for the rows built again together (`reads`, one for them all)
 */
export function inputOfRow(
  definition: TableDefinition,
  styles: StyleTable,
  group: RowGroup,
  row: number,
  reads: FreshPageValues,
): RowInput {
  return rowInputOfGroup(definition.inputColumns, styles, group, row, reads);
}

/**
 * Gives the values of the column the tables keep of a group built in a Worker the numbers of
 * their table (`styles`): an entry of its dictionary, counted from 1, becomes the number of its
 * value, and 0 (no value) stays 0
 */
export function numberStyles(
  definition: TableDefinition,
  styles: StyleTable,
  data: PageData,
): void {
  if (definition.keptWhole < 0) return;
  const column = data.wholes[definition.keptWhole] as PageDictionary;
  const dictionary = column.dictionary;
  if (!dictionary) return;
  // The entries count from 1, and 0 (no value) stays 0
  const numbers = new Uint32Array(byteColumnLength(dictionary) + 1);
  for (let i = 1; i < numbers.length; i++) {
    numbers[i] = styles.internBytes(
      dictionary.bytes,
      dictionary.offsets[i - 1],
      dictionary.offsets[i],
    );
  }
  const indexes = column.indexes;
  for (let r = 0; r < data.length; r++) indexes[r] = numbers[indexes[r]];
  column.dictionary = null;
}

/** A plain copy of the columns declared, frozen (what a Worker is sent with a merge) */
function plainColumns(columns: TableColumns): TableColumns {
  const copy: Record<string, TableColumns[string]> = {};
  for (const [name, declared] of Object.entries(columns)) {
    copy[name] =
      typeof declared === 'string'
        ? declared
        : Object.freeze({ type: declared.type, dictionary: declared.dictionary });
  }
  return Object.freeze(copy);
}
