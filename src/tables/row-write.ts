// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Writing the values of a row held as columns in place
 *
 * What fits the columns of the group is written into them: the points of a shape of the same
 * form (the same name and depth, and the same numbers of lists and points). What does not fit
 * is written into the overrides of the group (`value-overrides.ts`), which every reader looks at
 * first: the keys of the `keyed` column (a column of values cannot change in place), and the shape
 * of another form. The next version of the group folds the overrides into its columns.
 *
 * A shape written marks its row moved in its group, with its new box, and tells the index of the
 * boxes of the rows of its table to read the row again.
 */

import type { CoordinateDimensions, Shape, ShapeForm, StructValues } from '@sakuzu/tabane';
import { dimensionsWithin, readValue, strideOf } from '@sakuzu/tabane/columns';
import type { CoordinateSystem } from '../coordinate-system.js';
import { isPointBox, ownRowBounds } from '../row-blocks/row-bounds.js';
import {
  pointPlaces,
  type RowGeometry,
  rowGeometryOfColumn,
  rowGeometryOfShape,
  singleRowForm,
} from '../row-blocks/row-shape.js';
import {
  columnGeometryAt,
  geometryAt,
  KEYED_COLUMN,
  type RowGeometryAt,
  type RowGroup,
  widenBounds,
} from './row-group.js';
import type { RowTable } from './row-table.js';
import type { ShapeValues } from './row-values.js';
import {
  encodeOverrideValue,
  GeometryOverrides,
  type OverrideValue,
  sameOverrideValue,
  ValueOverrides,
} from './value-overrides.js';

/**
 * What a write of the geometry of a row changed
 *
 * @internal
 */
export interface GeometryWrite {
  /**
   * Whether the row keeps its shape: the same numbers of parts, rings and coordinates, so only
   * the positions of its coordinates changed
   */
  readonly sameShape: boolean;
  /**
   * The coordinates of the row whose `x` or `y` changed, `[from, to)` counted from its first
   * coordinate: what is drawn of them. Empty when nothing moved, a write of a `z` or an `m` only
   * included
   */
  readonly from: number;
  readonly to: number;
}

/**
 * What a write in place reads of the tables besides the row: what the box of a row is made in, and
 * the name of the column of its shape
 *
 * @internal
 */
export interface RowWriteContext {
  /** The system of the coordinates the box of a row is made in (that of the tables) */
  readonly coordinates: CoordinateSystem;
  /** The name of the `shape` column (for the message of an error) */
  readonly shapeName: string;
}

/**
 * Writes the value of a key of the `keyed` column of a row (`undefined` takes the key off the
 * row)
 *
 * The value is kept in the overrides of the group, unless it is the value of the column, in
 * which case what was written of it is taken off.
 *
 * @returns Whether the value read changed
 * @throws when the value is not one of the kinds of the canonical form
 * @internal
 */
export function writeRowValue(group: RowGroup, row: number, key: string, value: unknown): boolean {
  const next = encodeOverrideValue(value);
  const column = group.propertyIndex.get(key);
  const held = encodeOverrideValue(
    column === undefined
      ? undefined
      : readValue((group.data.keyed[KEYED_COLUMN] as StructValues).columns[column], row),
  );
  const before: OverrideValue = group.values?.get(row, key) ?? held;
  if (sameOverrideValue(next, held)) {
    group.values?.delete(row, key);
  } else {
    group.values ??= new ValueOverrides();
    group.values.set(row, key, next);
  }
  return !sameOverrideValue(before, next);
}

/**
 * Writes the shape of a row in place, as points of the dimensions of the row: each value of a
 * point is written at its place among those of the points the row is read from, which may have
 * more dimensions (NaN is written there), and the points whose `x` or `y` changed are told apart
 * (only they are drawn again)
 *
 * @param table The table of the row (its rows moved)
 * @param dims The dimensions of the row once written
 * @throws `KasaneError` with the code `invalidInput` when the depth of the shape is not one of a
 *   shape, or when a point has another number of values than the dimensions of the row
 * @internal
 */
