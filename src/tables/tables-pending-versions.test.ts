// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows written while next versions of row groups wait (for the side that draws, or for a
 * Worker), and the versions that go in before them: what a version decided of each row when it
 * started is decided again when it goes in
 *
 * - A row that left the table of a version while it waits is not read there once it goes in, nor
 *   is a new row given its reference
 * - A version that started before a reorder of its table does not go in: it neither cuts the
 *   reorder nor puts the members of the groups reordered out of their order
 * - A row deleted and written not deleted while a version waits is read once it goes in, and a row
 *   deleted whose values are written stays deleted
 * - A deleted row of the delta a version leaves out is not read from a version that took it before
 * - A copy waiting that is not the row any more is not handed the row
 * - The styles of the rows a Worker builds are kept until it answers
 * - A row a version left out that is written not deleted, or kept by a token, while it waits is
 *   read once it goes in
 * - Rows written every frame leave every version going in
 * - The copies of a version whose rows all left its table are read by nobody, and its next version
 *   leaves them out, a version of a group built from one too (it keeps the handle of the group, and
 *   the mark its swap makes)
 * - The groups a version puts in are due once it goes in when many of their rows were deleted, moved
 *   or written in place while it waited, or a few deleted had their ids forgotten (their handles
 *   are freed then), whether they keep the handle of the group or not, and a group of another
 *   table made due meanwhile stays due; a group that keeps its handle is not due once it is in for
 *   the ids forgotten meanwhile of the rows its version left out
 * - A row moved into the range of another group while the version of its own group waits is built
 *   into that group once, its copy waiting there, and the work is done in a flush; moved there,
 *   deleted and its id forgotten, with nothing held, it leaves once the versions are in. A row a
 *   version waiting took, written into the range of another group, is built there meanwhile; a row
 *   moved into the range of a group whose version then starts and waits leaves its group meanwhile
 * - A row a token keeps is put back, however many versions go in
 * - The work of a version going in does not grow with the rows of the table, and the references of
 *   the rows gone are looked at as many times as they are freed
 * - A reorder drops the versions of its table only, as many whatever the versions of other tables
 * - A Worker that answers once the tables are cleared, refuses, or answers pages that do not go
 *   in leaves no version building, no group locked and no style used
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rowColumnLayoutOf } from '../row-blocks/row-columns.js';
import { createPageDataBuilder } from '../row-blocks/row-group-builder.js';
import { mergePageData } from '../row-blocks/row-group-merge.js';
import {
  apply,
  attach,
  COLUMNS,
  checkOrder,
  checkRead,
  KEYS,
  type NewRow,
  newModel,
  run,
  SMALL_PAGES,
  type Step,
  seeded,
  shapeOf,
  steps,
  TABLES,
  type Tested,
  tablesOf,
  withPageWork,
} from '../test-support/pending-versions/harness.js';
import { pageWork } from './page-fills.js';
import { overrideBytesOf } from './row-group.js';
import type { RowTable } from './row-table.js';
import type { RowField } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import { FOLD_INLINE_ROWS, versionWork } from './versions.js';
import { swapWork } from './work-counts.js';

// Every count of the rows around the pages changed is checked against a count of every row
const checkNarrowed = pageWork.checkNarrowed;
beforeAll(() => {
  pageWork.checkNarrowed = true;
});
afterAll(() => {
  pageWork.checkNarrowed = checkNarrowed;
});

const LONG = 600_000;

const run64 = (from: number, parent: string, prefix: string): NewRow[] =>
  Array.from({ length: 64 }, (_, i) => ({
    id: `m${String(from + i).padStart(5, '0')}`,
    parent,
    key: `${prefix}${String(i).padStart(3, '0')}`,
    n: from + i,
  }));
const one = (id: string, parent: string, key: string, n = 0): Step => ({
  op: 'create',
  rows: [{ id, parent, key, n }],
});
const move = (id: string, parent: string, key: string): Step => ({
  op: 'move',
  moves: [{ id, parent, key }],
});

describe('a version that waits', () => {
  const scenes: Array<{ name: string; hold: boolean; worker?: boolean; steps: Step[] }> = [
    {
      name: 'does not put in its table a row moved to another table and deleted meanwhile',
      hold: true,
      steps: [
        one('n0', 'u', 'VV'),
        { op: 'flush' },
        move('n0', 't', 'V'),
        { op: 'remove', ids: ['n0'] },
      ],
    },
    {
      name: 'does not read in its table a new row given the reference of a row that left',
      hold: true,
      steps: [
        one('n0', 't', 'VF'),
        { op: 'flush' },
        move('n0', 'u', 'VV'),
        { op: 'remove', ids: ['n0'] },
        { op: 'forget', ids: ['n0'] },
        one('n1', 'u', 'VF', 1),
        { op: 'up', up: true },
        { op: 'frame', steps: 3 },
        one('n2', 'u', 'X', 2),
      ],
    },
    {
      name: 'that started before a reorder of its table does not go in among its rows',
      hold: true,
      steps: [
        one('a', 'u', 'V'),
        one('b', 'u', 'X', 1),
        { op: 'flush' },
        { op: 'group', id: 'g', key: 'A', table: 'u' },
        { op: 'create', rows: run64(0, 'g', 'K') },
        { op: 'flush' },
        { op: 'gkey', id: 'g', key: 'W' },
      ],
    },
    {
      name: 'that holds members of a group being reordered does not put them out of order',
      hold: true,
      steps: [
        one('n0', 'u', 'W1'),
        { op: 'flush' },
        { op: 'pages', table: 'u', rows: [{ id: 'n1', parent: 'u', key: 'A004', n: 77 }] },
        { op: 'group', id: 'f', key: 'W1', table: 'u' },
        { op: 'up', up: true },
        one('n2', 'f', 'VF', 204),
        { op: 'frame', steps: 1 },
        { op: 'up', up: false },
        { op: 'gkey', id: 'f', key: 'W3' },
        { op: 'pages', table: 'u', rows: [{ id: 'n3', parent: 'f', key: 'VF069', n: 295 }] },
        { op: 'flush' },
        { op: 'gkey', id: 'f', key: 'VV' },
      ],
    },
    {
      name: 'reads a row deleted with a token before it started and written not deleted since',
      hold: true,
      steps: [
        { op: 'pages', table: 'u', rows: [{ id: 'n0', parent: 'u', key: 'VV042', n: 50 }] },
        one('n1', 'u', 'W3', 220),
        { op: 'remove', ids: ['n0'], token: 'k0' },
        { op: 'flush' },
        { op: 'restore', ids: ['n0'], n: 221 },
      ],
    },
    {
      name: 'leaves out a deleted row of the delta that a version before it took',
      hold: true,
      steps: [
        one('n0', 'u', 'V'),
        { op: 'frame', steps: 3 },
        { op: 'remove', ids: ['n0'] },
        { op: 'pages', table: 'u', rows: [{ id: 'n1', parent: 'u', key: 'VF000', n: 72 }] },
      ],
    },
    {
      name: 'does not hand a row to a copy waiting that is not the row any more',
      hold: false,
      steps: [
        one('n0', 't', 'VF'),
        { op: 'frame', steps: 3 },
        move('n0', 'u', 'VV'),
        { op: 'frame', steps: 1 },
        move('n0', 't', 'VV'),
        { op: 'remove', ids: ['n0'] },
      ],
    },
    {
      name: 'keeps the style of a row its Worker builds, written another meanwhile',
      hold: true,
      worker: true,
      steps: [
        one('n0', 't', 'W2'),
        { op: 'frame', steps: 4 },
        { op: 'value', ids: ['n0'], what: 6, n: 1 },
      ],
    },
  ];

  it.each(scenes)('$name', async ({ hold, worker, steps }) => {
    const r = await run(steps, { hold, each: false, check: 'end', worker });
    expect(r.fail).toBe(null);
  });
});

