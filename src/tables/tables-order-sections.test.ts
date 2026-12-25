// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The order of the rows of a table and its items, held by sections of the row groups of the table
 * and made again where what they are made of changed
 *
 * - A write of a row (made, deleted, written not deleted, moved between groups) costs the reads
 *   that follow the rows of the sections it changed and the rows read outside the groups: about
 *   the same work for 20,000 rows and 200,000
 * - A write in place of an attribute, a style, a shape or a bit of the state of a row or a group
 *   makes no section again
 * - A table holding no row of a group reordered is read with the same work whatever its rows
 * - The members of a group are counted and read from the place of the group: about the same work
 *   for a group of 2,000 rows and one of 20,000, and from the first of them and the last
 * - The sections hold no more bytes than the order and the items made of every row, and a table
 *   not read holds none
 * - The rows of the delta written again within one row group, a group whose rows are all in the
 *   delta given another key, and the new rows read before their groups are taken in written
 *   again are read in the order of the rows made again
 */

import { describe, expect, it } from 'vitest';
import { checkOrders } from '../test-support/derived-checks.js';
import { itemsOfOrder, orderOfRows } from '../test-support/order-reference.js';
import {
  type Model,
  type NewRow,
  newModel,
  steps,
  type Tested,
  tablesOf,
} from '../test-support/pending-versions/harness.js';
import type { RowTable } from './row-table.js';
import type { RowField } from './row-values.js';
import { buildReadExtras, placesOfPart } from './table-order.js';
import type { TableView } from './table-view.js';
import { orderWork } from './work-counts.js';

const LONG = 600_000;

/** The work counted of the orders: the rows put in order, the items, the rows compared, walked */
const counted = (): number =>
  orderWork.rowsPlaced + orderWork.itemsMade + orderWork.extrasCompared + orderWork.rowsWalked;

/** A key of a number, the keys in the order of the numbers */
const keyOf = (n: number): string => `K${String(n).padStart(7, '0')}`;

/**
 * Tables with a table of rows taken into its row groups: `count` rows, of which the members of the
 * groups given (each its rows from a number, a key between the keys of the rows around them)
 */
function tableOf(
  count: number,
  groups: ReadonlyArray<{ id: string; from: number; size: number }> = [],
  table = 't',
  tested: Tested = tablesOf(),
  model: Model = newModel(),
): { tested: Tested; model: Model; rows: NewRow[] } {
  const memberOf = new Map<number, string>();
  for (const { id, from, size } of groups) {
    model.groups.set(id, { table, key: keyOf(from), deleted: false, token: null });
    for (let n = from; n < from + size; n++) memberOf.set(n, id);
  }
  if (groups.length <= 10) {
    for (const { id, from } of groups) tested.group(id, keyOf(from), table);
  } else {
    // Many groups written at once
    tested.writer.writeGroups({
      groups: Int32Array.from(groups, (_, i) => 1_000 + i),
      fields: new Map([
        ['id', groups.map(({ id }) => id)],
        ['key', groups.map(({ from }) => keyOf(from))],
        ['parent', groups.map(() => table)],
      ]),
    });
  }
  const rows: NewRow[] = [];
  for (let n = 0; n < count; n++) {
    const group = memberOf.get(n);
    // Even numbers: points (a write of the geometry of a point is in place)
    rows.push({ id: `${table}${n}`, parent: group ?? table, key: keyOf(n), n: n * 2 });
  }
  tested.pages(table, rows, model);
  tested.store.addQueuedPages();
  return { tested, model, rows };
}

/** The five reads of a table */
function readFive(view: TableView, rows: number): void {
  void view.rowCount;
  void view.rowCountWithDeleted;
  const items = view.itemCount;
  view.listRowRefs(Math.floor(rows / 2), 10);
  view.listItems(Math.floor(items / 2), 10);
}

