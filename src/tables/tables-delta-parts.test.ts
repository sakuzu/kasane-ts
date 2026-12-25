// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The delta of a table written a row at a time, held in parts
 *
 * - The same tables: rows made, moved, written, deleted and made again, groups made and given
 *   other keys, a row at a time and mixed by a seed, read the same as tables made of the rows
 *   left in one write (the order of the rows, every value, the items, the number of rows), with
 *   the next versions of the pages made between the writes and without
 * - A value column each page keeps written a value of its own on each of many rows, one at a
 *   time: no write is refused, and every value is read; a part of rows without a value of it is
 *   joined to a part of a value of its own on each row (a page holds as many values as rows)
 * - Many rows made one at a time are held in few parts, a part joined of many being one part past
 *   the size of a page
 * - The rows of the delta moved again: the copies they left are read by nobody (the number of the
 *   rows of the delta, the order, the number of the rows, the keys of the struct column)
 */

import { describe, expect, it } from 'vitest';
import { PAGE_MAX_ROW_SHARE } from '../row-blocks/page-cuts.js';
import { createPageBuilder, DEFAULT_TARGET_ROWS } from '../row-blocks/row-group-builder.js';
import { seededRandom } from '../test-support/kasane-model/index.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import type { TableWorkBudget } from './types.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});

const TABLE = '0000000000000-1';

/** The fields read of every row compared */
const READ: readonly RowField[] = ['type', 'parent', 'key', 'properties', 'geometry', 'pinned'];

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

/** A row as the sequence leaves it */
interface ModelRow {
  key: string;
  parent: string;
  type: string;
  n: number;
  x: number;
  pinned: boolean;
  deleted: boolean;
}

/** What tables read of their rows not deleted, by ids */
interface Read {
  readonly order: string[];
  readonly rowCount: number;
  readonly items: string[];
  readonly values: Map<string, unknown[]>;
}

/** What tables read, the rows and the groups named by their ids */
function readOf(made: ReturnType<typeof createTables>, groupIds: Map<number, string>): Read {
  const { tables } = made;
  const view = tables.get(TABLE);
  if (!view) return { order: [], rowCount: 0, items: [], values: new Map() };
  const all = view.listRowRefs(0, view.rowCountWithDeleted);
  const deleted = tables.readValues(all, ['deleted']).deleted as Uint8Array;
  const refs = all.filter((_, i) => deleted[i] === 0);
  const order = [...refs].map((ref) => tables.getRowId(ref) as string);
  const listed = view.listItems(0, view.itemCount);
  const items = [...listed.refs].map((ref, i) =>
    listed.types[i] === 0 ? `row ${tables.getRowId(ref)}` : `group ${groupIds.get(ref)}`,
  );
  const read = tables.readValues(refs, READ);
  const values = new Map<string, unknown[]>();
  order.forEach((id, i) => {
    values.set(
      id,
      READ.map((field) => read.fields.get(field)?.[i]),
    );
  });
  return { order, rowCount: view.rowCount, items, values };
}

/** A budget of a few steps a frame */
function budgetOf(steps: number): TableWorkBudget {
  let done = 0;
  return {
    canStep: () => done < steps,
    step: (work) => {
      done++;
      return work(Number.POSITIVE_INFINITY);
    },
  };
}

/**
 * Writes a sequence made from a seed a row at a time, and makes tables of the rows it leaves in
 * one write
 *
 * @param versions Whether the next versions of the pages are made and swapped in between the
 *   writes
 */
