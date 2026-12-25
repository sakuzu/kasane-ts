// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The pages of a table kept cut as its live rows cut at once: a table that changed is counted,
 * its pages that are not one of the pages of its rows cut at once are marked and cut again by
 * their next versions. The end of a table moves no cut: the last page stays as it is, whatever its
 * size, and pages added at the end are cut again with the last page at once, without waiting, the
 * pages before as they were. The rows cut again at once are refused below the row limit of a page
 * and one (`readyCutRows`), and at that bound a run of no cut settles. The targets are made small
 * (`SMALL_PAGES`), so that tens of rows make many pages
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashUtf8 } from '../hashes.js';
import { mixHash, PAGE_CUT_RATE_AFTER, readyCutRows } from '../row-blocks/page-cuts.js';
import { checkPageCuts, checkSettled, livePagesOf } from '../test-support/derived-checks.js';
import {
  attach,
  harnessShapes,
  type NewRow,
  newModel,
  run,
  SMALL_PAGES,
  seeded,
  steps,
  type Tested,
  tablesOf,
} from '../test-support/pending-versions/harness.js';
import type { PageBounds, WholeReason } from './page-fill-range.js';
import { type PageFillStats, pageWork, type RecutInput } from './page-fills.js';
import type { RowGroup } from './row-group.js';
import type { RowTable } from './row-table.js';
import type { RowField } from './row-values.js';
import { FOLD_INLINE_ROWS, VERSION_WAIT_FRAMES, versionWork } from './versions.js';

const before = { ...pageWork };
beforeAll(() => {
  // Every count of the rows around the pages changed is checked against a count of every row
  Object.assign(pageWork, SMALL_PAGES, { checkNarrowed: true });
});
afterAll(() => {
  Object.assign(pageWork, before);
});

/** What the tests read of the tables that they do not show */
interface Inside {
  places: { rowTable(tableId: string): RowTable | undefined };
  pageFills: {
    readonly hasWork: boolean;
    readonly recounts: number;
    readonly bounds: WeakMap<RowGroup, PageBounds>;
    /** The counts going on: the runs counted before the one going on, and where that one begins */
    readonly counts: ReadonlyMap<
      RowTable,
      { readonly runs: readonly unknown[]; readonly start: number }
    >;
    readonly lastCount: {
      readonly start: number;
      readonly counted: number;
      readonly stopped: boolean;
      readonly whole: WholeReason | null;
    } | null;
    readonly lastRunStarts: readonly number[];
    inputOf(table: RowTable, group: RowGroup): RecutInput | null;
    /** Throws when a page is marked, or holds bounds, otherwise than a count of every row */
    checkNarrowed(table: RowTable, runs: readonly never[]): void;
  };
  swaps: {
    versions: {
      due: ReadonlyMap<number, number>;
      recutDue: ReadonlyMap<number, number>;
      pending: ReadonlyMap<number, unknown>;
      pendingBytesLimit: number;
      readonly lastStarted: number;
    };
  };
}
const insideOf = (tested: Tested): Inside => tested.store as unknown as Inside;
/** The marking of the pages a count read (`PageFills.markCounted`), as a test looks at it */
type MarkCounted = (
  table: RowTable,
  count: { readonly ends: ArrayLike<number> },
  marked: number,
  cuts: unknown,
  atEnd: boolean,
) => void;
/** The groups due for their next version, for any reason */
const dueOf = (tested: Tested): number => {
  const versions = insideOf(tested).swaps.versions;
  return versions.due.size + versions.recutDue.size;
};
const tableOf = (tested: Tested, tableId = 't'): RowTable =>
  insideOf(tested).places.rowTable(tableId) as RowTable;

/**
 * Rows of the table `t` whose keys follow a prefix, of the numbers from a first. Their ids differ
 * at their head, so that the hashes of the ids spread as those of ids made at random
 */
