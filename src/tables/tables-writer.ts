// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The writing side of the tables (`TablesWriter`), and what a write of them returns
 *
 * The tables write the rows and the groups given, and return what they wrote: the rows written by
 * table, whether the token of the write keeps what it deleted, and whether every row was taken
 * out. They tell nobody: what is told of a write, and to whom, is the business of the one that
 * holds the writer and calls it, which reads before a write what it needs to tell of it.
 *
 * Every row a write writes, and the page it is in, is stamped with the write mark given last
 * (`setWriteMark` of the drawing side, `write-marks.ts`): the one that holds the tables gives the
 * marks, and the writer stamps them in its one place that writes the values of rows.
 *
 * A token that keeps the rows and the groups a write deletes is a number the writer makes
 * (`createRestoreToken`). The tables keep what it keeps for as long as it is not let go of
 * (`release`), with no limit of number or bytes: when to let go is the caller's.
 */

import type { ByteColumn } from '@sakuzu/tabane';
import type { Page } from '../row-blocks/row-group-types.js';
import type { RowField, RowValues } from './row-values.js';
import type { RowRef } from './types.js';

/**
 * The rows of one table a write created, updated or deleted, by reference (`RowRef`): only the
 * rows the write wrote something to (a field given without a selection, a field selected for the
 * row, or the deletion). A row given whose fields are all not selected for it is not written, and
 * is not here
 */
export interface TableRowsChange {
  /** The rows created */
  readonly created: Int32Array;
  /** The rows updated (a row that came from another table included) */
  readonly updated: Int32Array;
  /** The rows deleted */
  readonly deleted: Int32Array;
  /** The fields written (a field selected, when the write selects it for a row of the table) */
  readonly fields: ReadonlySet<RowField>;
  /**
   * The keys that changed of the objects the `value` column kept by the tables holds (declared
   * `'tables'`)
   */
  readonly changedKeys: ReadonlySet<string>;
}

/**
 * The rows a write wrote, by table
 */
export interface RowsChange {
  /** The rows of each table */
  readonly tables: ReadonlyMap<string, TableRowsChange>;
}

/**
 * A field of a group a {@link TableGroupPatch} writes: a fixed field of every group (its `id`,
 * its `parent`, the table it is in, and the `key` of its order among the items there), or a group
 * column declared (`groupColumns`). A group has no other field in the tables: what else the user
 * gives a group (a name) is kept by the user.
 */
export type TableGroupField = string;

/**
 * Values written to groups of rows of the tables: the groups by their references (the references
 * rows name in their pages, `GroupEntry.group`), each once. A field given is written to every group
 * given, or to the groups it selects (`selected`): `undefined` and `null` lower a `flag` column.
 * The `id`, the `parent` and the `key` cannot be taken off: each written is a string (`undefined`
 * and `null` are refused), a new group needs each, and a group there keeps them when they are not
 * given or not selected.
 */
export interface TableGroupPatch {
  /** The groups written (`GroupRef`) */
  readonly groups: Int32Array;
  /** The values of each field written, one per group */
  readonly fields: ReadonlyMap<TableGroupField, readonly unknown[]>;
  /** Non-zero for a group deleted */
  readonly deleted?: Uint8Array;
  /**
   * The groups each field is written to, by the name of a field given: non-zero for a group the
   * field is written to (a field of a group not selected is not written, read or checked); a field
   * without a selection is written to every group. The deletion is not selected
   */
  readonly selected?: ReadonlyMap<TableGroupField, Uint8Array>;
}

/**
 * The options of a write of the tables ({@link TablesWriter.writeRows},
 * {@link TablesWriter.writeGroups})
 */
export interface TablesWriteOptions {
  /**
   * What keeps the rows and the groups the write deletes (`TablesWriter.createRestoreToken`):
   * they stay as they were until it is let go of (`TablesWriter.release`), so that writing them not
   * deleted puts them back where they were. The user forgets the ids of the rows deleted without one
   * (`TablesWriter.forgetIds`), which go with the rebuilt pages
   */
  readonly restoreToken?: number;
}

/**
 * The options of {@link TablesWriter.rebuildPages}
 */
export interface RebuildPagesOptions {
  /**
   * The time the call may take, in milliseconds (no limit when omitted). The work is done a step at
   * a time, and at least one step per call, so a call may take somewhat longer
   */
  readonly budgetMs?: number;
}

/**
 * What a write of the tables did
 */
export interface TablesWrite {
  /** The rows written, by table (none for a write of groups, or a write that took them out) */
  readonly rows: RowsChange;
  /** Whether the token of the write keeps a row or a group the write deleted */
  readonly kept: boolean;
  /** Whether the write took every row out of the tables (`TablesWriter.clear`) */
  readonly emptied: boolean;
}

/**
 * The writing side of the tables: kept and called by the one that holds the tables only.
 */