/** The work of reading a table after each write of 200 rounds of the writes of a row */
function workOfWrites(count: number): number {
  const members = 250;
  const { tested } = tableOf(count, [
    { id: 'e', from: Math.floor(count / 3), size: members },
    { id: 'f', from: Math.floor((2 * count) / 3), size: members },
  ]);
  const view = tested.tables.get('t') as TableView;
  readFive(view, count);
  const before = counted();
  const e = Math.floor(count / 3);
  for (let i = 0; i < 200; i++) {
    // A row made, between the rows
    const at = Math.floor(((i * 7919) % 200) * (count / 200)) + 1;
    tested.create([{ id: `c${i}`, parent: 't', key: `${keyOf(at)}c`, n: i * 2 }]);
    readFive(view, count);
    // A row deleted, and written not deleted
    const row = tested.refsOf([`t${(at + 3) % count}`]);
    tested.writer.writeRows({ rows: row, fields: new Map(), deleted: Uint8Array.of(1) });
    readFive(view, count);
    tested.writer.writeRows({ rows: row, fields: new Map(), deleted: Uint8Array.of(0) });
    readFive(view, count);
    // A member of a group moved to the other
    tested.writer.writeRows({
      rows: tested.refsOf([`t${e + i}`]),
      fields: new Map<RowField, unknown[]>([
        ['parent', ['f']],
        ['key', [keyOf(e + i)]],
      ]),
    });
    readFive(view, count);
  }
  return counted() - before;
}

describe('the sections of the order of a table', () => {
  it(
    'are read with about the same work after a write of a row, whatever the rows of the table',
    () => {
      const small = workOfWrites(20_000);
      const large = workOfWrites(200_000);
      expect(large / small, `20,000: ${small}, 200,000: ${large}`).toBeLessThan(2);
    },
    LONG,
  );

  it(
    'are not made again for a write in place of an attribute, a style, a shape or a state',
    () => {
      const count = 20_000;
      const { tested } = tableOf(count, [{ id: 'e', from: 100, size: 50 }]);
      const view = tested.tables.get('t') as TableView;
      readFive(view, count);
      const placed = orderWork.rowsPlaced;
      const made = orderWork.itemsMade;
      const group = tested.tables.getGroupRef('e') as number;
      for (let i = 0; i < 200; i++) {
        const row = tested.refsOf([`t${1_000 + i}`]);
        const writes: Array<[RowField, unknown]> = [
          ['properties:n', i],
          ['look', { width: i % 4 }],
          ['geometry', { name: 'Point', depth: 0, points: [i, i + 1] }],
        ];
        for (const [field, value] of writes) {
          tested.writer.writeRows({ rows: row, fields: new Map([[field, [value]]]) });
          expect(tested.store.findPlace(row[0]) && tested.store.foundGroup?.delta).toBe(false);
          readFive(view, count);
        }
        tested.writer.setRowStates(row, 1, i % 2);
        readFive(view, count);
        tested.writer.setGroupStates(Int32Array.of(group), 4, (i % 2) * 4);
        readFive(view, count);
      }
      expect([orderWork.rowsPlaced - placed, orderWork.itemsMade - made]).toEqual([0, 0]);
    },
    LONG,
  );

  it(
    'of a table holding no row of a group reordered are read with the same work, whatever its rows',
    () => {
      const workOf = (count: number): number => {
        const { tested, model } = tableOf(count);
        tableOf(1_000, [{ id: 'g', from: 10, size: 500 }], 'u', tested, model);
        const view = tested.tables.get('t') as TableView;
        readFive(view, count);
        void tested.tables.get('u')?.itemCount;
        tested.writeGroup('g', 'key', keyOf(900));
        for (let i = 0; i < 20; i++) {
          tested.store.rebuild(steps(4));
          tested.store.swap();
        }
        tested.store.flushVersions();
        // The reorder went in: the members of the group after the rows of the keys before its key
        const ids = tested.idsIn('u');
        expect(ids.indexOf('u10')).toBeGreaterThan(ids.indexOf('u899'));
        const before = counted();
        readFive(view, count);
        return counted() - before;
      };
      const small = workOf(20_000);
      const large = workOf(200_000);
      expect(large / Math.max(1, small), `20,000: ${small}, 200,000: ${large}`).toBeLessThan(2);
    },
    LONG,
  );

  /** The work of reading the members of a group of `members` rows, a row outside it written */
  function membersWork(members: number): { all: number; first: number; last: number } {
    const count = 10_000 + members;
    const { tested } = tableOf(count, [{ id: 'e', from: 5_000, size: members }]);
    const view = tested.tables.get('t') as TableView;
    readFive(view, count);
    const group = tested.tables.getGroupRef('e') as number;
    // A row outside the group given another key
    tested.writer.writeRows({
      rows: tested.refsOf(['t10']),
      fields: new Map<RowField, unknown[]>([['key', [`${keyOf(20)}x`]]]),
    });
    let before = counted();
    for (let i = 0; i < 100; i++) {
      const start = Math.floor((i * members) / 99);
      expect(view.countGroupMembers(group)).toBe(members);
      view.listGroupMembers(group, start, 1);
    }
    const all = counted() - before;
    before = counted();
    for (let i = 0; i < 10; i++) view.listGroupMembers(group, Math.floor((i * members) / 100), 1);
    const first = counted() - before;
    before = counted();
    for (let i = 0; i < 10; i++) {
      view.listGroupMembers(group, members - 1 - Math.floor((i * members) / 100), 1);
    }
    const last = counted() - before;
    return { all, first, last };
  }

  it(
    'count and read the members of a group with about the same work, whatever its rows',
    () => {
      const small = membersWork(2_000);
      const large = membersWork(20_000);
      const message = `2,000: ${JSON.stringify(small)}, 20,000: ${JSON.stringify(large)}`;
      expect(large.all / small.all, message).toBeLessThan(2);
      expect(large.last / Math.max(1, large.first), message).toBeLessThan(2);
    },
    LONG,
  );
});