const rowsOf = (prefix: string, count: number, from = 0): NewRow[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${(Math.imul(from + i + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-${prefix}${from + i}`,
    parent: 't',
    key: `${prefix}${String(from + i).padStart(6, '0')}`,
    n: from + i,
  }));

const idsOf = (rows: readonly NewRow[]): string[] => rows.map((row) => row.id);

/** The live rows of each page of a table (not deleted, read in the page) */
function liveOf(tested: Tested, tableId = 't'): number[] {
  const table = tableOf(tested, tableId);
  const out: number[] = [];
  for (let g = 0; g < table.groupCount; g++) {
    const group = table.groupAt(g);
    let live = 0;
    for (let r = 0; r < group.data.length; r++) {
      const handle = group.data.rows[r];
      const id = tested.tables.getRowId(handle) as string;
      const read = tested.writer.getRowRefWithDeleted(id);
      if ((group.data.flags[r] & 1) === 0 && read?.row === handle) live++;
    }
    out.push(live);
  }
  return out;
}

const swapped = (tested: Tested): number => tested.store.versionStats().swapped;
const statsOf = (tested: Tested): PageFillStats => tested.store.pageFillStats();

/** Makes every next version, and checks nothing is left and the pages are the rows cut at once */
function settle(tested: Tested): void {
  tested.store.flushVersions();
  expect(tested.store.hasPendingWork).toBe(false);
  checkSettled(tested.store);
}

const remove = (tested: Tested, ids: readonly string[], token?: string): void => {
  tested.writer.writeRows(
    { rows: tested.refsOf(ids), fields: new Map(), deleted: new Uint8Array(ids.length).fill(1) },
    token ? { restoreToken: tested.tokenOf(token) } : {},
  );
};

const restore = (tested: Tested, ids: readonly string[]): void => {
  tested.writer.writeRows({
    rows: tested.refsOf(ids),
    fields: new Map(),
    deleted: new Uint8Array(ids.length),
  });
};

/** A line of points from a number */
const lineOf = (points: number, at: number) => ({
  name: 'LineString',
  depth: 1 as const,
  points: Array.from({ length: points }, (_, i) => [at + i, at]),
});

/** The place in a page of the table `t` of its first live row (-1: none) */
function firstLiveRowOf(tested: Tested, g: number): number {
  const group = tableOf(tested).groupAt(g);
  for (let r = 0; r < group.data.length; r++) {
    const handle = group.data.rows[r];
    const read = tested.writer.getRowRefWithDeleted(tested.tables.getRowId(handle) as string);
    if ((group.data.flags[r] & 1) === 0 && read?.row === handle) return r;
  }
  return -1;
}

/** The rows of a page, in its order */
function idsInPage(tested: Tested, g: number): string[] {
  const group = tableOf(tested).groupAt(g);
  const out: string[] = [];
  for (let r = 0; r < group.data.length; r++) {
    out.push(tested.tables.getRowId(group.data.rows[r]) as string);
  }
  return out;
}

/** Frames until a condition holds (at most 16) */
function framesUntil(tested: Tested, done: () => boolean): void {
  for (let f = 0; f < 16 && !done(); f++) frame(tested);
  expect(done()).toBe(true);
}

/** The Worker answers until nothing is left, the tables flushed after each answer */
async function answered(tested: Tested): Promise<void> {
  for (let k = 0; k < 64 && (tested.store.hasPendingWork || tested.queue.length > 0); k++) {
    for (const done of tested.queue.splice(0)) done();
    await new Promise((resolve) => setTimeout(resolve, 0));
    tested.store.swap();
    tested.store.flushVersions();
  }
}

/** Runs work with the versions made by the Worker, however few their rows */
async function byWorker(work: () => Promise<void>): Promise<void> {
  versionWork.inlineRows = 0;
  try {
    await work();
  } finally {
    versionWork.inlineRows = FOLD_INLINE_ROWS;
  }
}

/** A table of the rows given, added as one page (cut as the rows are) and settled */
function tableOfRows(rows: readonly NewRow[], withWorker = false): Tested {
  const tested = tablesOf(withWorker);
  tested.pages('t', rows, newModel());
  return tested;
}

describe('the pages of a table', () => {
  it('take no next version once they are the rows cut at once', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    expect(tableOf(tested).groupCount).toBeGreaterThan(5);
    settle(tested);
    expect(swapped(tested)).toBe(0);
    expect(insideOf(tested).pageFills.recounts).toBe(1);
  });

  it('are cut again once deletes leave a page below half of a target, but the last, which stays as it is', () => {
    for (const at of ['first', 'middle', 'last'] as const) {
      const tested = tableOfRows(rowsOf('a', 200));
      settle(tested);
      const count = tableOf(tested).groupCount;
      const g = at === 'first' ? 0 : at === 'middle' ? 2 : count - 1;
      const ids = idsInPage(tested, g);
      // All but a few rows of the page, from its head or from its end
      const gone = at === 'first' ? ids.slice(0, ids.length - 3) : ids.slice(3);
      remove(tested, gone);
      tested.store.flushVersions();
      expect(() => checkPageCuts(tested.store)).not.toThrow();
      if (at === 'last') {
        // The last page of 3 rows, below half of a target, is a page of the rows cut at once
        expect(swapped(tested)).toBe(0);
        expect(liveOf(tested)).toHaveLength(count);
        expect(liveOf(tested)[count - 1]).toBe(3);
      } else {
        expect(swapped(tested)).toBeGreaterThan(0);
      }
      settle(tested);
      expect(liveOf(tested).reduce((a, b) => a + b, 0)).toBe(200 - gone.length);
    }
  });

  it('are not the rows cut at once before they are cut again', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    remove(tested, idsInPage(tested, 2).slice(3));
    expect(() => checkPageCuts(tested.store)).toThrow(/CUTS/);
  });
});

/** The pages of a table marked, as a string of `u` (marked) and `s` (not) */
function marksOf(tested: Tested): string {
  const table = tableOf(tested);
  let out = '';
  for (let g = 0; g < table.groupCount; g++) out += table.groupAt(g).unsettled ? 'u' : 's';
  return out;
}

/**
 * The live rows of the pages of the table `t` that are not one of the pages of its live rows cut
 * at once (the pages a count of the table marks)
 */
function markedRowsOf(tested: Tested): number {
  const { rows, ends, cuts } = livePagesOf(tested.store, tableOf(tested));
  const at = new Set(cuts);
  let out = 0;
  let start = 0;
  for (let g = 0; g < ends.length; g++) {
    const end = ends[g];
    const next = cuts.find((cut) => cut > start);
    const settled =
      ends.length === 1
        ? end === 0 || (cuts.length === 1 && cuts[0] === end)
        : end > start && (start === 0 || at.has(start)) && next === end;
    if (!settled) out += rows[g];
    start = end;
  }
  return out;
}

/** A frame of the host: the work of the tables within a budget, and the versions swapped in */
function frame(tested: Tested, budget = 1_000): void {
  tested.store.rebuild(steps(budget));
  tested.store.swap();
}

describe('the pages of a table that loses live rows', () => {
  it('lose a page whose rows a token keeps, and are cut as before once the rows are back', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const pages = liveOf(tested);
    const ids = idsInPage(tested, 3);
    remove(tested, ids, 'k');
    settle(tested);
    expect(liveOf(tested).length).toBeLessThan(pages.length);
    expect(liveOf(tested)).not.toContain(0);
    // Not marked again: frames make no version
    const made = swapped(tested);
    for (let f = 0; f < 6; f++) frame(tested);
    expect(swapped(tested)).toBe(made);
    expect(tested.store.hasPendingWork).toBe(false);
    // Undone across the versions that cut the rows again
    restore(tested, ids);
    settle(tested);
    expect(liveOf(tested)).toEqual(pages);
  });

  it('are cut as before once rows deleted are back before a version', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const pages = liveOf(tested);
    const ids = idsInPage(tested, 2).slice(2);
    const made = swapped(tested);
    remove(tested, ids, 'k');
    restore(tested, ids);
    settle(tested);
    expect(swapped(tested)).toBe(made);
    expect(liveOf(tested)).toEqual(pages);
  });

  it('lose the last page once its rows are all deleted', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const count = tableOf(tested).groupCount;
    remove(tested, idsInPage(tested, count - 1), 'k');
    settle(tested);
    expect(tableOf(tested).groupCount).toBe(count - 1);
  });

  it('are one page once every row is deleted, not marked again', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    remove(tested, idsOf(rowsOf('a', 200)), 'k');
    settle(tested);
    expect(liveOf(tested)).toEqual([0]);
    const made = swapped(tested);
    for (let f = 0; f < 6; f++) frame(tested);
    expect(swapped(tested)).toBe(made);
    expect(tested.store.hasPendingWork).toBe(false);
  });

  it.each([300, 2_000])(
    'settle the edits that delete and bring rows back, each in a bounded number of versions (%i rows)',
    (count) => {
      // The same edits made of two tables: one settled by flushVersions, one by frames
      const flushed = tableOfRows(rowsOf('a', count));
      const framed = tableOfRows(rowsOf('a', count));
      settle(flushed);
      settle(framed);
      let marked = 0;
      let fitting = 0;
      for (let edit = 0; edit < 20; edit++) {
        // A few rows, as of an edit of a feature
        const made: number[] = [];
        let rows = 0;
        for (const tested of [flushed, framed]) {
          const at = ((edit - (edit % 2)) * 37) % (count - 20);
          const ids = idsOf(rowsOf('a', 4, at));
          if (edit % 2 === 0) remove(tested, ids, `k${edit}`);
          else restore(tested, ids);
          // The live rows of the pages the edit leaves not cut as the rows: the page it is in, and
          // those whose cuts it moved
          rows = markedRowsOf(tested);
          made.push(swapped(tested));
        }
        if (rows > 0) marked++;
        settle(flushed);
        for (let f = 0; f < 200 && framed.store.hasPendingWork; f++) frame(framed);
        expect(framed.store.hasPendingWork).toBe(false);
        checkSettled(framed.store);
        const versions = [swapped(flushed) - made[0], swapped(framed) - made[1]];
        for (const tested of [flushed, framed]) expect(markedRowsOf(tested)).toBe(0);
        // The versions of an edit: one, and as many as the rows cut again at once the live rows
        // of the run of pages it marked hold; one when they hold no more
        if (rows <= SMALL_PAGES.recutRunRows) fitting++;
        for (const count of versions) {
          expect(count).toBeLessThanOrEqual(1 + Math.ceil(rows / SMALL_PAGES.recutRunRows));
          if (rows <= SMALL_PAGES.recutRunRows) expect(count).toBeLessThanOrEqual(1);
        }
        // The frames make no more versions than the passes that count the table between versions
        expect(versions[1]).toBeLessThanOrEqual(versions[0]);
      }
      // The edits moved cuts, of runs within the rows cut again at once and past them
      expect(marked).toBeGreaterThan(10);
      expect(fitting).toBeGreaterThan(5);
      expect(fitting).toBeLessThan(20);
    },
  );
});

describe('the pages of a table whose rows count more coordinates', () => {
  it('are cut where rows written in place a longer line make a page too heavy', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const count = tableOf(tested).groupCount;
    const ids = idsInPage(tested, 2).slice(0, 4);
    tested.writer.writeRows({
      rows: tested.refsOf(ids),
      fields: new Map([['geometry', ids.map((_, i) => lineOf(60, i))]]),
    });
    expect(() => checkPageCuts(tested.store)).toThrow(/CUTS/);
    settle(tested);
    expect(tableOf(tested).groupCount).toBeGreaterThan(count);
  });

  it('take a row heavier than a page alone at the end of the table', () => {
    const tested = tableOfRows(rowsOf('a', 40));
    settle(tested);
    tested.create([{ id: 'z', parent: 't', key: 'z', n: 0 }]);
    tested.writer.writeRows({
      rows: tested.refsOf(['z']),
      fields: new Map([['geometry', [lineOf(400, 0)]]]),
    });
    settle(tested);
    const live = liveOf(tested);
    expect(live[live.length - 1]).toBe(1);
  });
});

describe('the end of a table', () => {
  it('cuts a short page added at the end again with the last page, the pages before them as they were', () => {
    const tested = tableOfRows(rowsOf('a', 30));
    settle(tested);
    const pages = liveOf(tested);
    const last = pages[pages.length - 1];
    const before = statsOf(tested);
    tested.pages('t', rowsOf('a', 3, 30), newModel());
    settle(tested);
    const after = liveOf(tested);
    expect(after.slice(0, pages.length - 1)).toEqual(pages.slice(0, -1));
    expect(after.slice(pages.length - 1).reduce((a, b) => a + b, 0)).toBe(last + 3);
    // One version, of the last page and the page added
    expect(statsOf(tested).recuts - before.recuts).toBe(1);
    expect(statsOf(tested).recutRows - before.recutRows).toBe(last + 3);
  });

  it('cuts a short page added at the end with the last page as the rows, past a limit together, the pages before them as they were', () => {
    // 38 rows of no candidate are pages of 20 and 18 rows: 3 more after them take the last past 20
    const tested = tablesOf(false);
    quietPages(tested, [38]);
    settle(tested);
    const pages = liveOf(tested);
    expect(pages).toEqual([20, 18]);
    tested.pages('t', quietRowsOf('q', 3, 38), newModel());
    settle(tested);
    // The page of 20 as it was; the 18 rows and the 3 cut by the row limit, the last row the last
    // page, as it is
    expect(liveOf(tested)).toEqual([20, 20, 1]);
  });

  it('keeps a heavy line and light lines after it as the rows cut at once, the pages before them as they were, not marked again', () => {
    const tested = tablesOf(false);
    const line = (points: number) => ({
      name: 'LineString',
      depth: 1,
      points: Array.from({ length: points }, (_, i) => [i, 1]),
    });
    const write = (from: number, shapes: readonly unknown[]): void => {
      const ids = idsOf(rowsOf('h', shapes.length, from));
      tested.writer.writeRows({
        rows: tested.writer.allocateRowRefs(byteColumnFromStrings(ids)),
        fields: new Map<RowField, unknown[]>([
          ['geometry', [...shapes]],
          ['parent', ids.map(() => 't')],
          ['key', ids.map((_, i) => `h${String(from + i).padStart(6, '0')}`)],
        ]),
      });
    };
    // Points, light lines and a line of more than half of the target coordinates
    const points = Array.from({ length: 30 }, (_, i) => ({
      name: 'Point',
      depth: 0,
      points: [i, 0],
    }));
    write(0, [...points, ...Array(4).fill(line(3)), line(150)]);
    settle(tested);
    const before = livePagesOf(tested.store, tableOf(tested));
    // Light lines at the end: the pages before the last are left as they are
    write(35, Array(3).fill(line(3)));
    settle(tested);
    const { rows, coordinates } = livePagesOf(tested.store, tableOf(tested));
    const kept = before.rows.length - 1;
    expect(rows.slice(0, kept)).toEqual(before.rows.slice(0, kept));
    expect(coordinates.slice(0, kept)).toEqual(before.coordinates.slice(0, kept));
    expect(rows.slice(kept).reduce((a, b) => a + b, 0)).toBe(before.rows[kept] + 3);
    // A page past the limit of the coordinates is one below half of a target that took the heavy
    // line (its coordinates before the line below 80)
    for (let g = 0; g < rows.length; g++) {
      if (coordinates[g] > SMALL_PAGES.targetVertices) {
        expect(coordinates[g] - 150).toBeLessThan(SMALL_PAGES.targetVertices / 2);
      }
    }
    // Not marked again
    const made = swapped(tested);
    for (let f = 0; f < 6; f++) frame(tested);
    expect(swapped(tested)).toBe(made);
    expect(tested.store.hasPendingWork).toBe(false);
    expect(markedRowsOf(tested)).toBe(0);
  });

  it('cuts a short page added at the end again without waiting, and asks for no frame once settled', () => {
    const tested = tableOfRows(rowsOf('a', 40));
    settle(tested);
    let asked = 0;
    tested.store.onPendingWork(() => asked++);
    tested.pages('t', rowsOf('a', 3, 40), newModel());
    let frames = 0;
    for (; frames < 16 && tested.store.hasPendingWork; frames++) frame(tested);
    // The first frame counts the table and makes its pages due, and the version starts once the
    // changes are gathered (`VERSION_WAIT_FRAMES`): no frame is waited for the end of the table
    expect(frames).toBeLessThanOrEqual(1 + VERSION_WAIT_FRAMES);
    expect(swapped(tested)).toBe(1);
    checkSettled(tested.store);
    asked = 0;
    for (let f = 0; f < 4; f++) frame(tested);
    expect(asked).toBe(0);
    expect(swapped(tested)).toBe(1);
  });

  it('cuts pages that keep coming at the end again as they come, without waiting, the pages before them as they were', () => {
    const tested = tableOfRows(rowsOf('a', 40));
    settle(tested);
    const pages = liveOf(tested);
    // A short page after the one before settled, not cut as the rows: each settles within the
    // frames of one version, none waited for the end of the table
    for (let p = 0; p < 6; p++) {
      tested.pages('t', rowsOf('a', 3, 40 + p * 3), newModel());
      for (let f = 0; f < 1 + VERSION_WAIT_FRAMES; f++) frame(tested);
      expect(tested.store.hasPendingWork).toBe(false);
      expect(swapped(tested)).toBe(p + 1);
      checkSettled(tested.store);
      expect(liveOf(tested).slice(0, pages.length - 1)).toEqual(pages.slice(0, -1));
    }
  });

  it('is cut again without waiting, whatever the rows of its pages marked', () => {
    for (const [pages, size] of [
      [9, 7],
      [1, 3],
    ]) {
      const tested = tableOfRows(rowsOf('a', 40));
      settle(tested);
      for (let p = 0; p < pages; p++)
        tested.pages('t', rowsOf('a', size, 40 + p * size), newModel());
      frame(tested);
      expect(dueOf(tested) + swapped(tested)).toBeGreaterThan(0);
      settle(tested);
    }
  });

  it('is cut again by flushVersions', () => {
    const tested = tableOfRows(rowsOf('a', 40));
    settle(tested);
    tested.pages('t', rowsOf('a', 3, 40), newModel());
    settle(tested);
    expect(swapped(tested)).toBe(1);
  });

  it('is cut again by flushVersions once a frame counted it', () => {
    const tested = tableOfRows(rowsOf('a', 40));
    settle(tested);
    tested.pages('t', rowsOf('a', 3, 40), newModel());
    frame(tested, 1);
    settle(tested);
    expect(swapped(tested)).toBe(1);
  });
});

describe('the next versions that cut pages again', () => {
  it('take the pages marked that follow, until the rows cut again at once, the end unknown', () => {
    const tested = tablesOf(false);
    for (let p = 0; p < 20; p++) tested.pages('t', rowsOf('b', 7, p * 7), newModel());
    frame(tested);
    expect(marksOf(tested)).toBe('u'.repeat(20));
    const table = tableOf(tested);
    const input = insideOf(tested).pageFills.inputOf(table, table.groupAt(0)) as RecutInput;
    expect(input.groups.length).toBe(7);
    expect(input.end).toBe('unknown');
    // From the head of the run marked, whatever page of it is due
    expect(insideOf(tested).pageFills.inputOf(table, table.groupAt(3))).toEqual(input);
    // The rows after the last cut the 49 rows decide are a page of their own
    framesUntil(tested, () => swapped(tested) === 1);
    const pages = liveOf(tested);
    let rows = 0;
    let k = 0;
    while (rows < 49) rows += pages[k++];
    expect(rows).toBe(49);
    expect(pages[k - 1]).toBeLessThan(SMALL_PAGES.targetRows / 2);
    // Cut again with the rows that follow it
    settle(tested);
    expect(Math.min(...liveOf(tested))).toBeGreaterThanOrEqual(SMALL_PAGES.targetRows / 2);
  });

  it('leave the rows deleted after the last live row of what they take with that row', () => {
    const tested = tablesOf(false);
    const rows: NewRow[] = [];
    for (let p = 0; p < 20; p++) {
      const page = rowsOf('b', 7, p * 7);
      tested.pages('t', page, newModel());
      rows.push(...page);
    }
    // The last 3 rows of each page deleted, kept by a token
    const gone = rows.filter((_, i) => i % 7 >= 4).map((row) => row.id);
    remove(tested, gone, 'k');
    settle(tested);
    expect(liveOf(tested).reduce((a, b) => a + b, 0)).toBe(80);
    restore(tested, gone);
    settle(tested);
    expect(liveOf(tested).reduce((a, b) => a + b, 0)).toBe(140);
    expect(tested.idsIn('t')).toEqual(idsOf(rows));
  });

  it('take a page marked alone when the page after it is not marked', () => {
    const tested = tableOfRows(rowsOf('a', 400));
    settle(tested);
    const table = tableOf(tested);
    for (let g = 0; g < table.groupCount - 1; g++) {
      const ids = idsInPage(tested, g);
      remove(tested, ids.slice(0, ids.length - 4), `k${g}`);
      frame(tested);
      const marks = marksOf(tested);
      const at = marks.search(/us/);
      if (at < 0) {
        settle(tested);
        continue;
      }
      const input = insideOf(tested).pageFills.inputOf(table, table.groupAt(at)) as RecutInput;
      expect(input.groups[input.groups.length - 1]).toBe(table.groupAt(at));
      // A page not marked follows: the rows end at a cut, which they are cut as the end of
      expect(input.end).toBe('tableEnd');
      settle(tested);
      return;
    }
    throw new Error('no page marked before a page not marked');
  });

  it('wait for a next version of the table pending, and cut the pages again once it is in', () =>
    byWorker(async () => {
      const tested = tableOfRows(rowsOf('a', 200), true);
      settle(tested);
      // A row in the delta of the table, taken by a version the Worker holds
      tested.create([{ id: 'x', parent: 't', key: 'a000010x', n: 1 }]);
      framesUntil(tested, () => tested.queue.length > 0);
      const recounts = insideOf(tested).pageFills.recounts;
      remove(tested, idsInPage(tested, 4).slice(3), 'k');
      // flushVersions stops with the version pending, without an error, and counts no table
      tested.store.flushVersions();
      expect(tested.queue.length).toBe(1);
      expect(insideOf(tested).pageFills.recounts).toBe(recounts);
      expect(tested.store.hasPendingWork).toBe(true);
      await answered(tested);
      expect(insideOf(tested).pageFills.recounts).toBeGreaterThan(recounts);
      expect(tested.store.hasPendingWork).toBe(false);
      checkSettled(tested.store);
    }));

  it('wait while a page they take is locked by another, and cut it again once it is in', () =>
    byWorker(async () => {
      const tested = tableOfRows(rowsOf('a', 200), true);
      settle(tested);
      remove(tested, idsInPage(tested, 4).slice(3), 'k');
      framesUntil(tested, () => tested.queue.length > 0);
      // The table changed again is not counted while the version is pending
      const recounts = insideOf(tested).pageFills.recounts;
      remove(tested, idsInPage(tested, 9).slice(3), 'k');
      tested.store.flushVersions();
      expect(insideOf(tested).pageFills.recounts).toBe(recounts);
      const table = tableOf(tested);
      const fills = insideOf(tested).pageFills;
      let locked = 0;
      for (let g = 0; g < table.groupCount; g++) {
        if (!table.groupAt(g).unsettled) continue;
        expect(fills.inputOf(table, table.groupAt(g))).toBe(null);
        locked++;
      }
      expect(locked).toBeGreaterThan(1);
      await answered(tested);
      expect(tested.store.hasPendingWork).toBe(false);
      checkSettled(tested.store);
    }));
});

/**
 * Rows of the table `t` none of which is a candidate for a cut at any rate (of the weight of a row
 * of 3 coordinates at most), whose keys follow a prefix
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

/** Adds pages of rows of no candidate to the table `t`, a page of each size, in their order */
function quietPages(tested: Tested, sizes: readonly number[]): void {
  let from = 0;
  for (const size of sizes) {
    tested.pages('t', quietRowsOf('q', size, from), newModel());
    from += size;
  }
}

describe('the rows cut again at once', () => {
  const least = readyCutRows(SMALL_PAGES.targetRows);

  it('are refused below the row limit of a page and one', () => {
    expect(least).toBe(21);
    const tested = tablesOf(false);
    quietPages(tested, [7, 7, 7]);
    frame(tested);
    const table = tableOf(tested);
    expect(marksOf(tested)).toBe('uuu');
    const inputOf = () => insideOf(tested).pageFills.inputOf(table, table.groupAt(0));
    pageWork.recutRunRows = least - 1;
    try {
      expect(inputOf).toThrow(RangeError);
      expect(() => tested.store.flushVersions()).toThrow(RangeError);
    } finally {
      pageWork.recutRunRows = SMALL_PAGES.recutRunRows;
    }
    pageWork.recutRunRows = least;
    try {
      expect(inputOf).not.toThrow();
    } finally {
      pageWork.recutRunRows = SMALL_PAGES.recutRunRows;
    }
  });

  it('are not checked with targets without bound', () => {
    const tested = tablesOf(false);
    quietPages(tested, [7, 7, 7]);
    const values = { ...pageWork };
    // The rows cut again at once (48) are far below the bound of these targets, which is no safe
    // integer: the run of 21 rows reaches the end of the table, and is one page
    Object.assign(pageWork, {
      targetRows: Number.MAX_SAFE_INTEGER,
      targetVertices: Number.MAX_SAFE_INTEGER,
    });
    try {
      expect(Number.isSafeInteger(readyCutRows(Number.MAX_SAFE_INTEGER))).toBe(false);
      expect(pageWork.recutRunRows).toBe(48);
      settle(tested);
      expect(liveOf(tested)).toEqual([21]);
    } finally {
      Object.assign(pageWork, values);
    }
  });

  // The scene below stalls below the bound, and settles at it: rows of no cut, 20 of them the row
  // limit, are one page again when fewer than 21 are cut again at once with the rows after them not
  // known. The test of the `RangeError` above is what holds the bound to its formula
  it('settle at the bound a run of rows of no cut that holds no more than the row limit', () => {
    pageWork.recutRunRows = least;
    try {
      // The table cut at 20 and 40, its last page 2 rows: the pages are not those
      const tested = tablesOf(false);
      quietPages(tested, [14, 7, 7, 7, 7]);
      frame(tested);
      expect(marksOf(tested)).toBe('uuuuu');
      // The first version takes 21 rows, the rows after them not known: the cut by the row limit at
      // 20 is decided by the row after it, among them
      const table = tableOf(tested);
      const input = insideOf(tested).pageFills.inputOf(table, table.groupAt(0)) as RecutInput;
      expect(input.groups.length).toBe(2);
      expect(input.end).toBe('unknown');
      settle(tested);
      expect(liveOf(tested)).toEqual([20, 20, 2]);
    } finally {
      pageWork.recutRunRows = SMALL_PAGES.recutRunRows;
    }
  });

  it('settle at the bound a cut after which the table ends before half of a target, the last page cut again alone', () => {
    pageWork.recutRunRows = least;
    try {
      // The table cut at 20 by the row limit, the 6 rows after it its last page: the page of 20
      // rows is one, and stays as it is
      const tested = tablesOf(false);
      quietPages(tested, [20, 5, 1]);
      frame(tested);
      expect(marksOf(tested)).toBe('suu');
      const first = tableOf(tested).groupAt(0);
      settle(tested);
      expect(liveOf(tested)).toEqual([20, 6]);
      expect(tableOf(tested).groupAt(0)).toBe(first);
    } finally {
      pageWork.recutRunRows = SMALL_PAGES.recutRunRows;
    }
  });
});

describe('the count of the live rows of a table', () => {
  it('cuts pages again while the table is written in place every frame', () => {
    const tested = tableOfRows(rowsOf('a', 300));
    settle(tested);
    // A page left below half of a target: marked by the count that follows
    remove(tested, idsInPage(tested, 2).slice(3), 'k');
    const [dragged] = idsOf(rowsOf('a', 1, 250));
    const made = swapped(tested);
    let first = -1;
    for (let f = 0; f < 30; f++) {
      // A row dragged: written another point every frame
      tested.writer.writeRows({
        rows: tested.refsOf([dragged]),
        fields: new Map([['geometry', [{ name: 'Point', depth: 0, points: [f, 0] }]]]),
      });
      frame(tested);
      if (first < 0 && swapped(tested) > made) first = f;
    }
    // Cut again while the writes go on, as soon as when nothing is written: the first frame
    // counts the table, and the next starts the version (what made the pages due is gathered
    // already, as the table is counted once no work of it is left)
    expect(first).toBe(1);
    settle(tested);
  });

  it('withdraws what it made due of the pages it finds cut as the rows, before their versions start', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    tested.pages(
      'u',
      rowsOf('b', 200).map((row) => ({ ...row, parent: 'u' })),
      newModel(),
    );
    settle(tested);
    // A version of the table u held by a side that draws, and no room for another: the versions
    // due of the table t wait unstarted
    const held = attach(tested, false);
    const uPage = insideOf(tested).places.rowTable('u') as RowTable;
    const uIds: string[] = [];
    for (let r = 3; r < uPage.groupAt(1).data.length; r++) {
      uIds.push(tested.tables.getRowId(uPage.groupAt(1).data.rows[r]) as string);
    }
    remove(tested, uIds, 'u');
    framesUntil(tested, () => insideOf(tested).swaps.versions.pending.size > 0);
    const versions = insideOf(tested).swaps.versions;
    versions.pendingBytesLimit = 1;
    // A delete in t: the count of the first frame marks its pages, which the next frame does not
    // start, as there is no room
    const ids = idsInPage(tested, 4).slice(3);
    remove(tested, ids, 'k');
    frame(tested);
    frame(tested);
    expect(versions.recutDue.size).toBeGreaterThan(0);
    const started = versions.lastStarted;
    // Put back in place, the pages of t are the rows cut at once again: the count withdraws what
    // it made due, and no version of t starts once there is room
    restore(tested, ids);
    frame(tested);
    expect(versions.recutDue.size).toBe(0);
    versions.pendingBytesLimit = Number.POSITIVE_INFINITY;
    held.up = true;
    framesUntil(tested, () => !tested.store.hasPendingWork);
    expect(versions.lastStarted).toBe(started);
    settle(tested);
  });

  it('leaves no work once every row is taken out', () => {
    const tested = tableOfRows(rowsOf('a', 300));
    settle(tested);
    remove(tested, idsInPage(tested, 2).slice(3), 'k');
    frame(tested);
    expect(dueOf(tested)).toBeGreaterThan(0);
    tested.writer.clear();
    expect(dueOf(tested)).toBe(0);
    expect(tested.store.hasPendingWork).toBe(false);
  });

  it('counts a page a step, of the pages around the page changed, and begins again once the table changes meanwhile', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const table = tableOf(tested);
    const fills = insideOf(tested).pageFills;
    const [first, second] = idsOf(rowsOf('a', 2, 5));
    const rows = statsOf(tested).recountRows;
    remove(tested, [first]);
    frame(tested, 1);
    // The first page counted, from the head of the table
    const begun = table.groupAt(0).data.length;
    // Changed again after a page is counted: the count begins again
    remove(tested, [second]);
    const recounts = fills.recounts;
    let frames = 0;
    while (fills.recounts === recounts && frames < table.groupCount) {
      frame(tested, 1);
      frames++;
    }
    expect(fills.recounts).toBe(recounts + 1);
    const last = fills.lastCount;
    // From the head of the table, a page a frame, stopped at the head of a page after the first
    expect(last?.start).toBe(0);
    expect(last?.stopped).toBe(true);
    expect(frames).toBe(last?.counted);
    expect(last?.counted).toBeLessThan(table.groupCount);
    // The rows of the pages counted, read once each, and those of the page the count begun again
    // read before; of the page stopped at, its rows to its first live row alone
    const counted = last?.counted ?? 0;
    let read = begun + firstLiveRowOf(tested, counted - 1) + 1;
    for (let g = 0; g < counted - 1; g++) read += table.groupAt(g).data.length;
    expect(statsOf(tested).recountRows - rows).toBe(read);
  });

  it('is not made for states written, nor for boxes read again', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const [one, other] = idsOf(rowsOf('a', 2, 3));
    tested.writer.setRowStates(tested.refsOf([one, other]), 3, 1);
    expect(insideOf(tested).pageFills.hasWork).toBe(false);
    tested.writer.refreshBBoxes();
    expect(insideOf(tested).pageFills.hasWork).toBe(false);
    // A flag and a value written in place
    tested.writer.writeRows({
      rows: tested.refsOf([one, other]),
      fields: new Map<RowField, unknown[]>([
        ['pinned', [true, true]],
        ['properties:n', [7, 7]],
      ]),
    });
    expect(insideOf(tested).pageFills.hasWork).toBe(false);
  });
});

/** The number a row of the harness is made of, at the end of its id */
const numberOf = (id: string): number => Number(/\d+$/.exec(id)?.[0]);

/**
 * Writes in place a line of 4 points on a row of a page that holds a line of 3, not its first row:
 * the row is counted as other coordinates, of the same weight for the cuts (that of a row)
 */
function writeCountAt(tested: Tested, g: number): void {
  const id = idsInPage(tested, g)
    .slice(1)
    .find((one) => numberOf(one) % 2 === 1) as string;
  tested.writer.writeRows({
    rows: tested.refsOf([id]),
    fields: new Map([['geometry', [lineOf(4, numberOf(id))]]]),
  });
}

/** Writes in place a line of points on each row given, from the number of the row */
function writeLines(tested: Tested, ids: readonly string[], points: number): void {
  tested.writer.writeRows({
    rows: tested.refsOf(ids),
    fields: new Map([['geometry', ids.map((id) => lineOf(points, numberOf(id)))]]),
  });
}

/** The bounds of a page of the table `t`, as the last count of it read (null: none) */
const boundsAt = (tested: Tested, g: number): PageBounds | null =>
  insideOf(tested).pageFills.bounds.get(tableOf(tested).groupAt(g)) ?? null;

/** The head of a page of the table `t`, as the last count of it read (null: none) */
const headOf = (tested: Tested, g: number): PageBounds['head'] | null =>
  boundsAt(tested, g)?.head ?? null;

/**
 * How the head of a page of the table `t` was cut, as the last count of the table read it: after a
 * candidate (`candidate`: the end of the page before is a cut after a candidate), by a limit
 * (`limit`: the page before ends past half of a target, not after a candidate), else its head
 * (`table`, `none`; null without bounds)
 */
function cutOf(tested: Tested, g: number): 'candidate' | 'limit' | PageBounds['head'] | null {
  const head = headOf(tested, g);
  if (head !== 'cut') return head;
  return boundsAt(tested, g - 1)?.candidate ? 'candidate' : 'limit';
}

/** What the work of a frame is made of, inside the tables */
interface FrameWork {
  checked(work: () => void): void;
  newRows: { advance(budget: ReturnType<typeof steps>, wait: boolean): void };
  swaps: { advance(budget: ReturnType<typeof steps>): void };
  pageFills: { advance(budget: ReturnType<typeof steps>): void };
}

/**
 * A frame of the host whose work is one operation: a version swaps in, and a count goes on, before
 * the record of the version is told to the counts. `TablesStore.rebuild` makes it two operations,
 * so that no way of the tables does this; it is the order the guards of the counts are for (a page
 * no count read counted as changed, every row counted once a page counted moved)
 */
function frameInOneOperation(tested: Tested, budget = 1_000): void {
  const inside = tested.store as unknown as FrameWork;
  const work = steps(budget);
  inside.checked(() => {
    inside.newRows.advance(work, true);
    inside.swaps.advance(work);
    inside.pageFills.advance(work);
  });
  tested.store.swap();
}

describe('the count of the rows around the pages changed', () => {
  it('reads the pages changed, the two before them and the one after, of a table cut by no limit', () => {
    const sizes = new Set<number>();
    for (const place of [0, 0.5, -2, -1]) {
      const tested = tableOfRows(rowsOf('a', 200));
      settle(tested);
      const table = tableOf(tested);
      const count = table.groupCount;
      for (let g = 1; g < count; g++) {
        expect(cutOf(tested, g)).toBe('candidate');
      }
      const g = place < 0 ? count + place : Math.floor(count * place);
      let around = 0;
      for (let k = Math.max(0, g - 2); k <= Math.min(count - 1, g + 1); k++) {
        around += table.groupAt(k).data.length;
      }
      const before = statsOf(tested);
      writeCountAt(tested, g);
      frame(tested);
      const after = statsOf(tested);
      expect(after.recounts).toBe(before.recounts + 1);
      expect(after.narrowedRecounts).toBe(before.narrowedRecounts + 1);
      const read = after.recountRows - before.recountRows;
      expect(read).toBeGreaterThan(0);
      expect(read).toBeLessThanOrEqual(around);
      sizes.add(read);
      settle(tested);
    }
    // Not every row of the table, each time
    expect(Math.max(...sizes)).toBeLessThan(200);
  });

  it('begins at the cut before the head of a page changed that a limit made, once the first row of the page is of other coordinates', () => {
    // 85 rows of no candidate, each a line of 9 points: a page holds 17 rows (153 coordinates, a
    // row more is past the limit of 160), every head a cut by the limit of the coordinates
    const tested = tablesOf(false);
    quietPages(tested, [85]);
    writeLines(tested, idsOf(quietRowsOf('q', 85)), 9);
    settle(tested);
    expect(liveOf(tested)).toEqual([17, 17, 17, 17, 17]);
    expect([1, 2, 3, 4].map((g) => cutOf(tested, g))).toEqual(['limit', 'limit', 'limit', 'limit']);
    // The first row of the page at 34 a line of 7 points: the page before takes it (160
    // coordinates), and every cut after it moves a row. The count begins at the head of that page,
    // so that it is marked too
    writeLines(tested, idsInPage(tested, 2).slice(0, 1), 7);
    frame(tested);
    expect(insideOf(tested).pageFills.lastCount).toEqual({
      start: 1,
      counted: 4,
      stopped: false,
      whole: null,
    });
    settle(tested);
    expect(liveOf(tested)).toEqual([17, 18, 17, 17, 16]);
  });

  it('begins at the last cut of the table, and stops at it', () => {
    // 83 rows: cut at 20, 40, 60 and 80 by limits, the 3 rows after 80 the last page
    const tested = tablesOf(false);
    quietPages(tested, [20, 20, 20, 23]);
    settle(tested);
    expect(liveOf(tested)).toEqual([20, 20, 20, 20, 3]);
    expect(cutOf(tested, 4)).toBe('limit');
    // Rows added at the end of the table: the end of the table moved no cut, and the count begins
    // at the head of the last page
    const fills = insideOf(tested).pageFills;
    const recounts = fills.recounts;
    tested.pages('t', quietRowsOf('q', 20, 83), newModel());
    frame(tested);
    expect(fills.recounts).toBe(recounts + 1);
    expect(fills.lastCount).toEqual({ start: 4, counted: 2, stopped: false, whole: null });
    settle(tested);
    expect(liveOf(tested)).toEqual([20, 20, 20, 20, 20, 3]);

    // 70 rows: cut at 20, 40 and 60 by limits, the head of the page at 60 the last cut
    const other = tablesOf(false);
    quietPages(other, [20, 20, 20, 10]);
    settle(other);
    expect(liveOf(other)).toEqual([20, 20, 20, 10]);
    expect(cutOf(other, 3)).toBe('limit');
    // The rows counted from the page at 40 (the end of the page before it a cut by the limit) cut at
    // 60, the head of the last page: the count stops there
    writeCountAt(other, 2);
    frame(other);
    expect(insideOf(other).pageFills.lastCount).toEqual({
      start: 2,
      counted: 2,
      stopped: true,
      whole: null,
    });
    settle(other);
  });

  it('begins at the end of the page a changed page was after, once that page is replaced', () =>
    byWorker(async () => {
      const tested = tablesOf(true);
      quietPages(tested, [20, 20, 20, 20]);
      settle(tested);
      // The page at 40 left with 8 rows: it and the last page are cut again by a version, which the
      // Worker holds
      remove(tested, idsInPage(tested, 2).slice(8), 'k');
      framesUntil(tested, () => tested.queue.length > 0);
      // A row of the page written in place: the table is counted once the version is in, the page
      // replaced by then, and the count begins at the end of the page it was after (the page at 20,
      // not counted as changed), which the first row now after it takes past the row limit
      const fills = insideOf(tested).pageFills;
      const recounts = fills.recounts;
      writeCountAt(tested, 2);
      tested.store.flushVersions();
      expect(fills.recounts).toBe(recounts);
      await answered(tested);
      expect(fills.recounts).toBe(recounts + 1);
      expect(fills.lastCount?.start).toBe(2);
      expect(fills.lastCount?.whole).toBe(null);
      settle(tested);
    }));

  it('counts the pages around the place a next version took pages from, their rows put elsewhere in the table', async () => {
    // 41 rows, and a group of 8 members between the fourth and the fifth of them: once the group
    // is given a key after the thirtieth row, its next version takes the pages of its members from
    // near the head of the table and puts them after that row. The pages around the place they
    // left are counted too, as a count of every row marks them (`checkNarrowed`)
    const id = (prefix: string, n: number): string =>
      `${(Math.imul(n + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-${prefix}${n}`;
    const key = (i: number): string => `M${String(i).padStart(4, '0')}`;
    const rows: NewRow[] = Array.from({ length: 41 }, (_, i) => ({
      id: id('p', i),
      parent: 't',
      key: key(i * 4),
      n: i,
    }));
    const members: NewRow[] = Array.from({ length: 8 }, (_, i) => ({
      id: id('q', 41 + i),
      parent: 'g',
      key: `G${String(i).padStart(4, '0')}`,
      n: 41 + i,
    }));
    harnessShapes.counted = true;
    try {
      const result = await run(
        [
          { op: 'create', rows },
          { op: 'group', id: 'g', key: key(14), table: 't' },
          { op: 'create', rows: members },
          { op: 'flush' },
          { op: 'gkey', id: 'g', key: key(120) },
        ],
        { hold: false, each: false, check: 'each' },
      );
      expect(result).toEqual({ fail: null, at: -1 });
    } finally {
      harnessShapes.counted = false;
    }
  });

  it('counts the place a next version took pages from, their rows put before it in the table', async () => {
    // 41 rows, and a group of 3 members between the thirtieth and the thirty-first of them: once
    // the group is given a key after the first row, its next version takes the pages of its
    // members from near the end of the table and puts them near its head. The count of the pages
    // put near the head goes on to the place they left, and counts the pages around it, as a count
    // of every row marks them (`checkNarrowed`)
    const id = (prefix: string, n: number): string =>
      `${(Math.imul(n + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-${prefix}${n}`;
    const key = (i: number): string => `M${String(i).padStart(4, '0')}`;
    const rows: NewRow[] = Array.from({ length: 41 }, (_, i) => ({
      id: id('u', i),
      parent: 't',
      key: key(i * 4),
      n: i,
    }));
    const members: NewRow[] = Array.from({ length: 3 }, (_, i) => ({
      id: id('q', 41 + i),
      parent: 'g',
      key: `G${String(i).padStart(4, '0')}`,
      n: 41 + i,
    }));
    harnessShapes.counted = true;
    try {
      const result = await run(
        [
          { op: 'create', rows },
          { op: 'group', id: 'g', key: key(121), table: 't' },
          { op: 'create', rows: members },
          { op: 'flush' },
          { op: 'gkey', id: 'g', key: key(3) },
        ],
        { hold: false, each: false, check: 'each' },
      );
      expect(result).toEqual({ fail: null, at: -1 });
    } finally {
      harnessShapes.counted = false;
    }
  });

  it('begins at the head of the table for a page changed and gone whose pages before it lead nowhere', () => {
    // A page changed that left the table, after a page that left it too and was not changed: the
    // place of its rows is not known, and the count begins at the head of the table, not dropped
    const tested = tablesOf(false);
    quietPages(tested, [100]);
    settle(tested);
    const table = tableOf(tested);
    const fills = insideOf(tested).pageFills as unknown as Inside['pageFills'] & {
      changed: Map<RowTable, { groups: Map<RowGroup, RowGroup | null>; whole: null }>;
    };
    const gone = (handle: number): RowGroup => ({ handle }) as unknown as RowGroup;
    const lost = gone(-2);
    fills.changed.set(table, { groups: new Map([[gone(-1), lost]]), whole: null });
    const recounts = fills.recounts;
    frame(tested);
    expect(fills.recounts).toBe(recounts + 1);
    expect(fills.lastCount?.start).toBe(0);
    expect(fills.lastCount?.whole).toBe(null);
    expect(fills.lastCount?.counted).toBeGreaterThan(0);
    settle(tested);
  });

  it('counts the pages a version took in within the frame, from its record told before the count', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const table = tableOf(tested);
    const count = table.groupCount;
    // The page at 1 left with 3 rows: marked by the count of the next frame
    remove(tested, idsInPage(tested, 1).slice(3), 'k');
    frame(tested);
    expect(dueOf(tested)).toBeGreaterThan(0);
    // A page near the end written in place: the frame after makes the version of the pages marked
    // and swaps it in, its record told at the end of its operation, then counts the table
    writeCountAt(tested, count - 2);
    const groups = new Set(Array.from({ length: count }, (_, g) => table.groupAt(g)));
    const fills = insideOf(tested).pageFills;
    const recounts = fills.recounts;
    const made = swapped(tested);
    frame(tested);
    expect(swapped(tested)).toBeGreaterThan(made);
    expect(fills.recounts).toBe(recounts + 1);
    let first = 0;
    while (groups.has(table.groupAt(first))) first++;
    expect(first).toBeLessThan(count - 3);
    expect(fills.lastCount?.start).toBeLessThanOrEqual(first);
    settle(tested);
  });

  it('counts the pages no count read as changed, taken in by a version within the operation of the count, their record not told yet', () => {
    // The scene of the test before, the work of the frame of the version one operation: the count
    // begins once the version swapped in, the pages it made not told to the counts
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const table = tableOf(tested);
    const count = table.groupCount;
    remove(tested, idsInPage(tested, 1).slice(3), 'k');
    frame(tested);
    expect(dueOf(tested)).toBeGreaterThan(0);
    writeCountAt(tested, count - 2);
    const groups = new Set(Array.from({ length: count }, (_, g) => table.groupAt(g)));
    const fills = insideOf(tested).pageFills;
    const recounts = fills.recounts;
    const made = swapped(tested);
    frameInOneOperation(tested);
    expect(swapped(tested)).toBeGreaterThan(made);
    expect(fills.recounts).toBe(recounts + 1);
    let first = 0;
    while (groups.has(table.groupAt(first))) first++;
    expect(first).toBeLessThan(count - 3);
    expect(fills.lastCount?.start).toBeLessThanOrEqual(first);
    expect(fills.lastCount?.whole).toBe(null);
    settle(tested);
  });

  it('counts the pages around parts of the delta in and out, and around rows read elsewhere, not every row', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const before = statsOf(tested);
    // Rows created among the rows, in parts of their own, two of them next to each other (their
    // parts joined), one of them deleted before it is taken
    tested.create([{ id: 'x1', parent: 't', key: 'a000020x', n: 1 }]);
    tested.create([{ id: 'x2', parent: 't', key: 'a000120x', n: 3 }]);
    frame(tested);
    tested.create([{ id: 'y1', parent: 't', key: 'a000060x', n: 1 }]);
    frame(tested);
    tested.create([
      { id: 'y2', parent: 't', key: 'a000060y', n: 5 },
      { id: 'y3', parent: 't', key: 'a000060z', n: 7 },
    ]);
    frame(tested);
    remove(tested, ['x2']);
    frame(tested);
    // A row of a page read in the delta: its key written
    const [moved] = idsOf(rowsOf('a', 1, 150));
    tested.writer.writeRows({
      rows: tested.refsOf([moved]),
      fields: new Map([['key', ['a000030x']]]),
    });
    settle(tested);
    const after = statsOf(tested);
    expect(after.wholeRecounts).toBe(before.wholeRecounts);
    expect(after.narrowedRecounts).toBeGreaterThan(before.narrowedRecounts);
    expect(after.recountRows - before.recountRows).toBeLessThan(
      200 * (after.recounts - before.recounts),
    );
  });

  it('counts no page for a shape written of as many coordinates, and counts one of others, the box read in both', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const fills = insideOf(tested).pageFills;
    const [point, line] = idsOf(rowsOf('a', 2, 40));
    const boxOf = (id: string) => tested.tables.get('t')?.getRowBBox(tested.refsOf([id])[0]);
    tested.writer.writeRows({
      rows: tested.refsOf([point, line]),
      fields: new Map([
        ['geometry', [{ name: 'Point', depth: 0, points: [500, 600] }, lineOf(3, 700)]],
      ]),
    });
    expect(fills.hasWork).toBe(false);
    expect(boxOf(point)).toEqual([500, 600, 500, 600]);
    expect(boxOf(line)).toEqual([700, 700, 702, 700]);
    tested.writer.writeRows({
      rows: tested.refsOf([line]),
      fields: new Map([['geometry', [lineOf(4, 800)]]]),
    });
    expect(fills.hasWork).toBe(true);
    expect(boxOf(line)).toEqual([800, 800, 803, 800]);
    const recounts = fills.recounts;
    frame(tested);
    expect(fills.recounts).toBe(recounts + 1);
    settle(tested);
  });

  it('counts the rows around the pages narrowed once a version of no part swaps in within the frames of a count of its table', () => {
    // The scene of the test after, in the frames of the host: the version of the rows deleted swaps
    // in within the first operation of the frame, its record told before the count goes on in the
    // second, which begins again from the pages as they are then
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const [gone] = idsInPage(tested, 1).slice(2, 3);
    const ref = tested.refsOf([gone]);
    remove(tested, [gone]);
    tested.writer.forgetIds(ref);
    writeCountAt(tested, 0);
    const fills = insideOf(tested).pageFills;
    const table = tableOf(tested);
    const before = statsOf(tested);
    frame(tested, 2);
    expect(fills.recounts).toBe(before.recounts);
    expect(fills.counts.get(table)).toBeDefined();
    expect(table.delta.parts.length).toBe(0);
    const made = swapped(tested);
    frame(tested);
    expect(swapped(tested)).toBeGreaterThan(made);
    const after = statsOf(tested);
    expect(after.recounts).toBe(before.recounts + 1);
    expect(after.narrowedRecounts).toBe(before.narrowedRecounts + 1);
    expect(after.wholeRecounts).toBe(before.wholeRecounts);
    expect(after.wholeMovedDuringCount).toBe(before.wholeMovedDuringCount);
    expect(fills.lastCount?.whole).toBe(null);
    settle(tested);
  });

  it('counts every row once the pages counted move within the operation of the count, their record not told yet', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    // A row of the page at 1 deleted and its id forgotten: the page is due for a version, which
    // waits two frames for more changes
    const [gone] = idsInPage(tested, 1).slice(2, 3);
    const ref = tested.refsOf([gone]);
    remove(tested, [gone]);
    tested.writer.forgetIds(ref);
    writeCountAt(tested, 0);
    // The count of the first frame reads two pages. The work of the next frame is one operation: it
    // makes the version and swaps it in, then ends the count, the pages it counted replaced and the
    // record of the version not told to it
    const fills = insideOf(tested).pageFills;
    const before = statsOf(tested);
    frame(tested, 2);
    expect(fills.recounts).toBe(before.recounts);
    frameInOneOperation(tested);
    const after = statsOf(tested);
    expect(after.recounts).toBe(before.recounts + 1);
    expect(after.wholeMovedDuringCount).toBe(before.wholeMovedDuringCount + 1);
    expect(fills.lastCount?.whole).toBe('movedDuringCount');
    expect(fills.lastCount?.start).toBe(0);
    settle(tested);
  });

  it('counts every row once the pages a run before the last counted move within the operation of the count, their record not told yet', () => {
    // The scene of the test before, and a row of a page near the end of the table written in place
    // another line: the count runs from the head of the table to a page after the page at 1, and
    // again before the page near the end. The next frame, one operation, swaps in the version of
    // the page at 1, which a run before the last counted, and the count begins again of every row
    const tested = tableOfRows(rowsOf('a', 400));
    settle(tested);
    const count = tableOf(tested).groupCount;
    const [gone] = idsInPage(tested, 1).slice(2, 3);
    const ref = tested.refsOf([gone]);
    remove(tested, [gone]);
    tested.writer.forgetIds(ref);
    writeCountAt(tested, 0);
    writeCountAt(tested, count - 3);
    const fills = insideOf(tested).pageFills;
    frame(tested, 4);
    // Within the first frame, a run stopped and the last going on near the end of the table
    const going = fills.counts.get(tableOf(tested));
    expect(going?.runs).toHaveLength(1);
    expect(going?.start).toBeGreaterThan(count - 8);
    frameInOneOperation(tested);
    expect(fills.lastCount?.whole).toBe('movedDuringCount');
    expect(fills.lastCount?.start).toBe(0);
    expect(fills.lastRunStarts).toEqual([0]);
    settle(tested);
  });

  it('marks the pages as a count of every row, whatever heads of pages and ends of the table the edits change', () => {
    for (let seed = 1; seed <= 1_000; seed++) {
      try {
        editHeadsAndEnds(seed);
      } catch (error) {
        throw new Error(`seed ${seed}: ${(error as Error).message}`);
      }
    }
  });

  it('marks a page of no live row before the page it stops at as that page, as a count of every row', () => {
    // The edits of a seed that leave a page whose rows are all deleted just before a page the count
    // stops at: its head is where the head of that page is, a cut
    let seen = 0;
    editHeadsAndEnds(256, (tested) => {
      const fills = insideOf(tested).pageFills as unknown as { markCounted: MarkCounted };
      const mark = fills.markCounted.bind(fills);
      fills.markCounted = (table, count, marked, cuts, atEnd) => {
        // Stopped, the page before the one stopped at with no live row (its head at the same place)
        if (!atEnd && marked > 1 && count.ends[marked - 2] === count.ends[marked - 1]) seen++;
        mark(table, count, marked, cuts, atEnd);
      };
    });
    expect(seen).toBeGreaterThan(0);
  });

  it('marks pages of no live row before the page it stops at by a limit as that page', () => {
    // Pages of 20 rows of no candidate, each cut by the row limit; a row of the page 2 written in
    // place another line, and every row of the pages 3 and 4 deleted (kept by a token): the count
    // begins at the head of the page 2 (the end of the page 1 a cut by the limit), and stops at the
    // page 5, where the 20 rows of the page 2 are cut
    const tested = tablesOf(false);
    quietPages(tested, [200]);
    settle(tested);
    expect([3, 4, 5].map((g) => cutOf(tested, g))).toEqual(['limit', 'limit', 'limit']);
    writeCountAt(tested, 2);
    remove(tested, [...idsInPage(tested, 3), ...idsInPage(tested, 4)], 'k');
    frame(tested);
    expect(insideOf(tested).pageFills.lastCount).toEqual({
      start: 2,
      counted: 4,
      stopped: true,
      whole: null,
    });
    // The heads of the pages 3 and 4 are where the head of the page 5 is: a cut by a limit
    expect([3, 4, 5].map((g) => cutOf(tested, g))).toEqual(['limit', 'limit', 'limit']);
    settle(tested);
    expect(liveOf(tested)).toEqual([20, 20, 20, 20, 20, 20, 20, 20]);
  });

  it('marks pages of no live row before the page a run stops at by a limit as that page, a run after it', () => {
    // The edits of the test before on 20 such pages, and a row of the page 15 written in place
    // another line: the count runs from the head of the page 2 to the head of the page 5, and again
    // from the head of the page 15. The first run is not the last, and its pages of no live row
    // take the head of the page 5 all the same
    const tested = tablesOf(false);
    quietPages(tested, [400]);
    settle(tested);
    writeCountAt(tested, 2);
    remove(tested, [...idsInPage(tested, 3), ...idsInPage(tested, 4)], 'k');
    writeCountAt(tested, 15);
    frame(tested, 100_000);
    expect(insideOf(tested).pageFills.lastRunStarts).toEqual([2, 15]);
    expect([3, 4, 5].map((g) => cutOf(tested, g))).toEqual(['limit', 'limit', 'limit']);
    settle(tested);
    expect(liveOf(tested)).toEqual(Array.from({ length: 18 }, () => 20));
  });

  it('stops at the head of the page after pages of no live row it began at, the end of the page before them a cut by a limit', () => {
    // Pages of 20 rows of no candidate, each cut by the row limit; every row of the pages 3 and 4
    // deleted (kept by a token): the count begins at the head of the page 3 (the first live row
    // after the page 2, of the page 5, takes it past the row limit), reads the rows of the pages 3
    // and 4, none live, and stops at the head of the page 5, the head it began at, once it reads
    // the first live row of the page 5
    const tested = tablesOf(false);
    quietPages(tested, [200]);
    settle(tested);
    const before = statsOf(tested).recountRows;
    remove(tested, [...idsInPage(tested, 3), ...idsInPage(tested, 4)], 'k');
    frame(tested);
    expect(insideOf(tested).pageFills.lastCount).toEqual({
      start: 3,
      counted: 3,
      stopped: true,
      whole: null,
    });
    // The rows after the page 2 to the first live row read twice: to begin and to count
    expect(statsOf(tested).recountRows - before).toBe(2 * (20 + 20 + 1));
    expect([3, 4, 5].map((g) => cutOf(tested, g))).toEqual(['limit', 'limit', 'limit']);
    settle(tested);
    expect(liveOf(tested)).toEqual([20, 20, 20, 20, 20, 20, 20, 20]);
  });

  it('does not stop at the head of the page after pages of no live row at the head of the table, the head of the table now', () => {
    // Pages of 20 rows of no candidate; every row of the pages 0 and 1 deleted (kept by a token):
    // the count begins at the head of the table, and the head of the page 2 is the head of the
    // table, no cut it may stop at. It counts the page 2, and stops at the head of the page 3
    const tested = tablesOf(false);
    quietPages(tested, [100]);
    settle(tested);
    remove(tested, [...idsInPage(tested, 0), ...idsInPage(tested, 1)], 'k');
    frame(tested);
    expect(insideOf(tested).pageFills.lastCount).toEqual({
      start: 0,
      counted: 4,
      stopped: true,
      whole: null,
    });
    expect([0, 1, 2].map((g) => headOf(tested, g))).toEqual(['table', 'table', 'table']);
    settle(tested);
    expect(liveOf(tested)).toEqual([20, 20, 20]);
  });

  it('marks pages of no live row before the page it stops at after a candidate as that page', () => {
    // A page whose head and whose end are cuts after a candidate, a row of it deleted, and every
    // row of the two pages after it deleted: the count begins at its head, and stops at the page
    // after the two, the end of the page a candidate still
    const tested = tableOfRows(rowsOf('a', 300));
    settle(tested);
    const count = tableOf(tested).groupCount;
    const candidate = (g: number): boolean => cutOf(tested, g) === 'candidate';
    let at = -1;
    for (let g = 1; g + 3 < count && at < 0; g++) {
      const live = liveOf(tested);
      if (candidate(g) && candidate(g + 1) && candidate(g + 3) && live[g] >= 10) at = g;
    }
    expect(at).toBeGreaterThan(0);
    remove(
      tested,
      [idsInPage(tested, at)[1], ...idsInPage(tested, at + 1), ...idsInPage(tested, at + 2)],
      'k',
    );
    frame(tested);
    const counted = insideOf(tested).pageFills.lastCount;
    expect(counted?.start).toBe(at);
    expect(counted?.stopped).toBe(true);
    expect(counted?.whole).toBe(null);
    expect([at + 1, at + 2, at + 3].map((g) => cutOf(tested, g))).toEqual([
      'candidate',
      'candidate',
      'candidate',
    ]);
    settle(tested);
  });

  it('comes to the end of the table from the cut before the pages changed, without going back, the last page as it is', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const table = tableOf(tested);
    const count = table.groupCount;
    expect(cutOf(tested, count - 2)).toBe('candidate');
    // Every row of the last page deleted, and all but 2 of the page before it: the count begins at
    // the head of that page, and comes to the end with 2 rows, the last page
    const last = idsInPage(tested, count - 1);
    remove(tested, [...idsInPage(tested, count - 2).slice(2), ...last], 'k');
    frame(tested);
    const counted = insideOf(tested).pageFills.lastCount;
    expect(counted?.start).toBe(count - 2);
    expect(counted?.whole).toBe(null);
    expect(counted?.stopped).toBe(false);
    settle(tested);
    const live = liveOf(tested);
    expect(live).toHaveLength(count - 1);
    expect(live[count - 2]).toBe(2);
  });

  it('marks the head it began at no cut when it reads no live row up to the end of the table', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const count = tableOf(tested).groupCount;
    expect(cutOf(tested, count - 1)).toBe('candidate');
    // Every row of the last page deleted: the count begins at its head, and reads no live row
    remove(tested, idsInPage(tested, count - 1), 'k');
    frame(tested);
    const counted = insideOf(tested).pageFills.lastCount;
    expect(counted).toEqual({ start: count - 1, counted: 1, stopped: false, whole: null });
    // The head is the end of the live rows of the table: no cut, as a count of every row marks it
    expect(headOf(tested, count - 1)).toBe('none');
    settle(tested);
    expect(tableOf(tested).groupCount).toBe(count - 1);
  });
});

/**
 * Gives rows to the table `t` of new tables as the blocks of a table opened, a block of the size
 * given at a time and a frame after each: the pages of one builder carried over the blocks. Returns,
 * for each block that gave pages, the rows of the pages it gave, the rows the count of the frame
 * read, the place of the first of the pages, and the place the count began at
 */
function blocksAtEnd(
  rows: readonly NewRow[],
  size: number,
): { tested: Tested; blocks: Array<{ rows: number; read: number; at: number; start: number }> } {
  const tested = tablesOf(false);
  const give = tested.carried('t', newModel());
  const blocks: Array<{ rows: number; read: number; at: number; start: number }> = [];
  for (let from = 0; from < rows.length; from += size) {
    const at = tested.store.rowTable('t')?.groupCount ?? 0;
    const before = statsOf(tested);
    if (give(rows.slice(from, from + size), from + size >= rows.length) === 0) continue;
    let added = 0;
    const table = tableOf(tested);
    for (let g = at; g < table.groupCount; g++) added += table.groupAt(g).data.length;
    frame(tested);
    const after = statsOf(tested);
    expect(after.recounts).toBe(before.recounts + 1);
    expect(tested.store.hasPendingWork).toBe(false);
    const start = insideOf(tested).pageFills.lastCount?.start ?? -1;
    blocks.push({ rows: added, read: after.recountRows - before.recountRows, at, start });
  }
  return { tested, blocks };
}

/** The seeds of the sequences that give a group another key */
const GKEY_SEEDS = 200;

/**
 * The rows of the table `t` and a group of members among them, flushed: `count` rows whose ids
 * spread as those made at random, keys `M` and five digits, four apart from 0, and the group `g`
 * at a key given, with `members` members
 */
function rowsAndGroup(count: number, at: number, members: number): Tested {
  const tested = tablesOf(false);
  tested.create(
    Array.from({ length: count }, (_, i) => ({
      id: `${(Math.imul(i + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-p${i}`,
      parent: 't',
      key: `M${String(i * 4).padStart(5, '0')}`,
      n: i,
    })),
  );
  tested.group('g', `M${String(at).padStart(5, '0')}`, 't');
  tested.create(
    Array.from({ length: members }, (_, i) => ({
      id: `${(Math.imul(count + i + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-q${i}`,
      parent: 'g',
      key: `G${i}`,
      n: count + i,
    })),
  );
  settle(tested);
  return tested;
}

/** The seeds of the sequences that edit a table at places far apart */
const FAR_SEEDS = 300;

/**
 * Edits a table at places far apart, from a seed, and returns the counts of more than one run the
 * frames ended. The table holds 300 to 800 rows, of no candidate each a line of 9 points (every
 * head a cut by the limit of the coordinates) or of ids made at random. Four rounds of one to four
 * edits at pages taken at random: a row written in place another line, the first live row of a
 * page so, a row deleted, every row of a page deleted (kept by a token), the rows of a page from
 * one of them deleted, rows added at the end of the table as a page; none to three frames of a few
 * steps after each round. Every count is checked against a count of every row (`checkNarrowed`)
 */
function editFarApart(seed: number): number {
  const int = seeded(seed * 4_099 + 11);
  const tested = tablesOf(false);
  const quiet = seed % 2 === 0;
  let made = 300 + int(501);
  const rowsFrom = (count: number, from: number): NewRow[] =>
    quiet ? quietRowsOf('q', count, from) : rowsOf('a', count, from);
  const lineAt = (ids: readonly string[], points: () => number): void => {
    tested.writer.writeRows({
      rows: tested.refsOf(ids),
      fields: new Map([['geometry', ids.map((id) => lineOf(points(), numberOf(id)))]]),
    });
  };
  const isLive = (id: string): boolean => tested.writer.getRowRefWithDeleted(id)?.deleted === false;
  const first = rowsFrom(made, 0);
  tested.pages('t', first, newModel());
  if (quiet) lineAt(idsOf(first), () => 9);
  settle(tested);
  const fills = insideOf(tested).pageFills;
  let runs = 0;
  for (let round = 0; round < 4; round++) {
    for (let edit = 1 + int(4); edit > 0; edit--) {
      const count = tableOf(tested).groupCount;
      const live = count > 0 ? idsInPage(tested, int(count)).filter(isLive) : [];
      const kind = int(6);
      if (kind === 5) {
        const rows = rowsFrom(1 + int(30), made);
        made += rows.length;
        tested.pages('t', rows, newModel());
        if (quiet) lineAt(idsOf(rows), () => 9);
      }
      // The edits of the rows of a page (none when the page holds no live row)
      if (kind === 0 && live.length > 0) lineAt([live[int(live.length)]], () => 1 + int(12));
      if (kind === 1 && live.length > 0) lineAt(live.slice(0, 1), () => 1 + int(12));
      if (kind === 2 && live.length > 0) remove(tested, [live[int(live.length)]]);
      if (kind === 3 && live.length > 0) remove(tested, live, `k${round}-${edit}`);
      if (kind === 4 && live.length > 0) remove(tested, live.slice(int(live.length)));
    }
    for (let f = int(4); f > 0; f--) {
      const last = fills.lastCount;
      frame(tested, 1 + int(6));
      if (fills.lastCount !== last && fills.lastRunStarts.length > 1) runs++;
    }
  }
  settle(tested);
  return runs;
}

/**
 * Frames until no work is left of the tables, and the run starts of each count they made
 * (`PageFills.lastRunStarts`), the rows the counts read with them
 */
function countsUntilSettled(tested: Tested): { runs: number[][]; read: number } {
  const fills = insideOf(tested).pageFills;
  const runs: number[][] = [];
  const before = statsOf(tested).recountRows;
  for (let f = 0; f < 64 && tested.store.hasPendingWork; f++) {
    const last = fills.lastCount;
    frame(tested, 100_000);
    if (fills.lastCount !== last) runs.push([...fills.lastRunStarts]);
  }
  expect(tested.store.hasPendingWork).toBe(false);
  checkSettled(tested.store);
  return { runs, read: statsOf(tested).recountRows - before };
}

describe('the count of places changed far apart', () => {
  it('reads the pages around each place a group of members left and went to, not the pages between, both ways', () => {
    // 4,000 rows, about 230 pages of 16 to 20 rows, and a group of 8 members near the head: its key
    // made one near the end of the table, then the one near the head again. Each count reads the
    // pages around the two places (a page or two of members, the pages whose cuts they move, the
    // first row of the page it stops at), in two runs: under a tenth of the table for all the
    // counts of a move. A count from one place to the other reads every row between them,
    // about 4,000
    const tested = rowsAndGroup(4_000, 14, 8);
    for (const at of ['M15998', 'M00014']) {
      tested.writeGroup('g', 'key', at);
      const { runs, read } = countsUntilSettled(tested);
      expect(read).toBeLessThan(400);
      // A count of two runs, one near the head and one near the end of the table, as many pages
      // as the move left
      const pages = tableOf(tested).groupCount;
      const both = runs.find((starts) => starts.length === 2) ?? [];
      expect(both[0]).toBeLessThan(8);
      expect(both[1]).toBeGreaterThan(pages - 8);
    }
  });

  it('counts two places in one run when the count of the next one begins no later than the head the count stops at', () => {
    // 7 pages of 17 rows of no candidate, each a line of 9 points: every head a cut by the limit of
    // the coordinates (153 coordinates and 9 more past 160)
    const scene = (second: number): Tested => {
      const tested = tablesOf(false);
      quietPages(tested, [119]);
      writeLines(tested, idsOf(quietRowsOf('q', 119)), 9);
      settle(tested);
      expect(liveOf(tested)).toEqual([17, 17, 17, 17, 17, 17, 17]);
      // A row of the page at 34 a line of 10 points: the cuts stay, and its count stops at the
      // head of the page at 51. The first row of a page after it a line of 7 points: the page
      // before that page takes it (160 coordinates), and every cut after it moves a row
      writeLines(tested, idsInPage(tested, 2).slice(1, 2), 10);
      writeLines(tested, idsInPage(tested, second).slice(0, 1), 7);
      return tested;
    };
    // The page at 68: the end of the page at 51 is no cut now, and the count of it would begin at
    // the end of the page at 34, the head of the page at 51 the count of the first stops at. One
    // run, from the page at 34 to the end
    const near = scene(4);
    frame(near);
    expect(insideOf(near).pageFills.lastRunStarts).toEqual([2]);
    expect(insideOf(near).pageFills.lastCount).toEqual({
      start: 2,
      counted: 5,
      stopped: false,
      whole: null,
    });
    settle(near);
    expect(liveOf(near)).toEqual([17, 17, 17, 18, 17, 17, 16]);
    // The page at 85: the count of it begins at the end of the page at 51, after the head the
    // count of the first stops at. Two runs: of the page at 51, its first row alone is read. The
    // rows read are those of the pages at 34, 68, 85 and 102, and four rows alone: the first row
    // after the end of each page a run may begin at (17 and 51 found, 68 not) and the first row of
    // the page at 51 (the stop)
    const far = scene(5);
    const before = statsOf(far).recountRows;
    frame(far);
    expect(insideOf(far).pageFills.lastRunStarts).toEqual([2, 4]);
    expect(statsOf(far).recountRows - before).toBe(17 * 4 + 4);
    settle(far);
    expect(liveOf(far)).toEqual([17, 17, 17, 17, 18, 17, 16]);
  });

  it('marks the pages as a count of every row, a run of each place edited, in the sequences of the seeds that edit a table at places far apart', () => {
    let runs = 0;
    for (let seed = 1; seed <= FAR_SEEDS; seed++) {
      try {
        runs += editFarApart(seed);
      } catch (error) {
        throw new Error(`seed ${seed}: ${(error as Error).message}`);
      }
    }
    // The sequences make counts of more than one run
    expect(runs).toBeGreaterThan(0);
  });

  it('marks the pages as a count of every row once a group is given another key, wherever it goes, in the sequences of the seeds', async () => {
    // A table of rows, a group of members among them, flushed, and the group given another key:
    // before the rows, among them or after them, near its place or far from it. The counts are
    // checked against a count of every row (`checkNarrowed`), the shapes counted in half the seeds
    for (let seed = 1; seed <= GKEY_SEEDS; seed++) {
      const int = seeded(seed * 6_271 + 5);
      const count = 41 + int(120);
      const key = (i: number): string => `M${String(i).padStart(4, '0')}`;
      const id = (prefix: string, n: number): string =>
        `${(Math.imul(n + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-${prefix}${n}`;
      const rows: NewRow[] = Array.from({ length: count }, (_, i) => ({
        id: id('u', i),
        parent: 't',
        key: key(i * 4),
        n: i,
      }));
      const members: NewRow[] = Array.from({ length: 1 + int(20) }, (_, i) => ({
        id: id('q', count + i),
        parent: 'g',
        key: `G${String(i).padStart(4, '0')}`,
        n: count + i,
      }));
      harnessShapes.counted = seed % 2 === 0;
      try {
        const result = await run(
          [
            { op: 'create', rows },
            { op: 'group', id: 'g', key: key(int(count * 4 + 8)), table: 't' },
            { op: 'create', rows: members },
            { op: 'flush' },
            { op: 'gkey', id: 'g', key: key(int(count * 4 + 8)) },
          ],
          { hold: false, each: false, check: 'each' },
        );
        expect({ seed, ...result }).toEqual({ seed, fail: null, at: -1 });
      } finally {
        harnessShapes.counted = false;
      }
    }
  });
});

describe('the bounds of the pages a count leaves', () => {
  it('read the pages added at the end of a table one after another and a row more at most, the end of the page before them after a candidate', () => {
    // Rows of ids made at random: every cut after a candidate
    const { tested, blocks } = blocksAtEnd(rowsOf('a', 200), 30);
    expect(blocks.length).toBeGreaterThan(3);
    for (const [k, block] of blocks.entries()) {
      expect(block.read, `block ${k}`).toBeLessThanOrEqual(block.rows + 1);
      if (k === 0) continue;
      // The count began at the first page added: the end of the page before it a cut after a
      // candidate
      expect(cutOf(tested, block.at), `block ${k}`).toBe('candidate');
      expect(block.start, `block ${k}`).toBe(block.at);
    }
    settle(tested);
    expect(swapped(tested)).toBe(0);
  });

  it('read the pages added at the end of a table one after another and a row more at most, the end of the page before them by a limit', () => {
    // Rows of no candidate: every cut by the row limit
    const { tested, blocks } = blocksAtEnd(quietRowsOf('q', 200), 30);
    expect(blocks.length).toBeGreaterThan(3);
    for (const [k, block] of blocks.entries()) {
      expect(block.read, `block ${k}`).toBeLessThanOrEqual(block.rows + 1);
      if (k === 0) continue;
      expect(cutOf(tested, block.at), `block ${k}`).toBe('limit');
      expect(block.start, `block ${k}`).toBe(block.at);
    }
    settle(tested);
    expect(swapped(tested)).toBe(0);
  });

  it('begin at the head of the pages a next version swapped in', () => {
    // Pages of 20 rows of no candidate; the page 2 left with 8 rows (the rest kept by a token):
    // the count marks it, and its version swaps in the pages that replace it and those after
    const tested = tablesOf(false);
    quietPages(tested, [100]);
    settle(tested);
    expect(liveOf(tested)).toEqual([20, 20, 20, 20, 20]);
    remove(tested, idsInPage(tested, 2).slice(8), 'k');
    frame(tested);
    expect(marksOf(tested)).toContain('u');
    const table = tableOf(tested);
    const before = new Set(Array.from({ length: table.groupCount }, (_, g) => table.groupAt(g)));
    const made = swapped(tested);
    const fills = insideOf(tested).pageFills;
    const recounts = fills.recounts;
    framesUntil(tested, () => swapped(tested) > made);
    // The count of the pages swapped in comes in the frame of the version, once its record is
    // told, and begins at the head of the first of them: the end of the page before it a cut by
    // the row limit
    expect(fills.recounts).toBe(recounts + 1);
    let first = 0;
    while (before.has(table.groupAt(first))) first++;
    expect(first).toBe(2);
    expect(fills.lastCount?.start).toBe(first);
    expect(fills.lastCount?.whole).toBe(null);
    settle(tested);
  });

  it('begin at the end of the page a changed page gone was after, and read none of its rows', () =>
    byWorker(async () => {
      // Pages of 20 rows of no candidate. The page 2 left with 8 rows is cut again with the pages
      // after it by a version the Worker holds; a row of it written in place meanwhile, it is a
      // changed page gone from the table once the version is in
      const tested = tablesOf(true);
      quietPages(tested, [20, 20, 20, 20, 20]);
      settle(tested);
      remove(tested, idsInPage(tested, 2).slice(8), 'k');
      framesUntil(tested, () => tested.queue.length > 0);
      const table = tableOf(tested);
      const pageBefore = table.groupAt(1);
      writeCountAt(tested, 2);
      tested.store.flushVersions();
      const fills = insideOf(tested).pageFills;
      const recounts = fills.recounts;
      const read = statsOf(tested).recountRows;
      await answered(tested);
      expect(fills.recounts).toBe(recounts + 1);
      // The count begins at the end of the page the changed page was after, not before it: the rows
      // read are those of the pages after it, and the first live row after it read once more
      const at = table.orderOf(pageBefore.handle);
      expect(at).toBe(1);
      expect(fills.lastCount?.start).toBe(at + 1);
      let after = 0;
      for (let g = at + 1; g < table.groupCount; g++) after += table.groupAt(g).data.length;
      expect(statsOf(tested).recountRows - read).toBeLessThanOrEqual(after + 1);
      settle(tested);
    }));

  it('begin at the end of a page before when the end of the page is no cut, the row after it not past a limit', () => {
    // 85 rows of no candidate, each a line of 9 points: the pages of 17 rows (153 coordinates) end
    // by the limit of the coordinates, a row of 9 points past it
    const tested = tablesOf(false);
    quietPages(tested, [85]);
    writeLines(tested, idsOf(quietRowsOf('q', 85)), 9);
    settle(tested);
    expect(boundsAt(tested, 1)).toEqual({ head: 'cut', candidate: false, rows: 17, vertices: 153 });
    // The first row of the page 2 a line of 7 points: the page 1 and that row are 160 coordinates,
    // not past the limit, and the end of the page 1 is no cut; the count begins at the end of the
    // page 0, which the first row of the page 1 takes past the limit
    writeLines(tested, idsInPage(tested, 2).slice(0, 1), 7);
    frame(tested);
    expect(insideOf(tested).pageFills.lastCount?.start).toBe(1);
    settle(tested);
  });

  it('read no row after the end of a page under half of a target to begin', () => {
    // 83 rows of no candidate: pages of 20 rows cut by the row limit, the last of 3 rows, its end
    // a page under half of a target (no cut by a limit, whatever row follows it)
    const tested = tablesOf(false);
    quietPages(tested, [20, 20, 20, 23]);
    settle(tested);
    expect(boundsAt(tested, 4)?.candidate).toBe(false);
    expect(boundsAt(tested, 4)?.rows).toBe(3);
    // A page added at the end: the count reads the first live row after the page 3 alone to begin
    // at its end, then the rows of the last two pages
    const before = statsOf(tested).recountRows;
    tested.pages('t', quietRowsOf('q', 20, 83), newModel());
    frame(tested);
    expect(insideOf(tested).pageFills.lastCount?.start).toBe(4);
    expect(statsOf(tested).recountRows - before).toBe(1 + 3 + 20);
    settle(tested);
  });

  it('begin at the head of a page marked when a row after it takes the end of the page past a limit, and leave it not marked', () => {
    // A version of the table u held by a side that draws, and no room for another: the versions
    // of the pages of t marked wait unstarted, and the pages stay in the table, marked
    const tested = tablesOf(false);
    tested.pages(
      'u',
      rowsOf('b', 200).map((row) => ({ ...row, parent: 'u' })),
      newModel(),
    );
    settle(tested);
    const held = attach(tested, false);
    const uPage = tableOf(tested, 'u').groupAt(1);
    const uIds: string[] = [];
    for (let r = 3; r < uPage.data.length; r++) {
      uIds.push(tested.tables.getRowId(uPage.data.rows[r]) as string);
    }
    remove(tested, uIds, 'u');
    const versions = insideOf(tested).swaps.versions;
    framesUntil(tested, () => versions.pending.size > 0);
    versions.pendingBytesLimit = 1;
    // Rows of no candidate given as pages of 20, 10, 10 and 20 rows: the rows cut at once are cut
    // by the row limit at 20, 40 and 60, so the pages of 10 rows are marked, and the end of the
    // first of them (10 rows, half of a target) is no cut
    quietPages(tested, [20, 10, 10, 20]);
    frame(tested);
    expect(marksOf(tested)).toBe('suus');
    expect(versions.recutDue.size).toBeGreaterThan(0);
    const marked = tableOf(tested).groupAt(1);
    expect(boundsAt(tested, 1)?.candidate).toBe(false);
    expect(boundsAt(tested, 1)?.rows).toBe(10);
    // The first row of the page after it a line of 150 points: the page of 10 rows, in the table
    // still and marked, ends at a cut by the limit of the coordinates. The count begins at its head
    // (the end of the page before it a cut by the row limit), not at its end, as it is marked, and
    // finds it one of the pages cut
    const started = versions.lastStarted;
    writeLines(tested, idsInPage(tested, 2).slice(0, 1), 150);
    frame(tested);
    expect(versions.lastStarted).toBe(started);
    expect(tableOf(tested).groupAt(1)).toBe(marked);
    expect(insideOf(tested).pageFills.lastCount?.start).toBe(1);
    expect(marked.unsettled).toBe(false);
    expect(marksOf(tested).slice(0, 2)).toBe('ss');
    versions.pendingBytesLimit = Number.POSITIVE_INFINITY;
    held.up = true;
    framesUntil(tested, () => !tested.store.hasPendingWork);
    settle(tested);
  });

  it('keep the head of the first page of a count from the head of the table as the head of the table, and do not count it as changed', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    expect(headOf(tested, 0)).toBe('table');
    expect(boundsAt(tested, 0)?.candidate).toBe(true);
    // A page after the first written in place: the count begins at the end of the first page
    writeCountAt(tested, 1);
    frame(tested);
    expect(insideOf(tested).pageFills.lastCount?.start).toBe(1);
    expect(headOf(tested, 0)).toBe('table');
    settle(tested);
  });

  it('read the first live row of the page a count stops at alone', () => {
    // Pages of 20 rows of no candidate, a row of the page 2 written in place (not its first): the
    // count reads the first row of the page 2 to begin at its head, its 20 rows, and the first
    // row of the page 3, at whose head the 20 rows are cut by the row limit
    const tested = tablesOf(false);
    quietPages(tested, [100]);
    settle(tested);
    const before = statsOf(tested).recountRows;
    writeCountAt(tested, 2);
    frame(tested);
    expect(insideOf(tested).pageFills.lastCount).toEqual({
      start: 2,
      counted: 2,
      stopped: true,
      whole: null,
    });
    expect(statsOf(tested).recountRows - before).toBe(1 + 20 + 1);
    settle(tested);
  });
});

/** The key of the last row of a page of the table `t` of the rows of `rowsOf('a', …)` */
const lastKeyOf = (tested: Tested, g: number): string => {
  const ids = idsInPage(tested, g);
  return `a${String(numberOf(ids[ids.length - 1])).padStart(6, '0')}`;
};

/**
 * A frame, and the rows the counts of the tables read in it, the counts of every row checked to be
 * none
 */
function readInFrame(tested: Tested): number {
  const before = statsOf(tested);
  frame(tested);
  const after = statsOf(tested);
  expect(after.wholeRecounts).toBe(before.wholeRecounts);
  return after.recountRows - before.recountRows;
}

/** Checks the marks and the bounds of the pages of the table `t` against a count of every row */
const checkMarks = (tested: Tested): void => {
  insideOf(tested).pageFills.checkNarrowed(tableOf(tested), []);
};

describe('the count after a part of the delta in or out', () => {
  it('counts once a row written as a new one, the rows of the pages made again and the first live row of the page it stops at, at the end of a table or in it', () => {
    for (const where of ['end', 'middle']) {
      // Rows of ids made at random: every cut after a candidate
      const tested = tableOfRows(rowsOf('a', 200));
      settle(tested);
      const table = tableOf(tested);
      const pages = new Set(Array.from({ length: table.groupCount }, (_, g) => table.groupAt(g)));
      const before = statsOf(tested);
      // A row written as a new one: put into the delta, then taken by the next version of the
      // page of its place. The count comes once, in the frame of the version, its record told
      // before it
      const key = where === 'end' ? 'a000199x' : 'a000100x';
      tested.create([{ id: 'x', parent: 't', key, n: 1 }]);
      const counts: Array<{ read: number; start: number }> = [];
      for (let f = 0; f < 16 && tested.store.hasPendingWork; f++) {
        const was = statsOf(tested);
        frame(tested);
        const now = statsOf(tested);
        if (now.recounts === was.recounts) continue;
        expect(now.recounts, where).toBe(was.recounts + 1);
        const start = insideOf(tested).pageFills.lastCount?.start ?? -1;
        counts.push({ read: now.recountRows - was.recountRows, start });
      }
      expect(tested.store.hasPendingWork, where).toBe(false);
      expect(statsOf(tested).wholeRecounts, where).toBe(before.wholeRecounts);
      // The pages made by the version, one after another
      let made = 0;
      let first = -1;
      let last = -1;
      for (let g = 0; g < table.groupCount; g++) {
        if (pages.has(table.groupAt(g))) continue;
        made += table.groupAt(g).data.length;
        if (first < 0) first = g;
        last = g;
      }
      expect(made, where).toBeGreaterThan(0);
      expect(last === table.groupCount - 1, where).toBe(where === 'end');
      // The end of the page before the pages made is a cut after a candidate: no row before them
      // is read. After them, the first live row of the page after them, at whose head a count
      // stops
      expect(cutOf(tested, first), where).toBe('candidate');
      const stop = where === 'end' ? 0 : 1;
      expect(counts, where).toEqual([{ read: made + stop, start: first }]);
      settle(tested);
    }
  });

  it('begins no count, the marks as a count of every row, for a row written in the delta between pages, before the first or after the last, deleted before a version takes it', () => {
    for (const where of ['between', 'head', 'end']) {
      const tested = tableOfRows(rowsOf('a', 200));
      settle(tested);
      const table = tableOf(tested);
      const middle = Math.floor(table.groupCount / 2);
      const key =
        where === 'between' ? `${lastKeyOf(tested, middle)}x` : where === 'head' ? '0' : 'b';
      const recounts = statsOf(tested).recounts;
      tested.create([{ id: 'n1', parent: 't', key, n: 5 }]);
      expect(readInFrame(tested), where).toBe(0);
      expect(table.delta.parts.length, where).toBe(1);
      expect(statsOf(tested).recounts, where).toBe(recounts);
      checkMarks(tested);
      remove(tested, ['n1']);
      settle(tested);
      checkMarks(tested);
      expect(
        liveOf(tested).reduce((sum, live) => sum + live, 0),
        where,
      ).toBe(200);
    }
  });

  it('asks the host for a frame once a row a version takes comes into the delta', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const table = tableOf(tested);
    let asked = 0;
    tested.store.onPendingWork(() => asked++);
    // A row written as a new one among the rows: into the delta, for the next version of its page
    tested.create([{ id: 'x', parent: 't', key: `${lastKeyOf(tested, 4)}y`, n: 1 }]);
    expect(table.delta.parts.length).toBe(1);
    expect(tested.store.hasPendingWork).toBe(true);
    expect(asked).toBeGreaterThan(0);
    settle(tested);
  });
});

describe('the work of a frame', () => {
  it('counts the pages a version swapped in within the frame from the places they are now, as a count of every row (a sequence of a seed)', async () => {
    // A table opened in blocks, rows created among them, a frame that edits the page after the
    // pages a version swapped in, and a page put into the delta at a place after the pages a count
    // waiting on the table reads (the delta holds rows a version takes). The version of that place
    // swaps in within a frame: the count is begun again from the pages as they are then, not from
    // the places it began at (`checkNarrowed`)
    const row = (prefix: string, n: number, key: string): NewRow => ({
      id: `${(Math.imul(n + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-${prefix}${n}`,
      parent: 't',
      key,
      n,
    });
    const rows = Array.from({ length: 252 }, (_, n) =>
      row('r', n, `Z${String(n).padStart(4, '0')}`),
    );
    const blocks = [rows.slice(0, 85), rows.slice(85, 136), rows.slice(136, 214), rows.slice(214)];
    const created = Array.from({ length: 5 }, (_, k) =>
      row('s', 253 + k, `Z0082y${String(k).padStart(4, '0')}`),
    );
    const paged = Array.from({ length: 6 }, (_, k) =>
      row('s', 259 + k, `Z0119y${String(k + 5).padStart(4, '0')}`),
    );
    harnessShapes.counted = true;
    try {
      const result = await run(
        [
          { op: 'tail', table: 't', blocks, carried: true, steps: 64 },
          { op: 'create', rows: created },
          { op: 'frame', steps: 4, take: true },
          { op: 'frame', steps: 1, take: true },
          { op: 'pastVersion', table: 't', steps: 3, n: 258, remove: true },
          { op: 'frame', steps: 3, take: true },
          { op: 'pages', table: 't', rows: paged, targetRows: 16 },
          { op: 'frame', steps: 2, take: true },
          { op: 'frame', steps: 4, take: true },
          { op: 'frame', steps: 4, take: true },
        ],
        { hold: false, each: false, check: 'each', worker: false },
      );
      expect(result).toEqual({ fail: null, at: -1 });
    } finally {
      harnessShapes.counted = false;
    }
  });

  it('is refused within an operation, rebuild and flushVersions alike', () => {
    const tested = tableOfRows(rowsOf('a', 40));
    settle(tested);
    const inside = tested.store as unknown as FrameWork;
    const within = (work: () => void): unknown => {
      try {
        inside.checked(work);
      } catch (error) {
        return error;
      }
      return null;
    };
    expect(within(() => tested.store.rebuild(steps(10)))).toMatchObject({
      code: 'invalidState',
      message: expect.stringContaining('rebuild is called within an operation'),
    });
    expect(within(() => tested.store.flushVersions())).toMatchObject({
      code: 'invalidState',
      message: expect.stringContaining('flushVersions is called within an operation'),
    });
    // Outside an operation, the work goes on
    tested.create([{ id: 'x', parent: 't', key: 'a000020x', n: 1 }]);
    settle(tested);
  });

  it('is refused at the end of an operation, from the listeners of the work and of the extents told', () => {
    const tested = tableOfRows(rowsOf('a', 200));
    settle(tested);
    const refused: unknown[] = [];
    const called = { work: 0, touched: 0 };
    const refusing = (listener: keyof typeof called) => (): void => {
      for (const run of [
        () => tested.store.rebuild(steps(10)),
        () => tested.store.flushVersions(),
      ]) {
        called[listener]++;
        try {
          run();
        } catch (error) {
          refused.push(error);
        }
      }
    };
    // A row created among the rows: the work is asked for at the end of the write, where the next
    // versions find the rows put into the delta (`VersionSwaps.deriveWork`)
    const stopWork = tested.store.onPendingWork(refusing('work'));
    tested.create([{ id: 'x', parent: 't', key: `${lastKeyOf(tested, 4)}y`, n: 1 }]);
    stopWork();
    // A row written another line: the extent touched is told at the end of the write
    const stopTouched = tested.store.onTouched(refusing('touched'));
    const [line] = idsOf(rowsOf('a', 1, 120));
    tested.writer.writeRows({
      rows: tested.refsOf([line]),
      fields: new Map([['geometry', [lineOf(5, 900)]]]),
    });
    stopTouched();
    expect(called.work).toBeGreaterThan(0);
    expect(called.touched).toBeGreaterThan(0);
    expect(refused).toHaveLength(called.work + called.touched);
    for (const error of refused) {
      expect(error).toMatchObject({
        code: 'invalidState',
        message: expect.stringMatching(/(rebuild|flushVersions) is called within an operation/),
      });
    }
    settle(tested);
  });
});

/**
 * Edits made from a seed of a table of rows of no candidate at the rate before a page is near its
 * targets, of lines of 1 to 12 points (pages cut by the limits of the rows and of the coordinates,
 * and after candidates): the first row of a page written of other coordinates, rows deleted at the
 * end of the table and in it, rows added at its end, a few frames of a few steps between them.
 * Every count is checked against a count of every row (`checkNarrowed`). `watch` is given the
 * tables before the first edit
 */
function editHeadsAndEnds(seed: number, watch?: (tested: Tested) => void): void {
  const int = seeded(seed * 7_919 + 3);
  const tested = tablesOf(false);
  watch?.(tested);
  let made = 40 + int(80);
  quietPages(tested, [made]);
  const lineAt = (ids: readonly string[]): void => {
    tested.writer.writeRows({
      rows: tested.refsOf(ids),
      fields: new Map([['geometry', ids.map((id) => lineOf(1 + int(12), numberOf(id)))]]),
    });
  };
  const isLive = (id: string): boolean => tested.writer.getRowRefWithDeleted(id)?.deleted === false;
  lineAt(idsOf(quietRowsOf('q', made)));
  settle(tested);
  for (let edit = 0; edit < 8; edit++) {
    const table = tableOf(tested);
    const count = table.groupCount;
    switch (int(4)) {
      case 0: {
        // The first live row of a page but the first
        const ids = count > 1 ? idsInPage(tested, 1 + int(count - 1)).filter(isLive) : [];
        if (ids.length > 0) lineAt(ids.slice(0, 1));
        break;
      }
      case 1: {
        // The rows of the end of the table but a few, from the last page or the one before it
        const from = Math.max(0, count - 1 - int(2));
        const ids: string[] = [];
        for (let g = from; g < count; g++) ids.push(...idsInPage(tested, g));
        const live = ids.filter(isLive);
        if (live.length > 1) remove(tested, live.slice(int(4)));
        break;
      }
      case 2: {
        // Rows added at the end of the table, as a page
        const rows = quietRowsOf('q', 1 + int(30), made);
        made += rows.length;
        tested.pages('t', rows, newModel());
        lineAt(idsOf(rows));
        break;
      }
      default: {
        // A row of a page deleted (none when every row was deleted and the table holds no page)
        const ids = count > 0 ? idsInPage(tested, int(count)).filter(isLive) : [];
        if (ids.length > 0) remove(tested, [ids[int(ids.length)]]);
      }
    }
    for (let f = int(3); f > 0; f--) frame(tested, 1 + int(4));
    if (int(3) === 0) settle(tested);
  }
  settle(tested);
}
