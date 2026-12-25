// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The new rows of one write read before their row groups are taken in: where a row is found and
 * what its table reads are the same, whatever is written meanwhile
 *
 * - New rows are read, some of them are written, and they are read again: every read of a range
 *   (in order, in no order, in several boxes) finds every row the first time it is asked, and the
 *   walk of the items goes on from each of them
 * - A deleted new row whose id is forgotten is read no more at once (not in the order, not counted,
 *   not found), nor once its id is made again. Made again among the new rows it left, it is given to
 *   a Worker once, whether the Worker throws or rejects, and is taken in with them
 * - A new row given the reference of a row that left the new rows it joins is read as the others
 * - Sequences of writes made from a seed, with a Worker that builds when it is told to in half of
 *   them, are checked after each step, and once the work is done:
 *   - a row whose place is found is read by its table there, and a row of the order of a table is
 *     found where the order holds it
 *   - every read of a range gives the rows of the table that are not deleted and whose boxes meet
 *     it (the edges included), those in order in the order of the table
 *   - a read asked again gives the same
 *   - nothing throws
 *   - a new row whose id is forgotten is read no more
 *   - no row is lost: the rows written, not deleted and not forgotten are each found in the table
 *     they were written to, and the tables count as many
 * - The rows read (`creationWork.rowsRead`) by a write of a new row read already and the read after
 *   it, and by the forgetting of the ids of new rows not read yet, do not grow as the new rows
 */

import { describe, expect, it } from 'vitest';
import { createPageBuilder } from '../row-blocks/row-group-builder.js';
import { seededRandom } from '../test-support/kasane-model/index.js';
import { rowCode } from './item-walk.js';
import type { RowGroup } from './row-group.js';
import type { RowTable } from './row-table.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import type { RowRef, TableWorkBudget } from './types.js';
import type { TablesWorker } from './versions.js';
import { creationWork } from './work-counts.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
});

const T = 't';
const U = 'u';

/** The sequences of the test of many, and the steps of each */
const SEQUENCES = 2000;
const STEPS = 40;

/** The time a test of many sequences may take */
const LONG = 1_200_000;

/** A box that holds every row */
const ALL: Box = [-10_000, -10_000, 10_000, 10_000];

type Box = [number, number, number, number];

/** Work with no limit: every step a call may do */
const UNBOUNDED: TableWorkBudget = {
  canStep: () => true,
  step: (work) => work(Number.POSITIVE_INFINITY),
};

