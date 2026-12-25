// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The shape of one row as the rows are built and written (`RowGeometry`)
 *
 * A value of a `shape` column is a shape of Tabane (`Shape`): points nested as deep as the
 * shape, with the name of its form. The builder of the pages and the writes of the rows in
 * place read it the same way: its points in one array, and the sizes of its levels.
 *
 * The points of a row have the dimensions of the row (`CoordinateDimensions`, `RowDimensions`): a
 * point of another number of values is refused, and a value a point does not have is NaN.
 *
 * A pure module: it depends on nothing but `@sakuzu/tabane` and the error of the tables, so it
 * runs in a Worker as well.
 */

import type { CoordinateDimensions, Point, Shape } from '@sakuzu/tabane';
import { copyCoordinates, dimensionsWithin, strideOf } from '@sakuzu/tabane/columns';
import { KasaneError } from '../kasane-error.js';
import type { ShapeForm } from './shape-reader.js';

/**
 * The depth of a shape: the number of its levels of lists of points (0 for one point)
 *
 * @internal
 */
export type ShapeDepth = 0 | 1 | 2 | 3;

/**
 * The shape of one row: its points and the sizes of its levels. Its points are a `Float64Array`
 * (`RowGeometry`), or the plain array they are read into (`RowPoints`, which the builder of the
 * pages holds until it writes them into the coordinates of its page)
 *
 * @internal
 */
export interface RowGeometry<Coords extends ArrayLike<number> = Float64Array> {
  /** The name of the form of the shape */
  readonly type: string;
  /** The depth of the shape */
  readonly depth: ShapeDepth;
  /** The dimensions of the points */
  readonly dims: CoordinateDimensions;
  /** The number of values of a point */
  readonly stride: number;
  /** The points (`stride` values each) */
  readonly coords: Coords;
  /**
   * The sizes of the lists of points at depth 2 and 3: the number of points of each (none at depth
   * 0 and 1)
   */
  readonly parts: readonly number[];
  /** The number of lists of points of each list of lists, at depth 3 */
  readonly polygons: readonly number[];
}

/** Whether a value is a depth of a shape */
function isShapeDepth(depth: unknown): depth is ShapeDepth {
  return depth === 0 || depth === 1 || depth === 2 || depth === 3;
}

/**
 * Whether a value is a shape: an object with the depth of one (what the points hold is read when
 * it is made a row, `rowGeometryOfShape`)
 *
 * @internal
 */
export function isShapeValue(value: unknown): value is Shape {
  return typeof value === 'object' && value !== null && 'depth' in value && 'points' in value;
}

/**
 * The points of a shape value, as many as its shape holds (`rowGeometryOfShape`), counted without
 * reading them (0 for a depth that is not one of a shape)
 *
 * @internal
 */
export function shapePointCount(shape: Shape): number {
  switch (shape.depth as unknown) {
    case 0:
      return 1;
    case 1:
      return (shape.points as readonly Point[]).length;
    case 2: {
      let count = 0;
      for (const list of shape.points as readonly (readonly Point[])[]) count += list.length;
      return count;
    }
    case 3: {
      let count = 0;
      for (const lists of shape.points as readonly (readonly (readonly Point[])[])[]) {
        for (const list of lists) count += list.length;
      }
      return count;
    }
    default:
      return 0;
  }
}

/**
 * The shape of a row with its points in a plain array (`rowPointsOfShape`)
 *
 * @internal
 */
export type RowPoints = RowGeometry<readonly number[]>;

/**
 * The shape of a row from a shape value, its points read as points of dimensions: the values of
 * a point are those of the dimensions in their order (`[x, y, m]` for `xym`)
 *
 * @param column The name of the column of the shape (for the message of an error)
 * @param dims The dimensions of the points (`xy` when omitted)
 * @throws `KasaneError` with the code `invalidInput` when the depth is not one of a shape, or
 *   when a point has another number of values than the dimensions
 * @internal
 */
export function rowGeometryOfShape(
  shape: Shape,
  column: string,
  dims: CoordinateDimensions = 'xy',
): RowGeometry {
  const points = rowPointsOfShape(shape, column, dims);
  return { ...points, coords: Float64Array.from(points.coords) };
}

/**
 * The shape of a row from a shape value, as `rowGeometryOfShape` reads it, its points left in the
 * plain array they are read into: no buffer is made for them (the builder of the pages writes them
 * into the coordinates of its page)
 *
 * @throws as `rowGeometryOfShape`
 * @internal
 */
