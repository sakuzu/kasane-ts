// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The columns of the groups (the ids and the keys of the groups, and the entry of each group in
 * them, `GroupTable`), as the comparisons of the rows read them
 *
 * - The work of the writes, counted in the entries of the columns and of the lists of the groups
 *   made (`groupColumnWork.entriesMade`), does not grow with the groups of the tables: a write of
 *   the key of a row outside a group, a group made and two rows written into it one at a time, and
 *   a write of the key of a group
 * - What is handed to a Worker to build and to merge names as many groups as the rows handed over
 *   name, at most, and builds and merges as the main thread does
 * - Sequences of writes made from a seed (groups made, deleted, given keys, flags and tables,
 *   taken out and made again at the same reference with another id, rows made and moved between
 *   groups, the work done in between and the rebuilt pages held by the side that draws) leave, at
 *   every step, in every table, the id and the key read of each group the ones of the group (the
 *   key the table keeps of it, for a group that left the table), and the rows of the table in the
 *   order the keys made again of every group put them in. The columns are made again from what
 *   they hold as they are written, and the same holds before and after; a group whose key a table
 *   keeps is not taken out
 * - The keys of groups replaced (`withOrders`) are added again once the columns are made again, and
 *   order the rows as the keys of every group made again with them
 * - The groups due are no more than the entries named and a few, however many groups are made and
 *   taken out with no read in between, and the columns are made again into arrays of the size of
 *   what is named once fewer groups are, a column read before keeping what it held
 * - The work is counted in entries, not in time
 */

import { utf8String } from '@sakuzu/tabane/columns';
import { describe, expect, it } from 'vitest';
import {
  createPageDataBuilder,
  groupKeySource,
  type RowInput,
  type TablesWorkerBuildOptions,
} from '../row-blocks/row-group-builder.js';
import {
  mergePageData,
  type PageDataMerge,
  type PageMerge,
} from '../row-blocks/row-group-merge.js';
import type { PageData } from '../row-blocks/row-group-types.js';
import { compareRowKeys, type GroupKeySource } from '../row-blocks/row-keys.js';
import { seededRandom } from '../test-support/kasane-model/model.js';
import { groupColumnWork } from './group-table.js';
import type { OrderRow, RowTable } from './row-table.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import type { GroupRef, TableWorkBudget } from './types.js';
import { FOLD_INLINE_ROWS, type TablesWorker, versionWork } from './versions.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});

const GROUP_COLUMNS: TableColumns = Object.freeze({ hidden: 'flag' });

const T = 't';
const U = 'u';
const TABLES = [T, U];

/** The time a test of many writes may take */
const LONG = 600_000;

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

/** A budget of a number of steps */
function steps(count: number): TableWorkBudget {
  let left = count;
  return {
    canStep: () => left > 0,
    step: (work) => {
      left--;
      return work(Number.POSITIVE_INFINITY);
    },
  };
}

/** A row created: its id, where it is, its key and its number */
interface NewRow {
  readonly id: string;
  readonly parent: string;
  readonly key: string;
  readonly n: number;
}

/** What a Worker was handed: the groups it was given, and the groups the rows handed over name */
interface Handed {
  readonly kind: 'build' | 'merge';
  readonly given: number;
  readonly named: number;
}

/**
 * A Worker that builds and merges when told to (`settle`), as the tables would, and checks that
 * what it builds is what the main thread builds of the same rows (the failures are kept)
 */
