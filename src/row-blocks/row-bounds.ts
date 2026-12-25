// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The boxes of the rows of a page (`PageData.rowBounds`), and a page of points that keeps none
 *
 * The box of a row is `[minX, minY, maxX, maxY]`, four values per row. A page whose every row is
 * a single point whose box is that point (`[x, y, x, y]`, or no box for a row without one) does
 * not keep them: its `rowBounds` is empty, and the box of a row is read from its point. The
 * readers below read either.
 *
 * A pure module (it depends on nothing but `@sakuzu/tabane`), so it runs in a Worker as well.
 */

import { strideOf } from '@sakuzu/tabane/columns';
import type { PageData } from './row-group-types.js';
import { type ShapeColumn, shapeRowOf } from './shape-reader.js';

/** The column of the geometry of a page (the first `shape` column) */
const GEOMETRY = 0;

/**
 * Whether every row of a page is a point whose box is its point (or a row without a box)
 *
 * @param shape The `shape` column of the geometry (null when no row has one)
 * @param rowBounds The box of each row
 * @param length The number of rows
 */
function boxesArePoints(
  shape: ShapeColumn | null,
  rowBounds: Float64Array,
  length: number,
): boolean {
  for (let row = 0; row < length; row++) {
    const at = row * 4;
    const form = shape ? shape.types[row] : -1;
    if (form < 0) {
      if (!Number.isNaN(rowBounds[at])) return false;
      continue;
    }
    const child = (shape as ShapeColumn).children[form];
    if ((child.offsets?.length ?? 0) > 0) return false;
    const stride = strideOf(child.dimensions ?? 'xy');
    const p = shapeRowOf(shape as ShapeColumn, row) * stride;
    const x = child.coords[p];
    const y = child.coords[p + 1];
    if (Number.isNaN(x) || Number.isNaN(y)) {
      if (!Number.isNaN(rowBounds[at])) return false;
      continue;
    }
    if (
      rowBounds[at] !== x ||
      rowBounds[at + 1] !== y ||
      rowBounds[at + 2] !== x ||
      rowBounds[at + 3] !== y
    ) {
      return false;
    }
  }
  return true;
}

/**
 * The boxes a page keeps of its rows: none (an empty array) for a page whose every row is a point
 * whose box is its point, else the boxes as given
 *
 * @param shapes The `shape` columns of the page
 * @param rowBounds The box of each row (`[minX, minY, maxX, maxY]`)
 * @param length The number of rows
 *
 * @internal
 */
export function keptRowBounds(
  shapes: readonly (ShapeColumn | null)[],
  rowBounds: Float64Array,
  length: number,
): Float64Array {
  if (length === 0 || !boxesArePoints(shapes[GEOMETRY] ?? null, rowBounds, length)) {
    return rowBounds;
  }
  return new Float64Array(0);
}

/**
 * Writes the box of a row of a page into `out[at..at + 4]` (four NaN for a row without one)
 *
 * @returns false for a row without a box
 */
export function pageRowBox(data: PageData, row: number, out: Float64Array, at = 0): boolean {
  const bounds = data.rowBounds;
  if (bounds.length > 0) {
    const from = row * 4;
    out[at] = bounds[from];
    out[at + 1] = bounds[from + 1];
    out[at + 2] = bounds[from + 2];
    out[at + 3] = bounds[from + 3];
    return !Number.isNaN(bounds[from]);
  }
  const shape = data.shapes[GEOMETRY];
  const form = shape ? shape.types[row] : -1;
  if (form >= 0) {
    const child = (shape as ShapeColumn).children[form];
    const p = shapeRowOf(shape as ShapeColumn, row) * strideOf(child.dimensions ?? 'xy');
    const x = child.coords[p];
    const y = child.coords[p + 1];
    if (!Number.isNaN(x) && !Number.isNaN(y)) {
      out[at] = x;
      out[at + 1] = y;
      out[at + 2] = x;
      out[at + 3] = y;
      return true;
    }
  }
  out[at] = Number.NaN;
  out[at + 1] = Number.NaN;
  out[at + 2] = Number.NaN;
  out[at + 3] = Number.NaN;
  return false;
}

/**
 * The box of every row of a page, four values per row (made from the points of a page that keeps
 * none)
 *
 * @internal
 */
export function pageRowBounds(data: PageData): Float64Array {
  if (data.rowBounds.length > 0 || data.length === 0) return data.rowBounds;
  const out = new Float64Array(data.length * 4);
  for (let row = 0; row < data.length; row++) pageRowBox(data, row, out, row * 4);
  return out;
}

/**
 * The boxes of the rows of a page, kept from now on: a page of points that kept none keeps them
 * once a row of it is written with a box that is not its point
 *
 * @internal
 */
export function ownRowBounds(data: PageData): Float64Array {
  if (data.rowBounds.length > 0 || data.length === 0) return data.rowBounds;
  const bounds = pageRowBounds(data);
  (data as { rowBounds: Float64Array }).rowBounds = bounds;
  return bounds;
}

/**
 * Whether a box is that of the point of a row of a page that keeps no boxes (the page need not
 * keep it)
 *
 * @internal
 */
export function isPointBox(data: PageData, row: number, box: Float64Array, at = 0): boolean {
  const shape = data.shapes[GEOMETRY];
  const form = shape ? shape.types[row] : -1;
  if (form < 0) return Number.isNaN(box[at]);
  const child = (shape as ShapeColumn).children[form];
  if ((child.offsets?.length ?? 0) > 0) return false;
  const p = shapeRowOf(shape as ShapeColumn, row) * strideOf(child.dimensions ?? 'xy');
  const x = child.coords[p];
  const y = child.coords[p + 1];
  if (Number.isNaN(x) || Number.isNaN(y)) return Number.isNaN(box[at]);
  return box[at] === x && box[at + 1] === y && box[at + 2] === x && box[at + 3] === y;
}

/**
 * Whether a page that keeps no boxes may keep none: every row of it is a single point or has no
 * geometry
 *
 * @internal
 */
export function holdsOnlyPoints(data: PageData): boolean {
  const shape = data.shapes[GEOMETRY];
  if (!shape) return true;
  for (let row = 0; row < data.length; row++) {
    const form = shape.types[row];
    if (form >= 0 && (shape.children[form].offsets?.length ?? 0) > 0) return false;
  }
  return true;
}