/** A point */
function point(x: number, y: number) {
  return { name: 'Point', depth: 0 as const, points: [x, y] };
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

/** A key by its number */
const keyOf = (i: number): string => `K${String(i).padStart(9, '0')}`;

/**
 * A Worker that builds when it is told to (`release`), as the tables would
 *
 * @param rejects Whether it rejects what it cannot build (it throws when it is told to build it
 *   otherwise)
 */
function heldWorker(rejects = false) {
  const held: Array<() => void> = [];
  const worker: TablesWorker = {
    build: (rows, options) =>
      new Promise((resolve, reject) => {
        held.push(() => {
          try {
            const builder = createPageBuilder({
              columns: COLUMNS,
              groups: options.groups,
            });
            for (const row of rows) builder.addRow(row);
            resolve(builder.finish());
          } catch (error) {
            if (!rejects) throw error;
            reject(error);
          }
        });
      }),
    merge: () => Promise.reject(new Error('no merge in a worker here')),
  };
  /** Builds what was handed over so far, and lets the tables take it */
  const release = async (): Promise<void> => {
    if (held.length === 0) return;
    for (const build of held.splice(0)) build();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { worker, release };
}

/** A new row: its id, where it is, and whether it is deleted */
interface NewRow {
  readonly id: string;
  readonly parent: string;
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly deleted?: boolean;
}

/** What the tables hold of the new rows of one write (read to check where the work stands) */
interface CreationLike {
  readonly table: RowTable;
  readonly reading: { readonly group: RowGroup; readonly gone?: Uint8Array } | null;
}

/** Tables, with a Worker that builds when told to (`heldWorker`), or none */
function tablesOf(withWorker: boolean, rejects = false) {
  const held = heldWorker(rejects);
  const { tables, writer } = createTables({
    columns: COLUMNS,
    ...(withWorker && { worker: held.worker }),
  });
  const store = listPages(tables) as TablesStore;

  const create = (rows: readonly NewRow[], token?: number): Int32Array => {
    const refs = writer.allocateRowRefs(byteColumnOf(rows.map((row) => row.id)));
    writer.writeRows(
      {
        rows: refs,
        fields: new Map<RowField, unknown[]>([
          ['parent', rows.map((row) => row.parent)],
          ['key', rows.map((row) => row.key)],
          ['geometry', rows.map((row) => point(row.x, row.y))],
          ['look', rows.map((row) => ({ width: row.x % 4 }))],
          ['properties:n', rows.map((row) => row.x)],
        ]),
        deleted: Uint8Array.from(rows, (row) => (row.deleted ? 1 : 0)),
      },
      token === undefined ? {} : { restoreToken: token },
    );
    return refs;
  };

  const write = (
    refs: ArrayLike<number>,
    fields: ReadonlyMap<RowField, unknown[]>,
    deleted?: boolean,
    token?: number,
  ): void => {
    writer.writeRows(
      {
        rows: Int32Array.from(refs),
        fields,
        ...(deleted !== undefined && {
          deleted: new Uint8Array(refs.length).fill(deleted ? 1 : 0),
        }),
      },
      token === undefined ? {} : { restoreToken: token },
    );
  };

  const group = (ref: number, id: string, key: string, parent: string): void => {
    writer.writeGroups({
      groups: Int32Array.of(ref),
      fields: new Map([
        ['id', [id]],
        ['key', [key]],
        ['parent', [parent]],
      ]),
    });
  };

  const tableOf = (tableId: string): RowTable | undefined => store.rowTable(tableId);

  const creations = (): readonly CreationLike[] =>
    (store as unknown as { newRows: { creations: readonly CreationLike[] } }).newRows.creations;

  const creationOf = (): ReadonlyMap<RowRef, CreationLike> =>
    (store as unknown as { newRows: { creationOf: ReadonlyMap<RowRef, CreationLike> } }).newRows
      .creationOf;

  /** Whether the tables hold a row (a row dropped is written whole only) */
  const holds = (ref: RowRef): boolean =>
    store.ids.mainGroup(ref) >= 0 || store.ids.deltaTable(ref) >= 0 || creationOf().has(ref);

  /** Whether a row is read from the new rows of a write */
  const isNew = (ref: RowRef): boolean =>
    store.ids.mainGroup(ref) < 0 && store.ids.deltaTable(ref) < 0 && creationOf().has(ref);

  /** The rows of each read of a range of a table, by the name of the read */
  const ranges: ReadonlyArray<readonly [string, (tableId: string, box: Box) => number[]]> = [
    ['searchRowBoxes', (tableId, box) => searched(tableId, box, false)],
    ['searchRowBoxesIn', (tableId, box) => searched(tableId, box, true)],
    ['scan', (tableId, box) => scanned(tableId, box)],
    ['scan in any order', (tableId, box) => scanned(tableId, box, 'any')],
    [
      'listVisibleRowRefs',
      (tableId, box) => Array.from(tables.get(tableId)?.listVisibleRowRefs(box) ?? []),
    ],
  ];

  const searched = (tableId: string, box: Box, halves: boolean): number[] => {
    const table = tableOf(tableId);
    if (!table) return [];
    const out: number[] = [];
    const visit = (found: RowGroup, row: number): void => {
      out.push(found.data.rows[row]);
    };
    const [a, b, c, d] = box;
    const middle = (a + c) / 2;
    if (halves) store.searchRowBoxesIn(table, [a, b, middle, d, middle, b, c, d], visit);
    else store.searchRowBoxes(table, a, b, c, d, visit);
    return out;
  };

  const scanned = (tableId: string, bbox: Box, order?: 'any'): number[] => {
    const out: number[] = [];
    for (const batch of tables.scan({ tableIds: [tableId], bbox, ...(order && { order }) })) {
      out.push(...batch);
    }
    return out;
  };

  /**
   * Runs the work a step at a time until none is left, the Worker building what it is given: the
   * most rows the deltas held once the Worker had built
   */
  const runToEnd = async (): Promise<number> => {
    let most = 0;
    for (let i = 0; i < 64 && store.hasPendingWork; i++) {
      store.rebuild(UNBOUNDED);
      await held.release();
      most = Math.max(most, store.deltaRowCount());
      store.advanceQueuedBlocks(UNBOUNDED);
      store.swap();
    }
    expect(store.hasPendingWork).toBe(false);
    return most;
  };

  return {
    tables,
    writer,
    store,
    held,
    create,
    write,
    group,
    tableOf,
    creations,
    holds,
    isNew,
    ranges,
    runToEnd,
  };
}

type Tested = ReturnType<typeof tablesOf>;

/** New rows of table `t` next to each other, the rows given deleted */
function newRows(count: number, deleted: readonly number[] = []): NewRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `n${i}`,
    parent: T,
    key: keyOf(i),
    x: i,
    y: i / 2,
    deleted: deleted.includes(i),
  }));
}

