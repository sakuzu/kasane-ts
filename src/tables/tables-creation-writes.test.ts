// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The new rows of one write written again before their row groups are taken in
 *
 * - A write of a few of them reads as many rows of the new rows (`creationWork.rowsRead`) for ten
 *   times the new rows (less than twice), and so do a hundred such writes one after another: the
 *   rows written leave the new rows, and the others are not built for it. While the new rows are
 *   gathered, once their groups are built and wait to be taken in, and while a Worker builds them
 * - A read of the place of one of them (`readValues` of `parent`, `key` and `deleted`, and
 *   `getRowRef`) reads as many rows whatever the number of the new rows
 * - Read at once after the write, and once the work is done, the tables read the same as tables
 *   whose new rows were taken in before the same write, and the write tells the same rows created
 *   and written: for a write of values, of the style, of deletions, of keys that put the rows in
 *   another order, and for new rows some of whose ids are forgotten. The rows a write deleted are
 *   compared, once the work is done, as rows that are not there (a deleted row of the delta is
 *   dropped when the delta goes into the row groups, one of a row group when its group is next
 *   built)
 * - The new rows left after the write are taken in as before: no work is left, and only the rows
 *   written are in the delta. A row written, deleted and made again with its id (a new row of
 *   another write) is read once, the new one
 * - Rows deleted with a token before they are taken in are kept deleted once the work is done,
 *   and a write of them not deleted puts them back: their values and places, and the tables, read
 *   as before they were deleted
 * - The work is counted in rows, not in time
 * - New rows built into one group past the size of a page, one of them written before the group is
 *   taken in, are taken in as one group without it
 * - New rows at the head of a table, after rows of its delta, are cut after those rows (the head of
 *   their creation), so that one version takes the rows of the delta into the first page and no
 *   other page is cut again; with a page of the table before them, or rows of another creation of
 *   the table before them, they have no head (rows of another creation after them alone do not
 *   take it). The head is the live rows of the delta before them alone, in the
 *   order of their keys whatever the parts of the delta they are in; and the rows are built again
 *   after it when a row of them is forgotten once they are built
 * - New rows that stop coming, the last cut of their rows followed by less than half of a target,
 *   are cut at the end as the table: the end of the table moves no cut, the rows after the last
 *   cut are the last page as they are, and no page is cut again
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { describe, expect, it } from 'vitest';
import { hashUtf8 } from '../hashes.js';
import { mixHash, PAGE_CUT_RATE_AFTER, pageCuts } from '../row-blocks/page-cuts.js';
import {
  createPageBuilder,
  DEFAULT_TARGET_ROWS,
  DEFAULT_TARGET_VERTICES,
} from '../row-blocks/row-group-builder.js';
import { mergePages } from '../row-blocks/row-group-merge.js';
import { checkSettled, livePagesOf } from '../test-support/derived-checks.js';
import {
  type NewRow,
  type Tested as PagesTested,
  tablesOf as pagesTablesOf,
  SMALL_PAGES,
  steps,
  withPageWork,
} from '../test-support/pending-versions/harness.js';
import { pageWork } from './page-fills.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import type { TablesWrite } from './tables-writer.js';
import type { TableWorkBudget } from './types.js';
import type { TablesWorker } from './versions.js';
import { creationWork } from './work-counts.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
});

const TABLE = '0000000000000-1';

/** The fields read to compare tables */
const FIELDS: readonly RowField[] = [
  'parent',
  'key',
  'geometry',
  'look',
  'properties:name',
  'deleted',
];

/** The time a test of many rows may take */
const LONG = 300_000;

/** The rows of a write of a few rows */
const WRITTEN = 16;

/** The writes one after another */
const WRITES = 100;

/** Work with no limit: every step a call may do */
const UNBOUNDED: TableWorkBudget = {
  canStep: () => true,
  step: (work) => work(Number.POSITIVE_INFINITY),
};

