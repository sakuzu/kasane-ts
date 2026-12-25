// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The `value` columns each page keeps: as many different values as a page has rows
 *
 * - A page of 256 and one of 65,537 different values of a column are built, sent as from a Worker
 *   (`transferList`), merged (`mergePages`), taken in, read, written in place and with a value the
 *   page does not hold (the row goes to the delta, and its page is built again)
 * - 600 rows written one at a time, each of another type, go into the pages
 * - The page of the example of the README (a value of its own on each of 1,000 rows) is built
 * - A row of a page none of whose rows holds a value of a column is read, and so is a row that
 *   holds none in a page whose other rows do
 * - `null` is a value: it is read as `null`, and written back as it is
 * - The bits of the state a value gives (`valueStates`): `null` is a value, and `undefined` names
 *   the rows that hold none
 * - Two values of the same canonical bytes are the same value (an object written in place)
 * - A read handed out makes its values afresh and keeps nothing (an object per row, or one frozen
 *   object for the rows of a page of the same value); what the drawing reads is kept
 *   on the column under symbols, which a page sent to a Worker leaves behind
 * - The number 0 of the table of the values the tables keep is no value
 */

import { describe, expect, it } from 'vitest';
import { pageValue } from '../row-blocks/page-values.js';
import { rowColumnLayoutOf } from '../row-blocks/row-columns.js';
import { createPageBuilder, createPageDataBuilder } from '../row-blocks/row-group-builder.js';
import { mergePages } from '../row-blocks/row-group-merge.js';
import type { Page, PageData, PageValues } from '../row-blocks/row-group-types.js';
import { transferList } from '../row-blocks/transfer-list.js';
import { STATE_DELETED } from './row-state.js';
import type { RowField, TableColumns } from './row-values.js';
import { StyleTable } from './style-table.js';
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

/** The column `fid` of the page a row is read in (null when the page holds no value of it) */
function fidColumnOf(store: TablesStore, id: string): PageValues | null {
  const handle = store.getRowRefWithDeleted(id)?.row as number;
  if (!store.findPlace(handle)) throw new Error(`no place of ${id}`);
  return (store.foundGroup as { data: PageData }).data.wholes[FID_AT] as PageValues | null;
}