/** The rows a read of a range finds of table `t` */
function readAll(tested: Tested, name: string): number {
  const range = tested.ranges.find(([of]) => of === name);
  return range ? range[1](T, ALL).length : -1;
}

describe('the new rows of a write, read, written and read again', () => {
  it.each([
    'searchRowBoxes',
    'searchRowBoxesIn',
    'scan',
    'scan in any order',
    'listVisibleRowRefs',
  ])('are all read the first time they are asked for: %s', (name) => {
    const tested = tablesOf(false);
    const refs = tested.create(newRows(400));
    expect(readAll(tested, name)).toBe(400);
    tested.write(
      refs.subarray(0, 40),
      new Map([['geometry', Array.from({ length: 40 }, (_, i) => point(i, i + 1))]]),
    );
    expect([readAll(tested, name), readAll(tested, name)]).toEqual([400, 400]);
    tested.write(refs.subarray(100, 101), new Map([['properties:n', [-1]]]));
    expect([readAll(tested, name), readAll(tested, name)]).toEqual([400, 400]);
  });

  it.each(['below', 'above'] as const)('are walked from each of them: %s', (way) => {
    const tested = tablesOf(false);
    const refs = tested.create(newRows(400));
    expect(readAll(tested, 'scan')).toBe(400);
    tested.write(refs.subarray(100, 101), new Map([['properties:n', [-1]]]));
    const walk = tested.store.walkItems(T);
    expect(walk?.[way](rowCode(refs[5]), -1)).toBe(rowCode(refs[way === 'below' ? 4 : 6]));
    expect(walk?.[way](rowCode(refs[300]), -1)).toBe(rowCode(refs[way === 'below' ? 299 : 301]));
  });

  it('are read by their table where they are found', () => {
    const tested = tablesOf(false);
    const refs = tested.create(newRows(400));
    expect(readAll(tested, 'scan')).toBe(400);
    tested.write(refs.subarray(100, 101), new Map([['properties:n', [-1]]]));
    for (const ref of refs) {
      const place = tested.store.placeOf(ref);
      expect(place?.table.readsRow(place.group, place.row)).toBe(true);
    }
  });
});

describe('a deleted new row whose id is forgotten', () => {
  it.each([
    ['read before', true],
    ['not read before', false],
  ] as const)('is read no more at once: %s', async (_, read) => {
    const tested = tablesOf(false);
    const refs = tested.create(newRows(400, [3, 7]));
    const view = tested.tables.get(T);
    if (read) expect(view?.rowCountWithDeleted).toBe(400);
    tested.writer.forgetIds(Int32Array.of(refs[3], refs[7]));
    expect(view?.rowCountWithDeleted).toBe(398);
    expect(tested.store.placeOf(refs[3])).toBeUndefined();
    expect(tested.store.placeOf(refs[7])).toBeUndefined();
    expect(Array.from(view?.listRowRefs(0, 400) ?? [])).toEqual(
      Array.from(refs).filter((ref) => ref !== refs[3] && ref !== refs[7]),
    );
    const [again] = tested.create([{ id: 'n3', parent: T, key: keyOf(3), x: 3, y: 1.5 }]);
    expect(again).not.toBe(refs[3]);
    expect([view?.rowCountWithDeleted, view?.rowCount]).toEqual([399, 399]);
    expect(readAll(tested, 'scan')).toBe(399);
    tested.write(refs.subarray(100, 101), new Map([['properties:n', [-1]]]));
    expect([view?.rowCountWithDeleted, view?.rowCount]).toEqual([399, 399]);
    expect(readAll(tested, 'scan')).toBe(399);
    await tested.runToEnd();
    expect([view?.rowCountWithDeleted, view?.rowCount]).toEqual([399, 399]);
    expect(readAll(tested, 'scan')).toBe(399);
  });
});

