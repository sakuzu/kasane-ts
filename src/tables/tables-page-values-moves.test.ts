// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The `value` columns each page keeps, as rows move and pages are merged and checked
 *
 * - A row moved to the delta is built again of its values made for the move: no value is kept on
 *   the column of its page; so are the rows of the pages built again of a version, rows written in
 *   place among them, and nothing is kept on any page they come from
 * - Pages merged that share values, an object of another order of keys among them, each source
 *   numbering them its own way, hold each value once
 * - A field declared to place a row again, written a value of the same canonical bytes (an object
 *   of another order of keys), leaves the row in place
 * - The bits of the state a value gives a row are read on a page of more than 255 values
 * - A page given or merged whose value column is not of its form is refused; a merge folds a value
 *   a source holds twice into one, as its sources are pages the tables checked
 */

import { describe, expect, it } from 'vitest';
import { pageValue } from '../row-blocks/page-values.js';
import { rowColumnLayoutOf } from '../row-blocks/row-columns.js';
import { createPageBuilder, createPageDataBuilder } from '../row-blocks/row-group-builder.js';
import { mergePages } from '../row-blocks/row-group-merge.js';
import type { PageData, PageValues } from '../row-blocks/row-group-types.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import type { TableWorkBudget } from './types.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  fid: 'value',
  properties: 'struct',
});

const TABLE = '0000000000000-1';

/** The place of the column `fid` in `PageData.wholes` */
const FID_AT = rowColumnLayoutOf(COLUMNS).wholes.indexOf('fid');

/** A budget that lets every step run */
const UNBOUNDED: TableWorkBudget = {
  canStep: () => true,
  step: (work) => work(Number.POSITIVE_INFINITY),
};

/** A point */
function point(x: number) {
  return { name: 'Point', depth: 0 as const, points: [x, x * 0.5] };
}

/** The tables, and the store of the side that draws */
function tablesOf(options: Partial<Parameters<typeof createTables>[0]> = {}) {
  const made = createTables({ columns: COLUMNS, ...options });
  return { ...made, store: listPages(made.tables) as TablesStore };
}

/** Runs the work of the tables until none is left: the rows of the delta go into the pages */
function settle(store: TablesStore): void {
  for (let i = 0; i < 64 && (i === 0 || store.hasPendingWork); i++) {
    store.rebuild(UNBOUNDED);
    store.swap();
    store.flushVersions();
  }
  expect(store.hasPendingWork).toBe(false);
}

/** The references of rows by their ids */
function refsOf(store: TablesStore, ids: readonly string[]): Int32Array {
  return Int32Array.from(ids, (id) => store.getRowRefWithDeleted(id)?.row ?? -1);
}

/** The page a row is read in, its row there */
function placeOf(store: TablesStore, id: string): { data: PageData; row: number } {
  const handle = store.getRowRefWithDeleted(id)?.row as number;
  if (!store.findPlace(handle)) throw new Error(`no place of ${id}`);
  return { data: (store.foundGroup as { data: PageData }).data, row: store.foundRow };
}

/**
 * The values made of a column by `pageValue`, kept on it (none when none was read): what else is
 * kept on it, the numbers of its values by their bytes, makes no value
 */
function valuesMadeOf(column: PageValues): unknown[] {
  const key = Object.getOwnPropertySymbols(column).find((k) => k.description === 'values');
  if (key === undefined) return [];
  const made = (column as unknown as Record<symbol, unknown[]>)[key];
  return made.filter((value) => value !== undefined);
}

/** A page of rows, each with its `fid` (none when undefined) and its key (of its place if none) */
function pageOf(rows: ReadonlyArray<readonly [string, unknown, string?]>): PageData {
  const builder = createPageDataBuilder({ columns: COLUMNS, targetRows: rows.length + 1 });
  rows.forEach(([id, fid, key], i) => {
    builder.addRow({
      id,
      key: key ?? `K${String(i).padStart(4, '0')}`,
      values: { geometry: point(i), ...(fid !== undefined && { fid }) },
    });
  });
  const [page] = builder.finish();
  return page;
}

