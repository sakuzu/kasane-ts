// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The items of a table read in the order written while a reorder of groups waits (`ItemMoves`)
 *
 * The sections of the order of a table (`OrderSections`) hold its rows in the order the rows are
 * read and drawn in: a group given a new key stands where the key before put it, until the reorder
 * of its members goes in. The items are read in the order written: each group whose key waits is
 * passed where it stands in the sections, and read at the place of its key written. Nothing of the
 * sections is made again for it: the places of the groups that wait are found by their keys, and
 * the items between them are read from the sections as they are.
 */

import { compareItemKeys, type ItemKey } from './item-walk.js';
import type { GroupRef } from './types.js';

/** A group whose key written is not in the order of the sections yet, an item of the table */
export interface MovedItem {
  readonly group: GroupRef;
  /** The key written of the group, and its id */
  readonly key: ItemKey;
  /** The place of the group among the items of the sections */
  readonly from: number;
  /** The place among them of the first item that does not come before its key written */
  readonly to: number;
}

/** The items of a table in the order written, as runs of the items of its sections */
export interface ItemMoves {
  /** The place of the first item of each run in the order written, and the number of the items */
  readonly starts: Int32Array;
  /**
   * What each run holds: the items of the sections from a place on (0 or more), or one group
   * moved (`~group`)
   */
  readonly runs: Int32Array;
}

/**
 * The items of a table in the order written
 *
 * @param moved The groups whose keys wait (at least one)
 * @param total The number of the items of the table
 */
export function movesOf(moved: readonly MovedItem[], total: number): ItemMoves {
  const out = [...moved].sort((a, b) => a.from - b.from);
  const into = [...moved].sort((a, b) => a.to - b.to || compareItemKeys(a.key, b.key));
  const starts: number[] = [];
  const runs: number[] = [];
  /** The next item of the sections, and the next place of the order written */
  let next = 0;
  let at = 0;
  const runTo = (end: number): void => {
    if (end <= next) return;
    starts.push(at);
    runs.push(next);
    at += end - next;
    next = end;
  };
  let o = 0;
  for (const { group, to } of into) {
    // The groups that stood before the place are passed
    for (; o < out.length && out[o].from < to; o++) {
      runTo(out[o].from);
      next = out[o].from + 1;
    }
    runTo(to);
    starts.push(at++);
    runs.push(~group);
  }
  for (; o < out.length; o++) {
    runTo(out[o].from);
    next = out[o].from + 1;
  }
  runTo(total);
  starts.push(at);
  return { starts: Int32Array.from(starts), runs: Int32Array.from(runs) };
}
