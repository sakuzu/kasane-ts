// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The cuts of the row groups of a table for groups given new keys (`groupRunCuts`) are the cuts
 * made by reading every row of the table (kept here as the reference): for members written into
 * groups and taken out, rows deleted, next versions made, and keys of groups still going in; and
 * they read the row groups around the members and their places, not every row. The pieces a row
 * group is cut into are each one group, whatever its size.
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { describe, expect, it, vi } from 'vitest';
import {
  createPageDataBuilder,
  DEFAULT_TARGET_ROWS,
  DEFAULT_TARGET_VERTICES,
} from '../row-blocks/row-group-builder.js';
import { compareRowKeys } from '../row-blocks/row-keys.js';
import { seededRandom } from '../test-support/kasane-model/model.js';
import { groupRunCuts } from './group-runs.js';
import type { TableGroupKeys } from './group-table.js';
import { pageWork } from './page-fills.js';
import type { RowGroup } from './row-group.js';
import type { RowTable } from './row-table.js';
import type { RowField, TableColumns } from './row-values.js';
import { TablesStore } from './tables-store.js';
import type { GroupRef } from './types.js';

/** The cuts made by reading every row of the table (the reference) */
function referenceCuts(
  table: RowTable,
  orders: ReadonlyMap<GroupRef, string>,
  groups: TableGroupKeys,
): { cuts: Map<RowGroup, Set<number>>; members: boolean } {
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
  const members: Array<{ group: RowGroup; row: number }> = [];
  for (let g = 0; g < table.groupCount; g++) {
    const group = table.groupAt(g);
    const data = group.data;
    let run = -1;
    for (let r = 0; r <= data.length; r++) {
      const inside = r < data.length && orders.has(data.groups[r]);
      if (inside && run < 0) {
        run = r;
        members.push({ group, row: r });
        cuts.set(group, cuts.get(group) ?? new Set());
        cut(group, r);
      } else if (!inside && run >= 0) {
        cut(group, r);
        run = -1;
      } else if (inside && data.groups[r] !== data.groups[r - 1]) {
        cut(group, r);
        members.push({ group, row: r });
      }
    }
  }
  if (members.length === 0) return { cuts, members: false };
  const keys = groups.withOrders(orders);
  for (const member of members) {
    let placed = false;
    for (let g = 0; g < table.groupCount && !placed; g++) {
      const group = table.groupAt(g);
      const data = group.data;
      for (let r = 0; r < data.length; r++) {
        if (orders.has(data.groups[r])) continue;
        if (compareRowKeys(member.group.data, member.row, data, r, keys) < 0) {
          if (r > 0 && !orders.has(data.groups[r - 1])) cut(group, r);
          placed = true;
          break;
        }
      }
    }
  }
  return { cuts, members: true };
}

/** The cuts as they compare: the cuts of each row group by its handle */
function comparable(result: { cuts: Map<RowGroup, Set<number>>; members: boolean }) {
  return {
    members: result.members,
    cuts: [...result.cuts]
      .map(([group, rows]) => [group.handle, [...rows].sort((a, b) => a - b)] as const)
      .sort((a, b) => a[0] - b[0]),
  };
}

const COLUMNS: TableColumns = Object.freeze({
  shape: 'shape',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
});
const GROUPS = ['g0', 'g1', 'g2', 'g3', 'g4'];
/** The handle of the k-th group (the user of the tables gives the handles of groups) */
const groupHandle = (k: number): GroupRef => 100 + k;

/** Tables of one table of `n` rows in its order, and five groups whose keys are among them */
function setup(n: number) {
  const store = new TablesStore({ columns: COLUMNS });
  const builder = createPageDataBuilder({ columns: COLUMNS, targetRows: 64 });
  for (let i = 0; i < n; i++) {
    builder.addRow({
      id: `r${i}`,
      key: `k${String(i).padStart(5, '0')}`,
      values: { shape: { name: '', depth: 0, points: [i, 0] } },
    });
  }
  store.addPages('rows', builder.finish());
  store.addQueuedPages();
  GROUPS.forEach((id, k) => {
    store.writeGroups({
      groups: Int32Array.of(groupHandle(k)),
      fields: new Map([
        ['id', [id]],
        ['parent', ['rows']],
        // A key among the keys of the rows
        ['key', [`k${String(k * 100 + 50).padStart(5, '0')}`]],
      ]),
    });
  });
  store.flushVersions();
  return store;
}

/** The handles of rows by their ids */
function handlesOf(store: TablesStore, ids: readonly string[]): Int32Array {
  return store.allocateRowRefs(byteColumnFromStrings([...ids]));
}