function workerOf(tablesOfCall: {
  store: TablesStore | null;
  tableOfRow: (id: string) => RowTable | undefined;
}) {
  const queue: Array<() => void> = [];
  const handed: Handed[] = [];
  const failures: string[] = [];
  const worker: TablesWorker = {
    build: (rows: readonly RowInput[], options: TablesWorkerBuildOptions) => {
      const named = new Set<number>();
      for (const row of rows) if (row.group !== undefined && row.group >= 0) named.add(row.group);
      handed.push({ kind: 'build', given: options.groups?.length ?? 0, named: named.size });
      const build = (groups: TablesWorkerBuildOptions['groups']): PageData[] => {
        const builder = createPageDataBuilder({
          columns: COLUMNS,
          groups,
        });
        for (const row of rows) builder.addRow(row);
        return builder.finish();
      };
      const out = build(options.groups);
      // The main thread builds the rows of a table with the keys of every group as it reads them
      const table = rows.length > 0 ? tablesOfCall.tableOfRow(rows[0].id) : undefined;
      if (table) {
        try {
          expect(out).toEqual(build(table.groupKeys.keyList()));
        } catch (error) {
          failures.push(`build: ${(error as Error).message}`);
        }
      }
      return new Promise((resolve) => queue.push(() => resolve(out)));
    },
    merge: (merge: PageMerge) => {
      const named = new Set<number>();
      for (let i = 0; i < merge.sourceRows.length; i += 2) {
        const group = (merge.sources[merge.sourceRows[i]] as PageData).groups[
          merge.sourceRows[i + 1]
        ];
        if (group >= 0) named.add(group);
      }
      handed.push({ kind: 'merge', given: merge.groups?.length ?? 0, named: named.size });
      const out = mergePageData(merge as PageDataMerge);
      // The main thread merges with the keys of the groups as the table reads them
      const store = tablesOfCall.store;
      const table = store
        ? TABLES.map((id) => store.rowTable(id)).find((candidate) => {
            if (!candidate) return false;
            for (let g = 0; g < candidate.groupCount; g++) {
              if (candidate.groupAt(g).data === merge.sources[0]) return true;
            }
            return false;
          })
        : undefined;
      if (table) {
        try {
          expect(out).toEqual(
            mergePageData({ ...(merge as PageDataMerge), groups: table.groupKeys }),
          );
        } catch (error) {
          failures.push(`merge: ${(error as Error).message}`);
        }
      }
      return new Promise((resolve) => queue.push(() => resolve(out)));
    },
  };
  /** Answers what was handed over so far */
  const settle = async (): Promise<void> => {
    for (const done of queue.splice(0)) done();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { worker, handed, failures, settle };
}

/** Tables of two tables, with group flags, and a Worker when asked for */
function tablesOf(withWorker = false) {
  const call: { store: TablesStore | null; tableOfRow: (id: string) => RowTable | undefined } = {
    store: null,
    tableOfRow: () => undefined,
  };
  const held = workerOf(call);
  const { tables, writer } = createTables({
    columns: COLUMNS,
    groupColumns: GROUP_COLUMNS,
    ...(withWorker ? { worker: held.worker } : {}),
  });
  const store = listPages(tables) as TablesStore;
  call.store = store;
  call.tableOfRow = (id) => {
    const ref = writer.getRowRefWithDeleted(id)?.row;
    return ref === undefined ? undefined : store.placeOf(ref)?.table;
  };

  const refsOf = (ids: readonly string[]): Int32Array =>
    Int32Array.from(ids, (id) => writer.getRowRefWithDeleted(id)?.row as number);

  const create = (rows: readonly NewRow[]): void => {
    writer.writeRows({
      rows: writer.allocateRowRefs(byteColumnOf(rows.map((row) => row.id))),
      fields: new Map<RowField, unknown[]>([
        [
          'geometry',
          rows.map(({ n }) => ({ name: 'Point', depth: 0 as const, points: [n, n / 2] })),
        ],
        ['parent', rows.map((row) => row.parent)],
        ['key', rows.map((row) => row.key)],
        ['type', rows.map(({ n }) => (n % 3 === 0 ? 'a' : 'b'))],
        ['look', rows.map(({ n }) => ({ width: n % 4 }))],
        ['properties:n', rows.map(({ n }) => n)],
        ['pinned', rows.map(({ n }) => n % 2 === 0)],
      ]),
    });
  };

  /** Writes the parent (when given) and the key of rows */
  const move = (moves: ReadonlyArray<{ id: string; parent?: string; key: string }>): void => {
    const fields = new Map<RowField, unknown[]>([['key', moves.map((entry) => entry.key)]]);
    if (moves.some((entry) => entry.parent !== undefined)) {
      fields.set(
        'parent',
        moves.map((entry) => entry.parent),
      );
    }
    writer.writeRows({ rows: refsOf(moves.map((entry) => entry.id)), fields });
  };

  /** Writes groups by their references: their ids, keys and tables */
  const groups = (
    list: ReadonlyArray<{ ref: GroupRef; id: string; key: string; parent: string }>,
  ): void => {
    writer.writeGroups({
      groups: Int32Array.from(list, (entry) => entry.ref),
      fields: new Map([
        ['id', list.map((entry) => entry.id)],
        ['key', list.map((entry) => entry.key)],
        ['parent', list.map((entry) => entry.parent)],
      ]),
    });
  };

  /** Writes a field of a group the tables know */
  const writeGroup = (
    id: string,
    field: 'key' | 'parent' | 'hidden',
    value: string | boolean,
  ): void => {
    writer.writeGroups({
      groups: Int32Array.of(tables.getGroupRef(id) as number),
      fields: new Map([[field, [value]]]),
    });
  };

  /** Deletes a group, with a token when given */
  const removeGroup = (id: string, restoreToken?: number): void => {
    writer.writeGroups(
      {
        groups: Int32Array.of(tables.getGroupRef(id) as number),
        fields: new Map(),
        deleted: Uint8Array.of(1),
      },
      restoreToken === undefined ? {} : { restoreToken },
    );
  };

  /** Takes the part of the side that draws: the rebuilt pages wait until `up` is true */
  const hold = () => {
    const state = { up: false, detach: () => {} };
    state.detach = store.attachReceiver({
      uploaded: () => state.up,
      swapped: () => {},
      dropped: () => {},
    });
    return state;
  };

  return {
    tables,
    writer,
    store,
    create,
    move,
    groups,
    writeGroup,
    removeGroup,
    hold,
    worker: held,
  };
}

type Tested = ReturnType<typeof tablesOf>;

/** A key of a group or a row */
const keyOf = (prefix: string, i: number): string => `${prefix}${String(i).padStart(6, '0')}`;

/** Makes `count` groups of table `t` in one write (references 1 to `count`, ids `g<i>`) */
function makeGroups(tested: Tested, count: number): void {
  tested.groups(
    Array.from({ length: count }, (_, i) => ({
      ref: i + 1,
      id: `g${i}`,
      key: keyOf('G', i),
      parent: T,
    })),
  );
}

/** The entries made while `work` runs */
function entriesMadeBy(work: () => void): number {
  const before = groupColumnWork.entriesMade;
  work();
  return groupColumnWork.entriesMade - before;
}

describe('the work of the writes on the columns of the groups', () => {
  /** The entries made by 200 writes of the key of a row outside a group, among `count` groups */
  const rowWrites = (count: number): number => {
    const tested = tablesOf();
    makeGroups(tested, count);
    tested.create([
      { id: 'a', parent: T, key: 'A', n: 0 },
      { id: 'm0', parent: 'g0', key: 'V', n: 1 },
      { id: 'm1', parent: `g${count - 1}`, key: 'V', n: 2 },
      { id: 'b', parent: T, key: 'X', n: 3 },
    ]);
    tested.store.flushVersions();
    return entriesMadeBy(() => {
      for (let i = 0; i < 200; i++) tested.move([{ id: 'b', key: keyOf('X', i) }]);
    });
  };

  it(
    'is as many entries for a write of the key of a row, whatever the groups',
    () => {
      expect(rowWrites(1_000)).toBeLessThanOrEqual(16);
      expect(rowWrites(20_000)).toBeLessThanOrEqual(16);
    },
    LONG,
  );

  /** The entries made by `count` groups made, each with two rows written into it one at a time */
  const groupsMade = (count: number): number => {
    const tested = tablesOf();
    tested.create([{ id: 'a', parent: T, key: 'A', n: 0 }]);
    tested.store.flushVersions();
    return entriesMadeBy(() => {
      for (let i = 0; i < count; i++) {
        tested.groups([{ ref: i + 1, id: `g${i}`, key: keyOf('G', i), parent: T }]);
        tested.create([{ id: `m${i}a`, parent: `g${i}`, key: 'V', n: i }]);
        tested.create([{ id: `m${i}b`, parent: `g${i}`, key: 'W', n: i }]);
      }
    });
  };

  it(
    'is as many entries for each group made and written into, whatever the groups',
    () => {
      const few = groupsMade(1_000) / 1_000;
      const many = groupsMade(4_000) / 4_000;
      expect(few).toBeGreaterThan(0);
      expect(many / few).toBeLessThan(2);
    },
    LONG,
  );

  /** The entries made by 200 writes of the key of one group among `count` groups */
  const groupKeyWrites = (count: number): number => {
    const tested = tablesOf();
    makeGroups(tested, count);
    tested.create([
      { id: 'a', parent: T, key: 'A', n: 0 },
      { id: 'm0', parent: 'g0', key: 'V', n: 1 },
      { id: 'm1', parent: 'g0', key: 'W', n: 2 },
      { id: 'b', parent: T, key: 'X', n: 3 },
    ]);
    tested.store.flushVersions();
    return entriesMadeBy(() => {
      for (let i = 0; i < 200; i++) {
        // Among the keys of the other groups, here and there
        tested.writeGroup('g0', 'key', `${keyOf('G', (i * 7919) % count)}m`);
        tested.store.flushVersions();
      }
    });
  };

  it(
    'is as many entries for a write of the key of a group, whatever the groups',
    () => {
      const few = groupKeyWrites(1_000);
      const many = groupKeyWrites(20_000);
      expect(few).toBeGreaterThan(0);
      expect(many / few).toBeLessThan(2);
    },
    LONG,
  );
});

/** Runs the work a step at a time, the Worker answering what it is handed */
async function runWork(tested: Tested, rounds: number): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    tested.store.rebuild(steps(8));
    await tested.worker.settle();
    tested.store.advanceQueuedBlocks(steps(8));
    tested.store.swap();
  }
}