it('keeps deleted a row whose values are written while a version waits', () => {
  const tested = tablesOf(false);
  const m = newModel();
  const held = attach(tested, false);
  const steps: Step[] = [
    { op: 'pages', table: 'u', rows: [{ id: 'n0', parent: 'u', key: 'VV042', n: 50 }] },
    one('n1', 'u', 'W3', 220),
    { op: 'remove', ids: ['n0'], token: 'k0' },
    { op: 'flush' },
  ];
  for (const step of steps) apply(step, m, tested, held);
  tested.writer.writeRows({
    rows: tested.refsOf(['n0']),
    fields: new Map([['properties:n', [221]]]),
    deleted: Uint8Array.of(1),
  });
  held.up = true;
  tested.store.flushVersions();
  expect(tested.store.versionStats().swapped).toBeGreaterThan(0);
  expect(tested.writer.getRowRefWithDeleted('n0')?.deleted).toBe(true);
  expect(tested.idsIn('u')).toEqual(['n1']);
});

describe('a row a version leaves out', () => {
  // The version of the row group of n0 is made, and waits: it leaves n0 out (deleted, nothing
  // keeps it)
  const rows: NewRow[] = Array.from({ length: 70 }, (_, i) => ({
    id: `n${i}`,
    parent: 'u',
    key: `W1${String(i).padStart(3, '0')}`,
    n: i,
  }));
  const head: Step[] = [
    { op: 'pages', table: 'u', rows },
    { op: 'remove', ids: ['n0'] },
    { op: 'move', moves: [{ id: 'n5', key: 'W1020x' }] },
    { op: 'frame', steps: 9 },
    { op: 'frame', steps: 9 },
    { op: 'frame', steps: 9 },
  ];

  it('is left out by the version made', () => {
    const tested = tablesOf(false);
    const m = newModel();
    const held = attach(tested, false);
    for (const step of head) apply(step, m, tested, held);
    const pending = (
      tested.store as unknown as {
        swaps: { versions: { pending: Map<number, { status: string; dropped: number[] }> } };
      }
    ).swaps.versions.pending;
    expect([...pending.values()].map((v) => [v.status, v.dropped.length])).toEqual([['built', 1]]);
  });

  it('is read once the version goes in, written not deleted while it waits', async () => {
    const r = await run([...head, { op: 'revive', ids: ['n0'], n: 500 }], {
      hold: true,
      each: false,
      check: 'end',
    });
    expect(r.fail).toBe(null);
  });

  it('is put back once the version goes in, deleted again with a token while it waits', async () => {
    const r = await run(
      [
        ...head,
        { op: 'keep', ids: ['n0'], token: 'k0' },
        { op: 'up', up: true },
        { op: 'frame', steps: 9 },
        { op: 'frame', steps: 9 },
        { op: 'revive', ids: ['n0'], n: 500 },
      ],
      { hold: true, each: false, check: 'end' },
    );
    expect(r.fail).toBe(null);
  });

  it('of the delta is put back once the version goes in, deleted again with a token while it waits', async () => {
    const r = await run(
      [
        one('n0', 'u', 'V'),
        one('n1', 'u', 'W1', 1),
        { op: 'remove', ids: ['n0'] },
        { op: 'flush' },
        { op: 'keep', ids: ['n0'], token: 'k0' },
        { op: 'up', up: true },
        { op: 'frame', steps: 9 },
        { op: 'frame', steps: 9 },
        { op: 'revive', ids: ['n0'], n: 500 },
      ],
      { hold: true, each: false, check: 'each' },
    );
    expect(r.fail).toBe(null);
  });
});

