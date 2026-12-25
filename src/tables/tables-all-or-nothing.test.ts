// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A write that throws changes nothing (`writeRows`, `writeGroups`, `allocateRowRefs`,
 * `addPages`)
 *
 * - A value the tables cannot hold is refused as `invalidInput` before anything is changed: a
 *   string with a lone surrogate (an id, the type, the key, the parent, a key of the `struct`
 *   column, a string in a value), a value nested deeper than 32 levels, a function. Whatever the
 *   place of the value and whatever the write (rows written in place, a few new rows, many new
 *   rows, rows moved to the delta), and whichever row of the write holds it
 * - After it, the rows, their values, the ids, the dictionary of the values the tables keep and
 *   their uses are as they were, nobody is told, and the write given good values goes through
 * - An id with a lone surrogate finds no row
 * - An object given to many rows of a write is made canonical once
 */

import { encodeCanonicalValue } from '@sakuzu/tabane';
import { describe, expect, it, vi } from 'vitest';
import { createPageBuilder } from '../row-blocks/row-group-builder.js';
import { CREATE_GROUP_MIN_ROWS } from './new-rows.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';

// The canonical encodings of values are counted
vi.mock('@sakuzu/tabane', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sakuzu/tabane')>();
  return { ...actual, encodeCanonicalValue: vi.fn(actual.encodeCanonicalValue) };
});

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});

const TABLE = '0000000000000-1';
const OTHER = '0000000000000-2';
const ROWS = 10;
const FIELDS: readonly RowField[] = [
  'parent',
  'key',
  'geometry',
  'type',
  'look',
  'properties',
  'pinned',
];

/** A point */
function point(x: number) {
  return { name: 'Point', depth: 0 as const, points: [x, x] };
}

/** A value nested 33 levels deep */
function tooDeep(): unknown {
  let value: unknown = 1;
  for (let i = 0; i < 33; i++) value = [value];
  return value;
}

/** A column of ids, as `allocateRowRefs` takes it: the UTF-8 bytes of each, or bytes given */
function byteColumnOf(ids: ReadonlyArray<string | Uint8Array>) {
  const encoder = new TextEncoder();
  const parts = ids.map((id) => (typeof id === 'string' ? encoder.encode(id) : id));
  const offsets = new Int32Array(parts.length + 1);
  for (let i = 0; i < parts.length; i++) offsets[i + 1] = offsets[i] + parts[i].length;
  const bytes = new Uint8Array(offsets[parts.length]);
  parts.forEach((part, i) => {
    bytes.set(part, offsets[i]);
  });
  return { offsets, bytes };
}

/** Tables of ten rows in a page, with what tells of their changes counted */
function tablesOfRows() {
  const made = createTables({ columns: COLUMNS });
  const builder = createPageBuilder({ columns: COLUMNS });
  for (let i = 0; i < ROWS; i++) {
    builder.addRow({
      id: `r${i}`,
      key: `K${i}`,
      values: {
        geometry: point(i),
        type: 'Point',
        look: { color: 'red' },
        properties: { name: `n${i}` },
      },
    });
  }
  made.writer.addPages(TABLE, builder.finish());
  const pages = listPages(made.tables) as TablesStore;
  pages.addQueuedPages();
  const told: string[] = [];
  pages.onRowsWritten(() => told.push('written'));
  pages.onDeltaChanged(() => told.push('delta'));
  pages.onTouched(() => told.push('touched'));
  pages.onPendingWork(() => told.push('work'));
  const refs = Array.from({ length: ROWS }, (_, i) => made.tables.getRowRef(`r${i}`) as number);
  return { ...made, pages, told, refs };
}

type Made = ReturnType<typeof tablesOfRows>;

/**
 * What the tables read: the rows of each table, every field of every row of the ids given, the
 * rows of the ids, the keys of the struct column, and the values the tables keep with their uses
 */