describe('a value column each page keeps', () => {
  it.each([
    { values: 256, width: Uint16Array },
    { values: 65_537, width: Uint32Array },
  ])(
    'holds $values different values in a page, through a Worker and a merge',
    ({ values, width }) => {
      const ids = Array.from({ length: values }, (_, i) => `r${i}`);
      const fid = (i: number) => `f${i}`;
      // Built as a Worker builds, every row in one page: the targets twice the rows and more, a
      // page below half of a target is never cut
      const target = values * 2 + 2;
      const builder = createPageDataBuilder({
        columns: COLUMNS,
        targetRows: target,
        targetVertices: target,
      });
      ids.forEach((id, i) => {
        builder.addRow({
          id,
          key: `K${String(i).padStart(6, '0')}`,
          values: { geometry: point(i), type: 'a', fid: fid(i) },
        });
      });
      const built = builder.finish();
      expect(built).toHaveLength(1);
      expect((built[0].wholes[FID_AT] as PageValues).indexes).toBeInstanceOf(width);
      // Sent from the Worker without a copy, merged there in another order, and sent back
      const sent = structuredClone(built as readonly Page[], { transfer: transferList(built) });
      expect(built[0].ids.bytes.byteLength).toBe(0);
      const pairs = new Int32Array(values * 2);
      for (let i = 0; i < values; i++) pairs[i * 2 + 1] = values - 1 - i;
      const merged = mergePages({
        columns: COLUMNS,
        sources: sent,
        sourceRows: pairs,
        targetRows: target,
        targetVertices: target,
      });
      expect(merged).toHaveLength(1);
      const back = structuredClone(merged, { transfer: transferList(merged) });
      const { tables, writer, store } = tablesOf();
      writer.addPages(TABLE, back);
      store.addQueuedPages();
      const refs = refsOf(store, ids);
      expect(tables.readValues(refs, ['fid']).fields.get('fid')).toEqual(ids.map((_, i) => fid(i)));
      // A value the page holds is written in place
      writer.writeRows({
        rows: refs.subarray(0, 2),
        fields: new Map<RowField, unknown[]>([['fid', [fid(values - 1), fid(values - 2)]]]),
      });
      expect(store.deltaStats().rows).toBe(0);
      // A value it does not hold puts the row in the delta, and the page is built again with it
      writer.writeRows({
        rows: refs.subarray(2, 3),
        fields: new Map<RowField, unknown[]>([['fid', ['new']]]),
      });
      expect(store.deltaStats().rows).toBe(1);
      settle(store);
      expect(store.deltaStats().rows).toBe(0);
      const want = ids.map((_, i) => fid(i));
      want[0] = fid(values - 1);
      want[1] = fid(values - 2);
      want[2] = 'new';
      expect(tables.readValues(refs, ['fid']).fields.get('fid')).toEqual(want);
    },
  );

  it('takes 600 rows of a type of their own each, written one at a time, into its pages', () => {
    const { tables, writer, store } = tablesOf();
    const refs: number[] = [];
    for (let i = 0; i < 600; i++) {
      const [ref] = writer.allocateRowRefs(byteColumnOf([`n${i}`]));
      refs.push(ref);
      writer.writeRows({
        rows: Int32Array.of(ref),
        fields: new Map<RowField, unknown[]>([
          ['type', [`t${i}`]],
          ['parent', [TABLE]],
          ['geometry', [point(i)]],
          ['key', [`N${String(i).padStart(6, '0')}`]],
        ]),
      });
    }
    settle(store);
    expect(store.deltaStats().rows).toBe(0);
    expect(tables.readValues(Int32Array.from(refs), ['type']).fields.get('type')).toEqual(
      refs.map((_, i) => `t${i}`),
    );
  });

  it('builds the page of the example of the README: a value of its own on each of 1,000 rows', () => {
    const columns = { geometry: 'shape', fid: 'value', properties: 'struct' } as const;
    const { tables, writer } = createTables({ columns });
    const builder = createPageBuilder({ columns });
    for (let i = 0; i < 1_000; i++) {
      builder.addRow({
        id: `1AAAAAAAAAAAA-${i + 1}`,
        key: `V${String(i).padStart(4, '0')}`,
        values: {
          geometry: point(i),
          fid: `b${i + 1}`,
          properties: { name: `Building ${i + 1}`, height: 12.5 },
        },
      });
    }
    const pages = builder.finish();
    expect(pages).toHaveLength(1);
    writer.addPages('0000000000000-1', pages);
    const h = tables.getRowRef('1AAAAAAAAAAAA-1') as number;
    expect(tables.readValues(Int32Array.of(h), ['fid']).fields.get('fid')).toEqual(['b1']);
  });

  it('reads the rows of a page none of whose rows holds a value of it, and a row that holds none', () => {
    // The type of a row is read where its box is made: undefined for a row of no type
    const types = new Set<unknown>();
    const { tables, writer, store } = tablesOf({
      rowBBoxes: {
        column: 'type',
        hasBBox: (type) => {
          types.add(type);
          return false;
        },
        writeBBox: () => false,
      },
    });
    const builder = createPageBuilder({ columns: COLUMNS, targetRows: 2 });
    for (const [id, key, fid] of [
      ['a', 'K1', undefined],
      ['b', 'K2', undefined],
      ['c', 'K3', 'x'],
      ['d', 'K4', undefined],
    ] as const) {
      builder.addRow({ id, key, values: { geometry: point(1), ...(fid && { fid }) } });
    }
    writer.addPages(TABLE, builder.finish());
    store.addQueuedPages();
    // The first page holds no value of `fid` nor of `type`: the columns have no arrays
    expect(fidColumnOf(store, 'a')).toBeNull();
    expect(fidColumnOf(store, 'c')).not.toBeNull();
    const refs = refsOf(store, ['a', 'b', 'c', 'd']);
    expect(tables.readValues(refs, ['fid', 'type']).fields).toEqual(
      new Map([
        ['fid', [undefined, undefined, 'x', undefined]],
        ['type', [undefined, undefined, undefined, undefined]],
      ]),
    );
    // Written a value its page does not hold, the row goes to the delta and its page is built again
    writer.writeRows({ rows: refs.subarray(0, 1), fields: new Map([['fid', ['y']]]) });
    settle(store);
    expect(tables.readValues(refs, ['fid']).fields.get('fid')).toEqual([
      'y',
      undefined,
      'x',
      undefined,
    ]);
    expect([...types]).toEqual([undefined]);
  });

  it('reads null as a value, and takes it written back as it is', () => {
    const { tables, writer, store } = tablesOf();
    const builder = createPageBuilder({ columns: COLUMNS });
    builder.addRow({ id: 'a', key: 'K1', values: { geometry: point(1), fid: null } });
    builder.addRow({ id: 'b', key: 'K2', values: { geometry: point(2), fid: 'x' } });
    builder.addRow({ id: 'c', key: 'K3', values: { geometry: point(3) } });
    writer.addPages(TABLE, builder.finish());
    store.addQueuedPages();
    const refs = refsOf(store, ['a', 'b', 'c']);
    const read = tables.readValues(refs, ['fid']);
    expect(read.fields.get('fid')).toEqual([null, 'x', undefined]);
    // Read back from the delta and from a page built again, it stays null
    writer.writeRows(read);
    expect(store.deltaStats().rows).toBe(0);
    writer.writeRows({ rows: refs.subarray(1, 2), fields: new Map([['fid', [null]]]) });
    expect(store.deltaStats().rows).toBe(0);
    writer.writeRows({ rows: refs.subarray(0, 1), fields: new Map([['fid', [{ held: null }]]]) });
    expect(store.deltaStats().rows).toBe(1);
    expect(tables.readValues(refs, ['fid']).fields.get('fid')).toEqual([
      { held: null },
      null,
      undefined,
    ]);
    settle(store);
    expect(tables.readValues(refs, ['fid']).fields.get('fid')).toEqual([
      { held: null },
      null,
      undefined,
    ]);
  });

  it('gives the bits of the state of a value to null as a value, and of undefined to the rows that hold none', () => {
    const NULL = 1 << 4;
    const NONE = 1 << 5;
    const X = 1 << 6;
    const { writer, store } = tablesOf({
      rowStateBitCount: 0,
      valueStates: {
        columnValues: [
          { column: 'fid', values: [null], mask: NULL },
          { column: 'fid', values: [undefined], mask: NONE },
          { column: 'fid', values: [{ k: 1, j: [2] }], mask: X },
        ],
      },
    });
    const builder = createPageBuilder({ columns: COLUMNS });
    // A page of its own, none of whose rows holds a value of `fid`
    const own = createPageBuilder({ columns: COLUMNS });
    for (const [id, key, fid] of [
      ['a', 'K1', null],
      ['b', 'K2', undefined],
      ['c', 'K3', 'x'],
      ['d', 'K4', { j: [2], k: 1 }],
      ['e', 'K5', undefined],
    ] as const) {
      (id === 'e' ? own : builder).addRow({
        id,
        key,
        values: { geometry: point(1), ...(fid !== undefined && { fid }) },
      });
    }
    writer.addPages(TABLE, [...builder.finish(), ...own.finish()]);
    store.addQueuedPages();
    const states = (id: string): number => {
      const handle = store.getRowRefWithDeleted(id)?.row as number;
      if (!store.findPlace(handle)) throw new Error(`no place of ${id}`);
      return ((store.foundGroup?.state[store.foundRow] as number) ?? 0) & (NULL | NONE | X);
    };
    expect(fidColumnOf(store, 'e')).toBeNull();
    expect(['a', 'b', 'c', 'd', 'e'].map(states)).toEqual([NULL, NONE, 0, X, NONE]);
    // Written in place, the bits follow the value
    writer.writeRows({ rows: refsOf(store, ['c']), fields: new Map([['fid', [null]]]) });
    expect(store.deltaStats().rows).toBe(0);
    expect(states('c')).toBe(NULL);
    expect(states('a') & STATE_DELETED).toBe(0);
  });

  it('finds a value written by its canonical bytes, an object of another order of keys among them', () => {
    const { tables, writer, store } = tablesOf();
    const builder = createPageBuilder({ columns: COLUMNS });
    builder.addRow({ id: 'a', key: 'K1', values: { geometry: point(1), fid: { a: 1, b: 2 } } });
    builder.addRow({ id: 'b', key: 'K2', values: { geometry: point(2), fid: 'x' } });
    writer.addPages(TABLE, builder.finish());
    store.addQueuedPages();
    const refs = refsOf(store, ['a', 'b']);
    writer.writeRows({ rows: refs.subarray(1, 2), fields: new Map([['fid', [{ b: 2, a: 1 }]]]) });
    expect(store.deltaStats().rows).toBe(0);
    expect(tables.readValues(refs, ['fid']).fields.get('fid')).toEqual([
      { a: 1, b: 2 },
      { a: 1, b: 2 },
    ]);
  });

  it('makes the values of a read handed out afresh, and keeps nothing of them', () => {
    const { tables, writer, store } = tablesOf();
    const builder = createPageBuilder({ columns: COLUMNS });
    builder.addRow({ id: 'a', key: 'K1', values: { geometry: point(1), fid: { n: 1 } } });
    builder.addRow({ id: 'b', key: 'K2', values: { geometry: point(2), fid: { n: 1 } } });
    writer.addPages(TABLE, builder.finish());
    store.addQueuedPages();
    const refs = refsOf(store, ['a', 'b']);
    const first = tables.readValues(refs, ['fid']).fields.get('fid') as Array<{ n: number }>;
    const second = tables.readValues(refs, ['fid']).fields.get('fid') as Array<{ n: number }>;
    // An object of each row and of each read, its own to change
    expect(first[0]).not.toBe(first[1]);
    expect(first[0]).not.toBe(second[0]);
    expect(Object.isFrozen(first[0])).toBe(false);
    first[0].n = 2;
    expect(tables.readValues(refs, ['fid']).fields.get('fid')).toEqual([{ n: 1 }, { n: 1 }]);
    // Nothing is kept on the column
    const column = fidColumnOf(store, 'a') as PageValues;
    expect(Object.getOwnPropertySymbols(column)).toEqual([]);
  });

  it('gives the rows of a page one frozen object per value when the read asks for shared ones', () => {
    const { tables, writer, store } = tablesOf();
    const builder = createPageBuilder({ columns: COLUMNS });
    builder.addRow({ id: 'a', key: 'K1', values: { geometry: point(1), fid: { n: 1 } } });
    builder.addRow({
      id: 'b',
      key: 'K2',
      values: { geometry: point(2), fid: { n: 2, list: [{ m: 1 }] } },
    });
    builder.addRow({ id: 'c', key: 'K3', values: { geometry: point(3), fid: { n: 1 } } });
    builder.addRow({ id: 'd', key: 'K4', values: { geometry: point(4) } });
    writer.addPages(TABLE, builder.finish());
    store.addQueuedPages();
    const refs = refsOf(store, ['a', 'b', 'c', 'd']);
    const read = () => tables.readValues(refs, ['fid'], { objects: 'shared' }).fields.get('fid');
    const first = read() as unknown[];
    expect(first).toEqual([{ n: 1 }, { n: 2, list: [{ m: 1 }] }, { n: 1 }, undefined]);
    expect(first[0]).toBe(first[2]);
    expect(Object.isFrozen(first[0])).toBe(true);
    const { list } = first[1] as { list: object[] };
    expect([list, list[0]].every(Object.isFrozen)).toBe(true);
    // Made once for the read, and kept by nobody
    expect((read() as unknown[])[0]).not.toBe(first[0]);
    expect(Object.getOwnPropertySymbols(fidColumnOf(store, 'a') as PageValues)).toEqual([]);
  });

  it('keeps what the drawing reads under symbols, which a page sent to a Worker leaves behind', () => {
    const builder = createPageDataBuilder({ columns: COLUMNS });
    builder.addRow({ id: 'a', key: 'K1', values: { geometry: point(1), fid: { n: 1 } } });
    builder.addRow({ id: 'b', key: 'K2', values: { geometry: point(2), fid: 'x' } });
    builder.addRow({ id: 'c', key: 'K3', values: { geometry: point(3) } });
    const [page] = builder.finish();
    const column = page.wholes[FID_AT] as PageValues;
    const shared = pageValue(column, 0);
    // The same frozen value each time, made once
    expect(shared).toEqual({ n: 1 });
    expect(pageValue(column, 0)).toBe(shared);
    expect(Object.isFrozen(shared)).toBe(true);
    expect(pageValue(column, 1)).toBe('x');
    expect(pageValue(column, 2)).toBeUndefined();
    expect(Object.getOwnPropertySymbols(column).length).toBeGreaterThan(0);
    // A copy for a Worker holds the arrays only, and sends every one of them
    const list = transferList([page]);
    expect(list).toContain(column.indexes.buffer);
    expect(list).toContain(column.values.bytes.buffer);
    expect(list).toContain(column.values.offsets.buffer);
    const [copy] = structuredClone([page]);
    const sent = copy.wholes[FID_AT] as PageValues;
    expect(Object.getOwnPropertySymbols(sent)).toEqual([]);
    expect(Object.keys(sent).sort()).toEqual(['indexes', 'values']);
    expect(pageValue(sent, 0)).toEqual({ n: 1 });
  });

  it('refuses a page given whose rows name a value the column does not hold', () => {
    const { writer } = tablesOf();
    const builder = createPageDataBuilder({ columns: COLUMNS });
    builder.addRow({ id: 'a', key: 'K1', values: { geometry: point(1), fid: 'x' } });
    const [page] = builder.finish();
    (page.wholes[FID_AT] as PageValues).indexes[0] = 2;
    expect(() => writer.addPages(TABLE, [page])).toThrow(
      expect.objectContaining({ code: 'invalidInput' }),
    );
    (page.wholes[FID_AT] as PageValues).indexes[0] = 1;
    // Bytes that are not the canonical bytes of a value
    (page.wholes[FID_AT] as PageValues).values.bytes[0] = 99;
    expect(() => writer.addPages(TABLE, [page])).toThrow(
      expect.objectContaining({ code: 'invalidInput' }),
    );
  });

  it('refuses a merge given no columns', () => {
    expect(() => mergePages({ sources: [], sourceRows: new Int32Array(0) } as never)).toThrow(
      expect.objectContaining({ code: 'invalidInput' }),
    );
  });
});