describe('the rows written every frame', () => {
  it(
    'leave every version going in, the side that draws taking each a frame after it is built',
    () => {
      const found: string[] = [];
      for (let seed = 1; seed <= 10; seed++) {
        const int = seeded(seed * 104729 + 3);
        const pick = <V>(list: readonly V[]): V => list[int(list.length)];
        const tested = tablesOf(false);
        const m = newModel();
        const seen = new Set<number>();
        let dropped = 0;
        let swapped = 0;
        tested.store.attachReceiver({
          uploaded: (version) => {
            if (seen.has(version.id)) return true;
            seen.add(version.id);
            return false;
          },
          swapped: () => {
            swapped++;
          },
          dropped: () => {
            dropped++;
          },
        });
        let made = 0;
        let tokens = 0;
        const alive = () => [...m.rows].filter(([, r]) => !r.deleted).map(([id]) => id);
        const deleted = (kept: boolean) =>
          [...m.rows].filter(([, r]) => r.deleted && (r.token !== null) === kept).map(([id]) => id);
        const some = (ids: string[], count: number) => [
          ...new Set(Array.from({ length: ids.length ? count : 0 }, () => pick(ids))),
        ];
        const token = () => (int(2) ? { token: `k${tokens++}` } : {});
        let before = 0;
        for (let frame = 0; frame < 600; frame++) {
          const list: Step[] = [];
          for (let k = 0; k < 1 + int(3); k++) {
            const op = int(9);
            if (op <= 1) {
              list.push({
                op: 'create',
                rows: Array.from({ length: 1 + int(2) }, () => ({
                  id: `n${made}`,
                  parent: pick(TABLES),
                  key: pick(KEYS),
                  n: made++,
                })),
              });
            } else if (op === 2) {
              const moves = some(alive(), 2).map((id) => ({
                id,
                parent: pick(TABLES),
                key: pick(KEYS),
              }));
              list.push({ op: 'move', moves });
            } else if (op === 3) {
              list.push({ op: 'value', ids: some(alive(), 2), what: 1 + int(7), n: made++ });
            } else if (op === 4) {
              list.push({ op: 'remove', ids: some(alive(), 2), ...token() });
            } else if (op === 5) {
              const ids = some(alive(), 1);
              list.push(
                {
                  op: 'move',
                  moves: ids.map((id) => ({ id, parent: pick(TABLES), key: pick(KEYS) })),
                },
                { op: 'remove', ids, ...token() },
              );
            } else if (op === 6) {
              list.push({ op: 'restore', ids: some(deleted(true), 2), n: made++ });
            } else if (op === 7) {
              list.push({ op: 'forget', ids: some(deleted(false), 2) });
            } else {
              const names = [...m.tokens];
              if (names.length) list.push({ op: 'release', token: pick(names) });
            }
          }
          for (const step of list) apply(step, m, tested, null);
          apply({ op: 'frame', steps: 3 }, m, tested, null);
          checkOrder(tested);
          checkRead(m, tested, frame % 8 === 0);
          if (frame % 100 === 99) {
            // The versions go in all along
            expect(swapped, `seed ${seed}, frame ${frame}`).toBeGreaterThan(before);
            before = swapped;
          }
        }
        expect(dropped, `seed ${seed}`).toBe(0);
        found.push(`${seed}: ${swapped}`);
      }
      expect(found).toHaveLength(10);
    },
    LONG,
  );
});

describe('the copies of a version', () => {
  it('whose rows all left the table are read by nobody, and go with its next version', () => {
    const tested = tablesOf(false);
    const held = attach(tested, false);
    for (let i = 0; i < 200; i++) tested.create([{ id: `r${i}`, parent: 't', key: 'V', n: i }]);
    tested.store.flushVersions();
    const ids = Array.from({ length: 200 }, (_, i) => `r${i}`);
    tested.writer.writeRows({
      rows: tested.refsOf(ids),
      fields: new Map([
        ['parent', ids.map(() => 'u')],
        ['key', ids.map(() => 'W1')],
      ]),
    });
    held.up = true;
    tested.store.swap();
    const t = tested.store.rowTable('t') as RowTable;
    expect(t.groupRowCount).toBe(200);
    expect(tested.idsIn('t')).toEqual([]);
    held.detach();
    tested.store.flushVersions();
    expect(t.groupRowCount).toBe(0);
    expect(tested.idsIn('u')).toHaveLength(200);
  });

  it('of a group built from one, whose rows left the table meanwhile, go with its next version', () => {
    const tested = tablesOf(false);
    for (let i = 0; i < 200; i++) tested.create([{ id: `r${i}`, parent: 't', key: 'V', n: i }]);
    tested.store.flushVersions();
    const t = tested.store.rowTable('t') as RowTable;
    expect(t.groupCount).toBe(1);
    const group = t.groupAt(0).handle;
    // A row into the delta: the version of the group builds one group, which keeps its handle
    const held = attach(tested, false);
    tested.create([{ id: 'n0', parent: 't', key: 'V', n: 200 }]);
    tested.store.flushVersions();
    const ids = Array.from({ length: 200 }, (_, i) => `r${i}`);
    tested.writer.writeRows({
      rows: tested.refsOf(ids),
      fields: new Map([
        ['parent', ids.map(() => 'u')],
        ['key', ids.map(() => 'W1')],
      ]),
    });
    held.up = true;
    tested.store.swap();
    expect(t.groupAt(0).handle).toBe(group);
    expect(t.groupRowCount).toBe(201);
    // The swap marks it due for the copies nobody reads, and the mark stays
    held.detach();
    tested.store.flushVersions();
    expect(t.groupRowCount).toBe(1);
    expect(tested.idsIn('t')).toEqual(['n0']);
  });
});