export function rowPointsOfShape(
  shape: Shape,
  column: string,
  dims: CoordinateDimensions = 'xy',
): RowPoints {
  const depth = shape.depth as unknown;
  if (!isShapeDepth(depth)) {
    throw new KasaneError('invalidInput', `PageBuilder: a ${shape.name} ${column} cannot be a row`);
  }
  const stride = strideOf(dims);
  const points: number[] = [];
  const push =
    stride === 2
      ? (point: Point): void => {
          if (point.length !== 2) throw pointUnfit(point, dims);
          points.push(Number(point[0]), Number(point[1]));
        }
      : (point: Point): void => {
          if (point.length !== stride) throw pointUnfit(point, dims);
          for (let k = 0; k < stride; k++) points.push(Number(point[k]));
        };
  const parts: number[] = [];
  const polygons: number[] = [];
  switch (depth) {
    case 0:
      push(shape.points as Point);
      break;
    case 1:
      for (const point of shape.points as readonly Point[]) push(point);
      break;
    case 2:
      for (const list of shape.points as readonly (readonly Point[])[]) {
        for (const point of list) push(point);
        parts.push(list.length);
      }
      break;
    case 3:
      for (const lists of shape.points as readonly (readonly (readonly Point[])[])[]) {
        for (const list of lists) {
          for (const point of list) push(point);
          parts.push(list.length);
        }
        polygons.push(lists.length);
      }
      break;
  }
  return {
    type: shape.name,
    depth,
    dims,
    stride,
    coords: points,
    parts,
    polygons,
  };
}

/** The error of a point of another number of values than the dimensions of the points */
function pointUnfit(point: Point, dims: CoordinateDimensions): KasaneError {
  return new KasaneError(
    'invalidInput',
    `PageBuilder: a point of ${point.length} values does not fit a row of ${dims}`,
  );
}

/**
 * The offsets from a list of points to its first point, over every list of a shape of depth 2
 * or 3
 *
 * @internal
 */
export function ringOffsetsOf(geometry: RowGeometry<ArrayLike<number>>): Int32Array {
  const offsets = new Int32Array(geometry.parts.length + 1);
  for (let i = 0; i < geometry.parts.length; i++) offsets[i + 1] = offsets[i] + geometry.parts[i];
  return offsets;
}

/** The offset arrays of the shape of one row, as a form of one row holds them */
function offsetsOf(geometry: RowGeometry<ArrayLike<number>>): Int32Array[] {
  switch (geometry.depth) {
    case 0:
      return [];
    case 1:
      return [Int32Array.of(0, geometry.coords.length / geometry.stride)];
    case 2:
      return [Int32Array.of(0, geometry.parts.length), ringOffsetsOf(geometry)];
    case 3: {
      const lists = new Int32Array(geometry.polygons.length + 1);
      for (let p = 0; p < geometry.polygons.length; p++) {
        lists[p + 1] = lists[p] + geometry.polygons[p];
      }
      return [Int32Array.of(0, geometry.polygons.length), lists, ringOffsetsOf(geometry)];
    }
  }
}

/**
 * A form of one row holding the shape of a row (its points copied)
 *
 * @internal
 */
export function singleRowForm(geometry: RowGeometry): ShapeForm {
  const coords = geometry.coords.slice();
  if (geometry.depth === 0) return { type: geometry.type, coords, dimensions: geometry.dims };
  return { type: geometry.type, coords, dimensions: geometry.dims, offsets: offsetsOf(geometry) };
}

/**
 * The shape of one row of a form, as the shape of a row (its points copied)
 *
 * @param column The form
 * @param at The row in the form
 * @param dims The dimensions of the points of the shape (those of the form when omitted): a
 *   dimension the form does not have is NaN
 * @param leaveOut Whether a dimension of the form that `dims` does not have is left out (the
 *   caller has checked that the row holds no value there, `holdsValuesOutside`)
 * @throws when the form has a dimension that `dims` does not, and it is not left out
 * @internal
 */
export function rowGeometryOfColumn(
  column: {
    readonly type: string;
    readonly coords: Float64Array;
    readonly dimensions?: CoordinateDimensions;
    readonly offsets?: readonly Int32Array[];
  },
  at: number,
  dims: CoordinateDimensions = column.dimensions ?? 'xy',
  leaveOut = false,
): RowGeometry {
  const o = column.offsets ?? [];
  let first = at;
  let end = at + 1;
  for (const level of o) {
    first = level[first];
    end = level[end];
  }
  const stride = strideOf(dims);
  const coords = new Float64Array((end - first) * stride);
  const from = column.dimensions ?? 'xy';
  if (leaveOut && !dimensionsWithin(from, dims)) {
    copyPoints(
      column.coords,
      strideOf(from),
      first,
      end - first,
      coords,
      0,
      pointPlaces(from, dims),
    );
  } else {
    copyCoordinates(column.coords, from, first, end - first, coords, dims, 0);
  }
  const parts: number[] = [];
  const polygons: number[] = [];
  if (o.length === 2) {
    for (let r = o[0][at]; r < o[0][at + 1]; r++) parts.push(o[1][r + 1] - o[1][r]);
  } else if (o.length === 3) {
    for (let p = o[0][at]; p < o[0][at + 1]; p++) {
      polygons.push(o[1][p + 1] - o[1][p]);
      for (let r = o[1][p]; r < o[1][p + 1]; r++) parts.push(o[2][r + 1] - o[2][r]);
    }
  }
  return {
    type: column.type,
    depth: o.length as ShapeDepth,
    dims,
    stride,
    coords,
    parts,
    polygons,
  };
}

