// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The deleted rows whose ids are forgotten (`TablesWriter.forgetIds`)
 *
 * - After `forgetIds`, a row of the same id can be made at any time, by `writeRows` (one row, or
 *   a run of new rows built into a page of their own) or by `addPages`: the new row gets a new
 *   reference. A row whose id is forgotten is built again by no rebuild (the delta made again, a
 *   version of a page, a page cut, a creation built, rows put in the delta)
 * - The row whose id is forgotten is read by no list of the rows (`scan`, the keys of every row),
 *   and its reference is given to no other row while the tables hold the row. Once the work is
 *   done, the references in use are as many as the rows the tables hold
 * - Every place a row may be in before its id is forgotten (a page, a page written in place, a
 *   page and the delta, the delta, the delta written in place, a new row of a creation), both
 *   ways of letting it go (deleted with no token, and deleted with a token let go of), and every
 *   way of making the id again
 * - What `readValues` reads of the row whose id is forgotten
 * - The delta made again leaves the row out without reading every row of the table
 */

import { describe, expect, it, vi } from 'vitest';
import { createPageBuilder } from '../row-blocks/row-group-builder.js';
import { IdIndex } from './id-index.js';
import { CREATE_GROUP_MIN_ROWS } from './new-rows.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import type { TablesWorker } from './versions.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  fid: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});

const TABLE = '0000000000000-1';
const OTHER = '0000000000000-2';
/** The reference of a group (the user of the tables gives it) */
const GROUP = 1000;

/** The rows of the page the tables start with, and their keys */
const PAGE_IDS = Array.from({ length: 8 }, (_, i) => `p${i}`);
const pageKey = (i: number) => `K${i}0`;

/** A point */
function point(x: number) {
  return { name: 'Point', depth: 0 as const, points: [x, x] };
}