describe('a group many of whose rows are written while its version waits', () => {
  /** How the rows are written while the version waits */
  type Written = 'deleted' | 'forgotten' | 'moved' | 'overridden';

  /**
   * A table of rows in one group, a row into its delta, and the version of the group started and
   * held (cutting its rows into pages of `targetRows`, when given); the first `written` rows
   * written meanwhile, as `how` says. Then the version goes in, and the work left is done
   */
  function writtenWhileHeld(o: {
    rows: number;
    written: number;
    how: Written;
    targetRows?: number;
  }) {
    const tested = tablesOf(false);
    for (let i = 0; i < o.rows; i++)
      tested.create([{ id: `r${i}`, parent: 't', key: 'V', n: 2 * i }]);
    tested.store.flushVersions();
    expect(tested.store.rowTable('t')?.groupCount).toBe(1);
    const held = attach(tested, false);
    const targetRows = pageWork.targetRows;
    pageWork.targetRows = o.targetRows ?? targetRows;
    try {
      tested.create([{ id: 'n0', parent: 't', key: 'V', n: 2 * o.rows }]);
      tested.store.flushVersions();
      return goIn(tested, held, o);
    } finally {
      pageWork.targetRows = targetRows;
    }
  }

  /** The rows written while the version is held, the version let in, and the work left done */
  function goIn(
    tested: Tested,
    held: ReturnType<typeof attach>,
    o: { rows: number; written: number; how: Written },
  ) {
    const t = tested.store.rowTable('t') as RowTable;
    const before = Array.from({ length: t.groupCount }, (_, g) => t.groupAt(g).handle);
    const refs = tested.refsOf(Array.from({ length: o.written }, (_, i) => `r${i}`));
    const each = <T>(value: (i: number) => T): T[] =>
      Array.from({ length: o.written }, (_, i) => value(i));
    if (o.how === 'deleted' || o.how === 'forgotten') {
      tested.writer.writeRows({
        rows: refs,
        fields: new Map(),
        deleted: new Uint8Array(o.written).fill(1),
      });
      if (o.how === 'forgotten') tested.writer.forgetIds(refs);
    } else if (o.how === 'moved') {
      // Another point each: written in place, the row moved
      tested.writer.writeRows({
        rows: refs,
        fields: new Map([['geometry', each((i) => shapeOf(2 * i + 1_000_000))]]),
      });
    } else {
      // Values written in place past the bytes a group holds so
      tested.writer.writeRows({
        rows: refs,
        fields: new Map([['properties:text', each(() => 'x'.repeat(4_096))]]),
      });
    }
    held.up = true;
    tested.store.swap();
    held.detach();
    const after = Array.from({ length: t.groupCount }, (_, g) => t.groupAt(g).handle);
    // The groups the swap made due (not the ones a count marks)
    const marks = (tested.store as unknown as { swaps: { versions: { due: Map<number, number> } } })
      .swaps.versions.due;
    const due = after.filter((handle) => marks.has(handle));
    // The groups that hold the rows written once it is in, and the rows written each holds out of
    // its rows
    const holders = new Set(Array.from(refs, (ref) => tested.store.ids.mainGroup(ref)));
    const holding = new Map<number, { written: number; rows: number }>();
    for (const holder of holders) {
      holding.set(holder, { written: 0, rows: t.group(holder)?.data.length ?? 0 });
    }
    for (const ref of refs)
      (holding.get(tested.store.ids.mainGroup(ref)) as { written: number }).written++;
    const swapped = tested.store.versionStats().swapped;
    tested.store.flushVersions();
    expect(tested.store.hasPendingWork).toBe(false);
    const gone = o.how === 'deleted' || o.how === 'forgotten' ? o.written : 0;
    expect(tested.idsIn('t')).toHaveLength(o.rows - gone + 1);
    // The next versions went in
    expect(tested.store.versionStats().swapped).toBeGreaterThan(swapped);
    return { t, before, after, due, refs, holders, holding, store: tested.store };
  }

  /**
   * The groups that held the rows whose ids are forgotten once the version went in were due, and
   * the handles of these rows are freed (their rows are gone)
   */
  function freedOnceDue(o: {
    store: Tested['store'];
    refs: Int32Array;
    holders: ReadonlySet<number>;
    due: readonly number[];
  }): void {
    expect(o.holders.size).toBeGreaterThan(0);
    for (const holder of o.holders) expect(o.due).toContain(holder);
    for (const ref of o.refs) expect(o.store.ids.has(ref)).toBe(false);
    const kept = (o.store as unknown as { kept: { forgotten: ReadonlySet<number> } }).kept;
    expect(kept.forgotten.size).toBe(0);
  }

  it.each(['deleted', 'forgotten', 'moved', 'overridden'] as const)(
    'built from one, keeping its handle, is due once it is in (rows %s)',
    (how) => {
      const { t, before, after, due } = writtenWhileHeld({ rows: 200, written: 100, how });
      expect(after).toEqual(before);
      expect(due).toEqual(before);
      const group = t.groupAt(0);
      expect(group.data.length).toBe(how === 'deleted' || how === 'forgotten' ? 101 : 201);
      expect(group.unindexedCount).toBe(0);
      expect(overrideBytesOf(group)).toBe(0);
    },
  );

  it('built from one, keeping its handle, is not due once it is in for the ids forgotten meanwhile of rows it left out', () => {
    const tested = tablesOf(false);
    for (let i = 0; i < 200; i++) tested.create([{ id: `r${i}`, parent: 't', key: 'V', n: 2 * i }]);
    tested.store.flushVersions();
    const t = tested.store.rowTable('t') as RowTable;
    const group = t.groupAt(0).handle;
    const refs = tested.refsOf(Array.from({ length: 10 }, (_, i) => `r${i}`));
    // A few rows deleted (the group is not due for them), and a row into the delta: the version
    // leaves them out, and is held while their ids are forgotten (which makes the group due)
    const held = attach(tested, false);
    tested.writer.writeRows({ rows: refs, fields: new Map(), deleted: new Uint8Array(10).fill(1) });
    tested.create([{ id: 'n0', parent: 't', key: 'V', n: 400 }]);
    tested.store.flushVersions();
    tested.writer.forgetIds(refs);
    held.up = true;
    tested.store.swap();
    held.detach();
    expect(t.groupAt(0).handle).toBe(group);
    expect(t.groupRowCount).toBe(191);
    const swapped = tested.store.versionStats().swapped;
    tested.store.flushVersions();
    expect(tested.store.versionStats().swapped).toBe(swapped);
    expect(tested.store.hasPendingWork).toBe(false);
    for (const ref of refs) expect(tested.store.ids.has(ref)).toBe(false);
  });

  it('leaves due a group of another table its rows were deleted from in the same frame', () => {
    const tested = tablesOf(false);
    for (let i = 0; i < 200; i++) {
      tested.create([{ id: `r${i}`, parent: 't', key: 'V', n: 2 * i }]);
      tested.create([{ id: `s${i}`, parent: 'u', key: 'W1', n: 2 * i }]);
    }
    tested.store.flushVersions();
    const u = tested.store.rowTable('u') as RowTable;
    expect(u.groupCount).toBe(1);
    const held = attach(tested, false);
    tested.create([{ id: 'n0', parent: 't', key: 'V', n: 400 }]);
    tested.store.flushVersions();
    // Many rows of the group of u deleted: it is due, and the version of t goes in before its own
    tested.writer.writeRows({
      rows: tested.refsOf(Array.from({ length: 100 }, (_, i) => `s${i}`)),
      fields: new Map(),
      deleted: new Uint8Array(100).fill(1),
    });
    held.up = true;
    tested.store.swap();
    held.detach();
    tested.store.flushVersions();
    expect(tested.store.hasPendingWork).toBe(false);
    expect(u.groupRowCount).toBe(100);
    expect(tested.idsIn('u')).toHaveLength(100);
  });

  it('built into new groups, they are due once they are in (rows deleted)', () => {
    // Small pages: the group of 400 rows, made in one, is cut into a few by its version
    const { t, before, after, due, holding } = writtenWhileHeld({
      rows: 400,
      written: 300,
      how: 'deleted',
      targetRows: 160,
    });
    expect(after.length).toBeGreaterThan(1);
    expect(after).not.toContain(before[0]);
    // Each group that holds many of the rows deleted (more than 64, or than an eighth of its rows,
    // as a write makes a group due) is due
    const many = [...holding].filter(([, { written, rows }]) => written > Math.max(64, rows / 8));
    expect(many.length).toBeGreaterThan(1);
    for (const [holder] of many) expect(due).toContain(holder);
    expect(t.groupRowCount).toBe(101);
  });

  // A row whose id is forgotten makes its group due alone (`TablesWriter.forgetIds`): a few are
  // far fewer than the many deleted rows that make a group due
  it('built from one, keeping its handle, is due once it is in for a few rows whose ids are forgotten', () => {
    const tested = writtenWhileHeld({ rows: 200, written: 10, how: 'forgotten' });
    expect(tested.after).toEqual(tested.before);
    expect(tested.t.groupAt(0).data.length).toBe(191);
    freedOnceDue(tested);
  });

  it('built into new groups, they are due once they are in for a few rows whose ids are forgotten', () => {
    const tested = writtenWhileHeld({
      rows: 400,
      written: 10,
      how: 'forgotten',
      targetRows: 160,
    });
    expect(tested.after.length).toBeGreaterThan(1);
    expect(tested.after).not.toContain(tested.before[0]);
    expect(tested.t.groupRowCount).toBe(391);
    freedOnceDue(tested);
  });
});