export function writeRowGeometry(
  table: RowTable,
  group: RowGroup,
  row: number,
  value: Shape,
  context: RowWriteContext,
  dims: CoordinateDimensions,
): GeometryWrite {
  const next = rowGeometryOfShape(value, context.shapeName, dims);
  const count = next.coords.length / next.stride;
  const current = geometryAt(group, row);
  if (current && holdsDimensions(current, dims) && fits(current, next)) {
    // The coordinates are written over the ones of the column the row is read from
    writeOver(current, next.coords, dims, 0, count);
    return written(table, group, row, context, true, MOVED.from, MOVED.to);
  }
  const main = columnGeometryAt(group, row);
  if (main && holdsDimensions(main, dims) && fits(main, next)) {
    // Back to the shape of the column: written there, and the override is dropped
    writeOver(main, next.coords, dims, 0, count);
    group.geometries?.deleteGeometry(row);
  } else {
    group.geometries ??= new GeometryOverrides();
    group.geometries.setGeometry(row, singleRowForm(next));
  }
  return written(table, group, row, context, false, 0, count);
}

/**
 * Writes the shape of a row in place from values of a `shape` column held as columns (row `i` of
 * them), as points of the dimensions of the row, as `writeRowGeometry` writes a shape: a shape
 * of the same form and the same numbers of lists and points is written over the points it is
 * read from, without making the shape of the row; only a shape of another form or other numbers
 * is made the shape of one row, kept in the overrides of the group
 *
 * @param table The table of the row (its rows moved)
 * @param shapes The values: row `i` names a form (the caller has checked them, and that the row
 *   holds no value of a dimension it does not have)
 * @param dims The dimensions of the row once written
 * @internal
 */
export function writeRowGeometryFrom(
  table: RowTable,
  group: RowGroup,
  row: number,
  shapes: ShapeValues,
  i: number,
  context: RowWriteContext,
  dims: CoordinateDimensions,
): GeometryWrite {
  const form = shapes.forms[shapes.formIndex[i]];
  const at = shapes.formRow[i];
  // The points of the row in the form
  let first = at;
  let end = at + 1;
  for (const level of form.offsets) {
    first = level[first];
    end = level[end];
  }
  const count = end - first;
  const current = geometryAt(group, row);
  if (current && holdsDimensions(current, dims) && fitsForm(current, form, at)) {
    // The coordinates are written over the ones of the column the row is read from
    writeOver(current, form.points, shapes.dimensions, first, count);
    return written(table, group, row, context, true, MOVED.from, MOVED.to);
  }
  const main = columnGeometryAt(group, row);
  if (main && holdsDimensions(main, dims) && fitsForm(main, form, at)) {
    // Back to the shape of the column: written there, and the override is dropped
    writeOver(main, form.points, shapes.dimensions, first, count);
    group.geometries?.deleteGeometry(row);
  } else {
    const next = rowGeometryOfColumn(
      {
        type: form.name,
        coords: form.points,
        dimensions: shapes.dimensions,
        offsets: form.offsets,
      },
      at,
      dims,
      true,
    );
    group.geometries ??= new GeometryOverrides();
    group.geometries.setGeometry(row, singleRowForm(next));
  }
  return written(table, group, row, context, false, 0, count);
}

/** The points `writeOver` moved last, `[from, to)` counted from the first of the row */
const MOVED = { from: 0, to: 0 };

/**
 * Writes points over the ones a row is read from, as many: each value at its place among those of
 * the points there, NaN for a dimension the points written do not have. The points whose `x` or
 * `y` changed are left in `MOVED`
 *
 * @param first The first point written among `points`
 */
function writeOver(
  target: RowGeometryAt,
  points: Float64Array,
  dims: CoordinateDimensions,
  first: number,
  count: number,
): void {
  const { reader } = target;
  const { coords, stride } = reader;
  const sourceStride = strideOf(dims);
  const places = pointPlaces(dims, reader.dimensions);
  const start = reader.vertexStart(target.at);
  let from = count;
  let last = -1;
  for (let v = 0; v < count; v++) {
    const o = (start + v) * stride;
    const s = (first + v) * sourceStride;
    const x = points[s];
    const y = points[s + 1];
    if (coords[o] !== x || coords[o + 1] !== y) {
      if (v < from) from = v;
      last = v;
      coords[o] = x;
      coords[o + 1] = y;
    }
    // A `z` and an `m` are written, and are not drawn
    for (let k = 2; k < stride; k++) {
      coords[o + k] = places[k] < 0 ? Number.NaN : points[s + places[k]];
    }
  }
  MOVED.from = last < 0 ? 0 : from;
  MOVED.to = last + 1;
}

