// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Where the row groups of a table are cut when groups are given new keys of their
 * order (`groupRunCuts`): at the runs of the members of the groups, and at the places the new keys
 * put them
 *
 * The members of a group follow each other in the order of the table, at the key of
 * the group, so the row groups that hold them are found by the keys of the group, and the place a
 * new key puts them is found by its key among the rows that stay: what a group given a new key
 * reads is the row groups around its members and its place, not every row of the table.
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { compareRowKeys, type RowKeySource } from '../row-blocks/row-keys.js';
import type { TableGroupKeys } from './group-table.js';
import type { RowGroup } from './row-group.js';
import type { RowTable } from './row-table.js';
import type { GroupRef } from './types.js';

/**
 * Where the row groups of a table are cut
 *
 * @internal
 */
export interface GroupRunCuts {
  /**
   * The rows each row group is cut before (a row group that holds members is listed, cut or not;
   * a row group the members go into is listed when it is cut)
   */
  readonly cuts: Map<RowGroup, Set<number>>;
  /** Whether a row group holds a member of a group given a new key */
  readonly members: boolean;
}

/**
 * The cuts of the row groups of a table for groups given new keys: before and after
 * each run of their members, and before the first row that is no member of them and comes after
 * them with the new keys
 *
 * @param orders The new keys of the groups
 * @param groups The keys of the groups as the table reads them (the rows are in their order)
 * @internal
 */
export function groupRunCuts(
  table: RowTable,
  orders: ReadonlyMap<GroupRef, string>,
  groups: TableGroupKeys,
): GroupRunCuts {
  const cuts = new Map<RowGroup, Set<number>>();
  const cut = (group: RowGroup, row: number): void => {
    if (row <= 0 || row >= group.data.length) return;
    let set = cuts.get(group);
    if (!set) {
      set = new Set();
      cuts.set(group, set);
    }
    set.add(row);
  };
  const count = table.groupCount;
  // The runs of the members
  const members: Array<{ group: RowGroup; row: number; of: GroupRef }> = [];
  for (const g of rowGroupsHolding(table, orders.keys(), groups)) {
    const group = table.groupAt(g);
    const data = group.data;
    let run = -1;
    for (let r = 0; r <= data.length; r++) {
      const inside = r < data.length && orders.has(data.groups[r]);
      if (inside && run < 0) {
        run = r;
        members.push({ group, row: r, of: data.groups[r] });
        cuts.set(group, cuts.get(group) ?? new Set());
        cut(group, r);
      } else if (!inside && run >= 0) {
        cut(group, r);
        run = -1;
      } else if (inside && data.groups[r] !== data.groups[r - 1]) {
        cut(group, r);
        members.push({ group, row: r, of: data.groups[r] });
      }
    }
  }
  if (members.length === 0) return { cuts, members: false };
  // The places the members go to: before the first row that is no member of a group put in
  // another order and comes after them with the new keys. The members of a group all go to the
  // same place (a row that is no member of it comes before or after all of them)
  const keys = groups.withOrders(orders);
  const stays = (data: RowKeySource, row: number): boolean => !orders.has(data.groups[row]);
  /** The last row of a row group that stays (-1 for none) */
  const lastStaying = (g: number): number => {
    const data = table.groupAt(g).data;
    let r = data.length - 1;
    while (r >= 0 && !stays(data, r)) r--;
    return r;
  };
  const placed = new Set<GroupRef>();
  for (const member of members) {
    if (placed.has(member.of)) continue;
    placed.add(member.of);
    const after = (data: RowKeySource, row: number): boolean =>
      compareRowKeys(member.group.data, member.row, data, row, keys) < 0;
    // The first row group whose last row that stays comes after the members (a row group with no
    // row that stays is passed)
    let found = count;
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      let g = mid;
      let last = lastStaying(g);
      while (last < 0 && ++g < hi) last = lastStaying(g);
      if (last < 0) {
        hi = mid;
      } else if (after(table.groupAt(g).data, last)) {
        found = g;
        hi = mid;
      } else {
        lo = g + 1;
      }
    }
    if (found === count) continue;
    const group = table.groupAt(found);
    const data = group.data;
    for (let r = 0; r < data.length; r++) {
      if (!stays(data, r) || !after(data, r)) continue;
      if (r > 0 && stays(data, r - 1)) cut(group, r);
      break;
    }
  }
  return { cuts, members: true };
}

/**
 * The places in the order of a table of the row groups that can hold members of groups: the
 * ones whose rows meet the keys of a group (its members follow each other there),
 * found by a search of the keys, in their order
 *
 * @param groups The keys of the groups as the table reads them
 * @internal
 */
export function rowGroupsHolding(
  table: RowTable,
  groupsOf: Iterable<GroupRef>,
  groups: TableGroupKeys,
): number[] {
  const count = table.groupCount;
  const holding = new Set<number>();
  for (const group of groupsOf) {
    if (!groups.has(group)) continue;
    const start = groupStart(group);
    const end = groupEnd(group, groups);
    // The first row group whose last row does not come before the group
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const data = table.groupAt(mid).data;
      if (compareRowKeys(data, data.length - 1, start, 0, groups) < 0) lo = mid + 1;
      else hi = mid;
    }
    for (let g = lo; g < count; g++) {
      const data = table.groupAt(g).data;
      if (compareRowKeys(data, 0, end, 0, groups) >= 0) break;
      holding.add(g);
    }
  }
  return [...holding].sort((a, b) => a - b);
}

/** A key before every member of a group and after every item before the group */
function groupStart(group: GroupRef): RowKeySource {
  return { ids: EMPTY, keys: EMPTY, groups: Int32Array.of(group) };
}

/** A key after every member of a group and before every item after the group */
function groupEnd(group: GroupRef, groups: TableGroupKeys): RowKeySource {
  // The id of the group followed by the smallest character: no item id comes between them
  return {
    ids: byteColumnFromStrings([`${groups.idOf(group) ?? ''}\u0000`]),
    keys: byteColumnFromStrings([groups.orderOf(group) ?? '']),
    groups: Int32Array.of(-1),
  };
}

/** A column of one empty entry */
const EMPTY = byteColumnFromStrings(['']);