function snapshot({ tables, writer, pages }: Made, ids: readonly string[]) {
  const counts = [TABLE, OTHER].map((table) => {
    const view = tables.get(table);
    return [view?.rowCount ?? null, view?.rowCountWithDeleted ?? null];
  });
  const lookups = ids.map((id) => writer.getRowRefWithDeleted(id) ?? null);
  const handles = Int32Array.from(lookups, (found) => found?.row ?? -1);
  const read = tables.readValues(handles, [...FIELDS, 'deleted']);
  const styles = Array.from({ length: pages.styles.numberLimit }, (_, n) =>
    pages.styles.has(n) ? [pages.styles.get(n), pages.styles.usesOf(n)] : null,
  );
  return {
    counts,
    lookups,
    fields: [...read.fields],
    deleted: [...(read.deleted ?? [])],
    keys: tables.listKeys('properties').sort(),
    styles,
    revision: pages.revision,
  };
}

/** The values of a field of a write, the bad value at one row */
function withBad(good: readonly unknown[], at: number, bad: unknown): unknown[] {
  const out = [...good];
  out[at] = bad;
  return out;
}

/** The kinds of the values refused */
const BAD_KINDS: ReadonlyArray<readonly [string, () => unknown]> = [
  ['a string with a lone surrogate', () => 'a\uD800b'],
  ['a value nested 33 deep', tooDeep],
  ['a function', () => () => 1],
];

/** The places a bad value is given: a field, the good values of the rows, a bad value of a kind */
interface Place {
  readonly name: string;
  /** The field the bad value is written to (the field of a key of the struct column given) */
  readonly field: (i: number, rows: number) => RowField;
  readonly good: (i: number) => unknown;
  readonly bad: (kind: () => unknown) => unknown;
  /** The kinds that apply (every one when omitted) */
  readonly kinds?: readonly string[];
}

const PLACES: readonly Place[] = [
  { name: 'type', field: () => 'type', good: () => 'Point', bad: (kind) => kind() },
  { name: 'key', field: () => 'key', good: (i) => `M${i}`, bad: (kind) => kind() },
  { name: 'parent', field: () => 'parent', good: () => TABLE, bad: (kind) => kind() },
  {
    name: 'a key of the struct column (its name)',
    field: () => 'properties:na\uD800me',
    good: (i) => `v${i}`,
    bad: () => 'v',
    kinds: ['a string with a lone surrogate'],
  },
  {
    name: 'a key of the struct column (its value)',
    field: () => 'properties:name',
    good: (i) => `v${i}`,
    bad: (kind) => kind(),
  },
  {
    name: 'a key of the struct column (a value in an object)',
    field: () => 'properties:nested',
    good: (i) => ({ list: [i] }),
    bad: (kind) => ({ list: [kind()] }),
  },
  {
    name: 'a key of the struct column (a key of an object)',
    field: () => 'properties:nested',
    good: (i) => ({ list: [i] }),
    bad: () => ({ 'a\uD800': 1 }),
    kinds: ['a string with a lone surrogate'],
  },
  {
    name: 'the column the tables keep in their dictionary',
    field: () => 'look',
    good: () => ({ color: 'blue' }),
    bad: (kind) => ({ color: kind() }),
  },
];

/** The writes: what rows they write, and the fields every row of them is written with */
interface WriteForm {
  readonly name: string;
  /** The rows written (new ones given references), and their ids */
  rows(made: Made): { rows: Int32Array; ids: string[] };
  /** The fields of the write besides the one of the bad value */
  fields(count: number): Map<RowField, unknown[]>;
}

/** The fields of new rows (the parent, the key, the shape, the type) */
function newRowFields(count: number): Map<RowField, unknown[]> {
  return new Map<RowField, unknown[]>([
    ['parent', Array.from({ length: count }, () => OTHER)],
    ['key', Array.from({ length: count }, (_, i) => `N${String(i).padStart(4, '0')}`)],
    ['geometry', Array.from({ length: count }, (_, i) => point(i))],
    ['type', Array.from({ length: count }, () => 'Point')],
  ]);
}

/** New rows of a number, given references */
function newRows(made: Made, count: number) {
  const ids = Array.from({ length: count }, (_, i) => `new${i}`);
  return { rows: made.writer.allocateRowRefs(byteColumnOf(ids)), ids };
}