/** A point */
function point(x: number) {
  return { name: 'Point', depth: 0 as const, points: [x * 1e-4, x * 0.5e-4] };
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

/** The key of row `i` */
const keyOf = (i: number): string => `M${String(i).padStart(7, '0')}`;

/** A Worker that builds when it is told to (`release`), as the tables would */
function heldWorker() {
  const held: Array<() => void> = [];
  const worker: TablesWorker = {
    build: (rows, options) =>
      new Promise((resolve) => {
        held.push(() => {
          const builder = createPageBuilder({
            columns: COLUMNS,
            groups: options.groups,
          });
          for (const row of rows) builder.addRow(row);
          resolve(builder.finish());
        });
      }),
    merge: (merge) =>
      new Promise((resolve) => {
        held.push(() => resolve(mergePages(merge)));
      }),
  };
  /** Builds what was handed over so far, and lets the tables take it */
  const release = async (): Promise<void> => {
    for (const build of held.splice(0)) build();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return {
    worker,
    release,
    get waiting() {
      return held.length;
    },
  };
}

/** Tables of one table, with a Worker that builds when told to (or none) */
function tablesOf(withWorker: boolean) {
  const held = heldWorker();
  const made = createTables({ columns: COLUMNS, ...(withWorker && { worker: held.worker }) });
  const { tables, writer } = made;
  const store = listPages(tables) as TablesStore;
  let refs: Int32Array = new Int32Array(0);

  /**
   * Writes new rows in one write, in the order of their keys (row `i`: id `n<i>`, key `i`), the
   * rows given deleted
   */
  const create = (count: number, deleted: readonly number[] = []): Int32Array => {
    const order = Array.from({ length: count }, (_, i) => i);
    refs = writer.allocateRowRefs(byteColumnOf(order.map((i) => `n${i}`)));
    const flags = new Uint8Array(count);
    for (const i of deleted) flags[i] = 1;
    writer.writeRows({
      rows: refs,
      fields: new Map<RowField, unknown[]>([
        ['parent', order.map(() => TABLE)],
        ['key', order.map(keyOf)],
        ['geometry', order.map((i) => point(i))],
        ['look', order.map((i) => ({ color: i % 2 === 0 ? 'blue' : 'green' }))],
        ['properties:name', order.map((i) => `n${i}`)],
      ]),
      ...(deleted.length > 0 && { deleted: flags }),
    });
    return refs;
  };

  /** The creations of the new rows (read to check where the work stands) */
  const creations = (): ReadonlyArray<{ readonly status: string }> =>
    (store as unknown as { newRows: { creations: ReadonlyArray<{ readonly status: string }> } })
      .newRows.creations;

  /** Runs the work a step at a time until none is left, the Worker building what it is given */
  const runToEnd = async (): Promise<void> => {
    for (let i = 0; i < 64 && store.hasPendingWork; i++) {
      store.rebuild(UNBOUNDED);
      await held.release();
      store.advanceQueuedBlocks(UNBOUNDED);
    }
    expect(store.hasPendingWork).toBe(false);
  };

  /** The ids of the rows in their order, the values of every field by id, and the rows */
  const read = () => {
    const view = tables.get(TABLE);
    const all = view?.listRowRefs(0, view.rowCountWithDeleted) ?? new Int32Array(0);
    const order = Array.from(all, (ref) => tables.getRowId(ref) as string);
    const values = tables.readValues(all, FIELDS);
    return {
      order,
      rowCount: view?.rowCount,
      rowCountWithDeleted: view?.rowCountWithDeleted,
      fields: FIELDS.filter((field) => field !== 'deleted').map((field) =>
        values.fields.get(field),
      ),
      deleted: values.deleted,
    };
  };

  return {
    tables,
    writer,
    store,
    held,
    create,
    creations,
    runToEnd,
    read,
    get refs() {
      return refs;
    },
  };
}

type Tested = ReturnType<typeof tablesOf>;

/** Where the new rows stand when a row of them is written */
const STATES: ReadonlyArray<{
  readonly name: string;
  readonly worker: boolean;
  readonly reach: (tested: Tested) => void;
}> = [
  {
    name: 'while they are gathered',
    worker: false,
    reach: (tested) => {
      expect(tested.creations().every((creation) => creation.status === 'gathering')).toBe(true);
    },
  },
  {
    name: 'once their groups are built and wait to be taken in',
    worker: false,
    reach: (tested) => {
      const { store, creations } = tested;
      for (let i = 0; i < 8 && creations().some((c) => c.status !== 'queued'); i++) {
        store.rebuild(UNBOUNDED);
      }
      expect(creations().length).toBeGreaterThan(0);
      expect(creations().every((creation) => creation.status === 'queued')).toBe(true);
      expect(store.hasQueuedBlocks).toBe(true);
    },
  },
  {
    name: 'while a Worker builds them',
    worker: true,
    reach: (tested) => {
      const { store, creations } = tested;
      for (let i = 0; i < 8 && creations().some((c) => c.status !== 'building'); i++) {
        store.rebuild(UNBOUNDED);
      }
      expect(creations().length).toBeGreaterThan(0);
      expect(creations().every((creation) => creation.status === 'building')).toBe(true);
      expect(tested.held.waiting).toBeGreaterThan(0);
    },
  },
];

/** The rows of write `w` of the writes one after another, spread over the new rows */
function rowsOfWrite(count: number, w: number): number[] {
  return Array.from({ length: WRITTEN }, (_, k) =>
    Math.floor(((w * WRITTEN + k + 0.5) * count) / (WRITES * WRITTEN)),
  );
}

/** Writes a value of the rows given */
function writeNames(tested: Tested, rows: readonly number[], name: string): TablesWrite {
  return tested.writer.writeRows({
    rows: Int32Array.from(rows, (i) => tested.refs[i]),
    fields: new Map<RowField, unknown[]>([['properties:name', rows.map(() => name)]]),
  });
}

/** The rows of the new rows read by some work */
function rowsReadBy(work: () => void): number {
  creationWork.rowsRead = 0;
  work();
  return creationWork.rowsRead;
}

/** What is counted for a number of new rows, in one of the states */
function workOf(count: number, state: (typeof STATES)[number]) {
  const tested = tablesOf(state.worker);
  tested.create(count);
  state.reach(tested);
  const one = Math.floor(count / 3);
  const place = rowsReadBy(() => {
    const read = tested.tables.readValues(Int32Array.of(tested.refs[one]), [
      'parent',
      'key',
      'deleted',
    ]);
    expect(read.fields.get('key')).toEqual([keyOf(one)]);
    expect(read.fields.get('parent')).toEqual([TABLE]);
    expect(read.deleted).toEqual(Uint8Array.of(0));
  });
  // On tables of their own: a read before may have built what this one reads
  const other = tablesOf(state.worker);
  other.create(count);
  state.reach(other);
  const rowRef = rowsReadBy(() => {
    expect(other.tables.getRowRef(`n${one}`)).toBe(other.refs[one]);
  });
  const write = rowsReadBy(() => writeNames(tested, rowsOfWrite(count, 0), 'w0'));
  let writes = write;
  for (let w = 1; w < WRITES; w++) {
    writes += rowsReadBy(() => writeNames(tested, rowsOfWrite(count, w), `w${w}`));
  }
  return { place, rowRef, write, writes };
}

describe('a write of a few new rows before their groups are taken in', () => {
  for (const state of STATES) {
    describe(state.name, () => {
      let few: ReturnType<typeof workOf> | undefined;
      let many: ReturnType<typeof workOf> | undefined;
      const counted = () => {
        few ??= workOf(20_000, state);
        many ??= workOf(200_000, state);
        return { few, many };
      };

      it(
        'reads as many rows for ten times the new rows',
        () => {
          const { few, many } = counted();
          expect(few.write).toBeGreaterThan(0);
          expect(many.write / few.write).toBeLessThan(2);
        },
        LONG,
      );

      it(
        'reads the place of one of them reading as many rows whatever the new rows',
        () => {
          const { few, many } = counted();
          expect(many.place).toBe(few.place);
          expect(many.rowRef).toBe(few.rowRef);
        },
        LONG,
      );

      it(
        'reads as many rows for ten times the new rows over a hundred writes',
        () => {
          const { few, many } = counted();
          expect(few.writes).toBeGreaterThan(0);
          expect(many.writes / few.writes).toBeLessThan(2);
        },
        LONG,
      );
    });
  }
});

/** The writes compared: what each writes to the rows given */
const WRITES_COMPARED: ReadonlyArray<{
  readonly name: string;
  /** The rows created deleted, whose ids are forgotten once they are written */
  readonly forgotten?: (count: number) => number[];
  /**
   * Whether the write deletes the rows: a deleted row of the delta is dropped when the delta goes
   * into the row groups, a deleted row of a row group when the group is next built, so once the
   * work is done the rows deleted are compared as rows that are not there
   */
  readonly deletes?: boolean;
  readonly write: (tested: Tested, rows: readonly number[]) => TablesWrite;
}> = [
  {
    name: 'a write of values',
    write: (tested, rows) => writeNames(tested, rows, 'written'),
  },
  {
    name: 'a write of the style',
    write: (tested, rows) =>
      tested.writer.writeRows({
        rows: Int32Array.from(rows, (i) => tested.refs[i]),
        fields: new Map<RowField, unknown[]>([['look', rows.map(() => ({ color: 'red' }))]]),
      }),
  },
  {
    name: 'a write that deletes them',
    deletes: true,
    write: (tested, rows) =>
      tested.writer.writeRows({
        rows: Int32Array.from(rows, (i) => tested.refs[i]),
        fields: new Map(),
        deleted: new Uint8Array(rows.length).fill(1),
      }),
  },
  {
    name: 'a write of keys that puts them in another order',
    write: (tested, rows) =>
      tested.writer.writeRows({
        rows: Int32Array.from(rows, (i) => tested.refs[i]),
        fields: new Map<RowField, unknown[]>([
          ['key', rows.map((_, k) => `A${String(rows.length - k).padStart(3, '0')}`)],
        ]),
      }),
  },
  {
    name: 'a write of values among new rows some of whose ids are forgotten',
    forgotten: (count) => Array.from({ length: 8 }, (_, k) => Math.floor(((k + 0.25) * count) / 8)),
    write: (tested, rows) => writeNames(tested, rows, 'written'),
  },
];

/** What the tables read of the rows that are not deleted */
function readOfRowsNotDeleted(read: ReturnType<Tested['read']>) {
  const kept = read.order.map((_, i) => read.deleted?.[i] === 0);
  return {
    order: read.order.filter((_, i) => kept[i]),
    rowCount: read.rowCount,
    fields: read.fields.map((list) => list?.filter((_, i) => kept[i])),
  };
}

describe('the new rows written before their groups are taken in, once the work is done', () => {
  const count = 10_000;
  const rows = rowsOfWrite(count, 3);

  /** Creates the new rows, and forgets the ids of the rows created deleted */
  const created = (written: (typeof WRITES_COMPARED)[number], worker: boolean): Tested => {
    const tested = tablesOf(worker);
    const forgotten = written.forgotten?.(count) ?? [];
    tested.create(count, forgotten);
    if (forgotten.length > 0) {
      tested.writer.forgetIds(Int32Array.from(forgotten, (i) => tested.refs[i]));
    }
    return tested;
  };

  for (const written of WRITES_COMPARED) {
    describe(written.name, () => {
      /** The tables whose new rows were taken in before the write */
      const expected = async () => {
        const tested = created(written, false);
        await tested.runToEnd();
        const change = written.write(tested, rows);
        const atWrite = tested.read();
        await tested.runToEnd();
        return { change, written: atWrite, read: tested.read() };
      };

      for (const state of STATES) {
        it(`read the same as the rows taken in before the write, ${state.name}`, async () => {
          const before = await expected();
          const tested = created(written, state.worker);
          state.reach(tested);
          const change = written.write(tested, rows);
          expect(change).toEqual(before.change);
          // Read at once, the new rows left still waiting
          expect(tested.read()).toEqual(before.written);
          await tested.runToEnd();
          if (!written.deletes) {
            expect(tested.read()).toEqual(before.read);
            return;
          }
          expect(readOfRowsNotDeleted(tested.read())).toEqual(readOfRowsNotDeleted(before.read));
          const deleted = tested.tables.readValues(
            Int32Array.from(rows, (i) => tested.refs[i]),
            ['deleted'],
          ).deleted;
          expect(deleted).toEqual(new Uint8Array(rows.length).fill(1));
        });
      }
    });
  }

  for (const state of STATES) {
    it(`are taken in as before once the rows written left them, ${state.name}`, async () => {
      const tested = tablesOf(state.worker);
      const { store } = tested;
      tested.create(count);
      state.reach(tested);
      writeNames(tested, rows, 'written');
      // The rows written are in the delta, the others still new rows
      expect(store.deltaRowCount()).toBe(rows.length);
      for (const i of rows) expect(store.ids.deltaTable(tested.refs[i])).toBeGreaterThanOrEqual(0);
      await tested.runToEnd();
      // The others are read from row groups taken in
      const written = new Set(rows);
      for (let i = 0; i < count; i++) {
        if (written.has(i)) continue;
        expect(store.ids.mainGroup(tested.refs[i])).toBeGreaterThanOrEqual(0);
        expect(store.ids.deltaTable(tested.refs[i])).toBe(-1);
      }
      expect(tested.tables.get(TABLE)?.rowCount).toBe(count);
    });
  }
  for (const state of STATES) {
    it(`are taken in without a row written, deleted and made again with its id, ${state.name}`, async () => {
      const tested = tablesOf(state.worker);
      const { store, tables, writer } = tested;
      tested.create(count);
      state.reach(tested);
      writeNames(tested, rows, 'written');
      // The first row written deleted, its id forgotten, and new rows made after the others, the
      // first of its id: many, so that they are new rows of their own
      const [first] = rows;
      const before = tested.refs[first];
      writer.writeRows({
        rows: Int32Array.of(before),
        fields: new Map(),
        deleted: Uint8Array.of(1),
      });
      writer.forgetIds(Int32Array.of(before));
      const more = Array.from({ length: 64 }, (_, k) => k);
      const made = writer.allocateRowRefs(
        byteColumnOf(more.map((k) => (k === 0 ? `n${first}` : `z${k}`))),
      );
      writer.writeRows({
        rows: made,
        fields: new Map<RowField, unknown[]>([
          ['parent', more.map(() => TABLE)],
          ['key', more.map((k) => `Z${String(k).padStart(4, '0')}`)],
          ['geometry', more.map((k) => point(k))],
          ['look', more.map(() => ({ color: 'red' }))],
          ['properties:name', more.map((k) => (k === 0 ? 'again' : `z${k}`))],
        ]),
      });
      expect(store.ids.deltaTable(made[0])).toBe(-1);
      await tested.runToEnd();
      const view = tables.get(TABLE);
      expect(view?.rowCount).toBe(count - 1 + more.length);
      const all = view?.listRowRefs(0, view.rowCountWithDeleted) ?? new Int32Array(0);
      const ids = Array.from(all, (ref) => tables.getRowId(ref));
      expect(new Set(ids).size).toBe(ids.length);
      expect(tables.getRowRef(`n${first}`)).toBe(made[0]);
      expect(tables.readValues(made.subarray(0, 1), ['key', 'properties:name']).fields).toEqual(
        new Map([
          ['key', ['Z0000']],
          ['properties:name', ['again']],
        ]),
      );
      expect(store.ids.live).toBe(store.size().rows);
    });
  }
  it('are put back by a write not deleted once the work is done, deleted with a token before they were taken in', async () => {
    for (const state of STATES) {
      const tested = tablesOf(state.worker);
      const { tables, writer } = tested;
      tested.create(count);
      // What the tables read before the rows are deleted, read once the state is reached: new rows
      // read before are taken as their groups, not given to a Worker to build
      state.reach(tested);
      const untouched = tested.read();
      const refs = Int32Array.from(rows, (i) => tested.refs[i]);
      const before = tables.readValues(refs, FIELDS);
      writer.writeRows(
        { rows: refs, fields: new Map(), deleted: new Uint8Array(rows.length).fill(1) },
        { restoreToken: writer.createRestoreToken() },
      );
      await tested.runToEnd();
      // Kept deleted by the token
      expect(tables.readValues(refs, ['deleted']).deleted).toEqual(
        new Uint8Array(rows.length).fill(1),
      );
      expect(tables.get(TABLE)?.rowCount).toBe(count - rows.length);
      writer.writeRows({ rows: refs, fields: new Map(), deleted: new Uint8Array(rows.length) });
      await tested.runToEnd();
      // Their values and places as before, and the tables as before
      expect(tables.readValues(refs, FIELDS), state.name).toEqual(before);
      expect(tested.read(), state.name).toEqual(untouched);
    }
  });
});

describe('new rows of a group past the size of a page, one of them written before the group is taken in', () => {
  it('are taken in as one group without the row written, whatever the targets of the pages', () => {
    // The new rows are built into one group, larger than a page of the targets
    pageWork.targetRows = Number.MAX_SAFE_INTEGER;
    pageWork.targetVertices = Number.MAX_SAFE_INTEGER;
    try {
      const { tables, writer } = createTables({ columns: COLUMNS });
      const store = listPages(tables) as TablesStore;
      // 500 paths of 100 points: past the coordinates of a page of the targets (40,000)
      const count = 500;
      const order = Array.from({ length: count }, (_, i) => i);
      const refs = writer.allocateRowRefs(byteColumnOf(order.map((i) => `n${i}`)));
      writer.writeRows({
        rows: refs,
        fields: new Map<RowField, unknown[]>([
          ['parent', order.map(() => TABLE)],
          ['key', order.map(keyOf)],
          ['geometry', order.map((i) => longPath(i, 100))],
        ]),
      });
      for (let i = 0; i < 8 && !store.hasQueuedBlocks; i++) store.rebuild(UNBOUNDED);
      expect(store.hasQueuedBlocks).toBe(true);
      // Written before the group is taken in: it leaves the group
      writer.writeRows({
        rows: refs.subarray(100, 101),
        fields: new Map<RowField, unknown[]>([['properties:name', ['w']]]),
      });
      store.advanceQueuedBlocks(UNBOUNDED);
      const table = store.rowTable(TABLE);
      expect(table?.groupCount).toBe(1);
      expect(table?.groupAt(0).data.length).toBe(count - 1);
      expect(table?.groupAt(0).data.vertexCount).toBe((count - 1) * 100);
      for (let i = 0; i < 64 && store.hasPendingWork; i++) {
        store.rebuild(UNBOUNDED);
        store.advanceQueuedBlocks(UNBOUNDED);
      }
      expect(tables.get(TABLE)?.rowCount).toBe(count);
      for (const ref of refs) expect(store.findPlace(ref)).toBe(true);
    } finally {
      pageWork.targetRows = DEFAULT_TARGET_ROWS;
      pageWork.targetVertices = DEFAULT_TARGET_VERTICES;
    }
  });
});

/** A path of a number of points */
function longPath(x: number, points: number) {
  return {
    name: 'LineString',
    depth: 1 as const,
    points: Array.from({ length: points }, (_, k) => [x * 1e-4 + k * 1e-6, k * 1e-6]),
  };
}

/** What the tests of the head and the end of new rows read of the tables */
interface CutsInside {
  newRows: {
    creations: ReadonlyArray<{
      readonly head: {
        readonly vertices: ArrayLike<number>;
        readonly hashes: ArrayLike<number>;
      } | null;
      readonly cutOut: boolean;
      readonly status: string;
      readonly size: number;
    }>;
  };
}
const cutsInside = (tested: PagesTested): CutsInside => tested.store as unknown as CutsInside;

/** Rows of the table `t` of a prefix of keys, of the numbers from a first */
const pageRowsOf = (prefix: string, count: number, from = 0): NewRow[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${(Math.imul(from + i + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-${prefix}${from + i}`,
    parent: 't',
    key: `${prefix}${String(from + i).padStart(6, '0')}`,
    n: from + i,
  }));

/** A frame of a host: the work within a budget, the versions swapped in, the groups taken in */
function pagesFrame(tested: PagesTested): void {
  const budget = steps(64);
  tested.store.rebuild(budget);
  tested.store.swap();
  tested.store.advanceQueuedBlocks(budget);
}

/** The ends of the pages of the table `t`, as places of its live rows */
function pageEnds(tested: PagesTested): number[] {
  const { ends } = livePagesOf(tested.store, tested.store.rowTable('t') as never);
  return [...ends];
}

/**
 * Targets under which rows of fewer writes than make new rows of their own (64) are fewer than
 * a page in the delta (new rows then gather only between pages)
 */
const HEAD_PAGES = { ...SMALL_PAGES, targetRows: 128, targetVertices: 1280, recutRunRows: 384 };

/** The one head of the creations of new rows: the coordinates and hashes of its rows */
function onlyHead(tested: PagesTested): { vertices: number[]; hashes: number[] } {
  const heads = cutsInside(tested).newRows.creations.flatMap((c) => (c.head ? [c.head] : []));
  expect(heads.length).toBe(1);
  return { vertices: Array.from(heads[0].vertices), hashes: Array.from(heads[0].hashes) };
}

/** The head of rows, in the order given: their coordinates (`shapeOf`) and the hashes of their ids */
function headOfRows(rows: readonly NewRow[]): { vertices: number[]; hashes: number[] } {
  const ids = byteColumnFromStrings(rows.map((row) => row.id));
  return {
    vertices: rows.map((row) => (row.n % 2 === 0 ? 1 : 3)),
    hashes: rows.map((_, i) => hashUtf8(ids, i)),
  };
}

/** Runs frames until no work is left, and checks the table settled */
function settleTable(tested: PagesTested): void {
  for (let f = 0; f < 64 && tested.store.hasPendingWork; f++) pagesFrame(tested);
  expect(tested.store.hasPendingWork).toBe(false);
  checkSettled(tested.store);
}

describe('new rows at the head of a table, after rows of its delta', () => {
  it('are cut as the table with the rows of the delta before them, and cut again once', async () => {
    await withPageWork(HEAD_PAGES, () => {
      const tested = pagesTablesOf();
      // Two writes of fewer rows than make new rows of their own (into the delta), then many
      tested.create(pageRowsOf('a', 20));
      tested.create(pageRowsOf('a', 27, 20));
      expect(tested.store.rowTable('t')?.delta.length).toBe(47);
      tested.create(pageRowsOf('a', 1000, 47));
      // The first creation cut out holds the 47 rows of the delta as its head, the others none
      const heads = cutsInside(tested).newRows.creations.map((c) => c.head?.vertices.length ?? 0);
      expect(heads.length).toBeGreaterThan(2);
      expect(heads).toEqual([47, ...Array<number>(heads.length - 1).fill(0)]);
      for (let f = 0; f < 64 && tested.store.hasPendingWork; f++) pagesFrame(tested);
      expect(tested.store.hasPendingWork).toBe(false);
      checkSettled(tested.store);
      expect(tested.tables.get('t')?.rowCount).toBe(1047);
      // The rows of the delta are a page of their own first (the table has none), then the one
      // page cut again is the first, with them: the pages of the new rows are cut where the table
      // is, the rows of the delta counted
      const stats = tested.store.pageFillStats();
      expect(stats.recuts).toBe(1);
      expect(stats.recutRows).toBe(pageEnds(tested)[0]);
      expect(pageEnds(tested)[0]).toBeGreaterThan(47);
    });
  });

  it('are cut with no head when a page of the table is before them', async () => {
    await withPageWork(HEAD_PAGES, () => {
      const tested = pagesTablesOf();
      tested.create(pageRowsOf('a', 300));
      for (let f = 0; f < 64 && tested.store.hasPendingWork; f++) pagesFrame(tested);
      // Rows of the delta after the pages, then many after them
      tested.create(pageRowsOf('b', 20));
      expect(tested.store.rowTable('t')?.delta.length).toBe(20);
      tested.create(pageRowsOf('c', 1000));
      const creations = cutsInside(tested).newRows.creations;
      expect(creations.length).toBeGreaterThan(2);
      expect(creations.every((c) => c.head === null)).toBe(true);
      for (let f = 0; f < 64 && tested.store.hasPendingWork; f++) pagesFrame(tested);
      expect(tested.store.hasPendingWork).toBe(false);
      checkSettled(tested.store);
      expect(tested.tables.get('t')?.rowCount).toBe(1320);
    });
  });

  it('are cut after the rows of the delta before the first page of the table', async () => {
    await withPageWork(HEAD_PAGES, () => {
      const tested = pagesTablesOf();
      tested.create(pageRowsOf('c', 300));
      for (let f = 0; f < 64 && tested.store.hasPendingWork; f++) pagesFrame(tested);
      // Rows of the delta before the pages, then many between them and the pages
      tested.create(pageRowsOf('a', 20));
      tested.create(pageRowsOf('b', 1000));
      const heads = cutsInside(tested).newRows.creations.map((c) => c.head?.vertices.length ?? 0);
      expect(heads.length).toBeGreaterThan(2);
      expect(heads).toEqual([20, ...Array<number>(heads.length - 1).fill(0)]);
      for (let f = 0; f < 64 && tested.store.hasPendingWork; f++) pagesFrame(tested);
      expect(tested.store.hasPendingWork).toBe(false);
      checkSettled(tested.store);
      expect(tested.tables.get('t')?.rowCount).toBe(1320);
    });
  });

  it('are cut after the rows of the delta in the order of their keys, its parts out of it', async () => {
    await withPageWork(HEAD_PAGES, () => {
      const tested = pagesTablesOf();
      // Two parts of the delta, the later one before the other in the order of the table (fewer
      // than half of the rows of the part before, it is not joined to it)
      const before = pageRowsOf('a', 50);
      tested.create(before.slice(10));
      tested.create(before.slice(0, 10));
      const delta = tested.store.rowTable('t')?.delta;
      expect(delta?.parts.length).toBe(2);
      expect(delta?.length).toBe(50);
      tested.create(pageRowsOf('a', 1000, 50));
      expect(onlyHead(tested)).toEqual(headOfRows(before));
      settleTable(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(1050);
      expect(tested.store.pageFillStats().recuts).toBe(1);
    });
  });

  it('are cut after the live rows of the delta, its rows gone and deleted left out', async () => {
    await withPageWork(HEAD_PAGES, () => {
      const tested = pagesTablesOf();
      const before = pageRowsOf('a', 47);
      tested.create(before.slice(0, 20));
      tested.create(before.slice(20));
      // A row of the delta deleted, and one moved further on among them: gone from its part, in a
      // part of its own
      tested.create([{ ...before[3], deleted: true }]);
      const moved = { ...before[5], key: `${before[30].key}m` };
      tested.create([moved]);
      const delta = tested.store.rowTable('t')?.delta;
      expect(delta?.parts.some((part) => part.goneCount > 0)).toBe(true);
      expect(delta?.length).toBe(47);
      tested.create(pageRowsOf('a', 1000, 47));
      const live = [
        ...before.slice(0, 3),
        before[4],
        ...before.slice(6, 31),
        moved,
        ...before.slice(31),
      ];
      expect(onlyHead(tested)).toEqual(headOfRows(live));
      settleTable(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(1046);
      expect(tested.store.pageFillStats().recuts).toBe(1);
    });
  });

  it('are cut after the rows of the delta before them alone, not the ones after them', async () => {
    await withPageWork(HEAD_PAGES, () => {
      const tested = pagesTablesOf();
      const before = pageRowsOf('a', 20);
      tested.create(before);
      tested.create(pageRowsOf('z', 20));
      expect(tested.store.rowTable('t')?.delta.length).toBe(40);
      tested.create(pageRowsOf('b', 1000));
      expect(onlyHead(tested)).toEqual(headOfRows(before));
      settleTable(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(1040);
    });
  });

  it('are cut with no head when rows of another creation of the table are before them', async () => {
    await withPageWork(HEAD_PAGES, () => {
      const tested = pagesTablesOf();
      tested.create(pageRowsOf('a', 20));
      tested.create(pageRowsOf('b', 1000));
      // Built a step a frame, and waiting to be taken in (no write continues them), before the
      // rows of the delta go into a page
      const waiting = () => cutsInside(tested).newRows.creations;
      for (let f = 0; f < 16 && waiting().some((c) => c.status !== 'queued'); f++) {
        tested.store.rebuild(steps(1));
      }
      const table = tested.store.rowTable('t');
      expect(table?.groupCount).toBe(0);
      expect(table?.delta.length).toBe(20);
      expect(waiting().length).toBeGreaterThan(1);
      expect(waiting().every((c) => c.status === 'queued')).toBe(true);
      tested.create(pageRowsOf('d', 1000));
      const added = cutsInside(tested).newRows.creations.filter((c) => c.status === 'gathering');
      expect(added.length).toBeGreaterThan(1);
      expect(added.every((c) => c.head === null)).toBe(true);
      settleTable(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(2020);
    });
  });
  it('are cut after the rows of the delta when rows of another creation of the table are after them alone', async () => {
    await withPageWork(HEAD_PAGES, () => {
      const tested = pagesTablesOf();
      const before = pageRowsOf('a', 20);
      tested.create(before);
      tested.create(pageRowsOf('c', 1000));
      // Then rows between the rows of the delta and the rows gathered after them: the creations of
      // the table after them do not take their head
      const after = new Set(cutsInside(tested).newRows.creations);
      tested.create(pageRowsOf('b', 1000));
      const creations = cutsInside(tested).newRows.creations;
      const heads = (of: typeof creations) =>
        of.flatMap((c) => (c.head ? [Array.from(c.head.hashes)] : []));
      expect(heads(creations.filter((c) => after.has(c)))).toEqual([headOfRows(before).hashes]);
      expect(heads(creations.filter((c) => !after.has(c)))).toEqual([headOfRows(before).hashes]);
      settleTable(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(2020);
    });
  });
});

/**
 * Rows of the table `t` none of which is a candidate for a cut at any rate under `SMALL_PAGES` (of
 * 3 coordinates at most), whose keys follow a prefix
 */
function quietRowsOf(prefix: string, count: number, from = 0): NewRow[] {
  const out: NewRow[] = [];
  const least = (PAGE_CUT_RATE_AFTER / SMALL_PAGES.targetRows) * 2 ** 32;
  for (let j = 0; out.length < count; j++) {
    const id = `q${j}-${prefix}${from + out.length}`;
    if (mixHash(hashUtf8(byteColumnFromStrings([id]), 0)) < least) continue;
    const n = from + out.length;
    out.push({ id, parent: 't', key: `${prefix}${String(n).padStart(6, '0')}`, n });
  }
  return out;
}

describe('new rows built at once at the head of a table, after rows of its delta', () => {
  it('are built cut after the rows of the delta, no ready cut among them', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = pagesTablesOf();
      // 7 rows in the delta, then 64 new rows, 13 of them live: 20 rows of no candidate, the row
      // limit, no cut (no ready cut). The 64 rows are more than new rows gather: they go at once,
      // with the head, to be built
      const rows = quietRowsOf('a', 71);
      tested.create(rows.slice(0, 7));
      tested.create(rows.slice(7).map((row, i) => (i < 13 ? row : { ...row, deleted: true })));
      const creations = cutsInside(tested).newRows.creations;
      expect(creations.map((c) => c.head?.vertices.length ?? 0)).toEqual([7, 0]);
      expect(creations.map((c) => c.cutOut)).toEqual([true, false]);
      for (let f = 0; f < 64 && tested.store.hasPendingWork; f++) pagesFrame(tested);
      expect(tested.store.hasPendingWork).toBe(false);
      checkSettled(tested.store);
      expect(tested.tables.get('t')?.rowCount).toBe(20);
      const ends = pageEnds(tested);
      expect(ends.length).toBe(1);
      // Built as the table cuts them, the rows of the delta before them: the page alone is cut
      // again, with the rows of the delta
      const stats = tested.store.pageFillStats();
      expect(stats.recuts).toBe(1);
      expect(stats.recutRows).toBe(ends[0]);
    });
  });

  it('are built again cut after the rows of the delta, a row of them forgotten once built', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = pagesTablesOf();
      // As above, a live row then written deleted and its id forgotten once the rows are built
      // and wait to be taken in: they are built again without it, still after the head (12 rows
      // after the 7, one page)
      const rows = quietRowsOf('a', 71);
      tested.create(rows.slice(0, 7));
      tested.create(rows.slice(7).map((row, i) => (i < 13 ? row : { ...row, deleted: true })));
      const creations = () => cutsInside(tested).newRows.creations;
      for (let f = 0; f < 8 && creations()[0].status !== 'queued'; f++) {
        tested.store.rebuild(steps(1));
      }
      expect(creations()[0].status).toBe('queued');
      expect(creations()[0].head?.vertices.length).toBe(7);
      const [forgotten] = tested.refsOf([rows[12].id]);
      tested.writer.writeRows({
        rows: Int32Array.of(forgotten),
        fields: new Map(),
        deleted: Uint8Array.of(1),
      });
      tested.writer.forgetIds(Int32Array.of(forgotten));
      settleTable(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(19);
      const ends = pageEnds(tested);
      expect(ends.length).toBe(1);
      const stats = tested.store.pageFillStats();
      expect(stats.recuts).toBe(1);
      expect(stats.recutRows).toBe(ends[0]);
    });
  });
});

describe('new rows that stop coming', () => {
  it('are cut at the end as the table, the last ready cut followed by less than half of a target, the last page as it is', async () => {
    await withPageWork(SMALL_PAGES, () => {
      // Of the rows of the load, the most whose last cut, the rows after it not known, has less
      // than half of a target after it: the end of the table moves it not
      const rowsUpTo = (n: number) => {
        const rows = pageRowsOf('a', n);
        const ids = byteColumnFromStrings(rows.map((row) => row.id));
        return {
          length: n,
          // As the tables count them: a point of 1 coordinate, a line of 3 (`shapeOf`)
          vertices: Int32Array.from(rows, (row) => (row.n % 2 === 0 ? 1 : 3)),
          hashes: Uint32Array.from(rows, (_, i) => hashUtf8(ids, i)),
          live: null,
        };
      };
      let count = 400;
      let last = 0;
      for (; count > 300; count--) {
        const rows = rowsUpTo(count);
        const unknown = pageCuts(rows, 16, 160, 'unknown');
        last = unknown[unknown.length - 1];
        if (count - last < 8 && last < count) {
          expect([...pageCuts(rows, 16, 160, 'tableEnd')]).toEqual([...unknown, count]);
          break;
        }
      }
      expect(count).toBeGreaterThan(300);
      const tested = pagesTablesOf();
      // Written in parts, a frame between them: the rows gather, the pages at ready cuts go
      const rows = pageRowsOf('a', count);
      for (let from = 0; from < count; from += 70) {
        tested.create(rows.slice(from, from + 70));
        pagesFrame(tested);
      }
      for (let f = 0; f < 64 && tested.store.hasPendingWork; f++) pagesFrame(tested);
      expect(tested.store.hasPendingWork).toBe(false);
      checkSettled(tested.store);
      expect(tested.tables.get('t')?.rowCount).toBe(count);
      // Every page built is one of the table: none cut again, the last below half of a target
      expect(tested.store.versionStats().swapped).toBe(0);
      const ends = pageEnds(tested);
      expect(ends[ends.length - 2]).toBe(last);
    });
  });
});