describe('the number 0 of the table of the values the tables keep', () => {
  it('is no value: never given, held by none, used by no row, and not counted', () => {
    const table = new StyleTable();
    expect(table.size).toBe(0);
    expect(table.capacity).toBe(0);
    expect(table.numberLimit).toBe(1);
    expect(table.has(0)).toBe(false);
    expect(table.get(0)).toBeUndefined();
    expect(table.epochOf(0)).toBe(0);
    table.retain(0);
    expect(table.usesOf(0)).toBe(0);
    table.release(0);
    const first = table.intern({});
    expect(first).toBe(1);
    expect(table.intern({ a: 1 })).toBe(2);
    expect(table.size).toBe(2);
    expect(table.capacity).toBe(2);
    expect(table.numberLimit).toBe(3);
    expect(table.has(0)).toBe(false);
    expect(() => table.retain(3)).toThrow();
  });

  it('is what a page from a Worker numbers a row of no value with, and stays 0 once taken in', () => {
    const columns: TableColumns = { ...COLUMNS, look: { type: 'value', dictionary: 'tables' } };
    const lookAt = rowColumnLayoutOf(columns).wholes.indexOf('look');
    const builder = createPageDataBuilder({ columns });
    builder.addRow({ id: 'a', key: 'K1', values: { geometry: point(1), look: { w: 1 } } });
    builder.addRow({ id: 'b', key: 'K2', values: { geometry: point(2), look: { w: 2 } } });
    const [page] = builder.finish();
    const column = page.wholes[lookAt] as { indexes: Uint32Array };
    // The entries of the dictionary count from 1
    expect(Array.from(column.indexes)).toEqual([1, 2]);
    const { tables, writer, store } = tablesOf({ columns });
    writer.addPages(TABLE, [page]);
    store.addQueuedPages();
    const refs = refsOf(store, ['a', 'b']);
    expect(tables.readValues(refs, ['look']).fields.get('look')).toEqual([{ w: 1 }, { w: 2 }]);
    expect(store.styles.has(0)).toBe(false);
  });
});