describe('the order of a table read from its sections', () => {
  /** A table of the rows a(1) b(3) c(5) d(7), in one row group, and the order checked */
  function abcd() {
    const tested = tablesOf();
    const model = newModel();
    const rows = ['a', 'b', 'c', 'd'].map((id, i) => ({
      id,
      parent: 't',
      key: String(2 * i + 1),
      n: 2 * i,
    }));
    tested.pages('t', rows, model);
    tested.store.addQueuedPages();
    checkOrders(tested.store);
    return { tested, model };
  }

  const ids = (tested: Tested): string[] => tested.idsIn('t');

  it('is the order of the rows as a row of the delta is given keys within its row group', () => {
    const { tested } = abcd();
    const d = tested.refsOf(['d']);
    for (const [key, order] of [
      ['2', 'a,d,b,c'],
      ['4', 'a,b,d,c'],
      ['6', 'a,b,c,d'],
    ] as const) {
      tested.writer.writeRows({ rows: d, fields: new Map<RowField, unknown[]>([['key', [key]]]) });
      checkOrders(tested.store);
      expect(ids(tested).join()).toBe(order);
    }
  });

  it('is the order of the rows as a group whose rows are all in the delta is given a key', () => {
    const { tested } = abcd();
    tested.group('x', '2', 't');
    tested.writer.writeRows({
      rows: tested.refsOf(['d']),
      fields: new Map<RowField, unknown[]>([['parent', ['x']]]),
    });
    checkOrders(tested.store);
    expect(ids(tested).join()).toBe('a,d,b,c');
    tested.writeGroup('x', 'key', '4');
    checkOrders(tested.store);
    expect(ids(tested).join()).toBe('a,b,d,c');
  });

  it('is the order of the rows as a new row read before its group is taken in is written', () => {
    const { tested } = abcd();
    // Enough new rows of one write to be built into groups of their own: read before they are in
    const made: NewRow[] = Array.from({ length: 80 }, (_, i) => ({
      id: `n${String(i).padStart(3, '0')}`,
      parent: 't',
      key: `8${String(i).padStart(3, '0')}`,
      n: 2 * i,
    }));
    tested.create(made);
    const first = tested.refsOf(['n000']);
    expect(tested.store.findPlace(first[0]) && tested.store.foundGroup?.pending).toBe(true);
    checkOrders(tested.store);
    for (const key of ['8500', '0', '2']) {
      tested.writer.writeRows({
        rows: first,
        fields: new Map<RowField, unknown[]>([['key', [key]]]),
      });
      checkOrders(tested.store);
    }
    expect(ids(tested).slice(0, 3).join()).toBe('a,n000,b');
  });
});