describe('what is handed to a Worker', () => {
  it(
    'names as many groups as the rows handed over name, and builds and merges as the main thread does',
    async () => {
      versionWork.inlineRows = 0;
      try {
        const tested = tablesOf(true);
        makeGroups(tested, 1_000);
        tested.create(
          Array.from({ length: 100 }, (_, i) => ({
            id: `a${i}`,
            parent: T,
            key: keyOf('A', i),
            n: i,
          })),
        );
        await runWork(tested, 8);
        // New rows of a run of keys of their own, in groups: built in the Worker
        for (const group of [5, 7, 900]) {
          tested.create(
            Array.from({ length: 100 }, (_, i) => ({
              id: `m${group}-${i}`,
              parent: `g${group}`,
              key: keyOf('V', i),
              n: i,
            })),
          );
          await runWork(tested, 8);
        }
        // Rows moved between groups and out of them: merged in the Worker
        for (let i = 0; i < 20; i++) {
          tested.move([
            { id: `m5-${i}`, parent: 'g7', key: keyOf('W', i) },
            { id: `m900-${i}`, parent: T, key: keyOf('B', i) },
            { id: `a${i}`, parent: `g${i}`, key: keyOf('X', i) },
          ]);
          await runWork(tested, 4);
        }
        await runWork(tested, 16);
        const { handed, failures } = tested.worker;
        expect(failures).toEqual([]);
        expect(handed.some((h) => h.kind === 'build' && h.named > 0)).toBe(true);
        expect(handed.some((h) => h.kind === 'merge' && h.named > 0)).toBe(true);
        for (const h of handed) expect(h.given).toBeLessThanOrEqual(h.named);
      } finally {
        versionWork.inlineRows = FOLD_INLINE_ROWS;
      }
    },
    LONG,
  );
});

