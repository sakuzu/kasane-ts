// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The boxes of the rows whose box comes from more than their points (`RowBBoxes`)
 *
 * Some rows cover more than their points: the box such a row covers is worked out from what is
 * read of the row (`RowRead`: the values of its columns and its shape) and from what the user of
 * the tables holds besides. The rows do not know how such a box is made: the user of the tables
 * gives it, and the box given is the box of the row. Without any given, every row has the box of
 * its points.
 *
 * A pure module (types only).
 */

import type { RowRead } from './row-read-type.js';

/**
 * The boxes of the rows whose box comes from more than their points
 */
export interface RowBBoxes {
  /** The name of the `value` column that tells which rows give their box */
  readonly column: string;
  /**
   * Whether the rows that hold a value of the column (`undefined`: the rows that hold none) give
   * their box; the other rows keep the box of their points. A value that is an object is shared by
   * the rows that hold it, and is not to be changed
   */
  hasBBox(value: unknown): boolean;
  /**
   * Writes the box of a row that gives it to `out` as `[minX, minY, maxX, maxY]`: false for a row
   * that has no box (it meets no range)
   *
   * @param row The row (`RowRead`: the values of its columns and its shape)
   */
  writeBBox(row: RowRead, out: Float64Array): boolean;
}
