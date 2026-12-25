// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The order of the rows of a table and its items, as they are made of every row of the table: the
 * rows of its groups read there, and the rows read outside them (its delta, its new rows read
 * before their groups are taken in) at their places. What the checks compare the reads of a table
 * with (`derived-checks.ts`); nothing here is kept
 */

import { KasaneError } from '../kasane-error.js';
import { ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import type { RowGroup } from '../tables/row-group.js';
import { STATE_ELSEWHERE } from '../tables/row-state.js';
import type { RowTable, TableItems, TableOrder } from '../tables/row-table.js';
import type { ReadExtras } from '../tables/table-order.js';

/** An item that is a row */
const ITEM_KIND_ROW = 0;
/** An item that is a group */
const ITEM_KIND_GROUP = 1;

/**
 * The rows of a table in their order: the rows of its groups read there (not the ones read
 * elsewhere, as the copies of their states say: `STATE_ELSEWHERE`), the rows read outside the
 * groups at their places, deleted rows included
 *
 * @param extras The rows read outside the groups
 */
export function orderOfRows(table: RowTable, extras: ReadExtras): TableOrder {
  const places = extras.places;
  const groupCount = table.groupCount;
  // Counted first, so the arrays are made at their size (no array grown a row at a time)
  let count = extras.rows.length;
  for (let g = 0; g < groupCount; g++) {
    const state = table.groupAt(g).state;
    for (let r = 0; r < state.length; r++) {
      if ((state[r] & STATE_ELSEWHERE) === 0) count++;
    }
  }
  const handles = new Int32Array(count);
  const groups = new Array<RowGroup>(count);
  const rows = new Int32Array(count);
  let at = 0;
  let next = 0;
  const flush = (g: number, before: number): void => {
    while (
      next < extras.rows.length &&
      (places.groups[next] < g || (places.groups[next] === g && places.cuts[next] <= before))
    ) {
      const group = extras.groups[next];
      const row = extras.rows[next];
      handles[at] = group.data.rows[row];
      groups[at] = group;
      rows[at] = row;
      at++;
      next++;
    }
  };
  for (let g = 0; g < groupCount; g++) {
    const group = table.groupAt(g);
    const data = group.data;
    const state = group.state;
    for (let r = 0; r < data.length; r++) {
      flush(g, r);
      if ((state[r] & STATE_ELSEWHERE) !== 0) continue;
      handles[at] = data.rows[r];
      groups[at] = group;
      rows[at] = r;
      at++;
    }
    flush(g, data.length);
  }
  flush(Number.MAX_SAFE_INTEGER, 0);
  if (at !== count)
    throw new KasaneError('invalidState', 'RowTable: the order read other rows than it counted');
  return { handles, groups, rows };
}

/**
 * The items of a table in their order: its rows outside a group and its groups (one item at the
 * place of their members, which follow each other), deleted rows left out; with the members of
 * each group in their order
 *
 * @param order The rows of the table in their order
 */
export function itemsOfOrder(order: TableOrder): TableItems {
  const n = order.handles.length;
  // Counted first, so the arrays are made at their size: a row outside a group is
  // an item, and a group is one item at each run of its members
  let count = 0;
  let deleted = 0;
  let last = -1;
  for (let i = 0; i < n; i++) {
    const data = order.groups[i].data;
    const r = order.rows[i];
    if ((data.flags[r] & ROW_FLAG_DELETED) !== 0) {
      deleted++;
      continue;
    }
    const group = data.groups[r];
    if (group < 0) {
      count++;
      last = -1;
    } else if (group !== last) {
      count++;
      last = group;
    }
  }
  const kinds = new Uint8Array(count);
  const handles = new Int32Array(count);
  const members = new Map<number, number[]>();
  let at = 0;
  last = -1;
  for (let i = 0; i < n; i++) {
    const data = order.groups[i].data;
    const r = order.rows[i];
    if ((data.flags[r] & ROW_FLAG_DELETED) !== 0) continue;
    const group = data.groups[r];
    if (group < 0) {
      kinds[at] = ITEM_KIND_ROW;
      handles[at] = data.rows[r];
      at++;
      last = -1;
      continue;
    }
    let list = members.get(group);
    if (!list) {
      list = [];
      members.set(group, list);
    }
    list.push(data.rows[r]);
    if (group !== last) {
      kinds[at] = ITEM_KIND_GROUP;
      handles[at] = group;
      at++;
      last = group;
    }
  }
  const byGroup = new Map<number, Int32Array>();
  for (const [group, list] of members) byGroup.set(group, Int32Array.from(list));
  return { kinds, handles, members: byGroup, rowCount: n - deleted };
}