export interface TablesWriter {
  /**
   * The row of an id, deleted rows included (with `deleted`), until the id is forgotten
   * (undefined for an id never seen, or forgotten)
   */
  getRowRefWithDeleted(id: string):
    | {
        /** The row */
        readonly row: RowRef;
        /** Whether the row is deleted */
        readonly deleted: boolean;
      }
    | undefined;
  /** A new token to keep the rows and groups a write deletes (`TablesWriteOptions.restoreToken`) */
  createRestoreToken(): number;
  /**
   * Lets go of the rows and the groups a token keeps (`TablesWriteOptions.restoreToken`): they go
   * with the rebuilt pages, and the deleted rows that nothing keeps any more are told
   * (`onRelease`), so that their ids may be forgotten. A token let go of, or never used, keeps
   * nothing
   */
  release(token: number): void;
  /**
   * Forgets the ids of deleted rows that nothing keeps any more: they leave the table of the ids
   * (an id seen again is a new row), and their references are given again once their rows are
   * gone. A row that is not deleted, or is kept, is left as it is
   */
  forgetIds(rows: Int32Array): void;
  /**
   * The row of each id (`RowRef`), given to the ids not seen yet.
   *
   * @param hashes - The hashes of the ids (`Page.idHashes`; computed when omitted)
   */
  allocateRowRefs(ids: ByteColumn, hashes?: Uint32Array): Int32Array;
  /**
   * Adds pages to a table at once, without copying their columns: the rows added. The pages are
   * those the user built with the columns of the tables: by a builder or a merge
   * (`createPageBuilder`, `mergePages`), or from what it read elsewhere (the blocks of Tabane). The
   * groups the rows name are written first (`writeGroups`)
   *
   * @throws `KasaneError` with the code `notFound` for a row of a group the tables do not know,
   *   `alreadyExists` for the id of a row the tables hold, a deleted one included, `invalidInput` for
   *   a page that is empty, is not one of the columns of the tables, or names a group of another
   *   table
   */
  addPages(tableId: string, pages: readonly Page[]): TablesWrite;
  /**
   * Writes values of rows: the rows written, and whether the token keeps the rows deleted. Each
   * field given is written to every row given, or to the rows it selects (`RowValues.selected`): a
   * value, or none (`undefined` takes the value off; see `RowFieldValues`). A field of a row not
   * selected is not written, read or checked. A new row needs its `parent` and its `key` only, and
   * holds no value of a column it is not given. A `shape` column given as columns (`RowValues.shapes`) writes the
   * shape of each row that names a form, as points of the dimensions of the row (NaN for a value the
   * values do not have), and takes the shape off a row of -1: a shape of the form and the numbers of lists
   * and points of the row is written over its points. A write that gives a row without a shape a
   * shape, or takes the shape off a row, puts the row in the delta: it comes into the spatial
   * index, or leaves it. A deleted row is brought back, kept deleted, or made again as
   * `RowValues.deleted` says
   *
   * @throws `KasaneError` with the code `invalidInput` for values that are not so: a field that is
   *   not one of the rows, a field given both as a value per row and as columns, values held as
   *   columns that are not so (`createShapeValues`), a point that holds a value of a dimension
   *   its row does not have, a row that has a shape written other dimensions without its shape, a `parent` written that is not a non-empty string or a `key` that
   *   is not a string, a new row (a deleted row made again among them) without its `parent` or
   *   its `key`, a row given twice, or a selection that is not a `Uint8Array` of one entry per row
   *   of a field given
   */
  writeRows(values: RowValues, options?: TablesWriteOptions): TablesWrite;
  /**
   * Writes values of groups: whether the token keeps the groups deleted. A group is listed while it
   * has a member, and a group deleted keeps the members it has until they are written elsewhere
   *
   * @throws `KasaneError` with the code `invalidInput` for values that are not so: a negative
   *   reference, a new group without its `id`, `parent` or `key`, an `id` other than the one the
   *   group has, a group given twice, and a field, a value or a selection that is not so;
   *   `alreadyExists` for an `id` that is the id of another group, one deleted by the same write or
   *   still known (`Tables.getGroupRef`) included
   */
  writeGroups(patch: TableGroupPatch, options?: TablesWriteOptions): TablesWrite;
  /** Takes every row out of the tables (`emptied`) */
  clear(): TablesWrite;
  /**
   * Rebuilds the pages: takes the rows written beside them, the new ones among them, into pages in
   * the order of the table. A page drops its deleted rows that nothing keeps when it is rebuilt: a
   * few of them do not make it due, and `forgetIds` does. The rows are read the
   * same before and after; without it, the rows written gather beside the pages. A program that
   * rebuilds the pages with `@sakuzu/kasane/render` as it draws does not call it
   *
   * @example
   * ```ts
   * writer.writeRows(values);
   * const rebuild = () => {
   *   if (writer.rebuildPages({ budgetMs: 8 })) setTimeout(rebuild);
   * };
   * rebuild();
   * ```
   * @returns Whether work is left: the time ran out, or a `TablesWorker` or a side that draws has
   *   not finished yet
   * @throws `KasaneError` with the code `invalidInput` for a `budgetMs` that is not a number of 0 or
   *   more, `invalidState` when it is called while the tables write (from
   *   `RowDimensions.getDimensions`, or a listener of `onPendingWork`, say)
   */
  rebuildPages(options?: RebuildPagesOptions): boolean;
  /**
   * Sets the bits under a mask of the state of rows (`rowStateBitCount`; negative references left
   * out): the copies of the state of the rows are made again. The state version of their pages
   * goes up, and the write mark does not: a state is not a value
   *
   * @throws `KasaneError` with the code `invalidInput` when the mask holds a bit that is not one
   * of a row
   */
  setRowStates(rows: Int32Array, mask: number, bits: number): void;
  /**
   * Sets the bits under a mask of the state of groups, which are above the lowest
   * `rowStateBitCount` bits: the members of the groups take them, and
   * the copies of the state of their rows are made again. The state version of their pages
   * goes up, and the write mark does not. A group deleted takes its bits with it
   *
   * @throws `KasaneError` with the code `invalidInput` when the mask holds a bit of a row or
   * of the tables, `notFound` for a reference that names no group
   */
  setGroupStates(groups: Int32Array, mask: number, bits: number): void;
  /**
   * Makes again the boxes of the rows that give their box
   * (`TablesOptions.rowBBoxes`): called when what those boxes depend on
   * changes, what `hasBBox` answers included
   */
  refreshBBoxes(): void;
}
