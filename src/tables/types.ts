// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The references of the rows and of the groups held as columns
 */

import type { BBox } from '../bbox-type.js';

/**
 * The reference of a row: a number the tables give a row the first time they see its id, and
 * never change while they are open, whatever group, table or place the row moves to
 *
 * A user of the tables that keeps a value per row outside the row (a column of its own) keys it
 * by the reference, so the value stays with its row when the pages are built again or the rows
 * are reordered.
 */
export type RowRef = number;

/**
 * The handle of a row group of a table. Cutting a group in two or joining two groups gives a
 * handle to the new groups only; the other groups keep theirs
 */
export type RowGroupHandle = number;

/**
 * The reference of a group held as columns: a number that stays with the group while the tables
 * are open
 */
export type GroupRef = number;

/**
 * What a scan of the rows of the tables reads (`Tables.scan`)
 */
export interface TableScanOptions {
  /** The tables read, in this order (every table that holds rows when omitted) */
  readonly tableIds?: readonly string[];
  /** Only the rows whose box meets this box, `[minX, minY, maxX, maxY]` */
  readonly bbox?: Readonly<BBox>;
  /**
   * `table` (the default): the rows of each table in its order; `any`: in no order, which costs
   * less when a box is given
   */
  readonly order?: 'table' | 'any';
  /**
   * The most rows read at a time (1,024 when omitted; `Infinity` reads every row in one batch). A
   * batch is made at the size of the rows it holds, whatever this number
   */
  readonly batchSize?: number;
}

/**
 * Reads the rows a batch at a time (what the tables scan with, `Tables.scan` reads it with
 * `for...of`)
 *
 * @internal
 */
export interface RowCursor {
  /** The next rows (null once every row is read) */
  next(): Int32Array | null;
}

/**
 * What changed in the delta of a table: the rows that left it and the rows that came into it
 * (the rows that stay keep their values), and its parts (`DeltaPart`, by the handles of their
 * groups) that came in, that were taken out (joined into another, made again, or every row of them
 * gone), and that stay with rows of them marked gone. The side that draws packs again the parts
 * that changed only
 */
export interface DeltaRowsChange {
  /** The rows that left the delta */
  readonly leaving: ReadonlySet<RowRef>;
  /** The rows that came into it */
  readonly coming: readonly {
    /** The row */
    readonly handle: RowRef;
  }[];
  /** The parts that came in (made of the rows that came, or of the rows of parts taken out) */
  readonly addedParts: readonly RowGroupHandle[];
  /** The parts taken out */
  readonly removedParts: readonly RowGroupHandle[];
  /** The parts that stay, rows of which were marked gone */
  readonly markedParts: readonly RowGroupHandle[];
}

/**
 * Runs work of the tables when the user of the tables lets it (when the page is idle, say), with
 * the time at which that period ends, in the clock of `performance.now()` (`scheduleIdleWork`)
 *
 * @returns What cancels it
 */
export type ScheduleIdleWork = (task: (deadline: number) => void) => () => void;

/**
 * The time a frame gives the work done a step at a time (the same shape as the budget of the
 * builds of the chunks, so one budget can be shared by both). Only the time spent in the steps
 * is counted
 */
export interface TableWorkBudget {
  /** Whether one more step may be done in this frame (the first step of a frame always may) */
  canStep(): boolean;
  /**
   * Does one step of work, and counts it and the time it takes
   *
   * @param work The step, given the time the budget runs out at
   */
  step<T>(work: (deadline: number) => T): T;
}

/** A write of the geometry of a row (its coordinates) */
export const ROW_WRITE_GEOMETRY = 1;
/** A write of the style of a row */
export const ROW_WRITE_STYLE = 2;
/** A write of attributes of a row */
export const ROW_WRITE_VALUES = 4;
/** A write of what is in the state of a row (shown, locked, deleted) */
export const ROW_WRITE_STATE = 8;

/**
 * What was written in place of a row, as the drawing is told of it
 */
export interface InPlaceRowWrite {
  /** The row group and the row */
  readonly group: RowGroupHandle;
  /** The row in its page */
  readonly row: number;
  /**
   * The handle of the row: what names it once the rows of its group are made again in the same
   * write (the rows of the delta, whose places then change)
   */
  readonly handle: RowRef;
  /** What was written: `ROW_WRITE_GEOMETRY`, `ROW_WRITE_STYLE`, ... */
  readonly what: number;
  /**
   * For a geometry written: whether the row kept its shape (only the positions of its
   * coordinates changed), and the coordinates whose `x` or `y` moved, `[from, to)` from its
   * first: what is drawn again. A write of a `z` or an `m` only keeps the shape and moves none
   * (the rows are told, nothing is drawn again)
   */
  readonly sameShape: boolean;
  /** The first point written */
  readonly from: number;
  /** The point after the last one written */
  readonly to: number;
  /** The keys of the attributes written (empty for none) */
  readonly keys: readonly string[];
}

/** An item of {@link ItemRefs} that is a row (its reference is a {@link RowRef}) */
export const ITEM_ROW = 0;
/** An item of {@link ItemRefs} that is a group of rows (its reference is a {@link GroupRef}) */
export const ITEM_GROUP = 1;

/**
 * Items of a table in their order: its rows outside a group, and its groups (a group is one item,
 * at the place of its members)
 */
export interface ItemRefs {
  /** The type of each item: {@link ITEM_ROW} for a row, {@link ITEM_GROUP} for a group */
  readonly types: Uint8Array;
  /** The reference of each item: of its row, or of its group (-1 for none) */
  readonly refs: Int32Array;
}
