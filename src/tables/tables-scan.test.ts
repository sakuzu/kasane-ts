// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A scan of the tables (`TablesStore.scan`) reads the rows of a table in its order a batch at a
 * time, the deleted rows left out, and starts after a row when it is given one: the tables before
 * its table are not read, and its table is read from the row that follows it.
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { describe, expect, it } from 'vitest';
import { createPageDataBuilder } from '../row-blocks/row-group-builder.js';
import type { TableColumns } from './row-values.js';
import { TablesStore } from './tables-store.js';
import type { RowRef } from './types.js';

const COLUMNS: TableColumns = Object.freeze({
  shape: 'shape',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
});

/** Tables of the tables given, each of `n` rows named by the table and their number */
function setup(tableIds: readonly string[], n: number): TablesStore {
  const store = new TablesStore({ columns: COLUMNS });
  for (const tableId of tableIds) {
    const builder = createPageDataBuilder({ columns: COLUMNS, targetRows: 16 });
    for (let i = 0; i < n; i++) {
      builder.addRow({
        id: `${tableId}${i}`,
        key: `k${String(i).padStart(5, '0')}`,
        values: { shape: { name: '', depth: 0, points: [i, 0] } },
      });
    }
    store.addPages(tableId, builder.finish());
  }
  store.addQueuedPages();
  return store;
}

/** The handle of a row by its id */
function handleOf(store: TablesStore, id: string): RowRef {
  return store.allocateRowRefs(byteColumnFromStrings([id]))[0];
}

/** Every batch of a scan, as the ids of their rows */
function scanned(
  store: TablesStore,
  options: Parameters<TablesStore['scan']>[0],
  after?: RowRef,
): string[][] {
  const out: string[][] = [];
  const cursor = store.scan(options, after);
  for (let batch = cursor.next(); batch; batch = cursor.next()) {
    out.push(Array.from(batch, (handle) => store.ids.idOf(handle) as string));
  }
  return out;
}

describe('a scan of the tables', () => {
  it('reads the rows of each table in its order, a batch at a time, the deleted rows left out', () => {
    const store = setup(['a', 'b'], 40);
    store.writeRows({
      rows: Int32Array.of(handleOf(store, 'a3'), handleOf(store, 'b0')),
      fields: new Map(),
      deleted: Uint8Array.of(1, 1),
    });
    const batches = scanned(store, { tableIds: ['a', 'b'], batchSize: 25 });
    expect(batches.map((batch) => batch.length)).toEqual([25, 25, 25, 3]);
    const rows = batches.flat();
    expect(rows).toEqual([
      ...Array.from({ length: 40 }, (_, i) => `a${i}`).filter((id) => id !== 'a3'),
      ...Array.from({ length: 40 }, (_, i) => `b${i}`).filter((id) => id !== 'b0'),
    ]);
  });

  it('reads every row in one batch for an infinite batch, and makes no array larger than its rows', () => {
    const store = setup(['a', 'b'], 1500);
    const infinite = scanned(store, { tableIds: ['a', 'b'], batchSize: Infinity });
    expect(infinite.map((batch) => batch.length)).toEqual([3000]);
    const cursor = store.scan({ tableIds: ['a'], batchSize: 1e9 });
    const batch = cursor.next();
    expect(batch?.length).toBe(1500);
    expect(batch?.buffer.byteLength).toBe(1500 * 4);
    expect(cursor.next()).toBeNull();
  });

  it('does not read in a later batch a row deleted while it reads', () => {
    const store = setup(['a'], 10);
    const cursor = store.scan({ tableIds: ['a'], batchSize: 4 });
    const first = Array.from(cursor.next() ?? [], (handle) => store.ids.idOf(handle));
    expect(first).toEqual(['a0', 'a1', 'a2', 'a3']);
    store.writeRows({
      rows: Int32Array.of(handleOf(store, 'a5'), handleOf(store, 'a1')),
      fields: new Map(),
      deleted: Uint8Array.of(1, 1),
    });
    const rest: string[] = [];
    for (let batch = cursor.next(); batch; batch = cursor.next()) {
      for (const handle of batch) rest.push(store.ids.idOf(handle) as string);
    }
    expect(rest).toEqual(['a4', 'a6', 'a7', 'a8', 'a9']);
  });

  it('starts after a row: the tables before its table are not read', () => {
    const store = setup(['a', 'b', 'c'], 10);
    const rows = scanned(store, { tableIds: ['a', 'b', 'c'] }, handleOf(store, 'b6')).flat();
    expect(rows).toEqual(['b7', 'b8', 'b9', ...Array.from({ length: 10 }, (_, i) => `c${i}`)]);
    // The last row of a table: the next table from its first row
    expect(scanned(store, { tableIds: ['a', 'b'] }, handleOf(store, 'a9')).flat()).toEqual(
      Array.from({ length: 10 }, (_, i) => `b${i}`),
    );
  });

  it('starts after a deleted row at its place', () => {
    const store = setup(['a'], 10);
    const row = handleOf(store, 'a4');
    store.writeRows({ rows: Int32Array.of(row), fields: new Map(), deleted: Uint8Array.of(1) });
    expect(scanned(store, { tableIds: ['a'] }, row).flat()).toEqual(['a5', 'a6', 'a7', 'a8', 'a9']);
  });

  it('reads nothing after a row of a table not read, or a row that is not there', () => {
    const store = setup(['a', 'b'], 5);
    expect(scanned(store, { tableIds: ['b'] }, handleOf(store, 'a1'))).toEqual([]);
    expect(scanned(store, { tableIds: ['a', 'b'] }, handleOf(store, 'none'))).toEqual([]);
  });

  it('starts after a row in the rows a box finds, and reads nothing after a row it does not find', () => {
    const store = setup(['a', 'b'], 10);
    const bbox = [2, -1, 6, 1] as [number, number, number, number];
    expect(scanned(store, { tableIds: ['a', 'b'], bbox }).flat()).toEqual([
      'a2',
      'a3',
      'a4',
      'a5',
      'a6',
      'b2',
      'b3',
      'b4',
      'b5',
      'b6',
    ]);
    expect(scanned(store, { tableIds: ['a', 'b'], bbox }, handleOf(store, 'a5')).flat()).toEqual([
      'a6',
      'b2',
      'b3',
      'b4',
      'b5',
      'b6',
    ]);
    expect(scanned(store, { tableIds: ['a', 'b'], bbox }, handleOf(store, 'a8'))).toEqual([]);
  });
});