/** What a write of the shape of a row changed, once what follows from its shape is made again */
function written(
  table: RowTable,
  group: RowGroup,
  row: number,
  context: RowWriteContext,
  sameShape: boolean,
  from: number,
  to: number,
): GeometryWrite {
  refreshRowShape(table, group, row, context);
  return { sameShape, from, to };
}

/** Whether the points a row is read from hold every dimension of `dims` */
function holdsDimensions(current: RowGeometryAt, dims: CoordinateDimensions): boolean {
  return dimensionsWithin(dims, current.reader.dimensions);
}

/**
 * Whether a row of a form has the form (the name and depth) and the numbers of lists and points
 * of a row read from its column
 */
function fitsForm(current: RowGeometryAt, form: ShapeForm, at: number): boolean {
  const { reader } = current;
  if (reader.type !== form.name) return false;
  if (reader.depth !== form.depth) return false;
  // The entries of each level of the row, compared level by level
  let r = current.at;
  let f = at;
  let count = 1;
  for (let level = 0; level < form.depth; level++) {
    const ro = reader.offsets[level];
    const fo = form.offsets[level];
    for (let k = 0; k < count; k++) {
      if (ro[r + k + 1] - ro[r + k] !== fo[f + k + 1] - fo[f + k]) return false;
    }
    const next = ro[r + count] - ro[r];
    r = ro[r];
    f = fo[f];
    count = next;
  }
  return true;
}

/** The box of a row written, read by `refreshRowShape` */
const ROW_BOX = new Float64Array(4);

/**
 * Works out again what follows from the shape of a row: its box, and records it moved in its
 * table. Called after its shape was written
 *
 * @internal
 */
export function refreshRowShape(
  table: RowTable,
  group: RowGroup,
  row: number,
  context: RowWriteContext,
): void {
  const geometry = geometryAt(group, row);
  if (!geometry) return;
  const { reader, at } = geometry;
  const box = ROW_BOX;
  context.coordinates.writeBBox(
    reader.coords,
    reader.stride,
    reader.vertexStart(at),
    reader.vertexStart(at + 1),
    box,
    0,
  );
  // A page of points that keeps no boxes keeps them from the first row whose box is not its point
  const data = group.data;
  if (data.rowBounds.length > 0 || !isPointBox(data, row, box)) {
    ownRowBounds(data).set(box, row * 4);
  }
  const hasBox = !Number.isNaN(box[0]);
  table.moveRow(group, row, hasBox);
  if (hasBox) group.bounds = widenBounds(group.bounds, box[0], box[1], box[2], box[3]);
}

/**
 * Whether a shape has the form and the numbers of lists and points of a row
 */
function fits(current: RowGeometryAt, next: RowGeometry): boolean {
  const { reader, at } = current;
  if (reader.type !== next.type) return false;
  if (reader.depth !== next.depth) return false;
  const o = reader.offsets;
  switch (next.depth) {
    case 0:
      return next.coords.length === next.stride;
    case 1:
      return o[0][at + 1] - o[0][at] === next.coords.length / next.stride;
    case 2: {
      if (o[0][at + 1] - o[0][at] !== next.parts.length) return false;
      for (let i = 0; i < next.parts.length; i++) {
        const ring = o[0][at] + i;
        if (o[1][ring + 1] - o[1][ring] !== next.parts[i]) return false;
      }
      return true;
    }
    case 3: {
      if (o[0][at + 1] - o[0][at] !== next.polygons.length) return false;
      let ring = 0;
      for (let p = 0; p < next.polygons.length; p++) {
        const polygon = o[0][at] + p;
        if (o[1][polygon + 1] - o[1][polygon] !== next.polygons[p]) return false;
        for (let r = 0; r < next.polygons[p]; r++) {
          const at2 = o[1][polygon] + r;
          if (o[2][at2 + 1] - o[2][at2] !== next.parts[ring++]) return false;
        }
      }
      return true;
    }
  }
}
