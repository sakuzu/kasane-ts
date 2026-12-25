// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The items of a table read in the order written while a reorder of groups waits
 *
 * - A group given a new key is read at the place of the key at once, in the order of the table and
 *   in the order listed, while its rows are read in the order before until the reorder goes in
 * - The keys written again, and groups moved one after the other, are read by the last keys
 * - Rows made, deleted, moved or left out while the reorder waits are read at their places
 * - The items read before the reorder goes in are the ones read after it
 * - A read again while nothing changed finds no group again, and a group moved after others finds
 *   itself only
 */

import { describe, expect, it } from 'vitest';
import { checkOrders } from '../test-support/derived-checks.js';
import {
  attach,
  type Held,
  type NewRow,
  newModel,
  seeded,
  steps,
  type Tested,
  tablesOf,
} from '../test-support/pending-versions/harness.js';
import type { TableListedView, TableView } from './table-view.js';
import { ITEM_GROUP } from './types.js';
import { orderWork } from './work-counts.js';

/** A bit of a row that leaves it out of the order listed */
const UNLISTED = 1;
/** A bit of a group that leaves it out of the order listed */
const GROUP_UNLISTED = 4;

const keyOf = (n: number): string => `K${String(n).padStart(4, '0')}`;

/**
 * A table `t` of row groups of 16 rows: `count` items (`t0`, `t1`, ...), of which every
 * `every`-th is a group (`g0`, ...) of `size` rows, with a side that draws which keeps every
 * reorder waiting
 */
function tableOf(
  count: number,
  every: number,
  size: number,
): { tested: Tested; view: TableView; side: Held; ids: string[] } {
  const tested = tablesOf(false, { unlistedMask: UNLISTED | GROUP_UNLISTED });
  const model = newModel();
  const rows: NewRow[] = [];
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    if (i % every !== 0) {
      rows.push({ id: `t${i}`, parent: 't', key: keyOf(i), n: 2 * i });
      ids.push(`t${i}`);
      continue;
    }
    const id = `g${i}`;
    model.groups.set(id, { table: 't', key: keyOf(i), deleted: false, token: null });
    tested.group(id, keyOf(i), 't');
    for (let m = 0; m < size; m++) rows.push({ id: `${id}-${m}`, parent: id, key: keyOf(m), n: 2 });
    ids.push(id);
  }
  tested.pages('t', rows, model, 16);
  tested.store.addQueuedPages();
  const side = attach(tested, false);
  return { tested, view: tested.tables.get('t') as TableView, side, ids };
}

/** The ids of the items of a view, in their order */
function itemIds(tested: Tested, view: Pick<TableListedView, 'itemCount' | 'listItems'>): string[] {
  const { types, refs } = view.listItems(0, view.itemCount);
  return Array.from(types, (type, i) =>
    String(
      type === ITEM_GROUP ? tested.tables.getGroupId(refs[i]) : tested.tables.getRowId(refs[i]),
    ),
  );
}

/** `ids` with one of them put just before another (at the end for none) */
function movedTo(ids: readonly string[], id: string, before?: string): string[] {
  const out = ids.filter((other) => other !== id);
  out.splice(before === undefined ? out.length : out.indexOf(before), 0, id);
  return out;
}

/** The reorder waiting goes in */
function letIn(tested: Tested, side: Held): void {
  side.up = true;
  tested.store.rebuild(steps(10_000));
  tested.store.swap();
  side.up = false;
}