describe('a value column each page keeps, as rows move and pages are merged', () => {
  it('builds a row moved to the delta of its values made for the move, keeping nothing on its page', () => {
    const { tables, writer, store } = tablesOf();
    const builder = createPageBuilder({ columns: COLUMNS });
    for (let i = 0; i < 20; i++) {
      builder.addRow({
        id: `r${i}`,
        key: `K${String(i).padStart(3, '0')}`,
        values: { geometry: point(i), fid: { n: i }, type: 'a' },
      });
    }
    writer.addPages(TABLE, builder.finish());
    store.addQueuedPages();
    const source = placeOf(store, 'r0').data;
    const column = source.wholes[FID_AT] as PageValues;
    // A value the page does not hold moves the row to the delta
    writer.writeRows({
      rows: refsOf(store, ['r3']),
      fields: new Map<RowField, unknown[]>([['fid', ['moved']]]),
    });
    expect(store.deltaStats().rows).toBe(1);
    expect(placeOf(store, 'r3').data).not.toBe(source);
    expect(valuesMadeOf(column)).toEqual([]);
    const ids = Array.from({ length: 20 }, (_, i) => `r${i}`);
    const want: unknown[] = ids.map((_, i) => ({ n: i }));
    want[3] = 'moved';
    expect(tables.readValues(refsOf(store, ids), ['fid']).fields.get('fid')).toEqual(want);
    expect(valuesMadeOf(column)).toEqual([]);
  });

  it('builds the pages of a version of their rows, written in place among them, keeping nothing on the pages they come from', () => {
    const { tables, writer, store } = tablesOf();
    const builder = createPageBuilder({ columns: COLUMNS });
    const ids = Array.from({ length: 20 }, (_, i) => `r${i}`);
    ids.forEach((id, i) => {
      builder.addRow({
        id,
        key: `K${String(i).padStart(3, '0')}`,
        values: { geometry: point(i), fid: { n: i % 4 }, type: 'a' },
      });
    });
    writer.addPages(TABLE, builder.finish());
    store.addQueuedPages();
    const refs = refsOf(store, ids);
    // Rows written in place a value their page holds (an object of another order of keys too),
    // and a row moved to the delta
    writer.writeRows({
      rows: refs.subarray(0, 2),
      fields: new Map<RowField, unknown[]>([['fid', [{ n: 3 }, { n: 2 }]]]),
    });
    writer.writeRows({
      rows: refs.subarray(5, 6),
      fields: new Map<RowField, unknown[]>([['fid', [{ m: 1, n: 5 }]]]),
    });
    expect(store.deltaStats().rows).toBe(1);
    const sources = new Set(ids.map((id) => placeOf(store, id).data));
    expect(sources.size).toBe(2);
    settle(store);
    // The rows are read in pages built again of them
    expect(store.deltaStats().rows).toBe(0);
    const built = new Set(ids.map((id) => placeOf(store, id).data));
    for (const page of built) expect(sources.has(page)).toBe(false);
    for (const page of sources) {
      expect(valuesMadeOf(page.wholes[FID_AT] as PageValues)).toEqual([]);
    }
    const want: unknown[] = ids.map((_, i) => ({ n: i % 4 }));
    want[0] = { n: 3 };
    want[1] = { n: 2 };
    want[5] = { m: 1, n: 5 };
    expect(tables.readValues(refs, ['fid']).fields.get('fid')).toEqual(want);
  });

  it('merges pages sharing values, each numbering them its own way, into one of each value', () => {
    // The keys place the rows of the sources in turn, the second first
    const first = pageOf([
      ['a', 'x', 'K2'],
      ['b', { p: 1, q: [2] }, 'K4'],
      ['c', undefined, 'K5'],
      ['d', null, 'K7'],
    ]);
    const second = pageOf([
      ['e', { q: [2], p: 1 }, 'K1'],
      ['f', null, 'K3'],
      ['g', 'y', 'K6'],
      ['h', 'x', 'K8'],
    ]);
    // The same values, numbered otherwise in each source
    expect((first.wholes[FID_AT] as PageValues).indexes).toEqual(Uint8Array.of(1, 2, 0, 3));
    expect((second.wholes[FID_AT] as PageValues).indexes).toEqual(Uint8Array.of(1, 2, 3, 4));
    const pairs = Int32Array.of(1, 0, 0, 0, 1, 1, 0, 1, 0, 2, 1, 2, 0, 3, 1, 3);
    const [merged] = mergePages({ columns: COLUMNS, sources: [first, second], sourceRows: pairs });
    const column = (merged as PageData).wholes[FID_AT] as PageValues;
    const values = Array.from(column.indexes, (_, r) => pageValue(column, r));
    expect(values).toEqual([
      { p: 1, q: [2] },
      'x',
      null,
      { p: 1, q: [2] },
      undefined,
      'y',
      null,
      'x',
    ]);
    // Each value once, numbered in the order of its first row
    expect(column.values.offsets.length - 1).toBe(4);
    expect(Array.from(column.indexes)).toEqual([1, 2, 3, 1, 0, 4, 3, 2]);
  });

  it('leaves a row in place written a value of a field that places it again, of the same canonical bytes', () => {
    const { tables, writer, store } = tablesOf({ orderFields: ['fid', 'properties:k'] });
    const builder = createPageBuilder({ columns: COLUMNS });
    builder.addRow({
      id: 'a',
      key: 'K1',
      values: { geometry: point(1), fid: { a: 1, b: [2] }, properties: { k: { c: 1, d: 2 } } },
    });
    builder.addRow({ id: 'b', key: 'K2', values: { geometry: point(2), fid: 'x' } });
    writer.addPages(TABLE, builder.finish());
    store.addQueuedPages();
    const refs = refsOf(store, ['a']);
    writer.writeRows({
      rows: refs,
      fields: new Map<RowField, unknown[]>([
        ['fid', [{ b: [2], a: 1 }]],
        ['properties:k', [{ d: 2, c: 1 }]],
      ]),
    });
    expect(store.deltaStats().rows).toBe(0);
    // Another value of either moves it
    writer.writeRows({ rows: refs, fields: new Map<RowField, unknown[]>([['fid', ['x']]]) });
    expect(store.deltaStats().rows).toBe(1);
    expect(tables.readValues(refs, ['fid']).fields.get('fid')).toEqual(['x']);
  });

  it('gives the bits of the state of a value on a page of more than 255 values', () => {
    const MARK = 1 << 4;
    const NONE = 1 << 5;
    const { writer, store } = tablesOf({
      rowStateBitCount: 0,
      valueStates: {
        columnValues: [
          { column: 'fid', values: ['f299'], mask: MARK },
          { column: 'fid', values: [undefined], mask: NONE },
        ],
      },
    });
    const rows: Array<readonly [string, unknown]> = Array.from({ length: 300 }, (_, i) => [
      `r${i}`,
      `f${i}`,
    ]);
    rows.push(['none', undefined]);
    writer.addPages(TABLE, [pageOf(rows)]);
    store.addQueuedPages();
    const { data } = placeOf(store, 'r0');
    expect((data.wholes[FID_AT] as PageValues).indexes).toBeInstanceOf(Uint16Array);
    const states = (id: string): number => {
      placeOf(store, id);
      return ((store.foundGroup?.state[store.foundRow] as number) ?? 0) & (MARK | NONE);
    };
    expect(['r0', 'r298', 'r299', 'none'].map(states)).toEqual([0, 0, MARK, NONE]);
    writer.writeRows({ rows: refsOf(store, ['r0']), fields: new Map([['fid', ['f299']]]) });
    expect(store.deltaStats().rows).toBe(0);
    expect(states('r0')).toBe(MARK);
  });
});

