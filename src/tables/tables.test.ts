// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The tables as they are handed out (`createTables`): the reading side, the view of a table, and
 * what the side that draws reads of them (`listPages`)
 *
 * - The reading side finds a row by its id, reads its values (its place, a shape, a whole value, a
 *   key of a keyed column, a flag) and the view of its table, and scans the rows
 * - A read of values reads the fields named only: not the other keys of a keyed column, nor the
 *   other columns
 * - The key of a group is read from the reading side, whether its table holds rows or not, and a
 *   new key is read at once
 * - Every read through the reading side calls `beforeRead` first
 * - `listPages` gives the pages of tables made by `createTables`, and refuses others
 */

import { readValue } from '@sakuzu/tabane/columns';
import { describe, expect, it, vi } from 'vitest';
import { KasaneError } from '../kasane-error.js';
import { createPageBuilder } from '../row-blocks/row-group-builder.js';
import type { TableColumns } from './row-values.js';
import { createTables, listPages, type Tables } from './tables.js';

// What reads a value of a column of a page is counted
vi.mock('@sakuzu/tabane/columns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sakuzu/tabane/columns')>();
  return { ...actual, readValue: vi.fn(actual.readValue) };
});

// A whole column the tables keep (`'tables'`) is declared: tables without one cannot take in pages
// yet (the numbers of its values are read from every page taken in)
const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  fid: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});

const TABLE = '0000000000000-1';

/** The pages of the building of the README and of a second row */
function pages() {
  const builder = createPageBuilder({ columns: COLUMNS });
  builder.addRow({
    id: '1AAAAAAAAAAAA-1',
    key: 'V1111',
    values: {
      geometry: { name: 'Point', depth: 0, points: [139.7671, 35.6812] },
      fid: 'b1',
      properties: { name: 'Building 1', height: 12.5 },
      pinned: true,
    },
  });
  builder.addRow({
    id: '1AAAAAAAAAAAA-2',
    key: 'V1112',
    values: { geometry: { name: 'Point', depth: 0, points: [139.7675, 35.6815] }, fid: 'b2' },
  });
  return builder.finish();
}

/** Tables of the two rows, read in */
function tablesOfTwoRows(beforeRead?: () => void) {
  const made = createTables({ columns: COLUMNS, ...(beforeRead && { beforeRead }) });
  made.writer.addPages(TABLE, pages());
  listPages(made.tables).addQueuedPages();
  return made;
}