/**
 * Checks the columns of the groups as every table reads them: the id and the key of each group,
 * the key a table keeps of a group that left it, and the order of the rows of every table by the
 * keys made again of every group
 */
function checkColumns(tested: Tested, refs: Iterable<GroupRef>, at: string): void {
  const groups = tested.store.groups;
  const list = [...refs];
  for (const ref of list) {
    if (!groups.has(ref)) continue;
    const entry = groups.entryOf(ref);
    expect(utf8String(groups.ids, entry), `${at}: the id of ${ref}`).toBe(groups.idOf(ref));
    expect(utf8String(groups.keys, entry), `${at}: the key of ${ref}`).toBe(groups.orderOf(ref));
  }
  for (const tableId of TABLES) {
    const table = tested.store.rowTable(tableId);
    if (!table) continue;
    const keys = table.groupKeys;
    for (const ref of list) {
      // A group whose key a table keeps is not taken out
      if (keys.keeps(ref)) expect(groups.has(ref), `${at}: ${ref} kept in ${tableId}`).toBe(true);
      if (!groups.has(ref)) continue;
      const entry = keys.entryOf(ref);
      const kept = keys.keptKeyOf(ref)?.key;
      expect(utf8String(keys.ids, entry), `${at}: the id of ${ref} in ${tableId}`).toBe(
        groups.idOf(ref),
      );
      expect(utf8String(keys.keys, entry), `${at}: the key of ${ref} in ${tableId}`).toBe(
        kept ?? groups.orderOf(ref),
      );
    }
    // The rows in their order, compared by the keys made again of every group
    const again: GroupKeySource | null = groupKeySource(keys.keyList());
    let before = table.firstRow();
    for (let row = before && table.nextRow(before); before && row; row = table.nextRow(row)) {
      const read = compareRowKeys(before.group.data, before.row, row.group.data, row.row, keys);
      const made = compareRowKeys(before.group.data, before.row, row.group.data, row.row, again);
      expect(Math.sign(made), `${at}: the order of the rows of ${tableId}`).toBe(Math.sign(read));
      before = row;
    }
  }
}

