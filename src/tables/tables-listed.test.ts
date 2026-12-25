// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The order listed of a table (`TableView.listed`): its order with what holds a bit of
 * `unlistedMask` left out
 *
 * - An item outside a group is left out by the state of its row, a group by the bits it gives its
 *   members whatever the states of its members (a group whose members are all left out stays an
 *   item, of no member), a member by the state of its row (the bits of its group included)
 * - A group whose members go on over sections, the rows of the delta and the new rows, and the
 *   rows deleted are read as the order made of every row says (`checkOrders`)
 * - A change of a bit of the mask makes again the section of its row and no other; a bit out of
 *   the mask makes none
 * - The mask is apart from `hiddenMask`, and with no mask the order listed is the order
 * - A window of the order listed is read with about the same work whatever the rows of the table
 */

import { describe, expect, it } from 'vitest';
import { checkOrders } from '../test-support/derived-checks.js';
import {
  type Model,
  type NewRow,
  newModel,
  type Tested,
  tablesOf,
} from '../test-support/pending-versions/harness.js';
import { CREATE_GROUP_MIN_ROWS } from './new-rows.js';
import { pageWork } from './page-fills.js';
import type { RowField } from './row-values.js';
import type { TableListedView, TableView } from './table-view.js';
import type { TablesOptions } from './tables-store.js';
import { ITEM_GROUP } from './types.js';
import { orderWork } from './work-counts.js';

const LONG = 600_000;

/** A bit of each row that leaves it out of the order listed */
const UNLISTED = 1;
/** A bit of each row that leaves it out of the rows drawn only */
const DRAWN_HIDDEN = 2;
/** A bit of each group that leaves it and its members out of the order listed */
const GROUP_UNLISTED = 4;

/** A key of a number, the keys in the order of the numbers */
const keyOf = (n: number): string => `K${String(n).padStart(7, '0')}`;

/**
 * Tables that leave out of the order listed the rows of `UNLISTED` and the groups of
 * `GROUP_UNLISTED`, with a table `t` of `count` rows (`t0`, `t1`, ...) taken into its row groups
 * of `targetRows` rows, of which the members of the groups given (each its rows from a number)
 */
function tableOf(
  count: number,
  groups: ReadonlyArray<{ id: string; from: number; size: number }> = [],
  targetRows = pageWork.targetRows,
  declared: Pick<TablesOptions, 'hiddenMask' | 'unlistedMask' | 'valueStates'> = {
    unlistedMask: UNLISTED | GROUP_UNLISTED,
    hiddenMask: DRAWN_HIDDEN,
  },
): { tested: Tested; model: Model; view: TableView } {
  const tested = tablesOf(false, declared);
  const model = newModel();
  const memberOf = new Map<number, string>();
  for (const { id, from, size } of groups) {
    model.groups.set(id, { table: 't', key: keyOf(from), deleted: false, token: null });
    tested.group(id, keyOf(from), 't');
    for (let n = from; n < from + size; n++) memberOf.set(n, id);
  }
  const rows: NewRow[] = [];
  for (let n = 0; n < count; n++) {
    rows.push({ id: `t${n}`, parent: memberOf.get(n) ?? 't', key: keyOf(n), n: n * 2 });
  }
  tested.pages('t', rows, model, targetRows);
  tested.store.addQueuedPages();
  return { tested, model, view: tested.tables.get('t') as TableView };
}

/** Sets the bits under a mask of the state of rows, by their ids */
function setRows(tested: Tested, ids: readonly string[], mask: number, on: boolean): void {
  tested.writer.setRowStates(tested.refsOf(ids), mask, on ? mask : 0);
}

/** Pins rows, or not (the flag column `pinned`; the rows of `tableOf` are pinned), by their ids */
function pin(tested: Tested, ids: readonly string[], on = true): void {
  tested.writer.writeRows({
    rows: tested.refsOf(ids),
    fields: new Map<RowField, unknown[]>([['pinned', ids.map(() => on)]]),
  });
}

/** Sets the bit of a group that leaves it out of the order listed */
function setGroup(tested: Tested, id: string, on: boolean): void {
  const group = tested.tables.getGroupRef(id) as number;
  tested.writer.setGroupStates(Int32Array.of(group), GROUP_UNLISTED, on ? GROUP_UNLISTED : 0);
}

/** The ids of the items of an order listed: the id of a row, or `group:<id>` */
function itemIds(tested: Tested, listed: TableListedView): string[] {
  const { types, refs } = listed.listItems(0, listed.itemCount);
  return Array.from(types, (type, i) =>
    type === ITEM_GROUP
      ? `group:${tested.tables.getGroupId(refs[i])}`
      : (tested.tables.getRowId(refs[i]) as string),
  );
}