describe('the reading side of the tables', () => {
  it('finds a row by its id and reads its values', () => {
    const { tables } = tablesOfTwoRows();
    const row = tables.getRowRef('1AAAAAAAAAAAA-1');
    expect(row).toBeTypeOf('number');
    expect(tables.getRowId(row as number)).toBe('1AAAAAAAAAAAA-1');
    expect(tables.getRowRef('unknown')).toBeUndefined();
    const fields = ['parent', 'key', 'geometry', 'fid', 'properties:height', 'pinned'];
    const read = tables.readValues(Int32Array.of(row as number), [...fields, 'deleted']);
    expect(Object.fromEntries([...read.fields].map(([field, [value]]) => [field, value]))).toEqual({
      parent: TABLE,
      key: 'V1111',
      geometry: { name: 'Point', depth: 0, points: [139.7671, 35.6812] },
      fid: 'b1',
      'properties:height': 12.5,
      pinned: true,
    });
    expect([...(read.deleted ?? [])]).toEqual([0]);
  });

  it('reads a table through its view, and scans the rows', () => {
    const { tables } = tablesOfTwoRows();
    const view = tables.get(TABLE);
    expect(view?.tableId).toBe(TABLE);
    expect(view?.rowCount).toBe(2);
    expect(view?.itemCount).toBe(2);
    const rows = [...(view?.listRowRefs(0, 10) ?? [])].map((row) => tables.getRowId(row));
    expect(rows).toEqual(['1AAAAAAAAAAAA-1', '1AAAAAAAAAAAA-2']);
    const visible = view?.listVisibleRowRefs([139.767, 35.681, 139.7672, 35.6813]) ?? [];
    expect([...visible].map((row) => tables.getRowId(row))).toEqual(['1AAAAAAAAAAAA-1']);
    expect(tables.get('none')).toBeUndefined();
    const batches = [...tables.scan({ tableIds: [TABLE], batchSize: 1 })];
    expect(batches.map((batch) => batch.length)).toEqual([1, 1]);
  });

  it('reads the deletion of the rows only when it is asked for', () => {
    const { tables, writer } = tablesOfTwoRows();
    const row = tables.getRowRef('1AAAAAAAAAAAA-2') as number;
    writer.writeRows({ rows: Int32Array.of(row), fields: new Map(), deleted: Uint8Array.of(1) });
    expect(tables.readValues(Int32Array.of(row, 999), ['key']).deleted).toBeUndefined();
    expect([...(tables.readValues(Int32Array.of(row, 999), ['deleted']).deleted ?? [])]).toEqual([
      1, 1,
    ]);
  });

  it('refuses a column named by a fixed field, by an empty name or by a name that holds a colon', () => {
    for (const name of ['parent', 'key', 'deleted', 'a:b', '']) {
      expect(() => createTables({ columns: { [name]: 'flag' } })).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
    }
    for (const name of ['id', 'parent', 'key', 'deleted', 'a:b', '']) {
      expect(() => createTables({ columns: COLUMNS, groupColumns: { [name]: 'flag' } })).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
    }
    expect(() =>
      createTables({ columns: COLUMNS, groupColumns: { hidden: 'flag' } }),
    ).not.toThrow();
  });

  it('refuses a column declared with a type that is not one of a column', () => {
    for (const declared of [
      'whole',
      'keyed',
      { kind: 'whole', dictionary: 'tables' },
      { type: 'value', dictionary: 'block' },
      { type: 'struct', dictionary: 'page' },
      null,
    ]) {
      const columns = { shape: 'shape', other: declared } as unknown as TableColumns;
      expect(() => createTables({ columns })).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
    }
  });

  it('scans once what a call returns, calling beforeRead before each batch', () => {
    let reads = 0;
    const { tables } = tablesOfTwoRows(() => {
      reads++;
    });
    const scan = tables.scan({ tableIds: [TABLE], batchSize: 1 });
    expect(reads).toBe(1);
    const counts: number[] = [];
    for (const batch of scan) counts.push(reads, batch.length);
    // A read for each of the two batches, and one that finds no batch left
    expect(counts).toEqual([2, 1, 3, 1]);
    expect(reads).toBe(4);
    expect([...scan]).toEqual([]);
  });

  it('reads the key of a group, whether its table holds rows or not', () => {
    const { tables, writer } = createTables({ columns: COLUMNS });
    writer.writeGroups({
      groups: Int32Array.of(1),
      fields: new Map([
        ['id', ['g']],
        ['parent', ['empty']],
        ['key', ['k1']],
      ]),
    });
    const group = tables.getGroupRef('g') as number;
    expect(tables.getGroupId(group)).toBe('g');
    expect(tables.get('empty')).toBeUndefined();
    expect(tables.getGroupKey(group)).toBe('k1');
    writer.writeGroups({ groups: Int32Array.of(group), fields: new Map([['key', ['k2']]]) });
    expect(tables.getGroupKey(group)).toBe('k2');
    expect(tables.getGroupKey(group + 100)).toBeUndefined();
  });

  it('calls beforeRead before each read', () => {
    let reads = 0;
    const { tables } = tablesOfTwoRows(() => {
      reads++;
    });
    const view = tables.get(TABLE) as NonNullable<ReturnType<Tables['get']>>;
    void view.rowCount;
    tables.getRowRef('1AAAAAAAAAAAA-1');
    tables.getGroupKey(0);
    expect(reads).toBe(4);
  });
});

describe('a read of the fields named', () => {
  /** Tables of rows of many keys of the keyed column */
  function rowsOfManyKeys(count: number, keys: number) {
    const builder = createPageBuilder({ columns: COLUMNS });
    for (let i = 0; i < count; i++) {
      const properties: Record<string, number> = {};
      for (let k = 0; k < keys; k++) properties[`k${k}`] = i * 100 + k;
      builder.addRow({
        id: `1AAAAAAAAAAAA-${i + 1}`,
        key: `V${String(i).padStart(4, '0')}`,
        values: {
          geometry: { name: 'Point', depth: 0, points: [i, i] },
          fid: `f${i}`,
          properties,
          pinned: i % 2 === 0,
        },
      });
    }
    const made = createTables({ columns: COLUMNS });
    made.writer.addPages(TABLE, builder.finish());
    listPages(made.tables).addQueuedPages();
    const rows = Int32Array.from(
      { length: count },
      (_, i) => made.tables.getRowRef(`1AAAAAAAAAAAA-${i + 1}`) as number,
    );
    return { ...made, rows };
  }

  it('reads one key of the keyed column of a row of many keys, not the others', () => {
    const { tables, rows } = rowsOfManyKeys(50, 40);
    vi.mocked(readValue).mockClear();
    const read = tables.readValues(rows, ['properties:k7']);
    expect(read.fields.get('properties:k7')).toEqual(
      Array.from({ length: 50 }, (_, i) => i * 100 + 7),
    );
    // One value read per row: the key named
    expect(vi.mocked(readValue)).toHaveBeenCalledTimes(50);
  });

  it('reads no value of the keyed column for the other columns', () => {
    const { tables, rows } = rowsOfManyKeys(50, 40);
    vi.mocked(readValue).mockClear();
    const read = tables.readValues(rows, ['geometry', 'fid', 'pinned', 'parent', 'key']);
    expect(read.fields.get('fid')?.[3]).toBe('f3');
    expect(read.fields.get('pinned')?.slice(0, 2)).toEqual([true, false]);
    expect(read.fields.get('geometry')?.[2]).toEqual({ name: 'Point', depth: 0, points: [2, 2] });
    expect(vi.mocked(readValue)).toHaveBeenCalledTimes(0);
    // The keyed column named whole reads every key of the row
    const whole = tables.readValues(rows.subarray(0, 1), ['properties']);
    expect(Object.keys(whole.fields.get('properties')?.[0] as object)).toHaveLength(40);
  });
});