function sequenceOf(seed: number, versions: boolean, steps = 2_000) {
  const random = seededRandom(seed);
  const int = (n: number) => Math.floor(random() * n);
  const keyOf = () => `K${String(int(300)).padStart(3, '0')}${'abcdefgh'[int(8)]}`;
  const typeOf = () => ['a', 'b', 'c'][int(3)];
  const made = createTables({ columns: COLUMNS });
  const { writer } = made;
  const pages = listPages(made.tables) as TablesStore;
  const rows = new Map<string, ModelRow>();
  const refOf = new Map<string, number>();
  const groups = new Map<string, { ref: number; key: string }>();
  const groupIds = new Map<number, string>();

  // A page of rows to start from
  const builder = createPageBuilder({ columns: COLUMNS });
  for (let i = 0; i < 200; i++) {
    const row: ModelRow = {
      key: `K${String(i + (i >> 1)).padStart(3, '0')}`,
      parent: TABLE,
      type: 'a',
      n: i,
      x: i,
      pinned: false,
      deleted: false,
    };
    rows.set(`p${i}`, row);
    builder.addRow({
      id: `p${i}`,
      key: row.key,
      values: { geometry: point(row.x), type: row.type, properties: { n: row.n }, pinned: false },
    });
  }
  writer.addPages(TABLE, builder.finish());
  pages.addQueuedPages();
  for (const id of rows.keys()) refOf.set(id, made.tables.getRowRef(id) as number);

  const pick = (deleted: boolean): string | undefined => {
    const ids = [...rows.keys()].filter((id) => (rows.get(id) as ModelRow).deleted === deleted);
    return ids.length > 0 ? ids[int(ids.length)] : undefined;
  };
  const parentOf = () => {
    if (groups.size === 0 || random() < 0.6) return TABLE;
    const ids = [...groups.keys()];
    return ids[int(ids.length)];
  };
  const write = (id: string, fields: Array<[RowField, unknown]>, deleted?: boolean) => {
    writer.writeRows({
      rows: Int32Array.of(refOf.get(id) as number),
      fields: new Map(fields.map(([field, value]) => [field, [value]])),
      ...(deleted !== undefined && { deleted: Uint8Array.of(deleted ? 1 : 0) }),
    });
  };
  const whole = (row: ModelRow): Array<[RowField, unknown]> => [
    ['type', row.type],
    ['parent', row.parent],
    ['geometry', point(row.x)],
    ['key', row.key],
    ['properties:n', row.n],
  ];

  for (let step = 0; step < steps; step++) {
    const r = random();
    if (r < 0.22) {
      const id = `n${step}`;
      const row: ModelRow = {
        key: keyOf(),
        parent: parentOf(),
        type: typeOf(),
        n: int(1000),
        x: int(1000),
        pinned: false,
        deleted: false,
      };
      const [ref] = writer.allocateRowRefs(byteColumnOf([id]));
      refOf.set(id, ref);
      rows.set(id, row);
      write(id, whole(row));
    } else if (r < 0.4) {
      const id = pick(false);
      if (id) {
        const row = rows.get(id) as ModelRow;
        if (random() < 0.7) {
          row.key = keyOf();
          write(id, [['key', row.key]]);
        } else {
          row.parent = parentOf();
          write(id, [['parent', row.parent]]);
        }
      }
    } else if (r < 0.58) {
      const id = pick(false);
      if (id) {
        const row = rows.get(id) as ModelRow;
        const what = int(4);
        if (what === 0) {
          row.n = int(1000);
          write(id, [['properties:n', row.n]]);
        } else if (what === 1) {
          row.type = typeOf();
          write(id, [['type', row.type]]);
        } else if (what === 2) {
          row.x = int(1000);
          write(id, [['geometry', point(row.x)]]);
        } else {
          row.pinned = !row.pinned;
          write(id, [['pinned', row.pinned]]);
        }
      }
    } else if (r < 0.68) {
      const id = pick(false);
      if (id) {
        (rows.get(id) as ModelRow).deleted = true;
        write(id, [], true);
      }
    } else if (r < 0.76) {
      const id = pick(true);
      if (id) {
        // Written without its deletion, made again of the fields written: what it held before
        // is not kept
        const row = rows.get(id) as ModelRow;
        row.key = keyOf();
        row.parent = parentOf();
        row.type = typeOf();
        row.x = int(1000);
        row.n = int(1000);
        row.pinned = false;
        row.deleted = false;
        write(id, whole(row));
      }
    } else if (r < 0.86) {
      const id = `g${step}`;
      const group = { ref: 1000 + step, key: keyOf() };
      groups.set(id, group);
      groupIds.set(group.ref, id);
      writer.writeGroups({
        groups: Int32Array.of(group.ref),
        fields: new Map([
          ['id', [id]],
          ['key', [group.key]],
          ['parent', [TABLE]],
        ]),
      });
    } else if (groups.size > 0) {
      const ids = [...groups.keys()];
      const group = groups.get(ids[int(ids.length)]) as { ref: number; key: string };
      group.key = keyOf();
      writer.writeGroups({
        groups: Int32Array.of(group.ref),
        fields: new Map([['key', [group.key]]]),
      });
    }
    if (versions && step % 25 === 24) {
      pages.rebuild(budgetOf(4));
      pages.swap();
    }
  }

  // The tables made of the rows left, in one write
  const once = createTables({ columns: COLUMNS });
  const groupList = [...groups];
  if (groupList.length > 0) {
    once.writer.writeGroups({
      groups: Int32Array.from(groupList, ([, group]) => group.ref),
      fields: new Map([
        ['id', groupList.map(([id]) => id)],
        ['key', groupList.map(([, group]) => group.key)],
        ['parent', groupList.map(() => TABLE)],
      ]),
    });
  }
  const left = [...rows].filter(([, row]) => !row.deleted);
  const refs = once.writer.allocateRowRefs(byteColumnOf(left.map(([id]) => id)));
  once.writer.writeRows({
    rows: refs,
    fields: new Map<RowField, unknown[]>([
      ['type', left.map(([, row]) => row.type)],
      ['parent', left.map(([, row]) => row.parent)],
      ['geometry', left.map(([, row]) => point(row.x))],
      ['key', left.map(([, row]) => row.key)],
      ['properties:n', left.map(([, row]) => row.n)],
      ['pinned', left.map(([, row]) => row.pinned)],
    ]),
  });
  return { mixed: readOf(made, groupIds), once: readOf(once, groupIds), pages };
}

