// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The Hilbert curve the boxes of the rows are ordered along in their index (`row-box-index.ts`)
 *
 * A pure module: it depends on nothing.
 */

/**
 * The side of the Hilbert grid the centers are snapped to (2^16 cells)
 *
 * @internal
 */
export const HILBERT_SIDE = 1 << 16;

/**
 * The distance along the Hilbert curve of a cell of the 2^16 grid (an integer below 2^32)
 *
 * @internal
 */
export function hilbertIndex(cellX: number, cellY: number): number {
  let x = cellX;
  let y = cellY;
  let d = 0;
  for (let s = HILBERT_SIDE >> 1; s > 0; s >>= 1) {
    const rx = (x & s) > 0 ? 1 : 0;
    const ry = (y & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        x = HILBERT_SIDE - 1 - x;
        y = HILBERT_SIDE - 1 - y;
      }
      const t = x;
      x = y;
      y = t;
    }
  }
  return d;
}