/** The times the columns of the groups were made again from what they hold */
const columnsMadeAgain = (tested: Tested): number =>
  (tested.store.groups as unknown as { columns: { generation: number } }).columns.generation;

/** Runs a sequence of writes made from a seed, checking the columns after every step */
async function runSequence(
  seed: number,
  length: number,
  withWorker: boolean,
): Promise<{ tested: Tested; keptSteps: number }> {
  const random = seededRandom(seed);
  const int = (n: number): number => Math.floor(random() * n);
  const pick = <V>(list: readonly V[]): V => list[int(list.length)];
  const tested = tablesOf(withWorker);
  const held = seed % 2 === 0 ? tested.hold() : null;
  /** The groups written, by id: their references, and whether they are deleted */
  const written = new Map<string, { ref: GroupRef; deleted: boolean }>();
  const refs = new Set<GroupRef>();
  const rows: string[] = [];
  const tokens: number[] = [];
  let nextRef = 1;
  let made = 0;
  const KEYS = ['C', 'G', 'M', 'R', 'W'];
  const live = () => [...written].filter(([, g]) => !g.deleted).map(([id]) => id);
  const place = () => pick([...TABLES, ...live()]);
  const newGroup = (ref: GroupRef) => {
    const id = `g${made++}`;
    written.set(id, { ref, deleted: false });
    refs.add(ref);
    tested.groups([{ ref, id, key: `${pick(KEYS)}${int(10)}`, parent: pick(TABLES) }]);
  };
  const newRows = (count: number) => {
    const parent = place();
    const prefix = `${pick(KEYS)}${int(10)}`;
    const list = Array.from({ length: count }, (_, i) => {
      const id = `r${made++}`;
      rows.push(id);
      return { id, parent, key: `${prefix}${String(i).padStart(3, '0')}`, n: made };
    });
    tested.create(list);
  };
  const actions: Array<() => Promise<void> | void> = [
    () => newGroup(nextRef++),
    () => newGroup(nextRef++),
    () => {
      const id = pick(live());
      if (id) tested.writeGroup(id, 'key', `${pick(KEYS)}${int(10)}`);
    },
    () => {
      const id = pick(live());
      if (id) tested.writeGroup(id, 'key', `${pick(KEYS)}${int(10)}`);
    },
    () => {
      const id = pick(live());
      if (id) tested.writeGroup(id, 'hidden', int(2) === 0);
    },
    () => {
      const id = pick(live());
      if (id) tested.writeGroup(id, 'parent', pick(TABLES));
    },
    () => {
      const id = pick(live());
      if (!id) return;
      let token: number | undefined;
      if (int(3) === 0) {
        token = tested.writer.createRestoreToken();
        tokens.push(token);
      }
      tested.removeGroup(id, token);
      (written.get(id) as { deleted: boolean }).deleted = true;
    },
    () => {
      if (tokens.length > 0) tested.writer.release(tokens.splice(int(tokens.length), 1)[0]);
    },
    () => {
      // A group deleted and taken out, made again at its reference with another id
      const gone = [...written].filter(
        ([id, g]) => g.deleted && !tested.store.groups.has(g.ref) && written.get(id) === g,
      );
      if (gone.length === 0) return;
      const [id, g] = pick(gone);
      written.delete(id);
      newGroup(g.ref);
    },
    () => newRows(1),
    () => newRows(1),
    () => newRows(70),
    () => {
      const ids = [...new Set(Array.from({ length: 1 + int(3) }, () => pick(rows)))].filter(
        (id) => id !== undefined,
      );
      if (ids.length > 0) {
        tested.move(ids.map((id) => ({ id, parent: place(), key: `${pick(KEYS)}${int(10)}` })));
      }
    },
    () => {
      const ids = [...new Set(Array.from({ length: 1 + int(3) }, () => pick(rows)))].filter(
        (id) => id !== undefined,
      );
      if (ids.length > 0) tested.move(ids.map((id) => ({ id, key: `${pick(KEYS)}${int(10)}` })));
    },
    () => {
      tested.store.rebuild(steps(1 + int(3)));
      tested.store.swap();
    },
    () => tested.store.flushVersions(),
    async () => {
      if (held) held.up = !held.up;
      await tested.worker.settle();
    },
  ];
  /** The steps after which a table keeps the key of a group */
  let keptSteps = 0;
  for (let step = 0; step < length; step++) {
    await pick(actions)();
    checkColumns(tested, refs, `seed ${seed}, step ${step}`);
    expect(tested.worker.failures, `seed ${seed}, step ${step}`).toEqual([]);
    if (TABLES.some((id) => (tested.store.rowTable(id)?.groupKeys.keptCount ?? 0) > 0)) {
      keptSteps++;
    }
  }
  return { tested, keptSteps };
}

