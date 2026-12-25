// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The pages of a table whatever way its new rows come: in writes of any size (fewer rows than make
 * a page of their own among them), with frames between the writes or none (more than new rows wait
 * for among them), at the head of the table, between two of its pages or at its end, some written
 * deleted, written again, deleted and put back, written another shape in place, and their next
 * versions dropped by a reorder while they come. Once the work is done, the pages are the live rows
 * of the table cut at once (`checkSettled`), and while they come the new rows gathered hold the row
 * limit of a page and one row at most, the rows written deleted counted (`checkGathered`).
 * The sequences are made from seeds (`generateArrivals`), without a Worker and with one that
 * answers at once; and with the rows given as pages and new rows mixed (pages of other sizes, in
 * other orders, a call each or not, and blocks of a table opened), some as members of a
 * group, rows written meanwhile (into the delta while pages are cut again or counted), and a Worker that answers late and out of order. The shapes of half of the
 * seeds hold many coordinates (`harnessShapes`). Cases
 * written one by one bring rows next to a page locked by a next version, next to new rows still
 * being built, and as pages cut otherwise than the rows. The blocks of a table opened come as the
 * pages of one builder carried over them (`finishReady`, and `finish` at the last block of each
 * parent): into an empty table in its order, no next version is made; into a table holding rows,
 * with the members of a group, and out of order, the pages are cut again as the rows. The targets
 * are made small (`SMALL_PAGES`), so that tens of rows make many pages
 */

import { utf8String } from '@sakuzu/tabane/columns';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readyCutRows } from '../row-blocks/page-cuts.js';
import { checkSettled } from '../test-support/derived-checks.js';
import {
  arrivalScenes,
  arrivals,
  checkGathered,
  harnessShapes,
  type NewRow,
  newModel,
  SMALL_PAGES,
  seeded,
  shapeOf,
  steps,
  tablesOf,
  withPageWork,
} from '../test-support/pending-versions/harness.js';
import { pageWork } from './page-fills.js';
import type { RowField } from './row-values.js';
import { FOLD_INLINE_ROWS, versionWork } from './versions.js';

// Every count of the rows around the pages changed is checked against a count of every row
const checkNarrowed = pageWork.checkNarrowed;
beforeAll(() => {
  pageWork.checkNarrowed = true;
});
afterAll(() => {
  pageWork.checkNarrowed = checkNarrowed;
});

/** The seeds of each way */
const SEEDS = 200;

/** The seeds of the arrivals of every kind mixed */
const MIXED_SEEDS = 500;

/** The time the seeds of a way may take */
const LONG = 600_000;

/** Every other seed counts its shapes */
const MIXED = {
  counted: (seed: number) => seed % 2 === 0,
};

const failures = (failed: Awaited<ReturnType<typeof arrivals>>): string[] =>
  failed.map(({ seed, at, fail, steps: list }) => `seed ${seed} at ${at}: ${fail}\n${list}`);

describe('the pages of a table whatever way its new rows come', () => {
  it(
    'are the rows cut at once, without a Worker',
    async () => {
      expect(failures(await arrivals(SEEDS, MIXED))).toEqual([]);
    },
    LONG,
  );

  it(
    'are the rows cut at once, with a Worker that answers at once',
    async () => {
      expect(failures(await arrivals(SEEDS, { ...MIXED, worker: 'atOnce' }))).toEqual([]);
    },
    LONG,
  );

  it(
    'are the rows cut at once, as pages and new rows mixed, a Worker answering late and out of order, rows written meanwhile',
    async () => {
      for (const scene of Object.keys(arrivalScenes) as Array<keyof typeof arrivalScenes>) {
        arrivalScenes[scene] = 0;
      }
      const failed = await arrivals(MIXED_SEEDS, {
        ...MIXED,
        worker: 'late',
        workerOn: (seed) => seed % 3 !== 0,
        pages: true,
        meanwhile: true,
        inGroup: true,
      });
      expect(failures(failed)).toEqual([]);
      // The scenes the sequences are made for come (`arrivalScenes`). Over the 500 seeds, writes go
      // into the delta while a version is pending about 340 times and begin a count again about
      // 290 times, a group whose members came with the rows is reordered about 55 times, an answer
      // of the Worker is taken before one asked earlier about 140 times, and pages given at the
      // end of the table after others come while its pages are cut again or counted about 7 times
      // cut alone and 15 times carried over the blocks
      for (const [scene, seen] of Object.entries(arrivalScenes)) {
        expect(seen, scene).toBeGreaterThan(0);
      }
    },
    LONG,
  );
});