describe('a row deleted and kept, written not deleted', () => {
  /** Tables of the two rows, the second deleted and kept by a token */
  function deletedRow() {
    const made = tablesOfTwoRows();
    const row = made.tables.getRowRef('1AAAAAAAAAAAA-2') as number;
    const token = made.writer.createRestoreToken();
    made.writer.writeRows(
      { rows: Int32Array.of(row), fields: new Map(), deleted: Uint8Array.of(1) },
      { restoreToken: token },
    );
    return { ...made, row };
  }

  it('comes back at its place', () => {
    const { tables, writer, row } = deletedRow();
    const write = writer.writeRows({
      rows: Int32Array.of(row),
      fields: new Map(),
      deleted: Uint8Array.of(0),
    });
    expect([...(write.rows.tables.get(TABLE)?.created ?? [])]).toEqual([row]);
    expect(tables.getRowRef('1AAAAAAAAAAAA-2')).toBe(row);
    expect(tables.readValues(Int32Array.of(row), ['key']).fields.get('key')).toEqual(['V1112']);
  });

  it('comes back at the place written with it: at another key, in a group', () => {
    const { tables, writer, row } = deletedRow();
    writer.writeGroups({
      groups: Int32Array.of(1),
      fields: new Map([
        ['id', ['g']],
        ['parent', [TABLE]],
        ['key', ['V1113']],
      ]),
    });
    const write = writer.writeRows({
      rows: Int32Array.of(row),
      fields: new Map([
        ['parent', ['g']],
        ['key', ['V0']],
      ]),
      deleted: Uint8Array.of(0),
    });
    expect([...(write.rows.tables.get(TABLE)?.created ?? [])]).toEqual([row]);
    expect(tables.getRowRef('1AAAAAAAAAAAA-2')).toBe(row);
    const read = tables.readValues(Int32Array.of(row), ['parent', 'key', 'deleted']);
    expect(read.fields.get('parent')).toEqual(['g']);
    expect(read.fields.get('key')).toEqual(['V0']);
    expect([...(read.deleted ?? [])]).toEqual([0]);
  });

  it('stays deleted when it is written deleted', () => {
    const { tables, writer, row } = deletedRow();
    writer.writeRows({
      rows: Int32Array.of(row),
      fields: new Map([['key', ['V0']]]),
      deleted: Uint8Array.of(1),
    });
    expect(tables.getRowRef('1AAAAAAAAAAAA-2')).toBeUndefined();
    const read = tables.readValues(Int32Array.of(row), ['key', 'deleted']);
    expect([...(read.deleted ?? [])]).toEqual([1]);
    expect(read.fields.get('key')).toEqual(['V0']);
  });

  it('is made again as a new row when its deletion is not written, which needs a parent', () => {
    const { tables, writer, row } = deletedRow();
    expect(() =>
      writer.writeRows({ rows: Int32Array.of(row), fields: new Map([['key', ['V0']]]) }),
    ).toThrow(/needs parent/);
    expect(tables.getRowRef('1AAAAAAAAAAAA-2')).toBeUndefined();
    expect([...(tables.readValues(Int32Array.of(row), ['deleted']).deleted ?? [])]).toEqual([1]);
  });
});

describe('listPages', () => {
  it('refuses tables not made by createTables', () => {
    const { tables } = createTables({ columns: COLUMNS });
    expect(listPages(tables).revision).toBeTypeOf('number');
    expect(() => listPages({ ...tables })).toThrow(KasaneError);
  });
});
