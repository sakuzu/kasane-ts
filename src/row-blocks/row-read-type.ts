// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A row as what the user of the tables gives reads it (`RowRead`)
 *
 * What the user of the tables gives for its rows (the boxes of `RowBBoxes`) is worked out from a
 * row as it is held: the values of its columns and its shape, read from its page without making anything else of it.
 *
 * A pure module (types only), so it runs in a Worker as well.
 */

import type { CoordinateDimensions, ShapeForm } from '@sakuzu/tabane';
import type { RowField } from '../tables/row-values.js';
import type { RowRef } from '../tables/types.js';

/**
 * The shape of a row: the form it is read from, and its row there. The points of the row are those
 * from the offsets of the form followed level by level (as `ShapeForm` reads them); the arrays of
 * the form are those of the page, and are not to be changed
 */
export interface RowShape {
  /** The form: the points and the offsets of its rows */
  readonly form: ShapeForm;
  /** The row of the shape within the form */
  readonly formRow: number;
  /**
   * The dimensions of the points of the form: what the values of a point are, x and y first. They
   * are those of the rows held together, so a row may read in more than its own, NaN at the
   * others, and the place of its m depends on them
   */
  readonly dimensions: CoordinateDimensions;
}

/**
 * A row as it is held, read without making anything else of it. It is read while it is given
 * only: what reads it does not keep it
 */
export interface RowRead {
  /** The reference of the row */
  readonly row: RowRef;
  /**
   * The value of a column of the row, or of a key of a `struct` column as `<column>:<key>`
   * (undefined when the row holds none; a `flag` column gives false, and a `struct` column `{}`).
   * A value that is an object may be shared by the rows that hold it, and is not to be changed
   *
   * @throws `KasaneError` with the code `invalidInput` for a name that is not one of the columns
   *   declared
   */
  getValue(field: RowField): unknown;
  /** The shape of the row, what was written of it included (null for a row without one) */
  getShape(): RowShape | null;
}