/** Where the values of a point are in a point of each dimensions: x, y, then z, then m */
const VALUE_AT: Readonly<Record<CoordinateDimensions, { readonly z: number; readonly m: number }>> =
  {
    xy: { z: -1, m: -1 },
    xyz: { z: 2, m: -1 },
    xym: { z: -1, m: 2 },
    xyzm: { z: 2, m: 3 },
  };

/** The places of `pointPlaces`, made once for every pair of dimensions */
const PLACES = new Map<CoordinateDimensions, Map<CoordinateDimensions, readonly number[]>>();

/**
 * Where each value of a point of `to` is read in a point of `from`: x at 0, y at 1, then its z
 * and its m at theirs, -1 for a dimension `from` does not have (made once for each pair)
 *
 * @internal
 */
export function pointPlaces(
  from: CoordinateDimensions,
  to: CoordinateDimensions,
): readonly number[] {
  let byTo = PLACES.get(from);
  if (!byTo) {
    byTo = new Map();
    PLACES.set(from, byTo);
  }
  let places = byTo.get(to);
  if (!places) {
    const out = [0, 1];
    if (VALUE_AT[to].z >= 0) out.push(VALUE_AT[from].z);
    if (VALUE_AT[to].m >= 0) out.push(VALUE_AT[from].m);
    places = Object.freeze(out);
    byTo.set(to, places);
  }
  return places;
}

/**
 * Copies points from interleaved values of some dimensions into those of others, by the places of
 * `pointPlaces`: a value of a dimension the source does not have is NaN, and a dimension the
 * target does not have is left out
 *
 * @param source The values read, `sourceStride` a point
 * @param first The first point read
 * @param count The number of points
 * @param target The values written, as many a point as `places`
 * @param at The first point written
 * @internal
 */
export function copyPoints(
  source: ArrayLike<number>,
  sourceStride: number,
  first: number,
  count: number,
  target: Float64Array,
  at: number,
  places: readonly number[],
): void {
  const stride = places.length;
  for (let v = 0; v < count; v++) {
    const i = (first + v) * sourceStride;
    const o = (at + v) * stride;
    for (let k = 0; k < stride; k++) {
      const place = places[k];
      target[o + k] = place < 0 ? Number.NaN : source[i + place];
    }
  }
}

/**
 * Whether points hold a value (one that is not NaN) of a dimension of `from` that `to` does not
 * have
 *
 * @param points The values, interleaved by `from`
 * @param first The first point looked at
 * @param count The number of points
 * @internal
 */
export function holdsValuesOutside(
  points: Float64Array,
  from: CoordinateDimensions,
  to: CoordinateDimensions,
  first: number,
  count: number,
): boolean {
  if (dimensionsWithin(from, to)) return false;
  const stride = strideOf(from);
  const z = VALUE_AT[to].z < 0 ? VALUE_AT[from].z : -1;
  const m = VALUE_AT[to].m < 0 ? VALUE_AT[from].m : -1;
  for (let v = first; v < first + count; v++) {
    if (z >= 0 && !Number.isNaN(points[v * stride + z])) return true;
    if (m >= 0 && !Number.isNaN(points[v * stride + m])) return true;
  }
  return false;
}

/**
 * The shape of a row as a shape of Tabane (`Shape`): its points nested as deep as it, each
 * of every value of its dimensions (what the builder of the pages takes)
 *
 * @internal
 */
export function shapeOfRowGeometry(geometry: RowGeometry): Shape {
  const { coords, stride } = geometry;
  let next = 0;
  const point = (): number[] => {
    const out: number[] = new Array(stride);
    for (let k = 0; k < stride; k++) out[k] = coords[next * stride + k];
    next++;
    return out;
  };
  const list = (count: number): number[][] => Array.from({ length: count }, point);
  let points: Shape['points'];
  switch (geometry.depth) {
    case 0:
      points = point();
      break;
    case 1:
      points = list(coords.length / stride);
      break;
    case 2:
      points = geometry.parts.map((count) => list(count));
      break;
    case 3: {
      let part = 0;
      points = geometry.polygons.map((lists) =>
        Array.from({ length: lists }, () => list(geometry.parts[part++])),
      );
      break;
    }
  }
  return { name: geometry.type, depth: geometry.depth, points };
}
