// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The keys the rows hold in a `struct` column (`Tables.listKeys`)
 *
 * - The keys of the rows of the pages, of the keys written in place, of the rows of the delta and
 *   of the new rows not in a page yet; not a key taken off every row that held it, nor the keys
 *   of a row deleted when no row is given
 * - The keys of the rows given (a deleted row the tables still hold with the keys it had), or of
 *   every row of every table when none is given
 * - A column that is not a `struct` column is refused
 * - Read without making an object per row, and without reading more rows than the pages times
 *   the keys when every row holds every key
 */

import { describe, expect, it, vi } from 'vitest';
import { createPageBuilder } from '../row-blocks/row-group-builder.js';
import { CREATE_GROUP_MIN_ROWS } from './new-rows.js';
import { rowHoldsKey, rowProperties } from './row-group-read.js';
import type { TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';

// What looks whether a row holds a key, and what makes the object of a row, are counted
vi.mock('./row-group-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./row-group-read.js')>();
  return {
    ...actual,
    rowHoldsKey: vi.fn(actual.rowHoldsKey),
    rowProperties: vi.fn(actual.rowProperties),
  };
});

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  fid: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});

const TABLE = '0000000000000-1';
const OTHER = '0000000000000-2';

/** A point */
function point(x: number) {
  return { name: 'Point', depth: 0 as const, points: [x, x] };
}

/** Tables of rows in pages, each with the keys given */
function tablesOf(rows: ReadonlyArray<Readonly<Record<string, unknown>>>, table = TABLE) {
  const made = createTables({ columns: COLUMNS });
  const builder = createPageBuilder({ columns: COLUMNS });
  rows.forEach((properties, i) => {
    builder.addRow({
      id: `r${i}`,
      key: `K${String(i).padStart(6, '0')}`,
      values: { geometry: point(i), fid: `f${i % 10}`, properties },
    });
  });
  made.writer.addPages(table, builder.finish());
  listPages(made.tables).addQueuedPages();
  const refs = rows.map((_, i) => made.tables.getRowRef(`r${i}`) as number);
  return { ...made, refs };
}

/** The keys listed, sorted */
function sorted(keys: string[]): string[] {
  return [...keys].sort();
}