describe('the sections of the order of a table', () => {
  /** What the sections of the order of a table hold */
  interface Held {
    sections: {
      sections: Array<{
        entries: Int32Array | null;
        live: Int32Array | null;
        starts: Int32Array | null;
      }>;
      rowsBefore: Int32Array;
      liveBefore: Int32Array;
      itemsBefore: Int32Array;
      goesOn: Uint8Array;
    };
  }

  /** The bytes of the typed arrays the sections of the order of a table hold */
  const heldBytes = (table: RowTable): number => {
    const held = (table as unknown as Held).sections;
    let bytes =
      held.rowsBefore.byteLength +
      held.liveBefore.byteLength +
      held.itemsBefore.byteLength +
      held.goesOn.byteLength;
    for (const section of held.sections) {
      bytes += section.entries?.byteLength ?? 0;
      bytes += section.live?.byteLength ?? 0;
      bytes += section.starts?.byteLength ?? 0;
    }
    return bytes;
  };

  /** The bytes of the typed arrays of the order and the items made of every row of a table */
  const madeBytes = (table: RowTable): number => {
    // The rows are all in the row groups: none is read outside them
    expect(table.delta.parts.length).toBe(0);
    const extras = buildReadExtras(table, [], (part) => placesOfPart(table, part));
    const order = orderOfRows(table, extras);
    const items = itemsOfOrder(order);
    let bytes = order.handles.byteLength + order.rows.byteLength;
    bytes += items.kinds.byteLength + items.handles.byteLength;
    for (const list of items.members.values()) bytes += list.byteLength;
    return bytes;
  };

  it('hold no more bytes than the order and the items made of every row', () => {
    const count = 20_000;
    const pairs = Array.from({ length: count / 2 }, (_, i) => ({
      id: `p${i}`,
      from: 2 * i,
      size: 2,
    }));
    const runs = Array.from({ length: count / 100 }, (_, i) => ({
      id: `q${i}`,
      from: 100 * i,
      size: 50,
    }));
    const shapes: Array<[string, ReturnType<typeof tableOf>]> = [
      ['every row outside a group', tableOf(count)],
      ['every row in a group of 2', tableOf(count, pairs)],
      ['half the rows in groups of 50, a tenth deleted', tableOf(count, runs)],
    ];
    const deleted = shapes[2][1];
    const ids = Array.from({ length: count / 10 }, (_, i) => `t${10 * i + 3}`);
    deleted.tested.writer.writeRows({
      rows: deleted.tested.refsOf(ids),
      fields: new Map(),
      deleted: new Uint8Array(ids.length).fill(1),
    });
    for (const [name, { tested }] of shapes) {
      const table = tested.store.rowTable('t') as RowTable;
      const view = tested.tables.get('t') as TableView;
      readFive(view, count);
      expect(view.rowCountWithDeleted, name).toBe(count);
      const held = heldBytes(table);
      const made = madeBytes(table);
      expect(held, `${name}: ${held} held, ${made} made`).toBeLessThanOrEqual(made);
    }
  });

  it('hold nothing for a table not read', () => {
    const { tested, model } = tableOf(1_000);
    tableOf(1_000, [], 'u', tested, model);
    readFive(tested.tables.get('t') as TableView, 1_000);
    const read = (tested.store.rowTable('t') as unknown as Held).sections;
    const unread = (tested.store.rowTable('u') as unknown as Held).sections;
    expect(read.sections.length).toBeGreaterThan(0);
    expect(heldBytes(tested.store.rowTable('t') as RowTable)).toBeGreaterThan(0);
    expect(unread.sections.length).toBe(0);
    expect(heldBytes(tested.store.rowTable('u') as RowTable)).toBe(0);
  });
});