const FORMS: readonly WriteForm[] = [
  {
    name: 'rows written in place',
    rows: (made) => ({ rows: Int32Array.from(made.refs.slice(0, 5)), ids: idsOfRows(5) }),
    fields: () => new Map(),
  },
  {
    name: 'a few new rows (the delta)',
    rows: (made) => newRows(made, 5),
    fields: newRowFields,
  },
  {
    name: `${CREATE_GROUP_MIN_ROWS + 6} new rows (their own pages)`,
    rows: (made) => newRows(made, CREATE_GROUP_MIN_ROWS + 6),
    fields: newRowFields,
  },
  {
    name: 'rows moved to the delta (a new key)',
    rows: (made) => ({ rows: Int32Array.from(made.refs.slice(0, 5)), ids: idsOfRows(5) }),
    fields: (count) =>
      new Map<RowField, unknown[]>([['key', Array.from({ length: count }, (_, i) => `M${i}`)]]),
  },
];

/** The ids of the first rows of the tables */
function idsOfRows(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `r${i}`);
}

describe('a write that throws changes nothing', () => {
  for (const form of FORMS) {
    for (const place of PLACES) {
      for (const [kind, make] of BAD_KINDS) {
        if (place.kinds && !place.kinds.includes(kind)) continue;
        it(`${form.name}: ${kind} as ${place.name}`, () => {
          const made = tablesOfRows();
          const { rows, ids } = form.rows(made);
          const n = rows.length;
          const fields = form.fields(n);
          // The bad value at a row after the first
          const at = Math.min(n - 2, 3 + Math.floor(n / 2));
          const field = place.field(at, n);
          const good = Array.from({ length: n }, (_, i) => place.good(i));
          const badFields = new Map(fields);
          const isKeyName = field.includes('\uD800');
          if (isKeyName) {
            // The name of the field is the bad value: every row writes it
            badFields.set(field, good);
          } else {
            badFields.set(field, withBad(good, at, place.bad(make)));
          }
          const allIds = [...idsOfRows(ROWS), ...ids.filter((id) => !id.startsWith('r'))];
          const before = snapshot(made, allIds);
          made.told.length = 0;
          expect(() => made.writer.writeRows({ rows, fields: badFields })).toThrow(
            expect.objectContaining({ code: 'invalidInput' }),
          );
          expect(made.told).toEqual([]);
          expect(snapshot(made, allIds)).toEqual(before);
          // The write given good values goes through, and is read back
          const goodField = isKeyName ? 'properties:name' : field;
          const goodFields = new Map(fields);
          goodFields.set(goodField, good);
          made.writer.writeRows({ rows, fields: goodFields });
          const read = made.tables.readValues(rows, [goodField, 'deleted']);
          expect(read.fields.get(goodField)).toEqual(good);
          expect([...(read.deleted ?? [])]).toEqual(new Array(n).fill(0));
          for (const id of ids) expect(made.writer.getRowRefWithDeleted(id)?.deleted).toBe(false);
          const created = ids.filter((id) => !id.startsWith('r')).length;
          const total = [TABLE, OTHER].reduce(
            (sum, table) => sum + (made.tables.get(table)?.rowCount ?? 0),
            0,
          );
          expect(total).toBe(ROWS + created);
        });
      }
    }
  }

  it('refuses many new rows with a lone surrogate in an attribute: they are not written, and the reads do not throw', () => {
    const made = tablesOfRows();
    const count = CREATE_GROUP_MIN_ROWS + 6;
    const { rows, ids } = newRows(made, count);
    const fields = newRowFields(count);
    fields.set(
      'properties:name',
      Array.from({ length: count }, (_, i) => (i === count - 1 ? '\uDC00' : `v${i}`)),
    );
    expect(() => made.writer.writeRows({ rows, fields })).toThrow(
      expect.objectContaining({ code: 'invalidInput' }),
    );
    expect(made.tables.get(OTHER)?.rowCount ?? 0).toBe(0);
    expect(made.tables.get(TABLE)?.rowCount).toBe(ROWS);
    made.pages.flushVersions();
    expect(made.writer.getRowRefWithDeleted(ids[0])).toEqual({ row: rows[0], deleted: true });
  });

  it('refuses a shape of a point of more values than its table, at a row after the first', () => {
    const made = tablesOfRows();
    const rows = Int32Array.from(made.refs.slice(0, 5));
    const geometry = Array.from({ length: 5 }, (_, i) =>
      i === 3 ? { name: 'Point', depth: 0, points: [1, 2, 3] } : point(100 + i),
    );
    const ids = idsOfRows(ROWS);
    const before = snapshot(made, ids);
    made.told.length = 0;
    expect(() =>
      made.writer.writeRows({ rows, fields: new Map([['geometry', geometry]]) }),
    ).toThrow(expect.objectContaining({ code: 'invalidInput' }));
    expect(made.told).toEqual([]);
    expect(snapshot(made, ids)).toEqual(before);
  });

  it('writes a big integer in the column the tables keep, in place', () => {
    const made = tablesOfRows();
    const rows = Int32Array.from(made.refs.slice(0, 3));
    const look = { color: 'blue', count: 2n ** 60n };
    made.writer.writeRows({ rows, fields: new Map([['look', [look, look, look]]]) });
    const read = made.tables.readValues(rows, ['look']).fields.get('look') as Array<{
      color: string;
    }>;
    expect(read.map((value) => value.color)).toEqual(['blue', 'blue', 'blue']);
  });
});