describe('the keys of a struct column', () => {
  it('lists the keys the rows of the pages hold, each once', () => {
    const { tables } = tablesOf([{ a: 1, b: 'x' }, { b: 'y', c: null }, {}]);
    expect(sorted(tables.listKeys('properties'))).toEqual(['a', 'b', 'c']);
  });

  it('lists a key written in place, and leaves out a key taken off every row that held it', () => {
    const { tables, writer, refs } = tablesOf([{ a: 1 }, { a: 2, b: 3 }, { a: 4 }]);
    writer.writeRows({
      rows: Int32Array.of(refs[0], refs[1]),
      fields: new Map([
        ['properties:c', [true, undefined]],
        ['properties:b', [undefined, undefined]],
      ]),
    });
    // The page still names the key b: no row holds it any more
    expect(sorted(tables.listKeys('properties'))).toEqual(['a', 'c']);
    // A key written in place on a row and taken off again
    writer.writeRows({
      rows: Int32Array.of(refs[0]),
      fields: new Map([['properties:c', [undefined]]]),
    });
    expect(sorted(tables.listKeys('properties'))).toEqual(['a']);
  });

  it('leaves out the keys of a row deleted, and lists them again once it is put back', () => {
    const { tables, writer, refs } = tablesOf([{ a: 1 }, { d: 1 }]);
    const token = writer.createRestoreToken();
    writer.writeRows(
      { rows: Int32Array.of(refs[1]), fields: new Map(), deleted: Uint8Array.of(1) },
      { restoreToken: token },
    );
    expect(sorted(tables.listKeys('properties'))).toEqual(['a']);
    writer.writeRows({
      rows: Int32Array.of(refs[1]),
      fields: new Map(),
      deleted: Uint8Array.of(0),
    });
    expect(sorted(tables.listKeys('properties'))).toEqual(['a', 'd']);
  });

  it('lists the keys of the rows of the delta: a row moved there and a few new rows', () => {
    const { tables, writer, refs } = tablesOf([{ a: 1 }, { b: 1 }]);
    // A new key moves the row to the delta, with a key of its own
    writer.writeRows({
      rows: Int32Array.of(refs[0]),
      fields: new Map<string, unknown[]>([
        ['key', ['K9']],
        ['properties:moved', [1]],
      ]),
    });
    const [fresh] = writer.allocateRowRefs(byteColumnOf(['n0']));
    writer.writeRows({
      rows: Int32Array.of(fresh),
      fields: new Map<string, unknown[]>([
        ['parent', [OTHER]],
        ['key', ['K0']],
        ['geometry', [point(0)]],
        ['properties:fresh', ['x']],
      ]),
    });
    const pages = listPages(tables) as TablesStore;
    expect(pages.deltaRowCount()).toBe(2);
    expect(sorted(tables.listKeys('properties'))).toEqual(['a', 'b', 'fresh', 'moved']);
    // The row moved holds no key b; the row left in its page holds b only
    expect(sorted(tables.listKeys('properties', Int32Array.of(refs[0])))).toEqual(['a', 'moved']);
  });

  it(`lists the keys of ${CREATE_GROUP_MIN_ROWS} new rows and more not in a page yet`, () => {
    const { tables, writer } = tablesOf([{ a: 1 }]);
    const count = CREATE_GROUP_MIN_ROWS + 6;
    const ids = Array.from({ length: count }, (_, i) => `n${i}`);
    const fresh = writer.allocateRowRefs(byteColumnOf(ids));
    writer.writeRows({
      rows: fresh,
      fields: new Map<string, unknown[]>([
        ['parent', ids.map(() => OTHER)],
        ['key', ids.map((_, i) => `K${String(i).padStart(4, '0')}`)],
        ['geometry', ids.map((_, i) => point(i))],
        ['properties:created', ids.map((_, i) => (i === count - 1 ? 'last' : undefined))],
      ]),
    });
    const pages = listPages(tables) as TablesStore;
    expect(pages.hasPendingWork).toBe(true);
    expect(pages.rowTable(OTHER)?.groupCount ?? 0).toBe(0);
    expect(sorted(tables.listKeys('properties'))).toEqual(['a', 'created']);
    expect(tables.listKeys('properties', fresh.subarray(0, 3))).toEqual([]);
    expect(tables.listKeys('properties', fresh.subarray(count - 1))).toEqual(['created']);
    // Once they are taken into pages
    pages.addQueuedPages();
    expect(pages.rowTable(OTHER)?.groupCount ?? 0).toBeGreaterThan(0);
    expect(sorted(tables.listKeys('properties'))).toEqual(['a', 'created']);
  });

  it('lists the keys of the rows given only: the keys a deleted row the tables hold had, none of a row not there', () => {
    const { tables, writer, refs } = tablesOf([{ a: 1 }, { b: 1 }, { c: 1 }]);
    writer.writeRows({
      rows: Int32Array.of(refs[2]),
      fields: new Map(),
      deleted: Uint8Array.of(1),
    });
    expect(tables.listKeys('properties', Int32Array.of(refs[1]))).toEqual(['b']);
    expect(tables.listKeys('properties', Int32Array.of(refs[2]))).toEqual(['c']);
    expect(tables.listKeys('properties', Int32Array.of(9999))).toEqual([]);
    expect(sorted(tables.listKeys('properties', Int32Array.of(refs[0], refs[1], refs[2])))).toEqual(
      ['a', 'b', 'c'],
    );
    // The rows not given: the deleted row is left out
    expect(sorted(tables.listKeys('properties'))).toEqual(['a', 'b']);
    expect(tables.listKeys('properties', new Int32Array(0))).toEqual([]);
  });

  it('lists nothing for tables of no row', () => {
    const { tables } = createTables({ columns: COLUMNS });
    expect(tables.listKeys('properties')).toEqual([]);
  });

  it('refuses a column that is not a struct column', () => {
    const { tables } = tablesOf([{ a: 1 }]);
    for (const column of ['fid', 'look', 'geometry', 'pinned', 'parent', 'none', 'properties:a']) {
      expect(() => tables.listKeys(column)).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
    }
  });

  it('calls beforeRead first', () => {
    let reads = 0;
    const { tables } = createTables({
      columns: COLUMNS,
      beforeRead: () => {
        reads++;
      },
    });
    tables.listKeys('properties');
    expect(reads).toBe(1);
  });
});

describe('the keys read without reading every row', () => {
  /** Tables of rows that all hold the same keys */
  function sameKeys(count: number, keys: number) {
    const properties: Record<string, number> = {};
    for (let k = 0; k < keys; k++) properties[`k${k}`] = k;
    return tablesOf(Array.from({ length: count }, () => properties));
  }

  it('looks at no more rows than the pages times the keys, whatever the number of rows', () => {
    const looked: number[] = [];
    for (const count of [5_000, 20_000]) {
      const keys = 8;
      const { tables } = sameKeys(count, keys);
      const pages = listPages(tables) as TablesStore;
      const groups = pages.rowTable(TABLE)?.groupCount ?? 0;
      vi.mocked(rowHoldsKey).mockClear();
      vi.mocked(rowProperties).mockClear();
      expect(tables.listKeys('properties')).toHaveLength(keys);
      const calls = vi.mocked(rowHoldsKey).mock.calls.length;
      expect(calls).toBeLessThanOrEqual(groups * keys);
      // No object of a row is made
      expect(vi.mocked(rowProperties)).not.toHaveBeenCalled();
      looked.push(calls);
    }
    // A key found in a page is not looked for again: as many rows for four times the rows
    expect(looked[0]).toBe(looked[1]);
  });

  it('makes no object of a row for the rows given', () => {
    const { tables, refs } = sameKeys(2_000, 4);
    vi.mocked(rowProperties).mockClear();
    expect(tables.listKeys('properties', Int32Array.from(refs))).toHaveLength(4);
    expect(vi.mocked(rowProperties)).not.toHaveBeenCalled();
  });
});

/** A column of ids, as `allocateRowRefs` takes it */
function byteColumnOf(ids: readonly string[]) {
  const encoder = new TextEncoder();
  const parts = ids.map((id) => encoder.encode(id));
  const offsets = new Int32Array(parts.length + 1);
  for (let i = 0; i < parts.length; i++) offsets[i + 1] = offsets[i] + parts[i].length;
  const bytes = new Uint8Array(offsets[parts.length]);
  parts.forEach((part, i) => {
    bytes.set(part, offsets[i]);
  });
  return { offsets, bytes };
}