it('puts back a row a token keeps, however many versions go in', () => {
  const tested = tablesOf(false);
  const held = attach(tested, false);
  const write = (fields: Array<[RowField, unknown]>, deleted?: number, token?: number) =>
    tested.writer.writeRows(
      {
        rows: tested.refsOf(['n0']),
        fields: new Map(fields.map(([field, value]) => [field, [value]])),
        ...(deleted === undefined ? {} : { deleted: Uint8Array.of(deleted) }),
      },
      token === undefined ? {} : { restoreToken: token },
    );
  const round = () => {
    held.up = false;
    tested.store.flushVersions();
    held.up = true;
    tested.store.swap();
    tested.store.flushVersions();
  };
  tested.create([
    { id: 'n0', parent: 't', key: 'V', n: 0 },
    { id: 'n1', parent: 't', key: 'W1', n: 1 },
  ]);
  round();
  write([], 1, tested.tokenOf('k0'));
  round();
  write([
    ['parent', 'u'],
    ['key', 'X'],
  ]);
  round();
  write([
    ['parent', 't'],
    ['key', 'VF'],
  ]);
  round();
  write([['properties:n', 9]], 0);
  expect(tested.idsIn('t')).toEqual(['n0', 'n1']);
  const read = tested.tables.readValues(tested.refsOf(['n0']), ['key', 'properties:n']);
  expect([read.fields.get('key')?.[0], read.fields.get('properties:n')?.[0]]).toEqual(['VF', 9]);
});

