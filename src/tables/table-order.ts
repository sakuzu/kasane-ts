// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows of a table read outside its groups (its delta, its new rows read before their groups
 * are taken in), in their order and at their places among the rows of its groups: what the
 * sections of the order of the table place among the rows of its groups (`order-sections.ts`).
 * What is made here is kept by the table (`RowTable`) until what it is made of changed; nothing
 * here is kept
 */

import { compareRowKeys } from '../row-blocks/row-keys.js';
import type { DeltaPart } from './delta.js';
import { MergeHeap } from './merge-heap.js';
import type { RowGroup } from './row-group.js';
import { STATE_DELETED } from './row-state.js';
import type { DeltaPlaces, PendingRows, RowTable } from './row-table.js';

/**
 * The rows of a table read outside its groups, in the order of their keys: the rows of its delta
 * and its new rows read before their groups are taken in
 *
 * @internal
 */
export interface ReadExtras {
  /** The group each row is read from */
  readonly groups: readonly RowGroup[];
  /** The row of each in its group */
  readonly rows: Int32Array;
  /** The place of each among the rows of the groups of the table */
  readonly places: DeltaPlaces;
  /** The entry of each row of each group (-1 for none) */
  readonly entries: ReadonlyMap<RowGroup, Int32Array>;
  /** The first entry of the run of entries of the same group each entry is in */
  readonly runStarts: Int32Array;
  /** The last entry of the run of entries of the same group each entry is in */
  readonly runEnds: Int32Array;
  /**
   * 1 for each row deleted when they were found, as the copy of its state said (the copy is
   * written again in place)
   */
  readonly deleted: Uint8Array;
  /**
   * For each row, what the mask of the user left out of the orders listed when they were found
   * (`RowTable.unlistedMask`): 1 when the copy of its state left the row out, 2 when the bits its
   * group gives its members left the group out (an item that is a group is listed by those)
   */
  readonly unlisted: Uint8Array;
  /**
   * The groups the rows were read from (the parts of the delta, the new rows): whether a row of
   * them is deleted or listed, and whether a group a row of them is a member of is listed, change
   * with the version of their order (`RowGroup.orderVersion`)
   */
  readonly sources: readonly RowGroup[];
}

/**
 * The places of the rows of a part of the delta of a table among the rows of its groups (the rows
 * gone have places too)
 *
 * @internal
 */
export function placesOfPart(table: RowTable, part: DeltaPart): DeltaPlaces {
  const data = part.group.data;
  const n = data.length;
  const groups = new Int32Array(n).fill(-1);
  const cuts = new Int32Array(n);
  for (let k = 0; k < n; k++) {
    const place = table.positionOfKey(data, k);
    if (!place) continue;
    groups[k] = table.orderOf(place.group);
    cuts[k] = (place.slot + 1) >> 1;
  }
  return { groups, cuts };
}

/**
 * The rows read outside the groups of a table, in the order of their keys: the rows of the parts
 * of its delta and its new rows read before their groups are taken in, with their places among
 * the rows of the groups. The keys of the parts overlap: their rows are merged by their keys
 *
 * @param pending The new rows read before their groups are taken in
 * @param placesOf The places of the rows of a part among the rows of the groups
 * @internal
 */
export function buildReadExtras(
  table: RowTable,
  pending: readonly PendingRows[],
  placesOf: (part: DeltaPart) => DeltaPlaces,
): ReadExtras {
  // The new rows first, then the parts, the oldest first: a row of a source before comes first
  // among rows of the same keys
  const sources: RowGroup[] = [];
  const gone: Array<Uint8Array | null> = [];
  const parts: Array<DeltaPart | null> = [];
  for (const rows of pending) {
    if (rows.group.data.length === 0) continue;
    sources.push(rows.group);
    gone.push(rows.gone);
    parts.push(null);
  }
  for (const part of table.delta.parts) {
    sources.push(part.group);
    gone.push(part.gone);
    parts.push(part);
  }
  const groupKeys = table.groupKeys;
  const at = new Int32Array(sources.length);
  /** Passes the rows of a source that are not read: gone */
  const pass = (s: number): void => {
    const marks = gone[s];
    if (!marks) return;
    while (at[s] < marks.length && marks[at[s]] === 1) at[s]++;
  };
  const before = (a: number, b: number): boolean => {
    const order = compareRowKeys(sources[a].data, at[a], sources[b].data, at[b], groupKeys);
    return order < 0 || (order === 0 && a < b);
  };
  const heap = new MergeHeap(before);
  for (let s = 0; s < sources.length; s++) {
    pass(s);
    if (at[s] < sources[s].data.length) heap.push(s);
  }
  const groups: RowGroup[] = [];
  const rows: number[] = [];
  const from: number[] = [];
  while (heap.size > 0) {
    const s = heap.top;
    groups.push(sources[s]);
    rows.push(at[s]);
    from.push(s);
    at[s]++;
    pass(s);
    if (at[s] < sources[s].data.length) heap.replaceTop(s);
    else heap.pop();
  }
  const n = rows.length;
  const placeGroups = new Int32Array(n).fill(-1);
  const cuts = new Int32Array(n);
  const entries = new Map<RowGroup, Int32Array>();
  for (let k = 0; k < n; k++) {
    const group = groups[k];
    const row = rows[k];
    let list = entries.get(group);
    if (!list) {
      list = new Int32Array(group.data.length).fill(-1);
      entries.set(group, list);
    }
    list[row] = k;
    const part = parts[from[k]];
    if (part) {
      const places = placesOf(part);
      placeGroups[k] = places.groups[row];
      cuts[k] = places.cuts[row];
      continue;
    }
    const place = table.positionOfKey(group.data, row);
    if (!place) continue;
    placeGroups[k] = table.orderOf(place.group);
    cuts[k] = (place.slot + 1) >> 1;
  }
  const deleted = new Uint8Array(n);
  const unlisted = new Uint8Array(n);
  const mask = table.unlistedMask;
  for (let k = 0; k < n; k++) {
    // Deleted, and left out of the order listed, as the copy of its state says
    const state = groups[k].state[rows[k]];
    if ((state & STATE_DELETED) !== 0) deleted[k] = 1;
    if ((state & mask) !== 0) unlisted[k] = 1;
    if (mask === 0) continue;
    const group = groups[k].data.groups[rows[k]];
    if (group >= 0 && (table.memberStatesOf(group) & mask) !== 0) unlisted[k] |= 2;
  }
  const runStarts = new Int32Array(n);
  const runEnds = new Int32Array(n);
  for (let k = 0; k < n; k++) {
    runStarts[k] = k > 0 && groups[k - 1] === groups[k] ? runStarts[k - 1] : k;
  }
  for (let k = n - 1; k >= 0; k--) {
    runEnds[k] = k < n - 1 && groups[k + 1] === groups[k] ? runEnds[k + 1] : k;
  }
  return {
    groups,
    rows: Int32Array.from(rows),
    places: { groups: placeGroups, cuts },
    entries,
    runStarts,
    runEnds,
    deleted,
    unlisted,
    sources,
  };
}