describe('a value column each page keeps, refused when not of its form', () => {
  const refused = expect.objectContaining({ code: 'invalidInput' });

  it.each([
    ['offsets that are not an Int32Array', (c: PageValues) => ({ ...c.values, offsets: [0, 3] })],
    [
      'offsets that do not start at 0',
      (c: PageValues) => ({ ...c.values, offsets: Int32Array.of(1, 3) }),
    ],
    ['offsets that go down', (c: PageValues) => ({ ...c.values, offsets: Int32Array.of(0, 3, 2) })],
    ['offsets past the bytes', (c: PageValues) => ({ ...c.values, offsets: Int32Array.of(0, 99) })],
    ['no values', () => undefined],
  ])('refuses a page given whose values have %s', (_, valuesOf) => {
    const { writer } = tablesOf();
    const page = pageOf([['a', 'xy']]);
    const column = page.wholes[FID_AT] as PageValues;
    (page.wholes as unknown[])[FID_AT] = { indexes: column.indexes, values: valuesOf(column) };
    expect(() => writer.addPages(TABLE, [page])).toThrow(refused);
  });

  it('refuses a page given whose column is in the form of a dictionary of the tables', () => {
    const { writer } = tablesOf();
    const page = pageOf([['a', 'x']]);
    const column = page.wholes[FID_AT] as PageValues;
    (page.wholes as unknown[])[FID_AT] = {
      indexes: Uint32Array.from(column.indexes),
      dictionary: column.values,
    };
    expect(() => writer.addPages(TABLE, [page])).toThrow(refused);
  });

  it('refuses a page given holding a value twice', () => {
    const { writer } = tablesOf();
    const page = pageOf([
      ['a', 'x'],
      ['b', 'y'],
    ]);
    const column = page.wholes[FID_AT] as PageValues;
    const { bytes, offsets } = column.values;
    const one = bytes.slice(offsets[0], offsets[1]);
    const twice = new Uint8Array(one.length * 2);
    twice.set(one);
    twice.set(one, one.length);
    (page.wholes as unknown[])[FID_AT] = {
      indexes: column.indexes,
      values: { bytes: twice, offsets: Int32Array.of(0, one.length, one.length * 2) },
    };
    expect(() => writer.addPages(TABLE, [page])).toThrow(refused);
  });

  it('refuses a merge of a source not of its form or naming a value it does not hold, and folds a value held twice', () => {
    const page = pageOf([['a', 'x']]);
    (page.wholes[FID_AT] as PageValues).indexes[0] = 2;
    const rows = Int32Array.of(0, 0);
    expect(() => mergePages({ columns: COLUMNS, sources: [page], sourceRows: rows })).toThrow(
      refused,
    );
    (page.wholes[FID_AT] as PageValues).indexes[0] = 1;
    const { values } = page.wholes[FID_AT] as PageValues;
    // Fewer numbers than rows
    (page.wholes as unknown[])[FID_AT] = { indexes: new Uint8Array(0), values };
    expect(() => mergePages({ columns: COLUMNS, sources: [page], sourceRows: rows })).toThrow(
      refused,
    );
    (page.wholes as unknown[])[FID_AT] = { indexes: [1], values: undefined };
    expect(() => mergePages({ columns: COLUMNS, sources: [page], sourceRows: rows })).toThrow(
      refused,
    );
    // A value held twice is folded into one
    const one = values.bytes.slice(0, values.offsets[1]);
    const twice = new Uint8Array(one.length * 2);
    twice.set(one);
    twice.set(one, one.length);
    const two = pageOf([
      ['a', 'x'],
      ['b', 'y'],
    ]);
    (two.wholes as unknown[])[FID_AT] = {
      indexes: Uint8Array.of(1, 2),
      values: { bytes: twice, offsets: Int32Array.of(0, one.length, one.length * 2) },
    };
    const [merged] = mergePages({
      columns: COLUMNS,
      sources: [two],
      sourceRows: Int32Array.of(0, 0, 0, 1),
    });
    const column = (merged as PageData).wholes[FID_AT] as PageValues;
    expect(Array.from(column.indexes)).toEqual([1, 1]);
    expect(column.values.offsets.length - 1).toBe(1);
  });
});