describe('a row moved into the range of another group', () => {
  /**
   * Rows of two keys in three groups (`targetRows` 160, kept for the whole test), the first group
   * (H) holding `r5` among the rows of the first key, the second (G) the last of them and the first
   * of the other key: `r5` written to the other key goes to the delta, placed in G, its copy in H
   */
  function twoKeys(): Tested {
    const tested = tablesOf(false);
    for (let i = 0; i < 200; i++) tested.create([{ id: `r${i}`, parent: 't', key: 'V', n: 2 * i }]);
    for (let i = 0; i < 200; i++) {
      tested.create([{ id: `s${i}`, parent: 't', key: 'X', n: 2 * i + 1000 }]);
    }
    tested.store.flushVersions();
    expect(tested.store.rowTable('t')?.groupCount).toBe(3);
    return tested;
  }

  const moveR5 = (tested: Tested): void => {
    tested.writer.writeRows({
      rows: tested.refsOf(['r5']),
      fields: new Map([['key', ['X']]]),
    });
  };

  it('is built into that group once while the version of its group waits, and the flush ends', async () => {
    await withPageWork({ targetRows: 160, strictFlush: true }, () => {
      const tested = twoKeys();
      const t = tested.store.rowTable('t') as RowTable;
      const h = t.groupAt(0).handle;
      // The side that draws holds the versions of H only
      let holds = true;
      const detach = tested.store.attachReceiver({
        uploaded: (version) => !(holds && version.replaces.some((group) => group.handle === h)),
        swapped: () => {},
        dropped: () => {},
      });
      // A row into the delta placed in H: H's version starts and waits
      tested.create([{ id: 'n0', parent: 't', key: 'V', n: 3 }]);
      tested.store.flushVersions();
      expect(tested.store.versionStats().pending).toBe(1);
      moveR5(tested);
      const [r5] = tested.refsOf(['r5']);
      const swapped = tested.store.versionStats().swapped;
      // The flush ends (it throws when work is left after its passes)
      tested.store.flushVersions();
      expect(tested.store.versionStats().swapped).toBe(swapped + 1);
      const g = t.groupAt(1);
      // Its copy waits in G, which is not built again for it
      const waiting = (
        tested.store as unknown as {
          swaps: { versions: { waiting: ReadonlyMap<number, { group: unknown }> } };
        }
      ).swaps.versions.waiting;
      expect(waiting.get(r5)?.group).toBe(g);
      for (let k = 0; k < 30; k++) {
        tested.store.rebuild(steps(4));
        tested.store.swap();
      }
      expect(tested.store.versionStats().swapped).toBe(swapped + 1);
      // H's version goes in, and its next version hands the row to G
      holds = false;
      tested.store.flushVersions();
      detach();
      tested.store.flushVersions();
      expect(tested.store.hasPendingWork).toBe(false);
      expect(tested.store.ids.mainGroup(r5)).toBe(t.groupAt(1).handle);
      expect(tested.idsIn('t')).toHaveLength(401);
      checkOrder(tested);
    });
  });

  /** Holds the versions of a group at the side that draws until let go of (`let go` detaches it) */
  const holdVersionsOf = (tested: Tested, group: number) => {
    let holds = true;
    const detach = tested.store.attachReceiver({
      uploaded: (version) => !(holds && version.replaces.some((g) => g.handle === group)),
      swapped: () => {},
      dropped: () => {},
    });
    return () => {
      holds = false;
      tested.store.flushVersions();
      detach();
      tested.store.flushVersions();
    };
  };

  /** Frames of the host, each within a budget of a few steps, the versions built swapped in */
  const frames = (tested: Tested, count: number): void => {
    for (let k = 0; k < count; k++) {
      tested.store.rebuild(steps(4));
      tested.store.swap();
    }
  };

  it('taken by the version of its group, then written into that group, is built there while the version waits', async () => {
    await withPageWork({ targetRows: 160, strictFlush: true }, () => {
      const tested = twoKeys();
      const t = tested.store.rowTable('t') as RowTable;
      const letGo = holdVersionsOf(tested, t.groupAt(0).handle);
      // A row into the delta placed in H: H's version starts, takes it and waits
      tested.create([{ id: 'n0', parent: 't', key: 'V', n: 3 }]);
      tested.store.flushVersions();
      expect(tested.store.versionStats().pending).toBe(1);
      const swapped = tested.store.versionStats().swapped;
      // Written to the other key, it is in G's range: the version of H does not take it any more
      tested.writer.writeRows({
        rows: tested.refsOf(['n0']),
        fields: new Map([['key', ['X']]]),
      });
      frames(tested, 10);
      expect(tested.store.versionStats().pending).toBe(1);
      expect(tested.store.versionStats().swapped).toBe(swapped + 1);
      const [n0] = tested.refsOf(['n0']);
      expect(tested.store.ids.mainGroup(n0)).toBe(t.groupAt(1).handle);
      letGo();
      expect(tested.store.hasPendingWork).toBe(false);
      expect(tested.idsIn('t')).toHaveLength(401);
      checkOrder(tested);
    });
  });

  it('of a third group, moved into the range of a group whose version then starts and waits, leaves the third group meanwhile', async () => {
    await withPageWork({ targetRows: 160, strictFlush: true }, () => {
      const tested = twoKeys();
      const t = tested.store.rowTable('t') as RowTable;
      const g = t.groupAt(1).handle;
      const third = t.groupAt(2).handle;
      const letGo = holdVersionsOf(tested, g);
      // A row of the third group written to the first key: into the delta, placed in G (the last
      // rows of that key), its copy in the third group
      const [moved] = t.groupAt(2).data.rows;
      tested.writer.writeRows({
        rows: Int32Array.of(moved),
        fields: new Map([['key', ['V']]]),
      });
      // G goes first (both are due from the same frame) and takes the row; one step a frame, so
      // that the third group's version does not start in the same frame
      for (let k = 0; k < 8 && tested.store.versionStats().pending === 0; k++) {
        tested.store.rebuild(steps(1));
      }
      expect(tested.store.versionStats().pending).toBe(1);
      expect(tested.store.ids.mainGroup(moved)).toBe(third);
      const swapped = tested.store.versionStats().swapped;
      // The third group is built while G's version waits, without the row (keeping its handle)
      frames(tested, 10);
      expect(tested.store.versionStats().pending).toBe(1);
      expect(tested.store.versionStats().swapped).toBe(swapped + 1);
      expect(tested.store.ids.mainGroup(moved)).toBe(-1);
      expect(t.group(third)?.data.rows.includes(moved)).toBe(false);
      letGo();
      expect(tested.store.hasPendingWork).toBe(false);
      expect(tested.store.ids.mainGroup(moved)).toBe(t.groupAt(1).handle);
      expect(tested.idsIn('t')).toHaveLength(400);
      checkOrder(tested);
    });
  });

  it('deleted and its id forgotten, leaves once the versions are in, nothing held', async () => {
    await withPageWork({ targetRows: 160 }, () => {
      const tested = twoKeys();
      moveR5(tested);
      const [r5] = tested.refsOf(['r5']);
      tested.writer.writeRows({
        rows: Int32Array.of(r5),
        fields: new Map(),
        deleted: Uint8Array.of(1),
      });
      tested.writer.forgetIds(Int32Array.of(r5));
      tested.store.flushVersions();
      expect(tested.store.hasPendingWork).toBe(false);
      expect(tested.store.ids.has(r5)).toBe(false);
      expect(tested.idsIn('t')).toHaveLength(399);
      expect((tested.store.rowTable('t') as RowTable).groupRowCount).toBe(399);
    });
  });
});