describe('the ids of the rows', () => {
  it('refuses ids that are not well-formed UTF-8, giving none of them a reference', () => {
    const made = tablesOfRows();
    // A lone surrogate written as UTF-8 would be (ED A0 80), and bytes that are no UTF-8
    for (const bad of [
      Uint8Array.of(0x61, 0xed, 0xa0, 0x80),
      Uint8Array.of(0xff),
      Uint8Array.of(0xc3),
    ]) {
      expect(() => made.writer.allocateRowRefs(byteColumnOf(['x0', 'x1', bad, 'x3']))).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
      for (const id of ['x0', 'x1', 'x3'])
        expect(made.writer.getRowRefWithDeleted(id)).toBeUndefined();
    }
    // Well-formed ids are given references, characters of four bytes included
    const refs = made.writer.allocateRowRefs(byteColumnOf(['x0', 'é', '日本', '😀']));
    expect(refs).toHaveLength(4);
    expect(made.writer.getRowRefWithDeleted('😀')?.row).toBe(refs[3]);
  });

  it('finds no row by an id with a lone surrogate', () => {
    const made = createTables({ columns: COLUMNS });
    const builder = createPageBuilder({ columns: COLUMNS });
    builder.addRow({ id: 'a\uFFFDb', key: 'K', values: { geometry: point(0), type: 'Point' } });
    made.writer.addPages(TABLE, builder.finish());
    listPages(made.tables).addQueuedPages();
    expect(made.tables.getRowRef('a\uFFFDb')).toBeTypeOf('number');
    expect(made.writer.getRowRefWithDeleted('a\uFFFDb')).toBeDefined();
    expect(made.tables.getRowRef('a\uD800b')).toBeUndefined();
    expect(made.writer.getRowRefWithDeleted('a\uD800b')).toBeUndefined();
  });
});

describe('a write of groups that throws changes nothing', () => {
  for (const field of ['id', 'key', 'parent'] as const) {
    it(`refuses a lone surrogate in the ${field} of a group`, () => {
      const made = tablesOfRows();
      made.writer.writeGroups({
        groups: Int32Array.of(1),
        fields: new Map([
          ['id', ['g1']],
          ['parent', [TABLE]],
          ['key', ['G1']],
        ]),
      });
      const values: Record<string, string> = { id: 'g2', parent: TABLE, key: 'G2' };
      values[field] = 'g\uDBFF';
      const write = () =>
        made.writer.writeGroups({
          groups: Int32Array.of(1, 2),
          fields: new Map([
            ['id', ['g1', values.id]],
            ['parent', [TABLE, values.parent]],
            ['key', ['G0', values.key]],
          ]),
        });
      expect(write).toThrow(expect.objectContaining({ code: 'invalidInput' }));
      expect(made.tables.getGroupKey(1)).toBe('G1');
      expect(made.tables.getGroupKey(2)).toBeUndefined();
    });
  }
});

