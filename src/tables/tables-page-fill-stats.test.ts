// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What the measurements read of the pages kept cut as the rows and of the next versions
 * (`Pages.pageFillStats`): the counts of the live rows of a table and their time, the versions and
 * the rows given to them, the ones that cut pages again apart, the bytes the versions built hold
 * at once, and the version that cuts a page added at the end of a table again with the last
 * page, started without waiting; a page is not built again for the rows of the delta its version,
 * or the version of the page after it, took, and goes first once that version is dropped. The
 * targets are made small (`SMALL_PAGES`)
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { blockTransferList } from '../row-blocks/row-group-builder.js';
import type { PageData } from '../row-blocks/row-group-types.js';
import { checkSettled } from '../test-support/derived-checks.js';
import {
  attach,
  type NewRow,
  newModel,
  SMALL_PAGES,
  steps,
  type Tested,
  tablesOf,
} from '../test-support/pending-versions/harness.js';
import { type PageFillStats, pageWork } from './page-fills.js';
import type { RowGroup } from './row-group.js';
import type { RowTable } from './row-table.js';
import { FOLD_INLINE_ROWS, VERSION_WAIT_FRAMES, versionWork } from './versions.js';

const before = { ...pageWork };
beforeAll(() => {
  Object.assign(pageWork, SMALL_PAGES);
});
afterAll(() => {
  Object.assign(pageWork, before);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** What the tests read of the tables that they do not show */
interface Inside {
  places: { rowTable(tableId: string): RowTable | undefined };
  swaps: {
    versions: {
      pending: ReadonlyMap<number, { groups: RowGroup[] | null }>;
      spent: ReadonlyMap<number, unknown>;
      heldBytes: number;
    };
  };
}
const insideOf = (tested: Tested): Inside => tested.store as unknown as Inside;
const tableOf = (tested: Tested, tableId = 't'): RowTable =>
  insideOf(tested).places.rowTable(tableId) as RowTable;
const statsOf = (tested: Tested): PageFillStats => tested.store.pageFillStats();
/** What the tests read of the counts of the live rows of the tables */
interface CountsRead {
  readonly recounts: number;
  readonly lastCount: { readonly counted: number } | null;
}

/** Rows of a table whose keys follow a prefix, of the numbers from a first (ids spread) */
const rowsOf = (prefix: string, count: number, from = 0, parent = 't'): NewRow[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${(Math.imul(from + i + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-${prefix}${from + i}`,
    parent,
    key: `${prefix}${String(from + i).padStart(6, '0')}`,
    n: from + i,
  }));

/** A frame of the host: the work of the tables within a budget, and the versions swapped in */
function frame(tested: Tested, budget = 1_000): void {
  tested.store.rebuild(steps(budget));
  tested.store.swap();
}

/** Makes every next version, and checks nothing is left and the pages are the rows cut at once */
function settle(tested: Tested): void {
  tested.store.flushVersions();
  expect(tested.store.hasPendingWork).toBe(false);
  checkSettled(tested.store);
}

/** A table of the rows given, added as one page a target long (cut as the rows are) and settled */
function settledTable(count: number): Tested {
  const tested = tablesOf(false);
  tested.pages('t', rowsOf('a', count), newModel());
  settle(tested);
  return tested;
}

/** The pages of a table */
function pagesOf(tested: Tested, tableId = 't'): RowGroup[] {
  const table = tableOf(tested, tableId);
  return Array.from({ length: table.groupCount }, (_, g) => table.groupAt(g));
}

/** The bytes of the arrays of pages */
const bytesOf = (pages: readonly PageData[]): number =>
  blockTransferList(pages).reduce((sum, buffer) => sum + buffer.byteLength, 0);

/** Each number of the stats after, less the one before */
function since(after: PageFillStats, first: PageFillStats): Record<keyof PageFillStats, number> {
  const out = {} as Record<keyof PageFillStats, number>;
  for (const key of Object.keys(after) as (keyof PageFillStats)[]) {
    out[key] = after[key] - first[key];
  }
  return out;
}

describe('the counts of the live rows of a table', () => {
  it('are counted once each, with the time of every frame they take, a count begun again too', () => {
    const tested = settledTable(200);
    const fills = (tested.store as unknown as { pageFills: CountsRead }).pageFills;
    // A clock a millisecond on at each read
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => ++now);
    const first = statsOf(tested);
    // A count of a page a frame, a millisecond each frame: from the head of the table, it reads two
    // pages at least before it stops at the head of one
    tested.writer.writeRows({
      rows: tested.refsOf([rowsOf('a', 1, 5)[0].id]),
      fields: new Map(),
      deleted: Uint8Array.of(1),
    });
    frame(tested, 1);
    expect(fills.recounts).toBe(first.recounts);
    expect(since(statsOf(tested), first).recountMs).toBe(1);
    // Begun again while it goes on: the frame so far counts in the time, not as a count
    tested.writer.writeRows({
      rows: tested.refsOf([rowsOf('a', 1, 9)[0].id]),
      fields: new Map(),
      deleted: Uint8Array.of(1),
    });
    const before = fills.lastCount;
    let frames = 0;
    while (fills.lastCount === before && frames < tableOf(tested).groupCount) {
      frame(tested, 1);
      frames++;
    }
    const counted = since(statsOf(tested), first);
    expect(counted.recounts).toBe(1);
    expect(frames).toBe(fills.lastCount?.counted);
    expect(frames).toBeGreaterThan(1);
    // The counts of `settledTable` took the time of the clock of the machine
    expect(statsOf(tested).longestRecountMs).toBe(Math.max(first.longestRecountMs, frames));
    expect(counted.recountMs).toBe(1 + frames);
  });
});

describe('the next versions', () => {
  it('that cut pages again are counted with the rows given to them', () => {
    const tested = settledTable(40);
    const first = statsOf(tested);
    const pages = new Set(pagesOf(tested));
    // A short page at the end of the table: it and the page before it are cut again
    tested.pages('t', rowsOf('a', 3, 40), newModel());
    settle(tested);
    const counted = since(statsOf(tested), first);
    const made = pagesOf(tested).filter((page) => !pages.has(page));
    expect(counted.recuts).toBe(1);
    expect(counted.versions).toBe(1);
    expect(counted.recutRows).toBe(made.reduce((sum, page) => sum + page.data.length, 0));
    expect(counted.versionRows).toBe(counted.recutRows);
    expect(counted.versionMs).toBeGreaterThan(0);
    expect(statsOf(tested).longestVersionMs).toBeLessThanOrEqual(statsOf(tested).versionMs);
  });

  it('take the time of the main thread they are started in and swapped in', () => {
    const tested = settledTable(40);
    // A clock a millisecond on at each read, and 50 more while a side that draws takes a swap
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => ++now);
    tested.store.attachReceiver({
      uploaded: () => true,
      swapped: () => {
        now += 50;
      },
      dropped: () => {},
    });
    const first = statsOf(tested);
    tested.pages('t', rowsOf('a', 3, 40), newModel());
    settle(tested);
    const counted = since(statsOf(tested), first);
    expect(counted.versions).toBe(1);
    // The swap (50 ms and a read) and the start (more than a read)
    expect(counted.versionMs).toBeGreaterThan(52);
    expect(counted.versionMs).toBeLessThan(60);
    expect(statsOf(tested).longestVersionMs).toBe(counted.versionMs);
  });

  it('of rows of the delta are counted apart from the ones that cut pages again', () => {
    const tested = settledTable(200);
    const first = statsOf(tested);
    // A row between two rows of the table: into the delta, then into the next version of its page
    tested.create([{ id: 'between', parent: 't', key: 'a000100x', n: 7 }]);
    settle(tested);
    const counted = since(statsOf(tested), first);
    expect(counted.versions).toBeGreaterThan(counted.recuts);
    expect(counted.versionRows).toBeGreaterThan(counted.recutRows);
  });

  it('built and not swapped in are counted by the bytes of their pages, let go of once in', () => {
    const tested = settledTable(120);
    const held = attach(tested, false);
    const first = statsOf(tested);
    tested.pages('t', rowsOf('a', 30, 120), newModel());
    tested.store.flushVersions();
    const pending = [...insideOf(tested).swaps.versions.pending.values()];
    expect(pending.length).toBeGreaterThan(0);
    const bytes = bytesOf(pending.flatMap((version) => (version.groups ?? []).map((g) => g.data)));
    expect(bytes).toBeGreaterThan(0);
    expect(insideOf(tested).swaps.versions.heldBytes).toBe(bytes);
    expect(statsOf(tested).mostVersionBytes).toBeGreaterThanOrEqual(bytes);
    // Swapped in: let go of, and the most kept
    held.up = true;
    for (let f = 0; f < 8 && tested.store.hasPendingWork; f++) frame(tested);
    tested.store.flushVersions();
    expect(insideOf(tested).swaps.versions.heldBytes).toBe(0);
    expect(insideOf(tested).swaps.versions.spent.size).toBe(0);
    expect(since(statsOf(tested), first).mostVersionBytes).toBeGreaterThanOrEqual(bytes);
  });

  describe('of a page built from one, the side that draws holding it a few frames', () => {
    /**
     * A settled table, a row put into the delta in the range of a page, and the version of that
     * page started and held while frames pass (the row stays in the delta, and marks the page
     * due); `meanwhile` is written while it is held. Then the version goes in and the frames pass
     * until no work is left: the versions started since the row, and the page it went into
     */
    function held(meanwhile?: (tested: Tested) => void) {
      const tested = settledTable(200);
      const side = attach(tested, false);
      const first = statsOf(tested);
      tested.create([{ id: 'between', parent: 't', key: 'a000100x', n: 7 }]);
      for (let f = 0; f < 8 && since(statsOf(tested), first).versions === 0; f++) frame(tested);
      const pending = [...insideOf(tested).swaps.versions.pending.values()];
      expect(pending).toHaveLength(1);
      const [version] = pending as unknown as Array<{ replaces: RowGroup[] }>;
      expect(version.replaces).toHaveLength(1);
      const page = version.replaces[0].handle;
      meanwhile?.(tested);
      for (let f = 0; f < VERSION_WAIT_FRAMES + 2; f++) frame(tested);
      expect(since(statsOf(tested), first).versions).toBe(1);
      side.up = true;
      frame(tested);
      // Built from one into one: the page keeps its handle
      expect(insideOf(tested).swaps.versions.pending.size).toBe(0);
      expect(tableOf(tested).group(page)).toBeDefined();
      for (let f = 0; f < 16 && tested.store.hasPendingWork; f++) frame(tested);
      expect(tested.store.hasPendingWork).toBe(false);
      checkSettled(tested.store);
      return { tested, counted: since(statsOf(tested), first), page };
    }

    it('is not built again once it is in, no row written meanwhile', () => {
      const { counted } = held();
      expect(counted.recuts).toBe(0);
      expect(counted.versions).toBe(1);
    });

    it('is built again once more for a row written into it meanwhile, which it takes', () => {
      const { tested, counted, page } = held((t) => {
        t.create([{ id: 'meanwhile', parent: 't', key: 'a000101x', n: 8 }]);
      });
      expect(counted.recuts).toBe(0);
      expect(counted.versions).toBe(2);
      for (const ref of tested.refsOf(['between', 'meanwhile'])) {
        expect(tested.store.ids.mainGroup(ref)).toBe(page);
      }
      expect(tableOf(tested).delta.hasFoldable()).toBe(false);
    });
  });

  describe('of a page whose row of the gap before it the version of the page after took', () => {
    /**
     * A settled table; rows put into the delta in the range of a page B, and a row into the gap
     * between B and the page A before it (placed in A), a frame after them or in the same frame,
     * in a part of its own: the version of B starts first and takes the row of the gap, and is held
     * a few frames while A is due for that row. Then the version goes in and the frames pass until
     * no work is left: the versions started since the rows, and the page B's version made of them
     */
    function gapTaken(apart: boolean) {
      const tested = settledTable(200);
      const side = attach(tested, false);
      const first = statsOf(tested);
      const table = tableOf(tested);
      const pages = pagesOf(tested);
      // The rows are the ones of `rowsOf`, in the order of their numbers
      const lastOfA = pages.slice(0, 3).reduce((sum, page) => sum + page.data.length, 0) - 1;
      const keyOf = (n: number) => `a${String(n).padStart(6, '0')}`;
      const b = pages[3].handle;
      tested.create(
        Array.from({ length: 4 }, (_, i) => ({
          id: `inB${i}`,
          parent: 't',
          key: `${keyOf(lastOfA + 1)}x${i}`,
          n: 7 + i,
        })),
      );
      if (apart) frame(tested);
      tested.create([{ id: 'gap', parent: 't', key: `${keyOf(lastOfA)}x`, n: 3 }]);
      expect(table.delta.parts.length).toBe(2);
      for (let f = 0; f < 8 && since(statsOf(tested), first).versions === 0; f++) frame(tested);
      const pending = [...insideOf(tested).swaps.versions.pending.values()];
      expect(pending).toHaveLength(1);
      const [version] = pending as unknown as Array<{ replaces: RowGroup[] }>;
      expect(version.replaces.map((page) => page.handle)).toEqual([b]);
      for (let f = 0; f < VERSION_WAIT_FRAMES + 2; f++) frame(tested);
      // A is not built again for the row the version of B holds
      expect(since(statsOf(tested), first).versions).toBe(1);
      side.up = true;
      for (let f = 0; f < 16 && tested.store.hasPendingWork; f++) frame(tested);
      expect(tested.store.hasPendingWork).toBe(false);
      checkSettled(tested.store);
      const [gap] = tested.refsOf(['gap']);
      expect(tested.store.ids.mainGroup(gap)).not.toBe(pages[2].handle);
      return since(statsOf(tested), first);
    }

    it('is not built again for it, the row written a frame after the rows of the page after', () => {
      const counted = gapTaken(true);
      expect(counted.versions - counted.recuts).toBe(1);
    });

    it('is not built again for it, the row written in the same frame', () => {
      const counted = gapTaken(false);
      expect(counted.versions - counted.recuts).toBe(1);
    });

    it('is not built again for a row written there since, until that version is in', () => {
      const tested = settledTable(200);
      const pages = pagesOf(tested);
      const lastOfA = pages.slice(0, 3).reduce((sum, page) => sum + page.data.length, 0) - 1;
      const keyOf = (n: number) => `a${String(n).padStart(6, '0')}`;
      const side = attach(tested, false);
      const first = statsOf(tested);
      tested.create([{ id: 'inB', parent: 't', key: `${keyOf(lastOfA + 1)}x`, n: 7 }]);
      for (let f = 0; f < 8 && since(statsOf(tested), first).versions === 0; f++) frame(tested);
      tested.create([{ id: 'gap', parent: 't', key: `${keyOf(lastOfA)}x`, n: 3 }]);
      for (let f = 0; f < 3 * VERSION_WAIT_FRAMES; f++) frame(tested);
      expect(since(statsOf(tested), first).versions).toBe(1);
      // A row among the rows of A waits for no other page
      tested.create([{ id: 'inA', parent: 't', key: `${keyOf(lastOfA - 1)}x`, n: 3 }]);
      for (let f = 0; f < 3 * VERSION_WAIT_FRAMES; f++) frame(tested);
      expect(since(statsOf(tested), first).versions).toBe(2);
      side.up = true;
      for (let f = 0; f < 16 && tested.store.hasPendingWork; f++) frame(tested);
      expect(tested.store.hasPendingWork).toBe(false);
      expect(tableOf(tested).delta.hasFoldable()).toBe(false);
      checkSettled(tested.store);
    });

    it('is left the last row of its own written since, the page after not built again and again for it', async () => {
      try {
        const tested = tablesOf(true);
        tested.pages('t', rowsOf('a', 200), newModel());
        settle(tested);
        const [x, a, b] = pagesOf(tested).slice(2, 5);
        const rowIn = (page: RowGroup, r: number) => page.data.rows.slice(r, r + 1);
        const writeType = (rows: Int32Array, type: string) =>
          tested.writer.writeRows({ rows, fields: new Map([['type', [type]]]) });
        // The version of the page before A is made in the Worker, and not answered
        versionWork.inlineRows = 0;
        writeType(rowIn(x, 1), 'new in x');
        tested.store.flushVersions();
        expect(tested.queue).toHaveLength(1);
        versionWork.inlineRows = FOLD_INLINE_ROWS;
        // A has no live row left but its last, which is in the delta: its version takes the page
        // before it too, and waits
        const last = a.data.length - 1;
        tested.writer.writeRows({
          rows: a.data.rows.slice(0, last),
          fields: new Map(),
          deleted: new Uint8Array(last).fill(1),
        });
        writeType(rowIn(a, last), 'new in a');
        writeType(rowIn(b, 1), 'new in b');
        const first = statsOf(tested);
        for (let f = 0; f < 8 * VERSION_WAIT_FRAMES; f++) frame(tested);
        expect(since(statsOf(tested), first).versions).toBeLessThanOrEqual(1);
        for (const done of tested.queue.splice(0)) done();
        for (let k = 0; k < 4; k++) await Promise.resolve();
        tested.store.swap();
        settle(tested);
      } finally {
        versionWork.inlineRows = FOLD_INLINE_ROWS;
      }
    });

    it('goes first once that version is dropped, due from the frame of the row', async () => {
      // Every version built by a Worker, which refuses the first one (the version of B)
      versionWork.inlineRows = 0;
      const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const tested = tablesOf(true);
        tested.pages('t', rowsOf('a', 200), newModel());
        const worker = (
          tested.store as unknown as {
            swaps: { versions: { host: { worker: { merge(merge: unknown): Promise<unknown> } } } };
          }
        ).swaps.versions.host.worker;
        const merge = worker.merge;
        let refuses = false;
        worker.merge = (made) => {
          if (!refuses) return merge(made);
          refuses = false;
          return Promise.reject(new Error('refused'));
        };
        const answer = async () => {
          for (const done of tested.queue.splice(0)) done();
          for (let k = 0; k < 4; k++) await Promise.resolve();
        };
        for (let f = 0; f < 16 && tested.store.hasPendingWork; f++) {
          frame(tested);
          await answer();
        }
        expect(tested.store.hasPendingWork).toBe(false);
        const pages = pagesOf(tested);
        const lastOfA = pages.slice(0, 3).reduce((sum, page) => sum + page.data.length, 0) - 1;
        const keyOf = (n: number) => `a${String(n).padStart(6, '0')}`;
        const [a, b] = [pages[2].handle, pages[3].handle];
        const versions = insideOf(tested).swaps.versions as unknown as {
          pending: ReadonlyMap<number, { replaces: RowGroup[] }>;
        };
        const started = () => [...versions.pending.values()].map((v) => v.replaces[0].handle);
        tested.create([{ id: 'inB', parent: 't', key: `${keyOf(lastOfA + 1)}x`, n: 7 }]);
        frame(tested);
        tested.create([{ id: 'gap', parent: 't', key: `${keyOf(lastOfA)}x`, n: 3 }]);
        refuses = true;
        for (let f = 0; f < 8 && versions.pending.size === 0; f++) frame(tested);
        expect(started()).toEqual([b]);
        // A waits for the version of B while it is held, then it is refused and dropped
        for (let f = 0; f < VERSION_WAIT_FRAMES + 2; f++) frame(tested);
        expect(started()).toEqual([b]);
        await answer();
        expect(reported).toHaveBeenCalledTimes(1);
        expect(versions.pending.size).toBe(0);
        // A goes first (B is due from the drop), and its version takes the row
        for (let f = 0; f < 8 && versions.pending.size === 0; f++) frame(tested, 1);
        expect(started()).toEqual([a]);
        for (let f = 0; f < 16 && tested.store.hasPendingWork; f++) {
          frame(tested);
          await answer();
        }
        expect(tested.store.hasPendingWork).toBe(false);
        checkSettled(tested.store);
      } finally {
        versionWork.inlineRows = FOLD_INLINE_ROWS;
      }
    });
  });

  it('built and dropped let their bytes go', () => {
    const tested = settledTable(120);
    attach(tested, false);
    tested.pages('t', rowsOf('a', 30, 120), newModel());
    tested.store.flushVersions();
    expect(insideOf(tested).swaps.versions.heldBytes).toBeGreaterThan(0);
    tested.writer.clear();
    expect(insideOf(tested).swaps.versions.heldBytes).toBe(0);
    expect(insideOf(tested).swaps.versions.spent.size).toBe(0);
  });
});

describe('a short page added at the end of a table', () => {
  it('is cut again with the last page in one version, no frame waited for, when nothing else is left', () => {
    const tested = settledTable(40);
    const last = tableOf(tested).groupAt(tableOf(tested).groupCount - 1).data.length;
    const first = statsOf(tested);
    tested.pages('t', rowsOf('a', 3, 40), newModel());
    let frames = 0;
    for (; frames < 16 && tested.store.hasPendingWork; frames++) frame(tested);
    expect(tested.store.hasPendingWork).toBe(false);
    // A frame to count the table, and the frames the changes are gathered for
    expect(frames).toBeLessThanOrEqual(1 + VERSION_WAIT_FRAMES);
    const counted = since(statsOf(tested), first);
    expect(counted.recuts).toBe(1);
    expect(counted.recutRows).toBe(last + 3);
  });

  it('is cut again while other work is left, of another table', () => {
    const tested = settledTable(40);
    tested.pages(
      'u',
      rowsOf('b', 40, 0, 'u').map((row) => ({ ...row, parent: 'u' })),
      newModel(),
    );
    settle(tested);
    const first = statsOf(tested);
    // The end of t cut again while a row of the delta of u goes into its next version
    tested.pages('t', rowsOf('a', 3, 40), newModel());
    frame(tested);
    tested.create([{ id: 'between', parent: 'u', key: 'b000020x', n: 7 }]);
    // The version of t starts as it would with nothing else left, not after the other work
    let frames = 1;
    for (; frames < 16 && since(statsOf(tested), first).recuts === 0; frames++) frame(tested);
    expect(frames).toBeLessThanOrEqual(1 + VERSION_WAIT_FRAMES);
    expect(tested.store.hasPendingWork).toBe(true);
    for (let f = 0; f < 16 && tested.store.hasPendingWork; f++) frame(tested);
    expect(tested.store.hasPendingWork).toBe(false);
    // u is counted once its version is in, and cut again where the row put in moved its cuts
    expect(since(statsOf(tested), first).recuts).toBeGreaterThanOrEqual(1);
    checkSettled(tested.store);
  });
});