describe('the items read while a reorder of groups waits', () => {
  it('are in the order written at once, the rows in the order before', () => {
    const { tested, view, side, ids } = tableOf(60, 5, 3);
    const rows = Array.from(view.listRowRefs(0, view.rowCountWithDeleted));
    tested.writeGroup('g10', 'key', `${keyOf(31)}x`);
    expect(tested.store.writtenOrders.size).toBe(1);
    const want = movedTo(ids, 'g10', 't32');
    expect(itemIds(tested, view)).toEqual(want);
    expect(itemIds(tested, view.listed)).toEqual(want);
    expect(Array.from(view.listRowRefs(0, view.rowCountWithDeleted))).toEqual(rows);
    checkOrders(tested.store);
    letIn(tested, side);
    expect(tested.store.writtenOrders.size).toBe(0);
    expect(itemIds(tested, view)).toEqual(want);
    expect(Array.from(view.listRowRefs(0, view.rowCountWithDeleted))).not.toEqual(rows);
    checkOrders(tested.store);
  });

  it('are in the order of the last keys of groups moved one after the other', () => {
    const { tested, view, side, ids } = tableOf(60, 5, 3);
    let want = ids;
    const move = (id: string, key: string, before?: string): void => {
      tested.writeGroup(id, 'key', key);
      want = movedTo(want, id, before);
      expect(itemIds(tested, view)).toEqual(want);
      expect(itemIds(tested, view.listed)).toEqual(want);
      checkOrders(tested.store);
    };
    // To the front, to the back, next to each other at one place, and over each other
    move('g10', 'Z');
    move('g55', 'A', 'g0');
    move('g20', `${keyOf(31)}m`, 't32');
    move('g25', `${keyOf(31)}c`, 'g20');
    move('g30', `${keyOf(31)}x`, 't32');
    move('g20', 'B', 'g0');
    // Back where it was, and by a key at its own place
    move('g10', keyOf(10), 't11');
    move('g40', `${keyOf(40)}x`, 't41');
    letIn(tested, side);
    expect(tested.store.writtenOrders.size).toBe(0);
    expect(itemIds(tested, view)).toEqual(want);
    checkOrders(tested.store);
  });

  it('are back in the order before when the only key that waits is written back', () => {
    const { tested, view, ids } = tableOf(60, 5, 3);
    tested.writeGroup('g10', 'key', `${keyOf(31)}x`);
    expect(itemIds(tested, view)).toEqual(movedTo(ids, 'g10', 't32'));
    tested.writeGroup('g10', 'key', keyOf(10));
    expect(tested.store.writtenOrders.size).toBe(0);
    expect(itemIds(tested, view)).toEqual(ids);
    expect(itemIds(tested, view.listed)).toEqual(ids);
    checkOrders(tested.store);
  });

  it('hold the rows and the groups written while it waits, and leave out what is not listed', () => {
    const { tested, view, side, ids } = tableOf(60, 5, 20);
    tested.writeGroup('g10', 'key', `${keyOf(31)}x`);
    let want = movedTo(ids, 'g10', 't32');
    tested.create([{ id: 'n1', parent: 't', key: `${keyOf(31)}y`, n: 2 }]);
    tested.create([{ id: 'n2', parent: 'g10', key: 'a', n: 2 }]);
    want = movedTo([...want, 'n1'], 'n1', 't32');
    expect(itemIds(tested, view)).toEqual(want);
    checkOrders(tested.store);
    tested.writer.writeRows({
      rows: tested.refsOf(['t9', 't32']),
      fields: new Map(),
      deleted: Uint8Array.of(1, 1),
    });
    want = want.filter((id) => id !== 't9' && id !== 't32');
    expect(itemIds(tested, view)).toEqual(want);
    checkOrders(tested.store);
    // A row, a group that stays, and the group moved
    tested.writer.setRowStates(tested.refsOf(['t31', 't1']), UNLISTED, UNLISTED);
    for (const [id, left] of [
      ['g0', ['t31', 't1', 'g0']],
      ['g10', ['t31', 't1', 'g0', 'g10']],
    ] as const) {
      const group = tested.tables.getGroupRef(id) as number;
      tested.writer.setGroupStates(Int32Array.of(group), GROUP_UNLISTED, GROUP_UNLISTED);
      expect(itemIds(tested, view.listed)).toEqual(
        want.filter((item) => !(left as readonly string[]).includes(item)),
      );
      expect(itemIds(tested, view)).toEqual(want);
      checkOrders(tested.store);
    }
    letIn(tested, side);
    expect(itemIds(tested, view)).toEqual(want);
    checkOrders(tested.store);
  });

  it('are the ones of the keys after any moves', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const int = seeded(seed);
      const { tested, view, side } = tableOf(30 + int(40), 2 + int(4), 1 + int(20));
      const groups = itemIds(tested, view).filter((id) => id.startsWith('g'));
      for (let step = 0; step < 12; step++) {
        const id = groups[int(groups.length)];
        tested.writeGroup(id, 'key', `${keyOf(int(70))}${'abc'[int(3)]}`);
        if (int(3) === 0) {
          const row = `t${int(30)}`;
          if (tested.writer.getRowRefWithDeleted(row)) {
            tested.writer.setRowStates(tested.refsOf([row]), UNLISTED, UNLISTED * int(2));
          }
        }
        if (int(4) === 0) {
          const group = tested.tables.getGroupRef(groups[int(groups.length)]) as number;
          const bits = GROUP_UNLISTED * int(2);
          tested.writer.setGroupStates(Int32Array.of(group), GROUP_UNLISTED, bits);
        }
        // A group of keys that wait, or not, given another table, given back, or deleted
        if (int(4) === 0) {
          const other = groups[int(groups.length)];
          tested.writeGroup(other, 'parent', int(2) === 0 ? 'u' : 't');
        }
        if (int(12) === 0 && groups.length > 2) {
          const [gone] = groups.splice(int(groups.length), 1);
          tested.writer.writeGroups({
            groups: Int32Array.of(tested.tables.getGroupRef(gone) as number),
            fields: new Map(),
            deleted: Uint8Array.of(1),
          });
        }
        checkOrders(tested.store);
        if (int(5) === 0) letIn(tested, side);
      }
    }
  });

  it('are found again only where a key changed', () => {
    const { tested, view } = tableOf(200, 2, 2);
    for (let i = 0; i < 100; i += 2) tested.writeGroup(`g${i}`, 'key', `${keyOf(150)}${keyOf(i)}`);
    itemIds(tested, view);
    const before = orderWork.movesFound;
    itemIds(tested, view);
    itemIds(tested, view.listed);
    expect(orderWork.movesFound).toBe(before);
    tested.writeGroup('g120', 'key', 'A');
    itemIds(tested, view);
    expect(orderWork.movesFound).toBe(before + 1);
  });
});