/** A path of three points (another form than a point: written in place over it) */
function path(x: number) {
  return {
    name: 'LineString',
    depth: 1 as const,
    points: [
      [x, x],
      [x + 1, x],
      [x + 2, x + 1],
    ],
  };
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

/** A new row: its key, and the keys of its `struct` column */
interface NewRow {
  readonly id: string;
  readonly key: string;
  readonly properties?: Readonly<Record<string, unknown>>;
}

/**
 * Tables of a page of rows, and what a sequence does to them: the rows not deleted are kept by
 * their ids, to be compared with what the tables read
 */
function tablesOf(pageRows = PAGE_IDS.length, only?: number, worker?: TablesWorker) {
  const released: Int32Array[] = [];
  const made = createTables({
    columns: COLUMNS,
    onRelease: (rows) => {
      released.push(rows);
    },
    worker,
  });
  const { tables, writer } = made;
  const store = listPages(tables) as TablesStore;
  const builder = createPageBuilder({ columns: COLUMNS });
  for (let i = 0; i < pageRows; i++) {
    builder.addRow({
      id: `p${i}`,
      key: pageRows === PAGE_IDS.length ? pageKey(i) : `K${String(i).padStart(6, '0')}`,
      values: {
        geometry: point(i),
        fid: 'f0',
        properties: i === only ? { only: 1, a: i } : { a: i },
      },
    });
  }
  writer.addPages(TABLE, builder.finish());
  store.addQueuedPages();
  const alive = new Set<string>(Array.from({ length: pageRows }, (_, i) => `p${i}`));

  /** Creates rows by writing them whole */
  const create = (rows: readonly NewRow[]): Int32Array => {
    const refs = writer.allocateRowRefs(byteColumnOf(rows.map((row) => row.id)));
    const keys = new Set<string>();
    for (const row of rows) for (const key of Object.keys(row.properties ?? {})) keys.add(key);
    const fields = new Map<RowField, unknown[]>([
      ['parent', rows.map(() => TABLE)],
      ['key', rows.map((row) => row.key)],
      ['geometry', rows.map((_, i) => point(i))],
      ['fid', rows.map(() => 'f0')],
    ]);
    for (const key of keys) {
      fields.set(
        `properties:${key}`,
        rows.map((row) => row.properties?.[key]),
      );
    }
    writer.writeRows({ rows: refs, fields, deleted: new Uint8Array(rows.length) });
    for (const row of rows) alive.add(row.id);
    return refs;
  };

  /** Adds a page of new rows */
  const addPage = (rows: readonly NewRow[]): void => {
    const page = createPageBuilder({ columns: COLUMNS });
    rows.forEach((row, i) => {
      page.addRow({
        id: row.id,
        key: row.key,
        values: { geometry: point(i), fid: 'f0', properties: row.properties ?? {} },
      });
    });
    writer.addPages(TABLE, page.finish());
    for (const row of rows) alive.add(row.id);
  };

  /** Writes fields of rows */
  const write = (refs: Int32Array, entries: ReadonlyArray<readonly [RowField, unknown[]]>) => {
    writer.writeRows({ rows: refs, fields: new Map(entries) });
  };

  /** Deletes rows (with a token, or none) */
  const remove = (refs: Int32Array, token?: number): void => {
    for (const ref of refs) alive.delete(tables.getRowId(ref) as string);
    writer.writeRows(
      { rows: refs, fields: new Map(), deleted: new Uint8Array(refs.length).fill(1) },
      token === undefined ? {} : { restoreToken: token },
    );
  };

  /** Runs the work of the tables to its end */
  const finish = (): void => {
    for (let i = 0; i < 32 && (i === 0 || store.hasPendingWork); i++) {
      store.addQueuedPages();
      store.flushVersions();
    }
    expect(store.hasPendingWork).toBe(false);
  };

  /** The handles whose ids are forgotten and whose rows are not freed yet */
  const forgotten = (): ReadonlySet<number> =>
    (store as unknown as { kept: { forgotten: ReadonlySet<number> } }).kept.forgotten;

  return {
    tables,
    writer,
    store,
    released,
    alive,
    create,
    addPage,
    write,
    remove,
    finish,
    forgotten,
  };
}

type Tested = ReturnType<typeof tablesOf>;

/** The copies of a row the pages and the delta of the table hold */
function copiesOf(store: TablesStore, ref: number): number {
  const table = store.rowTable(TABLE);
  let count = 0;
  const groups = table ? Array.from({ length: table.groupCount }, (_, g) => table.groupAt(g)) : [];
  for (const group of groups) for (const handle of group.data.rows) if (handle === ref) count++;
  for (const part of table?.delta.parts ?? []) {
    part.group.data.rows.forEach((handle, r) => {
      if (handle === ref && part.gone[r] === 0) count++;
    });
  }
  return count;
}

/** The ids of rows */
function idsOf(tested: Tested, refs: Iterable<number>): string[] {
  return [...refs].map((ref) => tested.tables.getRowId(ref) as string).sort();
}

/**
 * What the tables read is what the sequence did: the rows not deleted, by their count, the scan
 * and the order; the row of the id made again; the row whose id is forgotten read nowhere, and its
 * reference given to no other row while the tables hold it
 */
function expectRead(
  tested: Tested,
  id: string,
  forgottenRef: number,
  fresh: { ref: number; value: unknown },
): void {
  const { tables, writer, alive, forgotten } = tested;
  expect(writer.getRowRefWithDeleted(id)).toEqual({ row: fresh.ref, deleted: false });
  const held = forgotten().has(forgottenRef);
  if (held) {
    expect(fresh.ref).not.toBe(forgottenRef);
    expect(tables.listKeys('properties', Int32Array.of(forgottenRef))).toEqual([]);
  }
  const read = tables.readValues(Int32Array.of(fresh.ref), ['properties:fresh', 'deleted']);
  expect(read.fields.get('properties:fresh')).toEqual([fresh.value]);
  expect(read.deleted).toEqual(Uint8Array.of(0));
  const view = tables.get(TABLE);
  expect(view?.rowCount).toBe(alive.size);
  const scanned: number[] = [];
  for (const batch of tables.scan()) scanned.push(...batch);
  expect(idsOf(tested, scanned)).toEqual([...alive].sort());
  if (held) expect(scanned).not.toContain(forgottenRef);
  // The rows of the order that are not deleted
  const order = view?.listRowRefs(0, view.rowCountWithDeleted) ?? new Int32Array(0);
  const deleted = tables.readValues(order, ['deleted']).deleted as Uint8Array;
  expect(
    idsOf(
      tested,
      order.filter((_, i) => deleted[i] === 0),
    ),
  ).toEqual([...alive].sort());
  // The key only the row whose id is forgotten held
  expect(tables.listKeys('properties')).not.toContain('only');
}

/** The places a row may be in before its id is forgotten: each makes it, and says where it is */
const PLACES: ReadonlyArray<{
  readonly name: string;
  readonly make: (tested: Tested) => { id: string; ref: number };
}> = [
  {
    name: 'a row of a page',
    make: (tested) => {
      const { store, tables } = tested;
      const ref = tables.getRowRef('p3') as number;
      expect(store.ids.mainGroup(ref)).toBeGreaterThanOrEqual(0);
      expect(store.ids.deltaTable(ref)).toBe(-1);
      return { id: 'p3', ref };
    },
  },
  {
    name: 'a row of a page written in place',
    make: (tested) => {
      const { store, tables, write } = tested;
      const ref = tables.getRowRef('p3') as number;
      write(Int32Array.of(ref), [['properties:only', [2]]]);
      expect(store.deltaRowCount()).toBe(0);
      const group = store.rowGroup(store.ids.mainGroup(ref))?.group;
      expect(group?.values?.has(store.ids.mainRow(ref))).toBe(true);
      return { id: 'p3', ref };
    },
  },
  {
    name: 'a row moved from its page to the delta',
    make: (tested) => {
      const { store, tables, write } = tested;
      const ref = tables.getRowRef('p3') as number;
      write(Int32Array.of(ref), [['key', ['K35']]]);
      expect(store.ids.deltaTable(ref)).toBeGreaterThanOrEqual(0);
      expect(store.ids.mainGroup(ref)).toBeGreaterThanOrEqual(0);
      return { id: 'p3', ref };
    },
  },
  {
    name: 'a row of the delta not written in place',
    make: (tested) => {
      const { store, create } = tested;
      const [ref] = create([{ id: 'q', key: 'K15', properties: { only: 1 } }]);
      expect(store.ids.deltaTable(ref)).toBeGreaterThanOrEqual(0);
      expect(store.ids.mainGroup(ref)).toBe(-1);
      return { id: 'q', ref };
    },
  },
  {
    name: 'a row of the delta with a key of the struct column written in place',
    make: (tested) => {
      const { store, create, write } = tested;
      const [ref] = create([{ id: 'q', key: 'K15', properties: { a: 1 } }]);
      write(Int32Array.of(ref), [['properties:only', [2]]]);
      const delta = store.rowTable(TABLE)?.delta.part(store.ids.deltaPart(ref))?.group;
      expect(delta?.values?.has(store.ids.deltaSlot(ref))).toBe(true);
      return { id: 'q', ref };
    },
  },
  {
    name: 'a row of the delta with its shape written in place',
    make: (tested) => {
      const { store, create, write } = tested;
      const [ref] = create([{ id: 'q', key: 'K15', properties: { only: 1 } }]);
      write(Int32Array.of(ref), [['geometry', [path(5)]]]);
      const delta = store.rowTable(TABLE)?.delta.part(store.ids.deltaPart(ref))?.group;
      expect(delta?.geometries?.geometry(store.ids.deltaSlot(ref))).toBeDefined();
      return { id: 'q', ref };
    },
  },
  {
    name: `a new row of ${CREATE_GROUP_MIN_ROWS} and more not in a page yet`,
    make: (tested) => {
      const { store, create } = tested;
      const count = CREATE_GROUP_MIN_ROWS + 6;
      const refs = create(
        Array.from({ length: count }, (_, i) => ({
          id: `n${i}`,
          key: `Z${String(i).padStart(4, '0')}`,
          properties: i === 5 ? { only: 1 } : { a: i },
        })),
      );
      expect(store.hasPendingWork).toBe(true);
      expect(store.ids.mainGroup(refs[5])).toBe(-1);
      expect(store.ids.deltaTable(refs[5])).toBe(-1);
      return { id: 'n5', ref: refs[5] };
    },
  },
];

/** The ways of letting a deleted row go: each deletes it, and forgets its id */
const LETTING_GO: ReadonlyArray<{
  readonly name: string;
  readonly forget: (tested: Tested, ref: number) => void;
}> = [
  {
    name: 'deleted with no token',
    forget: (tested, ref) => {
      tested.remove(Int32Array.of(ref));
      tested.writer.forgetIds(Int32Array.of(ref));
    },
  },
  {
    name: 'deleted with a token let go of',
    forget: (tested, ref) => {
      const { writer, released, remove } = tested;
      const token = writer.createRestoreToken();
      remove(Int32Array.of(ref), token);
      // Kept: its id is not forgotten
      writer.forgetIds(Int32Array.of(ref));
      expect(writer.getRowRefWithDeleted(tested.tables.getRowId(ref) as string)).toEqual({
        row: ref,
        deleted: true,
      });
      released.length = 0;
      writer.release(token);
      expect(released).toHaveLength(1);
      expect([...released[0]]).toContain(ref);
      writer.forgetIds(released[0]);
    },
  },
];

/** The ways of making the id again: each makes the row, and gives its reference */
const MAKING_AGAIN: ReadonlyArray<{
  readonly name: string;
  readonly make: (tested: Tested, id: string) => number;
}> = [
  {
    name: 'one row written whole',
    make: (tested, id) => {
      const [ref] = tested.create([{ id, key: 'K33', properties: { fresh: 'made' } }]);
      return ref;
    },
  },
  {
    name: `${CREATE_GROUP_MIN_ROWS} rows and more written whole, the id among them`,
    make: (tested, id) => {
      const count = CREATE_GROUP_MIN_ROWS + 4;
      tested.create(
        Array.from({ length: count }, (_, i) => ({
          id: i === 7 ? id : `m${i}`,
          key: `Y${String(i).padStart(4, '0')}`,
          properties: i === 7 ? { fresh: 'made' } : { a: i },
        })),
      );
      return tested.writer.getRowRefWithDeleted(id)?.row as number;
    },
  },
  {
    name: 'a page that holds the id',
    make: (tested, id) => {
      tested.addPage([
        { id: 'x0', key: 'X0' },
        { id, key: 'X1', properties: { fresh: 'made' } },
        { id: 'x2', key: 'X2' },
      ]);
      return tested.writer.getRowRefWithDeleted(id)?.row as number;
    },
  },
];

describe('a row made again with the id of a row whose id is forgotten', () => {
  for (const place of PLACES) {
    for (const letting of LETTING_GO) {
      for (const making of MAKING_AGAIN) {
        it(`${place.name}, ${letting.name}, made again by ${making.name}`, () => {
          const tested = tablesOf();
          const { tables, writer, store, write, create, remove, finish, forgotten } = tested;
          const { id, ref: before } = place.make(tested);
          letting.forget(tested, before);
          expect(writer.getRowRefWithDeleted(id)).toBeUndefined();
          const ref = making.make(tested, id);
          expect(ref).toBeGreaterThanOrEqual(0);
          expectRead(tested, id, before, { ref, value: 'made' });
          // Its value written in place
          write(Int32Array.of(ref), [['properties:fresh', ['again']]]);
          expectRead(tested, id, before, { ref, value: 'again' });
          // Another row made and deleted, and its id forgotten
          const [other] = create([{ id: 'o1', key: 'K44', properties: { a: 9 } }]);
          expectRead(tested, id, before, { ref, value: 'again' });
          remove(Int32Array.of(other));
          writer.forgetIds(Int32Array.of(other));
          expectRead(tested, id, before, { ref, value: 'again' });
          // Its key of the order written
          write(Int32Array.of(ref), [['key', ['K66']]]);
          expectRead(tested, id, before, { ref, value: 'again' });
          finish();
          expectRead(tested, id, before, { ref, value: 'again' });
          // The references of the rows whose ids are forgotten are freed: as many are in use as
          // rows the tables hold
          expect(forgotten().size).toBe(0);
          expect(store.ids.live).toBe(store.size().rows);
          const view = tables.get(TABLE);
          expect(view?.rowCountWithDeleted).toBe(tested.alive.size);
        });
      }
    }
  }

  it('is made after a row of the delta written in place, deleted and forgotten', () => {
    const { writer, store, create, write, remove } = tablesOf();
    const [kept, gone] = create([
      { id: 'k', key: 'K15' },
      { id: 'q', key: 'K16' },
    ]);
    write(Int32Array.of(gone), [['properties:name', ['x']]]);
    remove(Int32Array.of(gone));
    writer.forgetIds(Int32Array.of(gone));
    const [made] = create([{ id: 'q', key: 'K17' }]);
    expect(made).not.toBe(gone);
    expect(writer.getRowRefWithDeleted('q')).toEqual({ row: made, deleted: false });
    expect(writer.getRowRefWithDeleted('k')).toEqual({ row: kept, deleted: false });
    // The row left the delta when it was made again, and its reference is freed
    expect(store.ids.has(gone)).toBe(false);
    expect(store.ids.live).toBe(store.size().rows);
  });

  it('is made again after its row moved from a page to the delta and was written there', () => {
    const { tables, writer, store, write, remove, create, finish, forgotten } = tablesOf();
    const before = tables.getRowRef('p3') as number;
    write(Int32Array.of(before), [['key', ['K35']]]);
    write(Int32Array.of(before), [['properties:name', ['x']]]);
    remove(Int32Array.of(before));
    writer.forgetIds(Int32Array.of(before));
    const [made] = create([{ id: 'p3', key: 'K36' }]);
    // Its copy in its page is still there: it stays in the delta, deleted, until that page is
    // built again
    expect(forgotten().has(before)).toBe(true);
    expect(store.ids.deltaTable(before)).toBeGreaterThanOrEqual(0);
    expect(tables.readValues(Int32Array.of(before), ['deleted']).deleted).toEqual(Uint8Array.of(1));
    expect(writer.getRowRefWithDeleted('p3')).toEqual({ row: made, deleted: false });
    finish();
    expect(forgotten().size).toBe(0);
    expect(store.ids.live).toBe(store.size().rows);
  });

  it('leaves the row of the delta in while a version of the pages of its table is pending', () => {
    const { tables, writer, store, write, remove, create, finish, forgotten } = tablesOf();
    const [gone] = create([{ id: 'q', key: 'K15' }]);
    write(Int32Array.of(gone), [['properties:name', ['x']]]);
    // A version of the page the row goes to, built and waiting for the side that draws it
    let up = false;
    const detach = store.attachReceiver({
      uploaded: () => up,
      swapped: () => {},
      dropped: () => {},
    });
    store.urgeVersions([store.ids.mainGroup(tables.getRowRef('p1') as number)]);
    store.rebuild({ canStep: () => true, step: (work) => work(Number.POSITIVE_INFINITY) });
    expect(store.versionStats().pending).toBe(1);
    remove(Int32Array.of(gone));
    writer.forgetIds(Int32Array.of(gone));
    const [made] = create([{ id: 'q', key: 'K16' }]);
    // The version may hold the row: it stays, and its reference is not given again
    expect(forgotten().has(gone)).toBe(true);
    expect(made).not.toBe(gone);
    expect(writer.getRowRefWithDeleted('q')).toEqual({ row: made, deleted: false });
    up = true;
    store.swap();
    expect(store.versionStats().pending).toBe(0);
    detach();
    finish();
    expect(writer.getRowRefWithDeleted('q')).toEqual({ row: made, deleted: false });
    expect(forgotten().size).toBe(0);
    expect(store.ids.live).toBe(store.size().rows);
  });
});

/**
 * Rows of the delta made in many writes, so it holds parts of several sizes: a write of 40 rows,
 * then rows one at a time (keys among the rows of the page, `K5..`, no key of the sequences)
 */
function fillDelta(tested: Tested, from: number, singles: number): void {
  const key = (i: number) => `K5${String(i).padStart(3, '0')}`;
  if (from === 0) {
    tested.create(
      Array.from({ length: 40 }, (_, i) => ({ id: `d${i}`, key: key(i), properties: { a: i } })),
    );
  }
  const start = from === 0 ? 40 : from;
  for (let i = start; i < start + singles; i++) {
    tested.create([{ id: `d${i}`, key: key(i), properties: { a: i } }]);
  }
}

describe('a row made again with the id of a row whose id is forgotten, the delta in parts', () => {
  for (const place of PLACES) {
    for (const letting of LETTING_GO) {
      for (const making of MAKING_AGAIN) {
        it(`${place.name}, ${letting.name}, made again by ${making.name}`, () => {
          const tested = tablesOf();
          const { tables, writer, store, write, create, remove, finish, forgotten } = tested;
          const { id, ref: before } = place.make(tested);
          // The rows of the delta made after the row are joined with it (when it is in the delta)
          fillDelta(tested, 0, 10);
          expect(store.deltaStats().parts).toBeGreaterThanOrEqual(2);
          letting.forget(tested, before);
          expect(store.deltaStats().parts).toBeGreaterThanOrEqual(2);
          // The parts joined while the row whose id is forgotten is among them
          const joined = store.deltaStats().rowsBuilt;
          fillDelta(tested, 50, 7);
          expect(store.deltaStats().rowsBuilt - joined).toBeGreaterThan(7);
          expect(writer.getRowRefWithDeleted(id)).toBeUndefined();
          const ref = making.make(tested, id);
          expect(ref).toBeGreaterThanOrEqual(0);
          expectRead(tested, id, before, { ref, value: 'made' });
          write(Int32Array.of(ref), [['properties:fresh', ['again']]]);
          expectRead(tested, id, before, { ref, value: 'again' });
          const [other] = create([{ id: 'o1', key: 'K44', properties: { a: 9 } }]);
          expectRead(tested, id, before, { ref, value: 'again' });
          remove(Int32Array.of(other));
          writer.forgetIds(Int32Array.of(other));
          expectRead(tested, id, before, { ref, value: 'again' });
          fillDelta(tested, 60, 5);
          expectRead(tested, id, before, { ref, value: 'again' });
          write(Int32Array.of(ref), [['key', ['K66']]]);
          expectRead(tested, id, before, { ref, value: 'again' });
          finish();
          expectRead(tested, id, before, { ref, value: 'again' });
          expect(forgotten().size).toBe(0);
          expect(store.ids.live).toBe(store.size().rows);
          const view = tables.get(TABLE);
          expect(view?.rowCountWithDeleted).toBe(tested.alive.size);
        });
      }
    }
  }
});

describe('a row whose id is forgotten built again by no other rebuild', () => {
  /** The work a frame does, with no limit */
  const budget = { canStep: () => true, step: <T>(work: (deadline: number) => T) => work(0) };

  /** The row of an id is the one made again, and the references in use are the rows held */
  function expectMadeAgain(tested: Tested, id: string, before: number, made: number): void {
    const { writer, store, finish, forgotten } = tested;
    // Its reference is given to no other row while the tables hold the row
    if (forgotten().has(before)) expect(made).not.toBe(before);
    expect(writer.getRowRefWithDeleted(id)).toEqual({ row: made, deleted: false });
    finish();
    expect(writer.getRowRefWithDeleted(id)).toEqual({ row: made, deleted: false });
    expect(tested.tables.readValues(Int32Array.of(made), ['deleted']).deleted).toEqual(
      Uint8Array.of(0),
    );
    // A row whose id is forgotten is freed, or still held deleted by a page (until the page is
    // built again)
    for (const handle of forgotten()) {
      expect(store.ids.mainGroup(handle) >= 0 || store.ids.deltaTable(handle) >= 0).toBe(true);
      expect(tested.tables.readValues(Int32Array.of(handle), ['deleted']).deleted).toEqual(
        Uint8Array.of(1),
      );
    }
    expect(store.ids.live).toBe(store.size().rows);
  }

  /**
   * Rows created deleted, many enough to be built into a page of their own (the ids of all but the
   * first forgotten), or only the first deleted; the first with a key of its own when given
   */
  function createdDeleted(
    tested: Tested,
    firstOnly = false,
    parent = TABLE,
    firstKey?: string,
  ): Int32Array {
    const count = CREATE_GROUP_MIN_ROWS + 6;
    const ids = Array.from({ length: count }, (_, i) => `n${i}`);
    const refs = tested.writer.allocateRowRefs(byteColumnOf(ids));
    const deleted = new Uint8Array(count).fill(1);
    if (firstOnly) deleted.fill(0, 1);
    tested.writer.writeRows({
      rows: refs,
      fields: new Map<RowField, unknown[]>([
        ['parent', ids.map(() => parent)],
        ['key', ids.map((_, i) => (i === 0 && firstKey) || `Z${String(i).padStart(4, '0')}`)],
        ['geometry', ids.map((_, i) => point(i))],
        ['fid', ids.map(() => 'f0')],
        ['properties:only', ids.map((_, i) => (i === 0 ? 1 : undefined))],
      ]),
      deleted,
    });
    if (!firstOnly) tested.writer.forgetIds(refs.subarray(1));
    expect(tested.store.ids.mainGroup(refs[0])).toBe(-1);
    expect(tested.store.ids.deltaTable(refs[0])).toBe(-1);
    return refs;
  }

  /** A group of the table whose members are in a page of their own */
  function groupOfMembers(tested: Tested): Int32Array {
    const { writer, finish } = tested;
    writer.writeGroups({
      groups: Int32Array.of(GROUP),
      fields: new Map([
        ['id', ['g1']],
        ['key', ['K25']],
        ['parent', [TABLE]],
      ]),
    });
    const count = CREATE_GROUP_MIN_ROWS + 6;
    const ids = Array.from({ length: count }, (_, i) => `m${i}`);
    const refs = writer.allocateRowRefs(byteColumnOf(ids));
    writer.writeRows({
      rows: refs,
      fields: new Map<RowField, unknown[]>([
        ['parent', ids.map(() => 'g1')],
        ['key', ids.map((_, i) => `M${String(i).padStart(4, '0')}`)],
        ['geometry', ids.map((_, i) => point(i))],
        ['fid', ids.map(() => 'f0')],
      ]),
    });
    finish();
    expect(tested.store.ids.mainGroup(refs[3])).toBeGreaterThanOrEqual(0);
    return refs;
  }

  /** A member of the group made again with an id, written in place in the delta */
  function memberMadeAgain(tested: Tested, id: string): number {
    const { writer, write } = tested;
    const [made] = writer.allocateRowRefs(byteColumnOf([id]));
    writer.writeRows({
      rows: Int32Array.of(made),
      fields: new Map<RowField, unknown[]>([
        ['parent', ['g1']],
        ['key', ['M0003a']],
        ['geometry', [point(3)]],
        ['fid', ['f0']],
      ]),
    });
    write(Int32Array.of(made), [['properties:name', ['y']]]);
    return made;
  }

  it('is left out of new rows built to be read before they are in a page', () => {
    const tested = tablesOf();
    const refs = createdDeleted(tested);
    expect(tested.store.hasPendingWork).toBe(true);
    tested.writer.forgetIds(refs.subarray(0, 1));
    // After the others: it joins them, and they are read from what is built of them
    const [made] = tested.create([{ id: 'n0', key: 'Z9999', properties: { fresh: 1 } }]);
    expect(tested.store.ids.deltaTable(made)).toBe(-1);
    expect(tested.tables.readValues(Int32Array.of(made), ['properties:fresh']).fields).toEqual(
      new Map([['properties:fresh', [1]]]),
    );
    expectMadeAgain(tested, 'n0', refs[0], made);
  });

  it('is left out of new rows built into a page of their own', () => {
    const tested = tablesOf();
    const refs = createdDeleted(tested);
    tested.writer.forgetIds(refs.subarray(0, 1));
    const [made] = tested.create([{ id: 'n0', key: 'Z9999', properties: { fresh: 1 } }]);
    expectMadeAgain(tested, 'n0', refs[0], made);
  });

  it('is left out of new rows built into a page and waiting to be taken in', () => {
    const tested = tablesOf();
    const { store, writer } = tested;
    const refs = createdDeleted(tested);
    for (let i = 0; i < 8 && !store.hasQueuedBlocks; i++) store.rebuild(budget);
    expect(store.hasQueuedBlocks).toBe(true);
    writer.forgetIds(refs.subarray(0, 1));
    const [made] = tested.create([{ id: 'n0', key: 'K15', properties: { fresh: 1 } }]);
    store.addQueuedPages();
    // The page is built again without it, and taken in: the delta holds the row made again only
    expect(store.deltaRowCount()).toBe(1);
    expectMadeAgain(tested, 'n0', refs[0], made);
  });

  it('lists the keys of a deleted new row not in a page yet, and none once its id is forgotten', () => {
    const tested = tablesOf();
    const { tables, writer } = tested;
    const refs = createdDeleted(tested, true);
    expect(tables.listKeys('properties', refs.subarray(0, 1))).toEqual(['only']);
    // Another new row joins them: they are read from what they were written with
    const [next] = writer.allocateRowRefs(byteColumnOf(['n99']));
    writer.writeRows({
      rows: Int32Array.of(next),
      fields: new Map<RowField, unknown[]>([
        ['parent', [TABLE]],
        ['key', ['Z9999']],
        ['geometry', [point(0)]],
        ['fid', ['f0']],
      ]),
    });
    expect(tested.store.newRowInputOf(refs[0])).toBeDefined();
    expect(tables.listKeys('properties', refs.subarray(0, 1))).toEqual(['only']);
    expect(tables.listKeys('properties')).not.toContain('only');
    writer.forgetIds(refs.subarray(0, 1));
    expect(tables.listKeys('properties', refs.subarray(0, 1))).toEqual([]);
    expect(tables.listKeys('properties')).not.toContain('only');
  });

  it('is left out of new rows put into the delta while a reorder of their table waits', () => {
    const tested = tablesOf();
    const { writer, store, write } = tested;
    groupOfMembers(tested);
    const detach = store.attachReceiver({
      uploaded: () => false,
      swapped: () => {},
      dropped: () => {},
    });
    writer.writeGroups({ groups: Int32Array.of(GROUP), fields: new Map([['key', ['K75']]]) });
    const refs = createdDeleted(tested);
    writer.forgetIds(refs.subarray(0, 1));
    const [made] = tested.create([{ id: 'n0', key: 'Z9999', properties: { fresh: 1 } }]);
    expect(store.ids.deltaTable(made)).toBe(-1);
    // Written before it is in a page: the new rows go to the delta, the reorder waiting
    write(Int32Array.of(made), [['properties:fresh', [2]]]);
    expect(store.ids.deltaTable(made)).toBeGreaterThanOrEqual(0);
    expect(store.deltaRowCount()).toBe(1);
    detach();
    expectMadeAgain(tested, 'n0', refs[0], made);
  });

  it('is left out of the new rows of a group not in a page yet that go to another table', () => {
    const tested = tablesOf();
    const { writer, tables } = tested;
    writer.writeGroups({
      groups: Int32Array.of(GROUP),
      fields: new Map([
        ['id', ['g1']],
        ['key', ['L5']],
        ['parent', [TABLE]],
      ]),
    });
    const refs = createdDeleted(tested, false, 'g1');
    writer.forgetIds(refs.subarray(0, 1));
    const [made] = writer.allocateRowRefs(byteColumnOf(['n0']));
    writer.writeRows({
      rows: Int32Array.of(made),
      fields: new Map<RowField, unknown[]>([
        ['parent', ['g1']],
        ['key', ['Z9999']],
        ['geometry', [point(0)]],
        ['fid', ['f0']],
      ]),
    });
    writer.writeGroups({
      groups: Int32Array.of(GROUP),
      fields: new Map([['parent', [OTHER]]]),
    });
    expect(tables.get(OTHER)?.listGroupMembers(GROUP, 0, refs.length)).toEqual(Int32Array.of(made));
    expectMadeAgain(tested, 'n0', refs[0], made);
  });

  it('is left out of new rows built in pages by a worker, one of them written', async () => {
    // Pages of a few rows each, built at once
    const worker: TablesWorker = {
      build: async (rows, options) => {
        const builder = createPageBuilder({
          columns: COLUMNS,
          groups: options.groups,
          targetRows: 16,
        });
        for (const row of rows) builder.addRow(row);
        return builder.finish();
      },
      merge: () => Promise.reject(new Error('no merge in a worker here')),
    };
    const tested = tablesOf(PAGE_IDS.length, undefined, worker);
    const { writer, store, write } = tested;
    // The row deleted in the last of the pages
    const refs = createdDeleted(tested, true, TABLE, 'Z0999');
    for (let i = 0; i < 8 && !store.hasQueuedBlocks; i++) {
      store.rebuild(budget);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(store.hasQueuedBlocks).toBe(true);
    writer.forgetIds(refs.subarray(0, 1));
    // A row of them written: it goes to the delta, and the pages wait to be taken in
    write(refs.subarray(1, 2), [['properties:fresh', [1]]]);
    expect(store.hasQueuedBlocks).toBe(true);
    expect(store.ids.deltaTable(refs[1])).toBeGreaterThanOrEqual(0);
    expect(writer.getRowRefWithDeleted('n0')).toBeUndefined();
    // Taken in: built again without the row, which is gone
    store.addQueuedPages();
    expect(store.hasQueuedBlocks).toBe(false);
    expect(store.ids.has(refs[0])).toBe(false);
    expect(store.ids.live).toBe(store.size().rows);
    const [made] = tested.create([{ id: 'n0', key: 'K15', properties: { fresh: 1 } }]);
    expectMadeAgain(tested, 'n0', refs[0], made);
  });

  it('does not go with its group to another table', () => {
    const tested = tablesOf();
    const { writer, tables, store, write, remove } = tested;
    const refs = groupOfMembers(tested);
    const before = refs[3];
    write(Int32Array.of(before), [['properties:name', ['x']]]);
    remove(Int32Array.of(before));
    writer.forgetIds(Int32Array.of(before));
    const made = memberMadeAgain(tested, 'm3');
    expect(store.ids.mainGroup(before)).toBeGreaterThanOrEqual(0);
    writer.writeGroups({
      groups: Int32Array.of(GROUP),
      fields: new Map([['parent', [OTHER]]]),
    });
    const members = tables.get(OTHER)?.listGroupMembers(GROUP, 0, refs.length) ?? [];
    expect(members).toContain(made);
    expect(members).not.toContain(before);
    expectMadeAgain(tested, 'm3', before, made);
  });

  it('is not put into the delta from its page', () => {
    const tested = tablesOf();
    const { tables, writer, store, remove, create } = tested;
    const before = tables.getRowRef('p3') as number;
    remove(Int32Array.of(before));
    writer.forgetIds(Int32Array.of(before));
    const [made] = create([{ id: 'p3', key: 'K36', properties: { fresh: 1 } }]);
    expect(store.deltaRowCount()).toBe(1);
    store.toDelta([before]);
    // Not built again: the delta holds the row made again only
    expect(store.deltaRowCount()).toBe(1);
    expect(store.ids.deltaTable(before)).toBe(-1);
    expect(store.ids.live).toBe(store.size().rows);
    expectMadeAgain(tested, 'p3', before, made);
  });

  it('is cut out of its page as it is when the members of a group are put in another order', () => {
    const tested = tablesOf();
    const { writer, store, write, remove } = tested;
    const refs = groupOfMembers(tested);
    const before = refs[3];
    write(Int32Array.of(before), [['properties:name', ['x']]]);
    remove(Int32Array.of(before));
    writer.forgetIds(Int32Array.of(before));
    const made = memberMadeAgain(tested, 'm3');
    expect(store.ids.mainGroup(before)).toBeGreaterThanOrEqual(0);
    writer.writeGroups({ groups: Int32Array.of(GROUP), fields: new Map([['key', ['K75']]]) });
    expectMadeAgain(tested, 'm3', before, made);
  });

  it('is not built again for a value written while the next version of its page was built', () => {
    const tested = tablesOf();
    const { tables, writer, store, write, create } = tested;
    // A value of the page that no row holds any more: the next version of the page holds it not
    const other = tables.getRowRef('p2') as number;
    write(Int32Array.of(other), [['fid', ['f1']]]);
    tested.finish();
    write(Int32Array.of(other), [['fid', ['f0']]]);
    expect(store.deltaRowCount()).toBe(0);
    let up = false;
    const detach = store.attachReceiver({
      uploaded: () => up,
      swapped: () => {},
      dropped: () => {},
    });
    const before = tables.getRowRef('p1') as number;
    // A row of the delta makes the page due for its next version
    create([{ id: 'z', key: 'K15' }]);
    store.urgeVersions([store.ids.mainGroup(before)]);
    store.rebuild(budget);
    expect(store.versionStats().pending).toBe(1);
    // Written in place with that value while the version waits, deleted, and forgotten
    writer.writeRows({
      rows: Int32Array.of(before),
      fields: new Map([['fid', ['f1']]]),
      deleted: Uint8Array.of(1),
    });
    expect(store.ids.deltaTable(before)).toBe(-1);
    writer.forgetIds(Int32Array.of(before));
    const [made] = create([{ id: 'p1', key: 'K11', properties: { fresh: 1 } }]);
    write(Int32Array.of(made), [['properties:name', ['y']]]);
    up = true;
    store.swap();
    detach();
    expect(tables.readValues(Int32Array.of(before), ['deleted']).deleted).toEqual(Uint8Array.of(1));
    expectMadeAgain(tested, 'p1', before, made);
  });

  it('is taken as it is into the next version of the page its place is in', () => {
    // Two pages too large to be built again together
    const tested = tablesOf(8_192);
    const { tables, writer, store, write, remove, create } = tested;
    const page = (id: string) => store.ids.mainGroup(tables.getRowRef(id) as number);
    const first = page('p100');
    const second = page('p5000');
    expect(first).not.toBe(second);
    const before = tables.getRowRef('p100') as number;
    // Moved to the place of the other page, and written in the delta
    write(Int32Array.of(before), [['key', ['K005000a']]]);
    write(Int32Array.of(before), [['properties:name', ['x']]]);
    remove(Int32Array.of(before));
    writer.forgetIds(Int32Array.of(before));
    const [made] = create([{ id: 'p100', key: 'K005000b', properties: { fresh: 1 } }]);
    write(Int32Array.of(made), [['properties:name', ['y']]]);
    expect(store.ids.mainGroup(before)).toBe(first);
    // The versions of the two pages: the one of the place of the two rows of the delta takes them
    expectMadeAgain(tested, 'p100', before, made);
  });

  it('is taken as it is into the next version of the page its place is in, its id in a page', () => {
    const tested = tablesOf(8_192);
    const { tables, writer, store, write, remove, addPage } = tested;
    const page = (id: string) => store.ids.mainGroup(tables.getRowRef(id) as number);
    const first = page('p100');
    const second = page('p5000');
    expect(first).not.toBe(second);
    const before = tables.getRowRef('p100') as number;
    write(Int32Array.of(before), [['key', ['K005000a']]]);
    write(Int32Array.of(before), [['properties:name', ['x']]]);
    remove(Int32Array.of(before));
    writer.forgetIds(Int32Array.of(before));
    // Made again by a page after every row: the delta is not made again
    addPage([{ id: 'p100', key: 'L0', properties: { fresh: 1 } }]);
    const made = writer.getRowRefWithDeleted('p100')?.row as number;
    const delta = store.rowTable(TABLE)?.delta.part(store.ids.deltaPart(before))?.group;
    expect(delta?.values?.has(store.ids.deltaSlot(before))).toBe(true);
    expect(store.ids.mainGroup(before)).toBe(first);
    // The version of the page of its place first, while its copy in its own page is there
    const swapped: number[][] = [];
    const detach = store.attachReceiver({
      uploaded: () => true,
      swapped: (version) => {
        swapped.push(version.replaces.map((group) => group.handle));
      },
      dropped: () => {},
    });
    store.urgeVersions([second]);
    store.rebuild(budget);
    store.swap();
    detach();
    expect(swapped[0]).toEqual([second]);
    // The row made again is held once: the row whose id is forgotten got no handle of its id
    expect(copiesOf(store, made)).toBe(1);
    expectMadeAgain(tested, 'p100', before, made);
  });
});

describe('what readValues reads of a row whose id is forgotten', () => {
  it('reads it deleted with its values while the tables hold it, and not there once it is gone', () => {
    const { tables, writer, store, remove, finish, forgotten } = tablesOf(8, 3);
    const before = tables.getRowRef('p3') as number;
    remove(Int32Array.of(before));
    writer.forgetIds(Int32Array.of(before));
    // Its page holds it until the page is built again
    expect(forgotten().has(before)).toBe(true);
    expect(tables.getRowId(before)).toBe('p3');
    const held = tables.readValues(Int32Array.of(before), ['deleted', 'key', 'properties:only']);
    expect(held.deleted).toEqual(Uint8Array.of(1));
    expect(held.fields.get('key')).toEqual([pageKey(3)]);
    expect(held.fields.get('properties:only')).toEqual([1]);
    finish();
    // Gone, and its reference freed (given to no row yet)
    expect(forgotten().has(before)).toBe(false);
    expect(store.ids.has(before)).toBe(false);
    expect(tables.getRowId(before)).toBeUndefined();
    const gone = tables.readValues(Int32Array.of(before), ['deleted', 'key', 'properties:only']);
    expect(gone.deleted).toEqual(Uint8Array.of(1));
    expect(gone.fields.get('key')).toEqual([undefined]);
    expect(gone.fields.get('properties:only')).toEqual([undefined]);
  });
});

describe('the keys of the rows given, deleted rows included', () => {
  it('lists the keys a deleted row a token keeps had before it was deleted', () => {
    const { tables, writer, remove } = tablesOf(8, 3);
    const ref = tables.getRowRef('p3') as number;
    const token = writer.createRestoreToken();
    remove(Int32Array.of(ref), token);
    expect(tables.listKeys('properties', Int32Array.of(ref)).sort()).toEqual(['a', 'only']);
  });

  it('lists a key written in place of a row before it was deleted', () => {
    const { tables, writer, write, remove } = tablesOf();
    const ref = tables.getRowRef('p3') as number;
    write(Int32Array.of(ref), [['properties:written', ['x']]]);
    const token = writer.createRestoreToken();
    remove(Int32Array.of(ref), token);
    expect(tables.listKeys('properties', Int32Array.of(ref)).sort()).toEqual(['a', 'written']);
  });

  it('lists no key of a deleted row when no row is given', () => {
    const { tables, writer, write, remove } = tablesOf(8, 3);
    const ref = tables.getRowRef('p3') as number;
    write(Int32Array.of(ref), [['properties:written', ['x']]]);
    const token = writer.createRestoreToken();
    remove(Int32Array.of(ref), token);
    expect(tables.listKeys('properties').sort()).toEqual(['a']);
  });

  it('lists no key of a row whose id is forgotten, nor of a row not there', () => {
    const { tables, writer, create, remove, forgotten } = tablesOf(8, 3);
    const ref = tables.getRowRef('p3') as number;
    const [fresh] = create([{ id: 'q', key: 'K15', properties: { mine: 1 } }]);
    remove(Int32Array.of(ref, fresh));
    writer.forgetIds(Int32Array.of(ref, fresh));
    expect(forgotten().has(ref)).toBe(true);
    expect(tables.listKeys('properties', Int32Array.of(ref))).toEqual([]);
    expect(tables.listKeys('properties', Int32Array.of(fresh))).toEqual([]);
    expect(tables.listKeys('properties', Int32Array.of(9999))).toEqual([]);
  });
});

describe('the delta made again without the rows whose ids are forgotten', () => {
  it('reads as many rows for ten times the rows of the pages', () => {
    const counts: number[] = [];
    for (const rows of [1_000, 10_000]) {
      const { writer, store, create, write, remove, forgotten } = tablesOf(rows);
      const [gone] = create([{ id: 'q', key: 'K000003a' }]);
      write(Int32Array.of(gone), [['properties:name', ['x']]]);
      remove(Int32Array.of(gone));
      expect(store.ids.deltaTable(gone)).toBeGreaterThanOrEqual(0);
      expect(store.versionStats().pending).toBe(0);
      // The rows looked at: where a row is, and whether its id is forgotten
      const mainGroup = vi.spyOn(IdIndex.prototype, 'mainGroup');
      const deltaTable = vi.spyOn(IdIndex.prototype, 'deltaTable');
      const isForgotten = vi.spyOn(forgotten() as Set<number>, 'has');
      writer.forgetIds(Int32Array.of(gone));
      // The delta made again
      create([{ id: 'q', key: 'K000005a' }]);
      counts.push(
        mainGroup.mock.calls.length + deltaTable.mock.calls.length + isForgotten.mock.calls.length,
      );
      mainGroup.mockRestore();
      deltaTable.mockRestore();
      isForgotten.mockRestore();
      expect(store.ids.has(gone)).toBe(false);
    }
    expect(counts[0]).toBe(counts[1]);
  });
});