describe('a deleted new row whose id is forgotten, made again among the new rows it left', () => {
  it.each([
    ['throws', false],
    ['rejects', true],
  ] as const)('is given once to a Worker that %s', async (_, rejects) => {
    const tested = tablesOf(true, rejects);
    const refs = tested.create(newRows(100, [3]));
    tested.writer.forgetIds(Int32Array.of(refs[3]));
    tested.create([{ id: 'n3', parent: T, key: keyOf(200), x: 3, y: 1.5 }]);
    // Built by the Worker, the rows are taken in without going through the delta
    expect(await tested.runToEnd()).toBe(0);
    expect(tested.store.deltaRowCount()).toBe(0);
    const view = tested.tables.get(T);
    expect([view?.rowCountWithDeleted, view?.rowCount]).toEqual([100, 100]);
    expect(readAll(tested, 'scan')).toBe(100);
  });
});

describe('a new row given the reference of a row that left the new rows it joins', () => {
  /** New rows, one of which left them, its reference given to the new row `z` that joins them */
  const reused = (deleted: boolean) => {
    const tested = tablesOf(false);
    const refs = tested.create(newRows(100));
    tested.write(refs.subarray(5, 6), new Map([['properties:n', [-1]]]));
    tested.write(refs.subarray(5, 6), new Map(), true);
    tested.writer.forgetIds(Int32Array.of(refs[5]));
    // The row leaves the delta written, and its reference is free
    tested.write(refs.subarray(7, 8), new Map([['properties:n', [-1]]]));
    const [z] = tested.create([{ id: 'z', parent: T, key: keyOf(200), x: 200, y: 100, deleted }]);
    expect(z).toBe(refs[5]);
    expect(tested.isNew(z)).toBe(true);
    return { tested, z, view: tested.tables.get(T) };
  };

  it('is read as the others', async () => {
    const { tested, z, view } = reused(false);
    const expectRead = (): void => {
      expect([view?.rowCountWithDeleted, view?.rowCount]).toEqual([100, 100]);
      expect(tested.store.placeOf(z)?.table).toBe(tested.tableOf(T));
      for (const [, read] of tested.ranges) {
        const found = read(T, ALL);
        expect(found).toHaveLength(100);
        expect(found).toContain(z);
      }
    };
    expectRead();
    await tested.runToEnd();
    expectRead();
  });

  it('is read no more once its id is forgotten', async () => {
    const { tested, z, view } = reused(true);
    tested.writer.forgetIds(Int32Array.of(z));
    expect([view?.rowCountWithDeleted, view?.rowCount]).toEqual([99, 99]);
    await tested.runToEnd();
    expect([view?.rowCountWithDeleted, view?.rowCount]).toEqual([99, 99]);
  });
});

describe('the rows read of the new rows of a write', () => {
  /** The rows read by a write of one new row and the read of a range after it, ten times */
  const ofWrites = (count: number): number => {
    const tested = tablesOf(false);
    const refs = tested.create(newRows(count));
    expect(readAll(tested, 'scan')).toBe(count);
    const from = creationWork.rowsRead;
    for (let k = 0; k < 10; k++) {
      tested.write(refs.subarray(k * 50, k * 50 + 1), new Map([['properties:n', [-1]]]));
      expect(readAll(tested, 'scan')).toBe(count);
    }
    return creationWork.rowsRead - from;
  };

  /** The rows read to forget the ids of two deleted new rows, the new rows not read yet */
  const ofForgetting = (count: number): number => {
    const tested = tablesOf(false);
    const refs = tested.create(newRows(count, [3, 7]));
    const from = creationWork.rowsRead;
    tested.writer.forgetIds(Int32Array.of(refs[3], refs[7]));
    return creationWork.rowsRead - from;
  };

  it('by a write and the read after it do not grow as the new rows', () => {
    const few = ofWrites(1_000);
    expect(few).toBeGreaterThan(0);
    expect(ofWrites(10_000) / few).toBeLessThan(2);
  });

  it('by the forgetting of their ids do not grow as the new rows', () => {
    const few = ofForgetting(1_000);
    expect(few).toBeGreaterThan(0);
    expect(ofForgetting(10_000) / few).toBeLessThan(2);
  });
});

/** A row of a sequence, as the writes left it */
interface Held {
  readonly id: string;
  ref: RowRef;
  /** The table or the group it is in */
  parent: string;
  key: string;
  deleted: boolean;
  token: number | undefined;
  forgotten: boolean;
}

/** A group of a sequence: its table and its key */
interface HeldGroup {
  readonly id: string;
  readonly table: string;
}

/** What the sequences went through */
interface Counts {
  /** The checks of tables some of whose new rows built to be read left them */
  marked: number;
  /** The ids of new rows read from their write forgotten */
  forgottenNew: number;
  /** The ids of rows read elsewhere forgotten */
  forgottenElsewhere: number;
  /** The new rows of the writes built into groups of their own, and those of them in a group */
  created: number;
  named: number;
  /** The ids forgotten made again */
  again: number;
}