describe('the work of a version going in', () => {
  it('decides again as many rows whatever the rows of the table', async () => {
    const decided = (rows: number) => {
      const tested = tablesOf(false);
      const page = (prefix: string, count: number): NewRow[] =>
        Array.from({ length: count }, (_, i) => ({
          id: `${prefix}${i}`,
          parent: 't',
          key: `${prefix}${String(i).padStart(6, '0')}`,
          n: i,
        }));
      const m = newModel();
      apply({ op: 'pages', table: 't', rows: page('B', 70) }, m, tested, null);
      apply({ op: 'pages', table: 't', rows: page('C', 930) }, m, tested, null);
      for (let p = 0; p < (rows - 1_000) / 1_000; p++) {
        apply({ op: 'pages', table: 't', rows: page(`D${p}-`, 1_000) }, m, tested, null);
      }
      // The pages cut as the rows of the table are first
      tested.store.flushVersions();
      tested.create([{ id: 'x', parent: 't', key: 'B000010x', n: 0 }]);
      const before = swapWork.rowsDecided;
      const swapped = tested.store.versionStats().swapped;
      tested.store.flushVersions();
      return {
        rows: swapWork.rowsDecided - before,
        versions: tested.store.versionStats().swapped - swapped,
      };
    };
    // Pages of the same rows in both tables
    const [small, large] = await withPageWork(SMALL_PAGES, () => [decided(1_000), decided(20_000)]);
    expect(small.rows).toBeGreaterThan(0);
    expect(large.rows / small.rows).toBeLessThan(2);
    // The pages the row moves the cuts of are cut again, a few at once, whatever the table
    expect(small.versions).toBeGreaterThan(0);
    expect(large.versions / small.versions).toBeLessThan(2);
  });

  it('looks at one reference gone more than it frees once a version ends', () => {
    const tested = tablesOf(false);
    const answers = new Set<number>();
    tested.store.attachReceiver({
      uploaded: (version) => answers.has(version.id),
      swapped: () => {},
      dropped: () => {},
    });
    for (let i = 0; i < 8; i++) tested.create([{ id: `a${i}`, parent: `a${i}`, key: 'V', n: i }]);
    tested.store.flushVersions();
    const ids = Array.from({ length: 100 }, (_, i) => `v${i}`);
    for (const id of ids) tested.create([{ id, parent: 'v', key: 'V', n: 0 }]);
    const refs = tested.refsOf(ids);
    tested.writer.writeRows({
      rows: refs,
      fields: new Map(),
      deleted: new Uint8Array(100).fill(1),
    });
    tested.writer.forgetIds(refs);
    // A row written to the delta of the table takes the rows forgotten out of it
    tested.create([{ id: 'w', parent: 'v', key: 'X', n: 0 }]);
    const gone = (tested.store as unknown as { kept: { goneHandles: Map<number, number> } }).kept
      .goneHandles;
    expect(gone.size).toBe(100);
    const pending = (
      tested.store as unknown as { swaps: { versions: { pending: Map<number, unknown> } } }
    ).swaps.versions.pending;
    expect(pending.size).toBe(8);
    for (const id of [...pending.keys()]) {
      answers.add(id);
      const [looked, size] = [swapWork.goneLooked, gone.size];
      tested.store.swap();
      expect(swapWork.goneLooked - looked).toBeLessThanOrEqual(size - gone.size + 1);
    }
    expect(gone.size).toBe(0);
  });
});

describe('a reorder', () => {
  /**
   * The tables with a version of `t` waiting, and of as many groups of `u`: then the key of the
   * group `e` of `t` is written (a reorder of `t`)
   */
  const reorder = (versionsOfU: number) => {
    const tested = tablesOf(false);
    const m = newModel();
    const answers = new Set<number>();
    let dropped = 0;
    tested.store.attachReceiver({
      uploaded: (version) => answers.has(version.id),
      swapped: () => {},
      dropped: () => {
        dropped++;
      },
    });
    const rows = (prefix: string, parent: string, count: number): NewRow[] =>
      Array.from({ length: count }, (_, i) => ({
        id: `${prefix}${i}`,
        parent,
        key: `${prefix}${String(i).padStart(4, '0')}`,
        n: i,
      }));
    apply({ op: 'group', id: 'e', key: 'W', table: 't' }, m, tested, null);
    apply(
      { op: 'pages', table: 't', rows: [...rows('E', 'e', 70), ...rows('T', 't', 70)] },
      m,
      tested,
      null,
    );
    apply(one('t0', 't', 'T0010x'), m, tested, null);
    for (let p = 0; p < versionsOfU; p++) {
      apply({ op: 'pages', table: 'u', rows: rows(`P${p}-`, 'u', 1_100) }, m, tested, null);
      apply(one(`u${p}`, 'u', `P${p}-0010x`), m, tested, null);
    }
    tested.store.flushVersions();
    const pending = (
      tested.store as unknown as {
        swaps: { versions: { pending: Map<number, { table: RowTable }> } };
      }
    ).swaps.versions.pending;
    const of = (tableId: string) =>
      [...pending.values()].filter((v) => v.table.tableId === tableId).length;
    expect([of('t'), of('u')]).toEqual([1, versionsOfU]);
    apply({ op: 'gkey', id: 'e', key: 'A' }, m, tested, null);
    return { tested, m, answers, pending, of, dropped: () => dropped };
  };

  it('drops the versions of its table only', () => {
    const { tested, m, answers, pending, of, dropped } = reorder(1);
    expect(dropped()).toBe(1);
    expect([of('t'), of('u')]).toEqual([1, 1]);
    const swapped = tested.store.versionStats().swapped;
    for (const id of pending.keys()) answers.add(id);
    tested.store.swap();
    expect(tested.store.versionStats().swapped - swapped).toBe(2);
    tested.store.flushVersions();
    checkRead(m, tested, true);
  });

  it('drops as many versions whatever the versions of other tables', () => {
    expect(reorder(1).dropped()).toBe(reorder(8).dropped());
  });
});