/** Rows of the table `t` whose ids spread their hashes, and whose keys follow a prefix */
const rowsOf = (prefix: string, count: number, from = 0): NewRow[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${(Math.imul(from + i + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-${prefix}${from + i}`,
    parent: 't',
    key: `${prefix}${String(from + i).padStart(5, '0')}`,
    n: from + i,
  }));

/** A frame as a host makes it: a rebuild, a swap, and the groups queued taken in */
function frame(tested: ReturnType<typeof tablesOf>): void {
  const budget = steps(64);
  tested.store.rebuild(budget);
  tested.store.swap();
  tested.store.advanceQueuedBlocks(budget);
}

/** A creation of new rows as the tables hold it */
interface CreationSeen {
  readonly size: number;
  readonly status: string;
  readonly cutOut: boolean;
}

/** The creations of new rows of the tables */
const created = (tested: ReturnType<typeof tablesOf>): readonly CreationSeen[] =>
  (tested.store as unknown as { newRows: { creations: readonly CreationSeen[] } }).newRows
    .creations;

/** The new rows the tables gather, by the size of each creation that gathers (not cut out) */
const gathered = (tested: ReturnType<typeof tablesOf>): number[] =>
  created(tested)
    .filter((creation) => creation.status === 'gathering' && !creation.cutOut)
    .map((creation) => creation.size);

describe('new rows that keep coming', () => {
  it('are gathered the row limit of a page and one at most, the pages that end at their ready cuts cut out as the rows cut at once', async () => {
    // The shapes counted or not, the rows of each write given in the order of their keys or not
    for (const [counted, reversed] of [
      [false, false],
      [true, false],
      [true, true],
    ]) {
      await withPageWork(SMALL_PAGES, () => {
        harnessShapes.counted = counted;
        try {
          const tested = tablesOf();
          const most = readyCutRows(SMALL_PAGES.targetRows);
          let from = 0;
          // Writes of more rows than a page, and of fewer than make new rows of their own
          for (const size of [70, 10, 70, 5, 70, 40, 70]) {
            const rows = rowsOf('a', size, from);
            tested.create(reversed ? rows.reverse() : rows);
            from += size;
            checkGathered(tested);
            expect(Math.max(...gathered(tested))).toBeLessThanOrEqual(most);
            frame(tested);
          }
          for (let f = 0; f < 32 && tested.store.hasPendingWork; f++) frame(tested);
          expect(tested.store.hasPendingWork).toBe(false);
          checkSettled(tested.store);
          expect(tested.tables.get('t')?.rowCount).toBe(from);
          // Cut from the head of the empty table, the pages cut out are those of the rows cut at
          // once, and the end of the table moves none of them: nothing is cut again
          expect(tested.store.versionStats().swapped).toBe(0);
        } finally {
          harnessShapes.counted = false;
        }
      });
    }
  });

  it('are gathered the row limit of a page and one at most, counted with the rows written deleted', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      const most = readyCutRows(SMALL_PAGES.targetRows);
      // Writes of 100 rows of a run of keys, nine in ten written deleted: the live rows are fewer
      // than a page in each
      let from = 0;
      for (let w = 0; w < 3; w++) {
        tested.create(
          rowsOf('d', 100, from).map((row) => (row.n % 10 === 0 ? row : { ...row, deleted: true })),
        );
        from += 100;
        checkGathered(tested);
        expect(Math.max(0, ...gathered(tested))).toBeLessThanOrEqual(most);
      }
      for (let f = 0; f < 32 && tested.store.hasPendingWork; f++) frame(tested);
      expect(tested.store.hasPendingWork).toBe(false);
      checkSettled(tested.store);
      expect(tested.tables.get('t')?.rowCount).toBe(30);

      // None of them live: they go the row limit of a page and one at a time
      const dead = tablesOf();
      dead.create(rowsOf('d', 100).map((row) => ({ ...row, deleted: true })));
      checkGathered(dead);
      const sizes = created(dead).map((creation) => creation.size);
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(100);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(most);
      for (let f = 0; f < 32 && dead.store.hasPendingWork; f++) frame(dead);
      expect(dead.store.hasPendingWork).toBe(false);
      checkSettled(dead.store);
      expect(dead.tables.get('t')?.rowCount).toBe(0);
    });
  });

  it('are gathered whatever the size of the writes that continue their run, some written deleted', async () => {
    // Writes of one run of keys: 100 rows, 20 of 30, 100, and 10 of 10, a frame after each
    const sizes = [100, ...Array<number>(20).fill(30), 100, ...Array<number>(10).fill(10)];
    for (const share of [0, 2, 3, 5]) {
      await withPageWork(SMALL_PAGES, () => {
        const tested = tablesOf();
        const most = readyCutRows(SMALL_PAGES.targetRows);
        const creationOf = (
          tested.store as unknown as { newRows: { creationOf: Map<number, unknown> } }
        ).newRows.creationOf;
        let from = 0;
        let live = 0;
        for (const size of sizes) {
          // Of each ten rows, `share` written deleted
          const rows = rowsOf('f', size, from).map((row) =>
            (row.n * 7) % 10 < share ? { ...row, deleted: true } : row,
          );
          tested.create(rows);
          from += size;
          live += rows.filter((row) => !row.deleted).length;
          // Every row of the write is gathered: none goes to the delta
          const ids = rows.map((row) => row.id);
          expect(
            [...tested.refsOf(ids)].filter((handle) => !creationOf.has(handle)),
            `${share} tenths deleted, at row ${from}`,
          ).toEqual([]);
          checkGathered(tested);
          expect(Math.max(0, ...gathered(tested))).toBeLessThanOrEqual(most);
          frame(tested);
        }
        for (let f = 0; f < 32 && tested.store.hasPendingWork; f++) frame(tested);
        expect(tested.store.hasPendingWork).toBe(false);
        checkSettled(tested.store);
        expect(tested.tables.get('t')?.rowCount).toBe(live);
      });
    }
  });

  it('are gathered only by writes that continue their run, not by small writes elsewhere', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      const creationOf = (
        tested.store as unknown as { newRows: { creationOf: Map<number, unknown> } }
      ).newRows.creationOf;
      const settle = (): void => {
        for (let f = 0; f < 64 && tested.store.hasPendingWork; f++) frame(tested);
        expect(tested.store.hasPendingWork).toBe(false);
      };
      // Rows before, settled in pages
      tested.create(rowsOf('p', 200));
      settle();
      const table = tested.store.rowTable('t') as unknown as {
        groupCount: number;
        groupAt(g: number): { data: { length: number; keys: Parameters<typeof utf8String>[0] } };
      };
      expect(table.groupCount).toBeGreaterThan(3);
      const lastKeyOf = (g: number): string => {
        const data = table.groupAt(g).data;
        return utf8String(data.keys, data.length - 1);
      };
      // The run after the first page, the writes elsewhere after a page further on: pages before
      // and after both
      const run = `${lastKeyOf(0)}~r`;
      const elsewhere = `${lastKeyOf(table.groupCount - 2)}~s`;
      const sizes = [100, ...Array<number>(20).fill(30), 100, ...Array<number>(10).fill(10)];
      const outside = (ids: string[]): number[] =>
        [...tested.refsOf(ids)].filter((handle) => !creationOf.has(handle));
      let from = 0;
      let live = 200;
      let strays = 0;
      for (const [w, size] of sizes.entries()) {
        // Half of the rows written deleted: the rows gathered go past the bound, and the creation
        // gathers on, empty
        const rows = rowsOf(run, size, from).map((row) =>
          (row.n * 7) % 10 < 5 ? { ...row, deleted: true } : row,
        );
        tested.create(rows);
        from += size;
        live += rows.filter((row) => !row.deleted).length;
        expect(outside(rows.map((row) => row.id)), `the run at row ${from}`).toEqual([]);
        checkGathered(tested);
        if (w % 5 === 4) {
          // Fewer rows than make new rows of their own, in another gap: they go to the delta
          const stray = rowsOf(elsewhere, 5, strays);
          strays += 5;
          live += 5;
          tested.create(stray);
          const ids = stray.map((row) => row.id);
          expect(outside(ids), `the write elsewhere after row ${from}`).toEqual([
            ...tested.refsOf(ids),
          ]);
          checkGathered(tested);
        }
        frame(tested);
      }
      expect(strays).toBeGreaterThan(0);
      settle();
      checkSettled(tested.store);
      expect(tested.tables.get('t')?.rowCount).toBe(live);
    });
  });

  it('are cut as at once whatever the shapes, written another shape while they are gathered', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      const rows = rowsOf('b', 120);
      tested.create(rows.slice(0, 64));
      // Heavier: a line of 120 coordinates, more than half of the target coordinates
      tested.writer.writeRows({
        rows: tested.refsOf([rows[10].id]),
        fields: new Map<RowField, unknown[]>([
          ['geometry', [{ ...shapeOf(1), points: Array.from({ length: 120 }, (_, k) => [k, 0]) }]],
        ]),
      });
      tested.create(rows.slice(64));
      checkGathered(tested);
      tested.store.flushVersions();
      expect(tested.store.hasPendingWork).toBe(false);
      checkSettled(tested.store);
      expect(tested.tables.get('t')?.rowCount).toBe(120);
      const read = tested.tables.readValues(tested.refsOf([rows[10].id]), ['geometry']);
      const [shape] = read.fields.get('geometry') as Array<{ points: unknown[] }>;
      expect(shape.points.length).toBe(120);
    });
  });
});

/** What the cases written one by one read of the tables that they do not show */
interface Inside {
  swaps: { versions: { lockOf(group: number): unknown } };
}

/** The version a page is locked by (undefined when none) */
const lockOf = (tested: ReturnType<typeof tablesOf>, group: number): unknown =>
  (tested.store as unknown as Inside).swaps.versions.lockOf(group);

/** The answers of the Worker given, and their results read (the promises resolved) */
async function answer(tested: ReturnType<typeof tablesOf>, from = 0): Promise<void> {
  for (const done of tested.queue.splice(from)) done();
  for (let k = 0; k < 4; k++) await Promise.resolve();
}

/** The Worker answers and the host makes frames until no work is left, then the tables flush */
async function answered(tested: ReturnType<typeof tablesOf>): Promise<void> {
  for (let k = 0; k < 64 && (tested.store.hasPendingWork || tested.queue.length > 0); k++) {
    await answer(tested);
    frame(tested);
    tested.store.flushVersions();
  }
  expect(tested.queue.length).toBe(0);
  expect(tested.store.hasPendingWork).toBe(false);
}

/** Runs work with every version made by the Worker, however few its rows */
async function byWorker(work: () => Promise<void>): Promise<void> {
  versionWork.inlineRows = 0;
  try {
    await withPageWork(SMALL_PAGES, work);
  } finally {
    versionWork.inlineRows = FOLD_INLINE_ROWS;
  }
}

/** The page of a table at a place */
interface PageSeen {
  handle: number;
  data: { length: number; keys: Parameters<typeof utf8String>[0] };
}
const pagesOf = (tested: ReturnType<typeof tablesOf>) =>
  tested.store.rowTable('t') as unknown as {
    groupCount: number;
    groupAt(g: number): PageSeen;
  };
const lastKeyOf = (page: PageSeen): string => utf8String(page.data.keys, page.data.length - 1);

describe('new rows and pages that come next to work going on', () => {
  it('are the rows cut at once, gathered, built and taken in after a page locked by a next version being made', () =>
    byWorker(async () => {
      const tested = tablesOf(true);
      tested.pages('t', rowsOf('p', 200), newModel());
      await answered(tested);
      const table = pagesOf(tested);
      const last = table.groupAt(table.groupCount - 1);
      // A row in the delta after the last page: the version of that page, held by the Worker,
      // locks it
      tested.create([{ id: 'x', parent: 't', key: `${lastKeyOf(last)}x`, n: 1 }]);
      for (let f = 0; f < 16 && tested.queue.length === 0; f++) frame(tested);
      expect(tested.queue.length).toBe(1);
      expect(lockOf(tested, last.handle)).toBeDefined();
      // New rows after it: they are gathered, built and taken in while the page before them is
      // locked. The table is not counted while its version is pending, so no page is marked
      // meanwhile and no version that cuts pages again waits for the lock here: that a version
      // waits while a page it takes is locked is checked by the seeds
      let from = 0;
      for (const size of [70, 10, 70, 40]) {
        tested.create(rowsOf('q', size, from));
        from += size;
        checkGathered(tested);
        for (let f = 0; f < 4; f++) {
          frame(tested);
          // The builds of the new rows answered, the version of the page before held
          await answer(tested, 1);
        }
      }
      for (let f = 0; f < 8; f++) frame(tested);
      expect(lockOf(tested, last.handle)).toBeDefined();
      expect(tested.queue.length).toBe(1);
      expect(table.groupCount).toBeGreaterThan(14);
      await answered(tested);
      checkSettled(tested.store);
      expect(tested.tables.get('t')?.rowCount).toBe(201 + from);
    }));

  it('are the rows cut at once, come next to new rows still being built', () =>
    byWorker(async () => {
      const tested = tablesOf(true);
      tested.pages('t', rowsOf('p', 200), newModel());
      await answered(tested);
      const run = `${lastKeyOf(pagesOf(tested).groupAt(2))}~`;
      // A run of new rows, built by the Worker, held
      tested.create(rowsOf(run, 70));
      const building = (): boolean =>
        created(tested).length > 0 &&
        created(tested).every((creation) => creation.status === 'building');
      for (let f = 0; f < 8 && !building(); f++) frame(tested);
      expect(building()).toBe(true);
      const held = tested.queue.length;
      expect(held).toBeGreaterThan(0);
      // The rows that follow them: a write of its own, then one of fewer rows than make new rows
      // of their own, and one between the rows built
      tested.create(rowsOf(run, 70, 70));
      tested.create(rowsOf(run, 5, 140));
      tested.create(rowsOf(`${run}00030~`, 5));
      checkGathered(tested);
      for (let f = 0; f < 4; f++) frame(tested);
      expect(tested.queue.length).toBeGreaterThan(held);
      // The ones asked last answered first
      await answer(tested, held);
      for (let f = 0; f < 4; f++) frame(tested);
      await answered(tested);
      checkSettled(tested.store);
      expect(tested.tables.get('t')?.rowCount).toBe(350);
    }));

  it('are the rows cut at once, given as pages cut otherwise than the rows of the table', async () => {
    // Pages cut where the rows are not: each a page of its own of the rows between two places
    // chosen, given each in a call of its own, last first; and pages built with other targets
    const cuts = [0, 3, 30, 31, 47, 90, 96, 120];
    for (const before of [0, 200]) {
      for (const how of ['places', 'targets'] as const) {
        await withPageWork(SMALL_PAGES, () => {
          const tested = tablesOf();
          const m = newModel();
          if (before > 0) {
            tested.create(rowsOf('a', before));
            tested.store.flushVersions();
          }
          const prefix = before > 0 ? `${lastKeyOf(pagesOf(tested).groupAt(3))}~` : 'b';
          const rows = rowsOf(prefix, cuts[cuts.length - 1]);
          if (how === 'places') {
            for (let k = cuts.length - 1; k > 0; k--) {
              tested.pages('t', rows.slice(cuts[k - 1], cuts[k]), m, 1_000);
            }
          } else {
            tested.pages('t', rows.slice(0, 60), m, 5);
            tested.pages('t', rows.slice(60), m, 1_000);
          }
          const made = tested.store.versionStats().swapped;
          for (let f = 0; f < 32 && tested.store.hasPendingWork; f++) frame(tested);
          tested.store.flushVersions();
          expect(tested.store.hasPendingWork).toBe(false);
          checkSettled(tested.store);
          expect(tested.tables.get('t')?.rowCount).toBe(before + rows.length);
          // The pages given were cut again
          expect(tested.store.versionStats().swapped).toBeGreaterThan(made);
        });
      }
    }
  });
});

describe('the blocks of a table opened, as the pages of one builder carried over them', () => {
  /**
   * Rows of a parent of the table in blocks of sizes made from a seed (fewer rows than half of a
   * page among them), in the order of the table
   */
  const blocksOf = (rows: readonly NewRow[], int: (below: number) => number): NewRow[][] => {
    const out: NewRow[][] = [];
    for (let from = 0; from < rows.length; ) {
      const block = rows.slice(from, from + 1 + int(int(3) === 0 ? 6 : 60));
      from += block.length;
      out.push(block);
    }
    return out;
  };

  it('are the rows cut at once, and no next version is made, into an empty table in its order', async () => {
    // The shapes counted or not
    for (const counted of [false, true]) {
      for (let seed = 1; seed <= 20; seed++) {
        await withPageWork(SMALL_PAGES, () => {
          harnessShapes.counted = counted;
          try {
            const int = seeded(seed * 31 + 5);
            const tested = tablesOf();
            const rows = rowsOf('b', 60 + int(400));
            const block = tested.carried('t', newModel());
            const blocks = blocksOf(rows, int);
            let given = 0;
            for (const [b, rowsOfBlock] of blocks.entries()) {
              given += block(rowsOfBlock, b === blocks.length - 1);
              // None, one or two frames between the blocks
              for (let f = int(3); f > 0; f--) frame(tested);
            }
            for (let f = 0; f < 32 && tested.store.hasPendingWork; f++) frame(tested);
            expect(tested.store.hasPendingWork).toBe(false);
            checkSettled(tested.store);
            expect(tested.tables.get('t')?.rowCount).toBe(rows.length);
            expect(given).toBeGreaterThan(1);
            expect(tested.store.versionStats().swapped, `seed ${seed}`).toBe(0);
          } finally {
            harnessShapes.counted = false;
          }
        });
      }
    }
  });

  it('are the rows cut at once into a table holding rows, with the members of a group, out of order', async () => {
    for (let seed = 1; seed <= 60; seed++) {
      await withPageWork(SMALL_PAGES, () => {
        const int = seeded(seed * 53 + 7);
        const tested = tablesOf();
        const model = newModel();
        const before = int(2) === 0 ? 0 : 20 + int(100);
        if (before > 0) {
          tested.create(rowsOf('a', before));
          tested.store.flushVersions();
        }
        const rows = rowsOf('b', 60 + int(300));
        // A group among the rows that come, its members in blocks of a builder of their own
        const grouped = int(3) > 0;
        if (grouped) {
          const key = `b${String(int(rows.length)).padStart(5, '0')}~`;
          model.groups.set('g', { table: 't', key, deleted: false, token: null });
          tested.group('g', key, 't');
        }
        const members = grouped
          ? rowsOf('G', 1 + int(120), 10_000).map((row) => ({ ...row, parent: 'g' }))
          : [];
        const parents = [
          { block: tested.carried('t', model), blocks: blocksOf(rows, int) },
          ...(grouped
            ? [{ block: tested.carried('t', model), blocks: blocksOf(members, int) }]
            : []),
        ];
        // The blocks of each parent in their order, the parents one after the other or mixed; or
        // every block in an order of the seed
        const how = int(3);
        let order = parents.flatMap((parent, p) =>
          parent.blocks.map((rowsOfBlock) => ({ p, rowsOfBlock })),
        );
        if (how === 1) {
          // Mixed: a parent picked at random gives its next block
          const next = parents.map(() => 0);
          order = order.map(() => {
            const open = parents.flatMap((parent, p) =>
              next[p] < parent.blocks.length ? [p] : [],
            );
            const p = open[int(open.length)];
            return { p, rowsOfBlock: parents[p].blocks[next[p]++] };
          });
        }
        if (how === 2) {
          for (let i = order.length - 1; i > 0; i--) {
            const j = int(i + 1);
            [order[i], order[j]] = [order[j], order[i]];
          }
        }
        // The last block given of each parent ends its builder
        const left = parents.map((parent) => parent.blocks.length);
        for (const { p, rowsOfBlock } of order) {
          left[p]--;
          parents[p].block(rowsOfBlock, left[p] === 0);
          for (let f = int(3); f > 0; f--) frame(tested);
        }
        for (let f = 0; f < 64 && tested.store.hasPendingWork; f++) frame(tested);
        tested.store.flushVersions();
        expect(tested.store.hasPendingWork, `seed ${seed}`).toBe(false);
        checkSettled(tested.store);
        expect(tested.tables.get('t')?.rowCount).toBe(before + rows.length + members.length);
      });
    }
  });
});