describe('the columns of the groups, as the tables write them', () => {
  it.each([
    [1, false],
    [2, false],
    [3, false],
    [4, false],
    [5, true],
    [6, true],
  ])(
    'read the ids and the keys of the groups and order the rows as the keys of every group made again (seed %i, a Worker: %s)',
    async (seed, withWorker) => {
      versionWork.inlineRows = withWorker ? 0 : FOLD_INLINE_ROWS;
      try {
        const { tested, keptSteps } = await runSequence(seed, 800, withWorker);
        // The columns were made again from what they hold, while the writes went on, and tables
        // kept keys
        expect(columnsMadeAgain(tested)).toBeGreaterThan(0);
        expect(keptSteps).toBeGreaterThan(0);
      } finally {
        versionWork.inlineRows = FOLD_INLINE_ROWS;
      }
    },
    LONG,
  );

  it('are made again keeping the keys the tables keep, and the same holds before and after', () => {
    const tested = tablesOf();
    makeGroups(tested, 5);
    const refs = [1, 2, 3, 4, 5];
    tested.create([
      { id: 'a', parent: T, key: 'A', n: 0 },
      ...[0, 1, 2, 3, 4].map((g) => ({ id: `m${g}`, parent: `g${g}`, key: 'V', n: g + 1 })),
      { id: 'b', parent: T, key: 'X', n: 9 },
    ]);
    tested.store.flushVersions();
    const held = tested.hold();
    // The copies of the members of `g0` and `g1` stay in the page of `t`, at the keys they had
    tested.writeGroup('g0', 'parent', U);
    tested.writeGroup('g1', 'parent', U);
    tested.writeGroup('g1', 'key', 'Z');
    const keys = (tested.store.rowTable(T) as RowTable).groupKeys;
    expect(keys.keptCount).toBe(2);
    checkColumns(tested, refs, 'kept');
    const before = columnsMadeAgain(tested);
    for (let i = 0; i < 100; i++) {
      tested.writeGroup(`g${2 + (i % 3)}`, 'key', keyOf('K', (i * 37) % 100));
      checkColumns(tested, refs, `write ${i}`);
    }
    expect(columnsMadeAgain(tested)).toBeGreaterThan(before);
    expect(keys.keptCount).toBe(2);
    held.up = true;
    held.detach();
    tested.store.flushVersions();
    checkColumns(tested, refs, 'after');
  });
});