describe('a Worker', () => {
  /** The numbers of the styles of the tables used by rows */
  const usedStyles = (tested: Tested): number[] => {
    const styles = (
      tested.store as unknown as {
        styles: { numberLimit: number; usesOf(id: number): number };
      }
    ).styles;
    return Array.from({ length: styles.numberLimit }, (_, id) => id).filter(
      (id) => styles.usesOf(id) > 0,
    );
  };
  const settle = async (tested: Tested) => {
    for (const done of tested.queue.splice(0)) done();
    for (let k = 0; k < 4; k++) await Promise.resolve();
  };

  it('that answers once the tables are cleared leaves nothing taken in and no style used', async () => {
    versionWork.inlineRows = 0;
    try {
      const tested = tablesOf(true);
      tested.create([
        { id: 'a', parent: 't', key: 'V', n: 0 },
        { id: 'b', parent: 't', key: 'W1', n: 1 },
      ]);
      tested.store.rebuild(steps(4));
      expect(tested.queue).toHaveLength(1);
      tested.writer.clear();
      await settle(tested);
      tested.store.flushVersions();
      expect(tested.store.rowTable('t')).toBe(undefined);
      expect(tested.store.hasPendingWork).toBe(false);
      expect(usedStyles(tested)).toEqual([]);
    } finally {
      versionWork.inlineRows = FOLD_INLINE_ROWS;
    }
  });

  it('leaves no style used once the styles of its rows are written while it builds', async () => {
    versionWork.inlineRows = 0;
    try {
      const tested = tablesOf(true);
      const m = newModel();
      const held = attach(tested, false);
      const list: Step[] = [
        {
          op: 'create',
          rows: [
            { id: 'a', parent: 't', key: 'W2', n: 0 },
            { id: 'b', parent: 't', key: 'W3', n: 1 },
          ],
        },
        { op: 'frame', steps: 4 },
        { op: 'frame', steps: 4 },
        { op: 'frame', steps: 4 },
        { op: 'value', ids: ['a'], what: 4, n: 3 },
        { op: 'settle' },
        { op: 'up', up: true },
        { op: 'frame', steps: 4 },
        { op: 'frame', steps: 4 },
        { op: 'value', ids: ['b'], what: 4, n: 2 },
        { op: 'frame', steps: 4 },
        { op: 'frame', steps: 4 },
        { op: 'frame', steps: 4 },
        { op: 'value', ids: ['b'], what: 4, n: 7 },
        { op: 'settle' },
      ];
      for (const step of list) {
        apply(step, m, tested, held);
        for (let k = 0; k < 4; k++) await Promise.resolve();
      }
      expect(tested.store.versionStats().swapped).toBeGreaterThan(0);
      apply({ op: 'clear' }, m, tested, held);
      expect(usedStyles(tested)).toEqual([]);
    } finally {
      versionWork.inlineRows = FOLD_INLINE_ROWS;
    }
  });

  describe.each([
    { name: 'refuses', answer: 'refuse' },
    { name: 'answers pages that do not go in', answer: 'break' },
  ])('that $name', ({ answer }) => {
    it('drops the version, its groups unlocked and due again', async () => {
      versionWork.inlineRows = 0;
      const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const answers: Array<() => void> = [];
        let merges = 0;
        const worker = {
          merge: (merge: never) => {
            const out = mergePageData(merge);
            const first = merges++ === 0;
            if (answer === 'break' && first) {
              // The numbers of the styles of the rows of the first answer are unknown (the column
              // whose values the tables keep, as the columns declare it)
              const layout = rowColumnLayoutOf(COLUMNS);
              for (const page of out) {
                layout.dictionaries.forEach((dictionary, w) => {
                  if (dictionary === 'tables') page.wholes[w]?.indexes.fill(99_999);
                });
              }
            }
            return new Promise<never>((resolve, reject) =>
              answers.push(() => {
                if (answer === 'refuse' && first) reject(new Error('refused'));
                else resolve(out as never);
              }),
            );
          },
          build: () => Promise.reject(new Error('not built here')),
        };
        const { tables, writer } = createTables({ columns: COLUMNS, worker: worker as never });
        const store = listPages(tables) as TablesStore;
        const builder = createPageDataBuilder({ columns: COLUMNS });
        for (let i = 0; i < 100; i++) {
          builder.addRow({
            id: `p${i}`,
            key: `P${String(i).padStart(3, '0')}`,
            values: {
              geometry: { name: 'Point', depth: 0, points: [i, i] },
              type: 'a',
              look: { width: i % 4 },
            },
          } as never);
        }
        writer.addPages('t', builder.finish() as never);
        const group = (store.rowTable('t') as RowTable).groupAt(0).handle;
        writer.writeRows({
          rows: writer.allocateRowRefs({
            offsets: Int32Array.of(0, 1),
            bytes: new TextEncoder().encode('x'),
          }),
          deleted: new Uint8Array(1),
          fields: new Map<RowField, unknown[]>([
            ['geometry', [{ name: 'Point', depth: 0, points: [0, 0] }]],
            ['parent', ['t']],
            ['key', ['P010x']],
            ['type', ['a']],
          ]),
        });
        const versions = (
          store as unknown as {
            swaps: {
              versions: {
                pending: Map<number, { status: string }>;
                lockOf(group: number): unknown;
              };
            };
          }
        ).swaps.versions;
        for (let f = 0; f < 4 && answers.length === 0; f++) store.rebuild(steps(4));
        expect(answers).toHaveLength(1);
        expect(versions.lockOf(group)).not.toBe(undefined);
        answers.shift()?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(reported).toHaveBeenCalledTimes(1);
        expect(versions.pending.size).toBe(0);
        expect(versions.lockOf(group)).toBe(undefined);
        // A new version of the group starts once it is due again: merged on the main thread, it
        // goes in, and the Worker is handed nothing
        for (let f = 0; f < 4 && store.versionStats().swapped === 0; f++) store.rebuild(steps(4));
        expect(answers).toHaveLength(0);
        expect(merges).toBe(1);
        expect(store.versionStats().swapped).toBe(1);
        expect(store.deltaRowCount()).toBe(0);
      } finally {
        reported.mockRestore();
        versionWork.inlineRows = FOLD_INLINE_ROWS;
      }
    });
  });
});