describe('pages added that throw change nothing', () => {
  /** A page of rows of ids */
  function pageOf(ids: readonly string[]) {
    const builder = createPageBuilder({ columns: COLUMNS });
    ids.forEach((id, i) => {
      builder.addRow({ id, key: `P${id}${i}`, values: { geometry: point(i), type: 'Point' } });
    });
    return builder.finish();
  }

  it('refuses two pages that hold the same id, taking in neither', () => {
    const made = tablesOfRows();
    const pages = [...pageOf(['p0', 'p1', 'p2']), ...pageOf(['p3', 'p1'])];
    expect(() => made.writer.addPages(OTHER, pages)).toThrow(
      expect.objectContaining({ code: 'alreadyExists' }),
    );
    expect(made.tables.get(OTHER)).toBeUndefined();
    for (const id of ['p0', 'p1', 'p2', 'p3'])
      expect(made.writer.getRowRefWithDeleted(id)).toBeUndefined();
    // Taken in apart, they are
    made.writer.addPages(OTHER, [...pageOf(['p0', 'p1', 'p2']), ...pageOf(['p3', 'p4'])]);
    made.pages.addQueuedPages();
    expect(made.tables.get(OTHER)?.rowCount).toBe(5);
  });

  it('refuses a page that holds a row of the tables after a page that does not, taking in neither', () => {
    const made = tablesOfRows();
    const pages = [...pageOf(['p0']), ...pageOf(['r3'])];
    expect(() => made.writer.addPages(OTHER, pages)).toThrow(
      expect.objectContaining({ code: 'alreadyExists' }),
    );
    expect(made.writer.getRowRefWithDeleted('p0')).toBeUndefined();
    expect(made.tables.get(OTHER)).toBeUndefined();
  });
});

describe('an object given to many rows of a write', () => {
  /** Tables of rows in pages */
  function manyRows(count: number) {
    const made = createTables({ columns: COLUMNS });
    const builder = createPageBuilder({ columns: COLUMNS });
    for (let i = 0; i < count; i++) {
      builder.addRow({
        id: `r${i}`,
        key: `K${String(i).padStart(6, '0')}`,
        values: { geometry: point(i), type: 'Point', look: { color: 'red' } },
      });
    }
    made.writer.addPages(TABLE, builder.finish());
    const pages = listPages(made.tables) as TablesStore;
    pages.addQueuedPages();
    const rows = Int32Array.from(
      { length: count },
      (_, i) => made.tables.getRowRef(`r${i}`) as number,
    );
    return { ...made, pages, rows };
  }

  it('is made canonical and put in the dictionary once, whatever the number of rows', () => {
    const encodings: number[] = [];
    for (const count of [1_000, 10_000]) {
      const { writer, pages, tables, rows } = manyRows(count);
      const look = { color: 'blue', width: 2 };
      const sizeBefore = pages.styles.size;
      vi.mocked(encodeCanonicalValue).mockClear();
      writer.writeRows({ rows, fields: new Map([['look', new Array(count).fill(look)]]) });
      encodings.push(vi.mocked(encodeCanonicalValue).mock.calls.length);
      // The one value replaces the one before in the dictionary, used by every row
      expect(pages.styles.size).toBe(sizeBefore);
      const read = tables.readValues(rows.subarray(0, 1), ['look']);
      expect(read.fields.get('look')).toEqual([look]);
      const table = pages.rowTable(TABLE);
      if (!table) throw new Error('the table holds no rows');
      const number = (table.groupAt(0).data.wholes[1] as { indexes: Uint32Array }).indexes[0];
      expect(pages.styles.usesOf(number)).toBe(count);
    }
    expect(encodings[0]).toBe(encodings[1]);
    expect(encodings[0]).toBeLessThanOrEqual(1);
  });

  it('is made canonical once for many new rows, whatever their number', () => {
    const encodings: number[] = [];
    for (const count of [1_000, 10_000]) {
      const made = createTables({ columns: COLUMNS });
      const ids = Array.from({ length: count }, (_, i) => `n${i}`);
      const rows = made.writer.allocateRowRefs(byteColumnOf(ids));
      const fields = new Map<RowField, unknown[]>([
        ['parent', ids.map(() => TABLE)],
        ['key', ids.map((_, i) => `K${String(i).padStart(6, '0')}`)],
        ['geometry', ids.map((_, i) => point(i))],
        ['type', ids.map(() => 'Point')],
        ['look', new Array(count).fill({ color: 'green' })],
      ]);
      vi.mocked(encodeCanonicalValue).mockClear();
      made.writer.writeRows({ rows, fields });
      encodings.push(vi.mocked(encodeCanonicalValue).mock.calls.length);
    }
    expect(encodings[0]).toBe(encodings[1]);
  });
});