/** Fails a check of a sequence, with what it checked */
function check(holds: boolean, what: string): asserts holds {
  if (!holds) throw new Error(what);
}

/** Whether two lists hold the same numbers */
function same(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A sequence of writes made from a seed, checked after each step */
class Sequence {
  readonly tested: Tested;
  private readonly random: () => number;
  private readonly rows: Held[] = [];
  private readonly groups: HeldGroup[] = [];
  private readonly tokens: number[] = [];
  /** The references of the new rows whose ids are forgotten, until they are given again */
  private readonly forgottenNew = new Set<RowRef>();
  private nextRow = 0;
  private nextGroup = 1;
  /** The last run of keys made, and the key that follows it */
  private lastRun: { parent: string; key: number } | null = null;
  readonly steps: string[] = [];

  constructor(
    seed: number,
    private readonly counts: Counts,
  ) {
    this.random = seededRandom(seed);
    this.tested = tablesOf(seed % 2 === 1);
    // Rows of a page of each table the runs fall around
    for (const table of [T, U]) {
      this.make(
        Array.from({ length: 4 }, (_, i) => this.newRow(table, 2_000_000 * (i + 1))),
        `start ${table}`,
      );
    }
    this.tested.store.flushVersions();
  }

  private int(n: number): number {
    return Math.floor(this.random() * n);
  }

  private pick<V>(list: readonly V[]): V | undefined {
    return list.length > 0 ? list[this.int(list.length)] : undefined;
  }

  private newRow(parent: string, key: number, id = `r${this.nextRow++}`): NewRow {
    return {
      id,
      parent,
      key: keyOf(key),
      x: this.int(100),
      y: this.int(100),
      deleted: false,
    };
  }

  /** Writes new rows */
  private make(rows: readonly NewRow[], what: string): void {
    this.steps.push(`${what}: ${rows.length} rows from ${rows[0].parent} ${rows[0].key}`);
    const refs = this.tested.create(rows);
    rows.forEach((row, i) => {
      const held: Held = {
        id: row.id,
        ref: refs[i],
        parent: row.parent,
        key: row.key,
        deleted: row.deleted === true,
        token: undefined,
        forgotten: false,
      };
      // The reference of an id forgotten may be given again
      this.forgottenNew.delete(refs[i]);
      for (let k = this.rows.length - 1; k >= 0; k--) {
        if (this.rows[k].id === row.id || (this.rows[k].forgotten && this.rows[k].ref === refs[i]))
          this.rows.splice(k, 1);
      }
      this.rows.push(held);
      if (this.tested.isNew(refs[i])) {
        this.counts.created++;
        if (row.parent !== T && row.parent !== U) this.counts.named++;
      }
    });
  }

  /** The rows of a step: rows next to each other, or here and there, new ones most of the time */
  private some(of: (row: Held) => boolean): Held[] {
    const all = this.rows.filter((row) => !row.forgotten && of(row));
    const fresh = all.filter((row) => this.tested.isNew(row.ref));
    const list = fresh.length > 0 && this.random() < 0.8 ? fresh : all;
    const count = 1 + this.int(this.random() < 0.3 ? 40 : 4);
    if (list.length === 0) return [];
    if (this.random() < 0.5) return list.slice(this.int(list.length)).slice(0, count);
    const out = new Set<Held>();
    for (let i = 0; i < count; i++) out.add(this.pick(list) as Held);
    return [...out];
  }

  private anyParent(): string {
    if (this.groups.length > 0 && this.random() < 0.4)
      return (this.pick(this.groups) as HeldGroup).id;
    return this.random() < 0.5 ? T : U;
  }

  private refsOf(rows: readonly Held[]): number[] {
    return rows.map((row) => row.ref);
  }

  /** Many new rows in one write */
  private createMany(): void {
    const table = this.random() < 0.6 ? T : U;
    const base = this.int(10) * 1_000_000 + this.int(100) * 1_000;
    const count = 64 + this.int(237);
    let group: string | undefined;
    let members = 0;
    let first = 0;
    if (this.random() < 0.4) {
      // A group whose place is within the run
      group = `g${this.nextGroup}`;
      first = 1 + this.int(count - 2);
      members = 1 + this.int(Math.min(20, count - first - 1));
      this.steps.push(`group ${group} in ${table} at ${keyOf(base + first)}`);
      this.tested.group(this.nextGroup++, group, keyOf(base + first), table);
      this.groups.push({ id: group, table });
    }
    const gone = this.rows.filter((row) => row.forgotten);
    const rows: NewRow[] = [];
    for (let i = 0; i < count; i++) {
      const again =
        gone.length > 0 && this.random() < 0.05 ? gone.splice(this.int(gone.length), 1)[0] : null;
      if (again) this.counts.again++;
      const member = group !== undefined && i >= first && i < first + members;
      const row = this.newRow(member ? (group as string) : table, base + i, again?.id);
      rows.push({ ...row, deleted: this.random() < 0.04 });
    }
    this.make(rows, 'create many');
    this.lastRun = { parent: table, key: base + count };
  }

  private createFew(): void {
    const parent = this.anyParent();
    const base = this.int(10_000) * 1_000;
    const rows = Array.from({ length: 1 + this.int(5) }, (_, i) => this.newRow(parent, base + i));
    this.make(rows, 'create few');
  }

  private createAfter(): void {
    const run = this.lastRun;
    if (!run) {
      this.createMany();
      return;
    }
    const count = 1 + this.int(80);
    const rows = Array.from({ length: count }, (_, i) => ({
      ...this.newRow(run.parent, run.key + i),
      deleted: this.random() < 0.04,
    }));
    run.key += count;
    this.make(rows, 'create after');
  }

  private writeSome(): void {
    const held = (row: Held): boolean => this.tested.holds(row.ref);
    const live = (row: Held): boolean => held(row) && !row.deleted;
    const { tested } = this;
    switch (this.int(7)) {
      case 0: {
        const rows = this.some(live);
        if (rows.length === 0) return;
        this.steps.push(`values ${rows.map((row) => row.id)}`);
        tested.write(this.refsOf(rows), new Map([['properties:n', rows.map(() => this.int(9))]]));
        return;
      }
      case 1: {
        const rows = this.some(live);
        if (rows.length === 0) return;
        this.steps.push(`geometry ${rows.map((row) => row.id)}`);
        tested.write(
          this.refsOf(rows),
          new Map([['geometry', rows.map(() => point(this.int(100), this.int(100)))]]),
        );
        return;
      }
      case 2: {
        const rows = this.some(live);
        if (rows.length === 0) return;
        this.steps.push(`keys ${rows.map((row) => row.id)}`);
        // Near where it was, or anywhere
        for (const row of rows) {
          const at = this.random() < 0.5 ? Number(row.key.slice(1)) : this.int(10_000_000);
          row.key = keyOf(Math.max(0, at + this.int(200) - 100));
        }
        tested.write(this.refsOf(rows), new Map([['key', rows.map((row) => row.key)]]));
        return;
      }
      case 3: {
        const rows = this.some(live);
        if (rows.length === 0) return;
        for (const row of rows) row.parent = this.anyParent();
        this.steps.push(`parents ${rows.map((row) => `${row.id} ${row.parent}`)}`);
        tested.write(this.refsOf(rows), new Map([['parent', rows.map((row) => row.parent)]]));
        return;
      }
      case 4: {
        const rows = this.some(live);
        if (rows.length === 0) return;
        this.steps.push(`delete ${rows.map((row) => row.id)}`);
        for (const row of rows) row.deleted = true;
        tested.write(this.refsOf(rows), new Map(), true);
        return;
      }
      case 5: {
        const rows = this.some(live);
        if (rows.length === 0) return;
        const token = tested.writer.createRestoreToken();
        this.tokens.push(token);
        this.steps.push(`delete with ${token} ${rows.map((row) => row.id)}`);
        for (const row of rows) {
          row.deleted = true;
          row.token = token;
        }
        tested.write(this.refsOf(rows), new Map(), true, token);
        return;
      }
      default: {
        const rows = this.some((row) => held(row) && row.deleted);
        if (rows.length === 0) return;
        this.steps.push(`put back ${rows.map((row) => row.id)}`);
        for (const row of rows) {
          row.deleted = false;
          row.token = undefined;
        }
        tested.write(this.refsOf(rows), new Map(), false);
      }
    }
  }

  private forget(): void {
    const rows = this.some((row) => row.deleted && row.token === undefined);
    if (rows.length === 0) return;
    this.steps.push(`forget ${rows.map((row) => row.id)}`);
    for (const row of rows) {
      row.forgotten = true;
      if (this.tested.isNew(row.ref)) {
        this.forgottenNew.add(row.ref);
        this.counts.forgottenNew++;
      } else if (this.tested.holds(row.ref)) this.counts.forgottenElsewhere++;
    }
    this.tested.writer.forgetIds(Int32Array.from(this.refsOf(rows)));
  }

  private makeAgain(): void {
    const gone = this.rows.filter((row) => row.forgotten);
    const row = this.pick(gone);
    if (!row) {
      this.forget();
      return;
    }
    this.counts.again++;
    const at = this.random() < 0.5 ? Number(row.key.slice(1)) : this.int(10_000_000);
    this.make([this.newRow(this.random() < 0.5 ? T : U, at, row.id)], 'make again');
  }

  private release(): void {
    const token = this.tokens.splice(this.int(this.tokens.length), 1)[0];
    if (token === undefined) return;
    this.steps.push(`release ${token}`);
    for (const row of this.rows) if (row.token === token) row.token = undefined;
    this.tested.writer.release(token);
  }

  private async work(): Promise<void> {
    const { store, held } = this.tested;
    if (this.random() < 0.5) {
      this.steps.push('rebuild');
      store.rebuild(UNBOUNDED);
      store.swap();
      return;
    }
    this.steps.push('take in');
    await held.release();
    store.advanceQueuedBlocks(UNBOUNDED);
  }

  async step(): Promise<void> {
    const r = this.random();
    if (r < 0.12) this.createMany();
    else if (r < 0.18) this.createFew();
    else if (r < 0.26) this.createAfter();
    else if (r < 0.62) this.writeSome();
    else if (r < 0.74) this.forget();
    else if (r < 0.8) this.makeAgain();
    else if (r < 0.84) this.release();
    else if (r < 0.92) await this.work();
    else this.steps.push('read');
  }

  /** The checks of the tables, in an order made from the seed (each reads first in its turn) */
  checkReads(): void {
    const { tested } = this;
    const checks: Array<() => void> = [];
    for (const tableId of [T, U]) {
      const table = tested.tableOf(tableId);
      if (!table) continue;
      checks.push(() => this.checkPlaces(table));
      checks.push(() => this.checkOrder(table));
      checks.push(() => this.checkWalk(table));
      for (const [name, read] of tested.ranges) {
        checks.push(() => this.checkRange(tableId, table, name, read));
      }
    }
    for (let i = checks.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      [checks[i], checks[j]] = [checks[j], checks[i]];
    }
    for (const one of checks) one();
    this.checkForgotten();
    this.checkHeld();
    for (const creation of tested.creations()) {
      if (creation.reading?.gone?.includes(1)) {
        this.counts.marked++;
        break;
      }
    }
  }

  /** A row whose place is found is read by its table there */
  private checkPlaces(table: RowTable): void {
    const { store } = this.tested;
    for (const row of this.rows) {
      const place = store.placeOf(row.ref);
      if (!place || place.table !== table) continue;
      check(
        table.readsRow(place.group, place.row),
        `the table ${table.tableId} does not read ${row.id} where it is found`,
      );
      const again = store.placeOf(row.ref);
      check(
        again?.group === place.group && again.row === place.row,
        `${row.id} is found elsewhere the second time`,
      );
    }
  }

  /** A row of the order is found where the order holds it */
  private checkOrder(table: RowTable): void {
    const { store } = this.tested;
    const order = table.rowOrder();
    const seen = new Set<RowRef>();
    order.handles.forEach((ref, i) => {
      check(!seen.has(ref), `the order of ${table.tableId} holds the row ${ref} twice`);
      seen.add(ref);
      const place = store.placeOf(ref);
      check(
        place?.table === table && place.group === order.groups[i] && place.row === order.rows[i],
        `the row ${ref} is not found where the order of ${table.tableId} holds it`,
      );
    });
    check(
      same(table.rowOrder().handles, order.handles),
      `the order of ${table.tableId} is another the second time`,
    );
  }

  /** The walk of the items goes on from a row to the one before and the one after */
  private checkWalk(table: RowTable): void {
    const { store } = this.tested;
    const rows = this.rows.filter((row) => !row.forgotten && !row.deleted);
    for (let i = 0; i < 4; i++) {
      const row = this.pick(rows);
      if (!row) return;
      const container = row.parent === table.tableId ? -1 : this.groupRef(row.parent);
      const walk = store.walkItems(table.tableId);
      const code = rowCode(row.ref);
      const below = walk?.below(code, container) ?? null;
      const above = walk?.above(code, container) ?? null;
      check(
        walk?.below(code, container) === below && walk?.above(code, container) === above,
        `the items around ${row.id} are others the second time`,
      );
      if (below !== null) {
        check(walk?.above(below, container) === code, `${row.id} is not above the item below it`);
      }
      if (above !== null) {
        check(walk?.below(above, container) === code, `${row.id} is not below the item above it`);
      }
    }
  }

  private groupRef(id: string): number {
    return this.tested.tables.getGroupRef(id) ?? -1;
  }

  /** A read of a range gives the rows not deleted whose boxes meet it, in their order */
  private checkRange(
    tableId: string,
    table: RowTable,
    name: string,
    read: (tableId: string, box: Box) => number[],
  ): void {
    const { tables } = this.tested;
    const view = tables.get(tableId);
    const x = this.int(100);
    const y = this.int(100);
    const box: Box = this.random() < 0.3 ? ALL : [x, y, x + this.int(60), y + this.int(60)];
    // The read first, then what it is compared with
    const found = read(tableId, box);
    const again = read(tableId, box);
    const all = view?.listRowRefs(0, table.rowCount) ?? new Int32Array(0);
    const deleted = tables.readValues(all, ['deleted']).deleted as Uint8Array;
    const expected: number[] = [];
    all.forEach((ref, i) => {
      if (deleted[i] === 1) return;
      const own = view?.getRowBBox(ref);
      if (!own) return;
      if (own[0] > box[2] || own[2] < box[0] || own[1] > box[3] || own[3] < box[1]) return;
      expected.push(ref);
    });
    if (name === 'scan in any order') {
      for (const list of [found, again, expected]) list.sort((a, b) => a - b);
    }
    check(
      same(found, expected),
      `${name} reads ${found.length} rows of ${tableId} of the ${expected.length} in ${box}`,
    );
    check(same(again, found), `${name} reads others of ${tableId} in ${box} the second time`);
  }

  /** A new row whose id is forgotten is read no more */
  private checkForgotten(): void {
    for (const ref of this.forgottenNew) {
      check(!this.tested.store.placeOf(ref), `the row ${ref} forgotten is found`);
    }
    for (const tableId of [T, U]) {
      const view = this.tested.tables.get(tableId);
      const all = view?.listRowRefs(0, view.rowCountWithDeleted) ?? [];
      check(all.length === (view?.rowCountWithDeleted ?? 0), `the rows of ${tableId} are others`);
      for (const ref of all) {
        check(!this.forgottenNew.has(ref), `the row ${ref} forgotten is in the order`);
      }
    }
  }

  /** No row is lost: the rows written and not deleted are found in their tables, and counted */
  private checkHeld(): void {
    const { tested } = this;
    let count = 0;
    for (const row of this.rows) {
      if (row.forgotten || row.deleted) continue;
      count++;
      const own = this.groups.find((group) => group.id === row.parent)?.table ?? row.parent;
      const place = tested.store.placeOf(row.ref);
      check(!!place, `the row ${row.id} is lost`);
      check(place.table.tableId === own, `the row ${row.id} is not in ${own}`);
    }
    const counted = [T, U].map((tableId) => tested.tables.get(tableId)?.rowCount ?? 0);
    check(
      counted[0] + counted[1] === count,
      `the tables count ${counted} rows of the ${count} written`,
    );
  }
}

/** Runs a sequence: what it went through is counted */
async function runSequence(seed: number, counts: Counts): Promise<void> {
  const sequence = new Sequence(seed, counts);
  try {
    sequence.checkReads();
    for (let i = 0; i < STEPS; i++) {
      await sequence.step();
      sequence.checkReads();
    }
    await sequence.tested.runToEnd();
    sequence.checkReads();
  } catch (error) {
    throw new Error(
      `the sequence ${seed}, after ${sequence.steps.slice(-6).join(' / ')}: ${(error as Error).stack}`,
    );
  }
}

describe('sequences of writes made from a seed', () => {
  it(
    'read the rows where they are found, whatever is read first',
    async () => {
      const counts: Counts = {
        marked: 0,
        forgottenNew: 0,
        forgottenElsewhere: 0,
        created: 0,
        named: 0,
        again: 0,
      };
      const failed: string[] = [];
      for (let seed = 1; seed <= SEQUENCES; seed++) {
        try {
          await runSequence(seed, counts);
        } catch (error) {
          failed.push((error as Error).message);
        }
      }
      expect(failed.slice(0, 3)).toEqual([]);
      expect(failed.length).toBe(0);
      for (const count of Object.values(counts)) expect(count).toBeGreaterThan(0);
    },
    LONG,
  );
});