describe('the delta written a row at a time', () => {
  for (const versions of [false, true]) {
    const name = versions ? 'with the next versions between the writes' : 'with no next version';
    it(`reads the same as the rows left made in one write, ${name}`, () => {
      for (let seed = 1; seed <= 100; seed++) {
        const { mixed, once } = sequenceOf(seed, versions);
        expect(mixed.order, `seed ${seed}`).toEqual(once.order);
        expect(mixed.rowCount, `seed ${seed}`).toBe(once.rowCount);
        expect(mixed.items, `seed ${seed}`).toEqual(once.items);
        for (const [id, values] of once.values) {
          expect(mixed.values.get(id), `seed ${seed}, ${id}`).toEqual(values);
        }
        expect(mixed.values.size, `seed ${seed}`).toBe(once.values.size);
      }
    }, 120_000);
  }

  /**
   * Tables of three pages of rows (`r0` to `r12287`, the key of `ri` is `K` and `i`): the members
   * of the group `gx` (key `K02000x`) in the first page, the members of `gy` (key `K06000x`) in
   * the second
   */
  function threePages() {
    const made = createTables({ columns: COLUMNS });
    const { tables, writer } = made;
    const pages = listPages(tables) as TablesStore;
    writer.writeGroups({
      groups: Int32Array.of(1000, 1001),
      fields: new Map([
        ['id', ['gx', 'gy']],
        ['key', ['K02000x', 'K06000x']],
        ['parent', [TABLE, TABLE]],
      ]),
    });
    const members = 10;
    const count = 3 * 4096;
    const ids = Array.from({ length: count }, (_, i) => `r${i}`);
    const parents = ids.map((_, i) => (i < members ? 'gx' : i < 2 * members ? 'gy' : TABLE));
    const keys = ids.map((_, i) =>
      i < 2 * members ? `a${String(i).padStart(2, '0')}` : `K${String(i).padStart(5, '0')}`,
    );
    const refs = writer.allocateRowRefs(byteColumnOf(ids));
    writer.writeRows({
      rows: refs,
      fields: new Map<RowField, unknown[]>([
        ['type', ids.map(() => 'a')],
        ['parent', parents],
        ['geometry', ids.map((_, i) => point(i))],
        ['key', keys],
        ['properties:n', ids.map((_, i) => i)],
      ]),
    });
    pages.flushVersions();
    /** The page a row is read in (undefined for none) */
    const pageOf = (ref: number) => [...pages.groupsOfRows(Int32Array.of(ref)).keys()][0];
    const first = pageOf(refs[100]);
    const second = pageOf(refs[5000]);
    expect(pageOf(refs[0])).toBe(first);
    expect(pageOf(refs[members])).toBe(second);
    expect(second).not.toBe(first);
    const write = (ref: number, fields: Array<[RowField, unknown]>) =>
      writer.writeRows({
        rows: Int32Array.of(ref),
        fields: new Map(fields.map(([field, value]) => [field, [value]])),
      });
    const groupKey = (ref: number, key: string) =>
      writer.writeGroups({ groups: Int32Array.of(ref), fields: new Map([['key', [key]]]) });
    /** The next version of one page, swapped in */
    const nextVersion = (page: number) => {
      pages.urgeVersions([page]);
      pages.rebuild(budgetOf(1));
      pages.swap();
    };
    const read = (ref: number) => {
      const values = tables.readValues(Int32Array.of(ref), ['properties', 'key']).fields;
      return { properties: values.get('properties')?.[0], key: values.get('key')?.[0] };
    };
    return { tables, pages, refs, first, second, pageOf, write, groupKey, nextVersion, read };
  }

  it('keeps a value written while a copy of the row waits, across reorders of both pages', () => {
    const { pages, refs, first, second, pageOf, write, groupKey, nextVersion, read } = threePages();
    const row = refs[100];
    const other = refs[101];
    // The rows move to the range of the second page, and the next version of that page takes
    // them (their copies there wait for the first page)
    write(row, [['key', 'K05000z']]);
    write(other, [['key', 'K05000y']]);
    nextVersion(second);
    expect(pageOf(row)).toBe(first);
    // A reorder cuts the first page, a value of one row is written, a reorder cuts the second
    // page
    groupKey(1000, 'K02500x');
    expect(pageOf(row)).not.toBe(first);
    write(row, [['properties:n', 901]]);
    groupKey(1001, 'K06500x');
    expect(pages.deltaStats().rows).toBe(2);
    // The next version of the piece of the first page the rows are read in: the copies waiting
    // take them, and the row not written since leaves the delta
    nextVersion(pageOf(row) as number);
    expect(read(row)).toEqual({ properties: { n: 901 }, key: 'K05000z' });
    expect(read(other)).toEqual({ properties: { n: 101 }, key: 'K05000y' });
    expect(pageOf(other)).toBeDefined();
    expect(pages.deltaStats().rows).toBe(1);
    pages.flushVersions();
    expect(read(row)).toEqual({ properties: { n: 901 }, key: 'K05000z' });
    expect(read(other)).toEqual({ properties: { n: 101 }, key: 'K05000y' });
  });

  it('reads no copy left by a next version, after a reorder of its page', () => {
    const { pages, refs, first, second, pageOf, write, groupKey, nextVersion, read } = threePages();
    const row = refs[100];
    // The row moves to the range of the second page, whose next version takes it (its copy there
    // waits), and back to the range of the first page, whose next version takes it with its
    // values of now (the copy in the second page is left)
    write(row, [['key', 'K05000z']]);
    nextVersion(second);
    write(row, [
      ['key', 'K00100z'],
      ['properties:n', 902],
    ]);
    nextVersion(first);
    expect(pageOf(row)).toBe(first);
    expect(pages.deltaStats().rows).toBe(0);
    // The row moves again, a reorder cuts the second page (the copy left there moves with it),
    // and the next version of the first page leaves the row out
    write(row, [['key', 'K09000z']]);
    groupKey(1001, 'K06500x');
    nextVersion(first);
    expect(read(row)).toEqual({ properties: { n: 902 }, key: 'K09000z' });
    pages.flushVersions();
    expect(read(row)).toEqual({ properties: { n: 902 }, key: 'K09000z' });
  });

  it('reads no value of a value column each page keeps on a row that holds none', () => {
    /** Tables, and a row made of a key and a value (none when omitted) */
    const tablesOf = () => {
      const { tables, writer } = createTables({ columns: { ...COLUMNS, fid: 'value' } });
      const pages = listPages(tables) as TablesStore;
      const create = (id: string, i: number, fid?: string) => {
        const [ref] = writer.allocateRowRefs(byteColumnOf([id]));
        const fields = new Map<RowField, unknown[]>([
          ['type', ['a']],
          ['parent', [TABLE]],
          ['geometry', [point(i)]],
          ['key', [`N${i}`]],
        ]);
        if (fid !== undefined) fields.set('fid', [fid]);
        writer.writeRows({ rows: Int32Array.of(ref), fields });
        return ref;
      };
      const fids = (...refs: number[]) =>
        tables.readValues(Int32Array.from(refs), ['fid']).fields.get('fid') as unknown[];
      return { pages, create, fids };
    };
    // A row without the value, then a row with it: their parts are joined, then a next version
    // takes them
    {
      const { pages, create, fids } = tablesOf();
      const none = create('a', 0);
      const held = create('b', 1, 'x');
      expect(pages.deltaStats().parts).toBe(1);
      expect(fids(none, held)).toEqual([undefined, 'x']);
      pages.flushVersions();
      expect(pages.deltaStats().rows).toBe(0);
      expect(fids(none, held)).toEqual([undefined, 'x']);
    }
    // A page of a row without the value, and a row with it in the delta: the next version takes
    // both
    {
      const { pages, create, fids } = tablesOf();
      const none = create('a', 0);
      pages.flushVersions();
      const held = create('b', 1, 'x');
      expect(pages.deltaStats().rows).toBe(1);
      pages.flushVersions();
      expect(pages.deltaStats().rows).toBe(0);
      expect(fids(none, held)).toEqual([undefined, 'x']);
    }
  });

  it('joins a part of rows without a value to a part of a value of its own on each row', () => {
    const columns: TableColumns = { ...COLUMNS, fid: 'value' };
    const { tables, writer } = createTables({ columns });
    const pages = listPages(tables) as TablesStore;
    const builder = createPageBuilder({ columns });
    for (let i = 0; i < 1_000; i++) {
      builder.addRow({
        id: `p${i}`,
        key: `K${String(i).padStart(4, '0')}`,
        values: { geometry: point(i), type: 'a' },
      });
    }
    writer.addPages(TABLE, builder.finish());
    pages.addQueuedPages();
    /** Rows made in one write between the rows of the page, from `from` on */
    const create = (from: number, count: number, fid: boolean): Int32Array => {
      const ids = Array.from({ length: count }, (_, i) => `n${from + i}`);
      const refs = writer.allocateRowRefs(byteColumnOf(ids));
      const fields = new Map<RowField, unknown[]>([
        ['type', ids.map(() => 'a')],
        ['parent', ids.map(() => TABLE)],
        ['geometry', ids.map((_, i) => point(from + i))],
        ['key', ids.map((_, i) => `K${String(from + i).padStart(4, '0')}m`)],
      ]);
      if (fid)
        fields.set(
          'fid',
          ids.map((_, i) => `f${from + i}`),
        );
      writer.writeRows({ rows: refs, fields });
      return refs;
    };
    const held = create(0, 255, true);
    expect(pages.deltaStats().parts).toBe(1);
    // A page holds as many values as it has rows: the newer part, half as large, is joined
    const none = create(255, 128, false);
    expect(pages.deltaStats().parts).toBe(1);
    expect(pages.deltaStats().rows).toBe(255 + 128);
    expect(tables.get(TABLE)?.rowCount).toBe(1_000 + 255 + 128);
    expect(tables.readValues(held, ['fid']).fields.get('fid')).toEqual(
      Array.from({ length: 255 }, (_, i) => `f${i}`),
    );
    expect(tables.readValues(none, ['type', 'fid']).fields).toEqual(
      new Map<string, unknown[]>([
        ['type', Array.from({ length: 128 }, () => 'a')],
        ['fid', Array.from({ length: 128 }, () => undefined)],
      ]),
    );
  });

  it('takes a value of its own on each row of a value column each page keeps', () => {
    const { tables, writer } = createTables({ columns: COLUMNS });
    const count = 4_000;
    const refs: number[] = [];
    for (let i = 0; i < count; i++) {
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
    const read = tables.readValues(Int32Array.from(refs), ['type']);
    expect(read.fields.get('type')).toEqual(refs.map((_, i) => `t${i}`));
    expect(tables.get(TABLE)?.rowCount).toBe(count);
  });

  it('holds many rows made one at a time in few parts', () => {
    const { tables, writer } = createTables({ columns: COLUMNS });
    const pages = listPages(tables);
    for (let i = 0; i < 10_000; i++) {
      const [ref] = writer.allocateRowRefs(byteColumnOf([`n${i}`]));
      writer.writeRows({
        rows: Int32Array.of(ref),
        fields: new Map<RowField, unknown[]>([
          ['type', ['a']],
          ['parent', [TABLE]],
          ['geometry', [point(i)]],
          ['key', [`N${String(i).padStart(6, '0')}`]],
        ]),
      });
    }
    const stats = pages.deltaStats();
    expect(stats.rows).toBe(10_000);
    expect(stats.parts).toBeLessThanOrEqual(20);
    // A part joined of many is one part, past the rows of a page
    const parts = (pages as TablesStore).rowTable(TABLE)?.delta.parts ?? [];
    const largest = Math.max(...parts.map((part) => part.group.data.length));
    expect(largest).toBeGreaterThan(DEFAULT_TARGET_ROWS * PAGE_MAX_ROW_SHARE);
  }, 60_000);

  it('holds few parts after many writes moving rows of a page and rows of the delta again', () => {
    const { tables, writer } = createTables({ columns: COLUMNS });
    const pages = listPages(tables);
    const count = 10_000;
    const builder = createPageBuilder({ columns: COLUMNS });
    for (let i = 0; i < count; i++) {
      builder.addRow({
        id: `p${i}`,
        key: `K${String(i).padStart(6, '0')}`,
        values: { geometry: point(i), type: 'a' },
      });
    }
    writer.addPages(TABLE, builder.finish());
    listPages(tables).addQueuedPages();
    const refs = Array.from({ length: count }, (_, i) => tables.getRowRef(`p${i}`) as number);
    const random = seededRandom(7);
    const int = (n: number) => Math.floor(random() * n);
    // The rows not moved yet (taken from the end), and the rows moved (in the delta)
    const still = [...refs];
    for (let i = still.length - 1; i > 0; i--) {
      const j = int(i + 1);
      [still[i], still[j]] = [still[j], still[i]];
    }
    const moved: number[] = [];
    let most = 0;
    for (let step = 0; step < 10_000; step++) {
      const again = moved.length > 0 && (still.length === 0 || random() < 0.5);
      const ref = again ? moved[int(moved.length)] : (still.pop() as number);
      if (!again) moved.push(ref);
      writer.writeRows({
        rows: Int32Array.of(ref),
        fields: new Map<RowField, unknown[]>([
          ['key', [`K${String(int(count)).padStart(6, '0')}m${step}`]],
        ]),
      });
      most = Math.max(most, pages.deltaStats().parts);
    }
    expect(pages.deltaStats().rows).toBe(moved.length);
    expect(pages.deltaStats().parts).toBeLessThanOrEqual(20);
    expect(most).toBeLessThanOrEqual(20);
  }, 120_000);

  it('reads no copy the rows of the delta left when they moved again', () => {
    const { tables, writer } = createTables({ columns: COLUMNS });
    const pages = listPages(tables);
    const count = 1_000;
    const builder = createPageBuilder({ columns: COLUMNS });
    for (let i = 0; i < count; i++) {
      builder.addRow({
        id: `p${i}`,
        key: `K${String(i).padStart(6, '0')}`,
        values: { geometry: point(i), type: 'a', properties: { n: i } },
      });
    }
    writer.addPages(TABLE, builder.finish());
    pages.addQueuedPages();
    const refs = Array.from({ length: count }, (_, i) => tables.getRowRef(`p${i}`) as number);
    const move = (i: number, key: string, old: unknown) =>
      writer.writeRows({
        rows: Int32Array.of(refs[i]),
        fields: new Map<RowField, unknown[]>([
          ['key', [key]],
          ['properties:old', [old]],
        ]),
      });
    // Each row moved into the delta, then moved again (the key `old` taken off)
    for (let i = 0; i < count; i++) move(i, `L${String(count - i).padStart(6, '0')}`, 1);
    for (let i = 0; i < count; i++) move(i, `M${String(i).padStart(6, '0')}`, undefined);
    expect(pages.deltaStats().rows).toBe(count);
    const view = tables.get(TABLE);
    expect(view?.rowCount).toBe(count);
    expect(view?.rowCountWithDeleted).toBe(count);
    const order = view?.listRowRefs(0, count + 10) ?? new Int32Array(0);
    expect([...order]).toEqual(refs);
    expect(tables.listKeys('properties').sort()).toEqual(['n']);
  });
});