describe('the keys of groups replaced', () => {
  it('are added again once the columns are made again, and order the rows as the keys of every group made again with them', () => {
    const tested = tablesOf();
    makeGroups(tested, 5);
    tested.create([
      { id: 'a', parent: T, key: 'A', n: 0 },
      ...[0, 1, 2, 3, 4].map((g) => ({ id: `m${g}`, parent: `g${g}`, key: 'V', n: g + 1 })),
      { id: 'b', parent: T, key: 'X', n: 9 },
    ]);
    tested.store.flushVersions();
    const table = tested.store.rowTable(T) as RowTable;
    const keys = table.groupKeys;
    const groups = tested.store.groups;
    // The first group after the last, the third before the first
    const orders = new Map<GroupRef, string>([
      [1, 'Z'],
      [3, 'A'],
    ]);
    const replaced = keys.withOrders(orders);
    const check = (at: string): void => {
      for (const ref of [1, 2, 3, 4, 5]) {
        const entry = replaced.entryOf(ref);
        expect(utf8String(replaced.ids, entry), `${at}: the id of ${ref}`).toBe(groups.idOf(ref));
        expect(utf8String(replaced.keys, entry), `${at}: the key of ${ref}`).toBe(
          orders.get(ref) ?? groups.orderOf(ref),
        );
      }
      const again = groupKeySource(
        keys.keyList().map((entry) => ({ ...entry, key: orders.get(entry.group) ?? entry.key })),
      );
      const rows: OrderRow[] = [];
      for (let at = table.firstRow(); at; at = table.nextRow(at)) rows.push(at);
      for (let i = 0; i < rows.length; i++) {
        for (let j = 0; j < rows.length; j++) {
          const a = rows[i];
          const b = rows[j];
          const read = compareRowKeys(a.group.data, a.row, b.group.data, b.row, replaced);
          const made = compareRowKeys(a.group.data, a.row, b.group.data, b.row, again);
          expect(Math.sign(read), `${at}: rows ${i} and ${j}`).toBe(Math.sign(made));
        }
      }
    };
    check('made');
    const before = columnsMadeAgain(tested);
    // Keys of the other groups written and put in, until the columns are made again
    for (let i = 0; i < 100; i++) {
      tested.writeGroup(`g${3 + (i % 2)}`, 'key', keyOf('K', i));
      tested.store.flushVersions();
    }
    expect(columnsMadeAgain(tested)).toBeGreaterThan(before);
    check('made again');
  });
});

/** What the columns of the groups hold, read inside the table of the groups */
const columnsInside = (tested: Tested) =>
  tested.store.groups as unknown as {
    due: ReadonlySet<GroupRef>;
    columns: {
      length: number;
      idColumn: { bytes: Uint8Array; offsets: Int32Array };
      keyColumn: { bytes: Uint8Array; offsets: Int32Array };
    };
  };

describe('what the columns of the groups hold', () => {
  it('holds as many groups due as the entries named and a few, and the groups written read once they are', () => {
    const tested = tablesOf();
    makeGroups(tested, 10);
    const inside = columnsInside(tested);
    // No row names a group: a group deleted is taken out in its write, and nothing reads the columns
    for (let i = 0; i < 2_000; i++) {
      tested.groups([{ ref: 100 + i, id: `n${i}`, key: keyOf('N', i), parent: T }]);
      tested.removeGroup(`n${i}`);
      expect(inside.due.size).toBeLessThanOrEqual(10 + 64);
    }
    expect(tested.store.groups.has(100)).toBe(false);
    checkColumns(tested, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 100, 2_099], 'read');
    expect(inside.columns.length).toBeLessThanOrEqual(2 * 10 + 64);
  });

  it('is made again into arrays of the size of what is named, once fewer groups are', () => {
    const tested = tablesOf();
    makeGroups(tested, 10_000);
    const inside = columnsInside(tested);
    void tested.store.groups.ids;
    const most = inside.columns.idColumn.bytes.length + inside.columns.keyColumn.bytes.length;
    const before = tested.store.groups.ids;
    const entry = tested.store.groups.entryOf(1);
    const first = utf8String(before, entry);
    for (let i = 10; i < 10_000; i++) tested.removeGroup(`g${i}`);
    checkColumns(
      tested,
      Array.from({ length: 10_000 }, (_, i) => i + 1),
      'fewer',
    );
    const held = inside.columns.idColumn.bytes.length + inside.columns.keyColumn.bytes.length;
    expect(held).toBeLessThan(most / 10);
    expect(inside.columns.idColumn.offsets.length).toBeLessThan(10_000 / 10);
    // A column read before holds what it held
    expect(utf8String(before, entry)).toBe(first);
  });
});
