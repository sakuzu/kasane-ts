// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The types of a row group: a run of the rows of a table, held as columns
 *
 * The rows of a document can be held as columns rather than as objects: the rows of a table
 * are cut, in the order of the table, into groups of a few thousand rows, and every group is a
 * set of columns of typed arrays that is never changed in place in its shape. A Worker builds
 * the groups (`createPageBuilder`) and sends them to the main thread without a copy
 * (`blockTransferList`); the main thread only gives the rows their references and draws them.
 *
 * A pure module (types only), so it runs in a Worker as well.
 */

import type { ByteColumn, StructValues } from '@sakuzu/tabane';
import type { ShapeColumn } from './shape-reader.js';

/**
 * The bit of {@link PageData.flags} of a row that is deleted (kept for what refers to it). The
 * `flag` columns declared take the bits after it, in the order they are declared
 * (`rowColumnLayoutOf`)
 */
export const ROW_FLAG_DELETED = 1;

/**
 * A page of one table, in the order of the table: columns of typed arrays, built in a
 * Worker (`createPageBuilder`) and sent to the main thread without a copy (`transferList`).
 *
 * Its other columns (the geometry, the keys of the order, the styles, the attributes, the spatial
 * index) are read by the tables only: a page is given to them as it was built.
 *
 * @experimental
 */
export interface Page {
  /** The number of rows */
  readonly length: number;
  /**
   * The reference of each row (`RowRef`): a number the tables give a row once and never change. A
   * Worker cannot give them, so a page built in a Worker holds -1 until the main thread does
   * (`TablesWriter.allocateRowRefs`)
   */
  readonly rows: Int32Array;
  /** The id of each row */
  readonly ids: ByteColumn;
  /** The hash of the bytes of each id (computed where the page is built) */
  readonly idHashes: Uint32Array;
  /**
   * The group of each row, by the reference the builder was given for it
   * (`GroupEntry.group`; -1 outside a group)
   */
  readonly groups: Int32Array;
}

/**
 * The numbers of the rows of a `value` column each page keeps (`PageValues.indexes`): as wide as
 * the values of the column are many (one byte per row up to 255 values, two up to 65,535, four
 * past that)
 *
 * @experimental
 */
export type PageIndexes = Uint8Array | Uint16Array | Uint32Array;

/**
 * A `value` column whose values each page keeps (declared `'page'`), as the `whole` column of
 * Tabane holds it: each different value once, as its canonical bytes, and the value of each row as
 * a number. A page holds as many different values as it has rows
 *
 * Read the value of a row with `pageValue` of `@sakuzu/kasane/render`.
 *
 * @experimental
 */
export interface PageValues {
  /**
   * The value of each row: its value in `values` counted from 1 (the value `n` is the entry
   * `n - 1`), or 0 for a row that holds no value
   */
  readonly indexes: PageIndexes;
  /**
   * The values of the rows, each different one once, as their canonical bytes (Tabane): in the
   * order of their first rows when the page is built. A write in place gives a row another value
   * of the page, so it may leave a value no row holds, and the values out of the order of their
   * first rows; a page written out as the `whole` column of Tabane is made again of its rows first
   */
  readonly values: ByteColumn;
}

/**
 * A `value` column whose values the tables keep (declared `'tables'`): the value of each row as a
 * number, 0 for a row that holds no value. While the page comes from a Worker the number of a value
 * counts the entries of `dictionary` from 1; once the tables have taken the page in it is the
 * number of the value in the table of the tables (`StyleTable`), and `dictionary` is null. Every
 * page holds it, all 0 when no row holds a value: the numbers of the tables are the same in every
 * page, so any value is written to any row in place
 */
export interface PageDictionary {
  /** The value of each row: its entry in `dictionary` counted from 1, or the number of the tables */
  readonly indexes: Uint32Array;
  /**
   * The values the rows of a page from a Worker use, as their canonical bytes (null once the
   * tables have numbered them)
   */
  dictionary: ByteColumn | null;
}

/**
 * A `value` column of a page: which of the two it is, the declaration of the column says
 * (`RowColumnLayout.dictionaries`), never its shape
 */
export type PageWhole = PageValues | PageDictionary;

/**
 * A page with every column, as the tables read it
 *
 * Every array has one entry per row (`length` of them) unless it says otherwise, and every
 * array can be sent from a Worker without a copy (`transferList`).
 */
export interface PageData extends Page {
  /**
   * The `shape` columns, in the order they are declared (`RowColumnLayout.shapes`): null for a
   * column no row of the page holds a value of. The points of every form have the dimensions of
   * the rows of the page together (`ShapeForm.dimensions`): a row of fewer has NaN at the others
   */
  readonly shapes: readonly (ShapeColumn | null)[];
  /**
   * The `whole` columns, in the order they are declared (`RowColumnLayout.wholes`): null for a
   * column of `'page'` no row of the page holds a value of. A column of `'tables'` is never null
   * (`PageDictionary`)
   */
  readonly wholes: readonly (PageWhole | null)[];
  /**
   * The `keyed` columns, one column per key, in the order they are declared
   * (`RowColumnLayout.keyed`): null for a column no row of the page holds a key of
   */
  readonly keyed: readonly (StructValues | null)[];
  /**
   * The key of the order of each row (`key`): among the members of its group for a row in a group,
   * among the items of its table otherwise
   */
  readonly keys: ByteColumn;
  /**
   * The flags of each row, one byte: 1 for a deleted row, and a bit per `flag` column
   * declared after it (`RowColumnLayout.flagBit`)
   */
  readonly flags: Uint8Array;
  /** The bbox of each row, `[minX, minY, maxX, maxY]` (NaN for a row without a geometry) */
  readonly rowBounds: Float64Array;
  /** The total number of coordinates of the rows */
  readonly vertexCount: number;
}
