// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What the modules of the tables ask the tables to do (`TablesSignals`): an operation (the count of
 * the writes and of the work being done is kept by the tables), and the call of the work waiting.
 * What the modules did is in the record of the operation (`TableRecord`)
 */

/** What a module of the tables tells the tables */
export interface TablesSignals {
  /**
   * Does a write or work, and checks the groups fewer rows name once at its end: every write and
   * work that changes rows or groups is done here (a step a Worker answers, too)
   */
  run<R>(work: () => R): R;
  /** Work is waiting: the drawing is asked for a frame */
  workWaits(): void;
}