/** The ids of the members of a group in an order listed */
function memberIds(tested: Tested, listed: TableListedView, id: string): string[] {
  const group = tested.tables.getGroupRef(id) as number;
  const rows = listed.listGroupMembers(group, 0, listed.countGroupMembers(group));
  return Array.from(rows, (row) => tested.tables.getRowId(row) as string);
}

/** The ids `t<from>` to `t<to - 1>` but the numbers given */
function idsOf(from: number, to: number, but: readonly number[] = []): string[] {
  const out: string[] = [];
  for (let n = from; n < to; n++) if (!but.includes(n)) out.push(`t${n}`);
  return out;
}

describe('the order listed of a table', () => {
  it('leaves out the rows outside a group that hold a bit of the mask', () => {
    const { tested, view } = tableOf(10);
    setRows(tested, ['t2', 't5'], UNLISTED, true);
    expect(view.itemCount).toBe(10);
    expect(view.listed.itemCount).toBe(8);
    expect(itemIds(tested, view.listed)).toEqual(idsOf(0, 10, [2, 5]));
    expect(itemIds(tested, view.listed).slice(0, 3)).toEqual(
      Array.from(view.listed.listItems(0, 3).refs, (row) => tested.tables.getRowId(row)),
    );
    checkOrders(tested.store);
    setRows(tested, ['t2'], UNLISTED, false);
    expect(itemIds(tested, view.listed)).toEqual(idsOf(0, 10, [5]));
    checkOrders(tested.store);
  });

  it('leaves a group in by its own bits, whatever the states of its members', () => {
    const { tested, view } = tableOf(10, [{ id: 'g', from: 3, size: 4 }]);
    const items = ['t0', 't1', 't2', 'group:g', 't7', 't8', 't9'];
    expect(itemIds(tested, view.listed)).toEqual(items);
    // Some of its members, and a row outside it
    setRows(tested, ['t4', 't8'], UNLISTED, true);
    expect(itemIds(tested, view.listed)).toEqual(items.filter((id) => id !== 't8'));
    expect(memberIds(tested, view.listed, 'g')).toEqual(['t3', 't5', 't6']);
    checkOrders(tested.store);
    // Every member: the group stays, of no member
    setRows(tested, ['t3', 't5', 't6'], UNLISTED, true);
    expect(itemIds(tested, view.listed)).toEqual(items.filter((id) => id !== 't8'));
    expect(view.listed.countGroupMembers(tested.tables.getGroupRef('g') as number)).toBe(0);
    expect(memberIds(tested, view.listed, 'g')).toEqual([]);
    expect(view.countGroupMembers(tested.tables.getGroupRef('g') as number)).toBe(4);
    checkOrders(tested.store);
    // The group: left out, and its members with it
    setRows(tested, idsOf(3, 7), UNLISTED, false);
    setGroup(tested, 'g', true);
    expect(itemIds(tested, view.listed)).toEqual(['t0', 't1', 't2', 't7', 't9']);
    expect(memberIds(tested, view.listed, 'g')).toEqual([]);
    checkOrders(tested.store);
    setGroup(tested, 'g', false);
    expect(itemIds(tested, view.listed)).toEqual(items.filter((id) => id !== 't8'));
    expect(memberIds(tested, view.listed, 'g')).toEqual(idsOf(3, 7));
    checkOrders(tested.store);
  });

  it('leaves a group out by its own bits when its members hold them already', () => {
    // A pinned row holds the bit of the groups: the bit of a group changes no state of its members
    const declared = {
      unlistedMask: UNLISTED | GROUP_UNLISTED,
      valueStates: { rowFlags: [{ column: 'pinned', mask: GROUP_UNLISTED }] },
    };
    // Sections of 64 rows: the group from the row 50 to the row 249 goes on over four of them,
    // and the members of the first of them (its head) are pinned
    const { tested, view } = tableOf(300, [{ id: 'g', from: 50, size: 200 }], 64, declared);
    pin(tested, idsOf(0, 300), false);
    pin(tested, idsOf(50, 64));
    const items = [...idsOf(0, 50), 'group:g', ...idsOf(250, 300)];
    expect(itemIds(tested, view.listed)).toEqual(items);
    checkOrders(tested.store);
    setGroup(tested, 'g', true);
    expect(itemIds(tested, view.listed)).toEqual(items.filter((id) => id !== 'group:g'));
    expect(memberIds(tested, view.listed, 'g')).toEqual([]);
    checkOrders(tested.store);
    // Every member pinned: the group comes back by its own bits alone
    pin(tested, idsOf(64, 250));
    setGroup(tested, 'g', false);
    expect(itemIds(tested, view.listed)).toEqual(items);
    checkOrders(tested.store);
    // A group whose one member is read from the delta, pinned
    tested.group('h', `${keyOf(280)}h`, 't');
    tested.writer.writeRows({
      rows: tested.refsOf(['t10']),
      fields: new Map<RowField, unknown[]>([
        ['parent', ['h']],
        ['key', [`${keyOf(280)}h`]],
      ]),
    });
    pin(tested, ['t10']);
    expect(itemIds(tested, view.listed)).toContain('group:h');
    setGroup(tested, 'h', true);
    expect(itemIds(tested, view.listed)).not.toContain('group:h');
    checkOrders(tested.store);
    setGroup(tested, 'h', false);
    expect(itemIds(tested, view.listed)).toContain('group:h');
    checkOrders(tested.store);
    // A group whose members are new rows read before their group is taken in, pinned (even `n`):
    // rows of one write enough to be built into row groups of their own
    tested.group('k', keyOf(0), 'u');
    const created: NewRow[] = [];
    for (let n = 0; n < CREATE_GROUP_MIN_ROWS; n++) {
      created.push({ id: `n${n}`, parent: 'k', key: keyOf(n), n: n * 2 });
    }
    tested.create(created);
    const other = tested.tables.get('u') as TableView;
    expect(itemIds(tested, other.listed)).toEqual(['group:k']);
    setGroup(tested, 'k', true);
    expect(itemIds(tested, other.listed)).toEqual([]);
    checkOrders(tested.store);
    setGroup(tested, 'k', false);
    expect(itemIds(tested, other.listed)).toEqual(['group:k']);
    checkOrders(tested.store);
  });

  it('reads a group whose members go on over sections', () => {
    // Sections of 64 rows: the group from the row 50 to the row 249 goes on over four of them
    const { tested, view } = tableOf(300, [{ id: 'g', from: 50, size: 200 }], 64);
    const but = [50, 63, 64, 65, 127, 128, 200, 249];
    setRows(
      tested,
      but.map((n) => `t${n}`),
      UNLISTED,
      true,
    );
    expect(memberIds(tested, view.listed, 'g')).toEqual(idsOf(50, 250, but));
    const group = tested.tables.getGroupRef('g') as number;
    expect(
      Array.from(view.listed.listGroupMembers(group, 60, 5), (row) => tested.tables.getRowId(row)),
    ).toEqual(idsOf(50, 250, but).slice(60, 65));
    expect(itemIds(tested, view.listed)).toEqual([...idsOf(0, 50), 'group:g', ...idsOf(250, 300)]);
    checkOrders(tested.store);
    // The rows before the group left out: the group is the first item listed of its section
    setRows(tested, idsOf(0, 50), UNLISTED, true);
    expect(itemIds(tested, view.listed)).toEqual(['group:g', ...idsOf(250, 300)]);
    checkOrders(tested.store);
    // Every member but the last
    setRows(tested, idsOf(50, 249), UNLISTED, true);
    setRows(tested, ['t249'], UNLISTED, false);
    expect(memberIds(tested, view.listed, 'g')).toEqual(['t249']);
    checkOrders(tested.store);
  });

  it('reads the new rows, the rows of the delta and the rows deleted with their bits', () => {
    const { tested, view } = tableOf(200, [{ id: 'g', from: 20, size: 30 }], 64);
    // New rows, one of them in the group
    tested.create([
      { id: 'n1', parent: 't', key: `${keyOf(5)}n`, n: 1 },
      { id: 'n2', parent: 'g', key: `${keyOf(25)}n`, n: 3 },
    ]);
    setRows(tested, ['n1'], UNLISTED, true);
    expect(itemIds(tested, view.listed)).not.toContain('n1');
    checkOrders(tested.store);
    setRows(tested, ['n2'], UNLISTED, true);
    expect(memberIds(tested, view.listed, 'g')).not.toContain('n2');
    checkOrders(tested.store);
    // A row moved into the group, read from the delta
    tested.writer.writeRows({
      rows: tested.refsOf(['t100']),
      fields: new Map<RowField, unknown[]>([
        ['parent', ['g']],
        ['key', [`${keyOf(30)}m`]],
      ]),
    });
    expect(memberIds(tested, view.listed, 'g')).toContain('t100');
    setRows(tested, ['t100'], UNLISTED, true);
    expect(memberIds(tested, view.listed, 'g')).not.toContain('t100');
    checkOrders(tested.store);
    setRows(tested, ['t100', 'n1', 'n2'], UNLISTED, false);
    expect(memberIds(tested, view.listed, 'g')).toContain('t100');
    expect(itemIds(tested, view.listed)).toContain('n1');
    checkOrders(tested.store);
    // Deleted, and left out
    tested.writer.writeRows({
      rows: tested.refsOf(['t3']),
      fields: new Map(),
      deleted: Uint8Array.of(1),
    });
    setRows(tested, ['t4', 't21'], UNLISTED, true);
    expect(itemIds(tested, view.listed).slice(0, 5)).toEqual(['t0', 't1', 't2', 't5', 'n1']);
    expect(memberIds(tested, view.listed, 'g').slice(0, 3)).toEqual(['t20', 't22', 't23']);
    checkOrders(tested.store);
    tested.writer.writeRows({
      rows: tested.refsOf(['t3']),
      fields: new Map(),
      deleted: Uint8Array.of(0),
    });
    expect(itemIds(tested, view.listed).slice(0, 4)).toEqual(['t0', 't1', 't2', 't3']);
    checkOrders(tested.store);
  });

  it('makes again the section of a row whose bit changed, and no other', () => {
    const { tested, view } = tableOf(2_000, [{ id: 'g', from: 500, size: 300 }], 64);
    void view.listed.itemCount;
    const built = orderWork.built;
    const made = orderWork.listedMade;
    setRows(tested, ['t1000'], UNLISTED, true);
    void view.listed.itemCount;
    expect(orderWork.built - built).toBe(1);
    expect(orderWork.listedMade - made).toBe(1);
    // A bit out of the mask: nothing made again
    setRows(tested, ['t1200'], DRAWN_HIDDEN, true);
    void view.listed.itemCount;
    expect(orderWork.built - built).toBe(1);
    expect(orderWork.listedMade - made).toBe(1);
    // The group: the sections of its members
    setGroup(tested, 'g', true);
    void view.listed.itemCount;
    const sections = Math.ceil(300 / 64) + 1;
    expect(orderWork.built - built - 1).toBeLessThanOrEqual(sections);
    expect(orderWork.listedMade - made - 1).toBeLessThanOrEqual(sections);
    checkOrders(tested.store);
  });

  it('is apart from hiddenMask', () => {
    const { tested, view } = tableOf(10);
    setRows(tested, ['t1'], DRAWN_HIDDEN, true);
    setRows(tested, ['t2'], UNLISTED, true);
    const everywhere: [number, number, number, number] = [-1e9, -1e9, 1e9, 1e9];
    const drawn = Array.from(view.listVisibleRowRefs(everywhere), (row) =>
      tested.tables.getRowId(row),
    );
    expect(drawn).toEqual(idsOf(0, 10, [1]));
    expect(itemIds(tested, view.listed)).toEqual(idsOf(0, 10, [2]));
    checkOrders(tested.store);
  });

  it('is the order of the table with no mask declared', () => {
    const { tested, view } = tableOf(10, [{ id: 'g', from: 3, size: 4 }], pageWork.targetRows, {});
    setRows(tested, ['t1', 't4'], UNLISTED, true);
    expect(view.listed.itemCount).toBe(view.itemCount);
    expect(itemIds(tested, view.listed)).toEqual(['t0', 't1', 't2', 'group:g', 't7', 't8', 't9']);
    expect(memberIds(tested, view.listed, 'g')).toEqual(idsOf(3, 7));
    checkOrders(tested.store);
  });

  it(
    'reads a window of the order listed with about the same work, whatever the rows',
    () => {
      const work = (count: number): number => {
        const size = count / 10;
        const { tested, view } = tableOf(count, [{ id: 'g', from: count / 2, size }]);
        const group = tested.tables.getGroupRef('g') as number;
        // Every tenth row left out, some in the group
        const out: string[] = [];
        for (let n = 0; n < count; n += 10) out.push(`t${n + 3}`);
        setRows(tested, out, UNLISTED, true);
        void view.listed.itemCount;
        void view.listed.countGroupMembers(group);
        const before =
          orderWork.rowsWalked +
          orderWork.itemsMade +
          orderWork.rowsPlaced +
          orderWork.built +
          orderWork.listedMade;
        for (let i = 0; i < 50; i++) {
          const items = view.listed.itemCount;
          view.listed.listItems(Math.floor((items * i) / 50), 20);
          const members = view.listed.countGroupMembers(group);
          view.listed.listGroupMembers(group, Math.floor((members * i) / 50), 20);
        }
        return (
          orderWork.rowsWalked +
          orderWork.itemsMade +
          orderWork.rowsPlaced +
          orderWork.built +
          orderWork.listedMade -
          before
        );
      };
      const small = work(20_000);
      const large = work(200_000);
      expect(large / small, `20,000: ${small}, 200,000: ${large}`).toBeLessThan(2);
    },
    LONG,
  );
});
