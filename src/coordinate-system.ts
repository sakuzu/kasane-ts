// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What the rows ask of the system of their coordinates
 *
 * The rows do not know what the values of their coordinates mean. What they compute from them
 * (the bbox of a row and the order of the leaves of the spatial index) goes through a system of
 * coordinates (`CoordinateSystem`), plane by default; the distances and the projection belong to
 * the side that uses the rows.
 *
 * A pure module: it depends on nothing, so it runs in a Worker as well.
 */

/**
 * What the rows ask of the system of their coordinates: the bbox of a row, and the order of the
 * leaves of the spatial index. The distances and the projection are not asked here; the side
 * that uses the rows keeps them. One system serves all the rows of a set of tables
 */
export interface CoordinateSystem {
  /**
   * Writes the bbox of the coordinates `[from, to)` as `[minX, minY, maxX, maxY]` into
   * `out[at..at + 4]`: four NaN when there is no coordinate or one has a NaN `x` or `y`. Only
   * `x` and `y` are read
   *
   * @param coords The coordinates, `stride` values each
   */
  writeBBox(
    coords: Float64Array,
    stride: number,
    from: number,
    to: number,
    out: Float64Array,
    at: number,
  ): void;
  /**
   * The key the leaves of the spatial index are put in order by, from the center of the bbox of
   * a row (the Hilbert curve of the centers over the plane when omitted)
   */
  getSortKey?(centerX: number, centerY: number): number;
}

/**
 * The bbox of coordinates over the plane (see {@link CoordinateSystem.writeBBox})
 */
export function planarRowBox(
  coords: Float64Array,
  stride: number,
  from: number,
  to: number,
  out: Float64Array,
  at: number,
): void {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let v = from; v < to; v++) {
    const x = coords[v * stride];
    const y = coords[v * stride + 1];
    if (Number.isNaN(x) || Number.isNaN(y)) {
      out.fill(Number.NaN, at, at + 4);
      return;
    }
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (minX === Number.POSITIVE_INFINITY) {
    out.fill(Number.NaN, at, at + 4);
    return;
  }
  out[at] = minX;
  out[at + 1] = minY;
  out[at + 2] = maxX;
  out[at + 3] = maxY;
}

/**
 * The plane: the values of `x` and `y` as they are, the leaves of the spatial index along the
 * Hilbert curve of the centers. The system of coordinates when none is given
 */
export const planarCoordinates: CoordinateSystem = { writeBBox: planarRowBox };

/**
 * The key of the order of the leaves of the spatial index of a system (undefined for the Hilbert
 * curve of the plane)
 */
export function sortKeyOf(
  system: CoordinateSystem,
): ((centerX: number, centerY: number) => number) | undefined {
  return system.getSortKey
    ? (x, y) => (system.getSortKey as NonNullable<typeof system.getSortKey>).call(system, x, y)
    : undefined;
}