describe('groupRunCuts', () => {
  it('cuts the row groups as reading every row of the table cuts them', () => {
    for (const seed of [1, 2, 3, 4]) {
      const random = seededRandom(seed);
      const store = setup(600);
      const key = () => `k${String(Math.floor(random() * 700)).padStart(5, '0')}`;
      for (let step = 0; step < 60; step++) {
        // Rows there
        const there: number[] = [];
        const cursor = store.scan({ tableIds: ['rows'] });
        for (let batch = cursor.next(); batch; batch = cursor.next()) there.push(...batch);
        const handles = Int32Array.from(
          new Set(Array.from({ length: 8 }, () => there[Math.floor(random() * there.length)])),
        );
        const r = random();
        let fields: Map<RowField, unknown[]> = new Map();
        let deleted: Uint8Array | undefined;
        if (r < 0.5) {
          fields = new Map<RowField, unknown[]>([
            ['parent', Array.from(handles, () => GROUPS[Math.floor(random() * GROUPS.length)])],
            ['key', Array.from(handles, () => key())],
          ]);
        } else if (r < 0.65) {
          fields = new Map<RowField, unknown[]>([['parent', Array.from(handles, () => 'rows')]]);
        } else if (r < 0.75) {
          deleted = new Uint8Array(handles.length).fill(1);
        } else {
          fields = new Map<RowField, unknown[]>([['key', Array.from(handles, () => key())]]);
        }
        store.writeRows({ rows: handles, fields, deleted });
        if (step % 3 === 0) {
          store.addQueuedPages();
          store.flushVersions();
        }
        // New keys for some groups, compared before they go in
        const orders = new Map<GroupRef, string>();
        for (const id of GROUPS) {
          if (random() < 0.4) orders.set(store.groups.handleOfId(id), key());
        }
        const table = store.rowTable('rows') as RowTable;
        expect(comparable(groupRunCuts(table, orders, table.groupKeys)), `seed ${seed}`).toEqual(
          comparable(referenceCuts(table, orders, table.groupKeys)),
        );
        // Sometimes the keys go in, their versions made now or later
        if (orders.size > 0 && random() < 0.4) {
          store.writeGroups({
            groups: Int32Array.from(orders.keys()),
            fields: new Map([['key', [...orders.values()]]]),
          });
          if (random() < 0.5) store.flushVersions();
        }
      }
    }
  });

  it('reads the row groups around the members, not every row of the table', () => {
    const counts: number[] = [];
    // The pages of 64 rows the table is built of stay so once their rows are cut again
    pageWork.targetRows = 64;
    try {
      for (const n of [2_000, 20_000]) {
        const store = setup(n);
        // 20 members spread over the table, in their group once its next versions are made
        const handles = handlesOf(
          store,
          Array.from({ length: 20 }, (_, k) => `r${Math.floor((k * n) / 20)}`),
        );
        store.writeRows({
          rows: handles,
          fields: new Map<RowField, unknown[]>([
            ['parent', Array.from(handles, () => 'g1')],
            ['key', Array.from(handles, (_, k) => `m${k}`)],
          ]),
        });
        store.flushVersions();
        const table = store.rowTable('rows') as RowTable;
        const orders = new Map([[store.groups.handleOfId('g1'), 'k00000']]);
        const spy = vi.spyOn(table, 'groupAt');
        expect(groupRunCuts(table, orders, table.groupKeys).members).toBe(true);
        counts.push(spy.mock.calls.length);
        spy.mockRestore();
      }
    } finally {
      pageWork.targetRows = DEFAULT_TARGET_ROWS;
    }
    // The row groups are read by searches: a few more for ten times as many
    expect(counts[1]).toBeLessThanOrEqual(counts[0] * 2);
  });
});

describe('the pieces of a row group cut for a group given a new key', () => {
  it('are each one group, larger than a page of the targets', () => {
    // The row group stays one group past the size of a page of the targets
    pageWork.targetRows = Number.MAX_SAFE_INTEGER;
    pageWork.targetVertices = Number.MAX_SAFE_INTEGER;
    try {
      const n = 12_000;
      const store = new TablesStore({ columns: COLUMNS });
      const builder = createPageDataBuilder({
        columns: COLUMNS,
        targetRows: Number.MAX_SAFE_INTEGER,
        targetVertices: Number.MAX_SAFE_INTEGER,
      });
      for (let i = 0; i < n; i++) {
        builder.addRow({
          id: `r${i}`,
          key: `k${String(i).padStart(5, '0')}`,
          values: { shape: { name: '', depth: 0, points: [i, 0] } },
        });
      }
      store.addPages('rows', builder.finish());
      store.addQueuedPages();
      store.writeGroups({
        groups: Int32Array.of(groupHandle(1)),
        fields: new Map([
          ['id', ['g1']],
          ['parent', ['rows']],
          ['key', ['k06000']],
        ]),
      });
      // Two members of the group, in the middle of the rows once the next version is made
      const members = handlesOf(store, ['r10', 'r20']);
      store.writeRows({
        rows: members,
        fields: new Map<RowField, unknown[]>([
          ['parent', ['g1', 'g1']],
          ['key', ['m0', 'm1']],
        ]),
      });
      store.flushVersions();
      const table = store.rowTable('rows') as RowTable;
      expect(table.groupCount).toBe(1);
      // A new key of the group cuts the group around its members: pieces of about 6,000 rows,
      // past the rows of a page of the targets (5,120)
      store.writeGroups({
        groups: Int32Array.of(groupHandle(1)),
        fields: new Map([['key', ['k00500']]]),
      });
      store.flushVersions();
      let rows = 0;
      for (let g = 0; g < table.groupCount; g++) rows += table.groupAt(g).data.length;
      expect(rows).toBe(n);
      const handles = handlesOf(
        store,
        Array.from({ length: n }, (_, i) => `r${i}`),
      );
      for (const handle of handles) expect(store.findPlace(handle)).toBe(true);
    } finally {
      pageWork.targetRows = DEFAULT_TARGET_ROWS;
      pageWork.targetVertices = DEFAULT_TARGET_VERTICES;
    }
  });
});
