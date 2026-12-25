// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The pages of the tables kept cut as the rows of each table cut at once (`PageFills`), and the
 * values they are cut with (`pageWork`)
 *
 * Every page the tables build or merge is cut where `pageCuts` cuts the rows, around the target
 * sizes the tables read here: the builder and the merge are given them (`targetRows`,
 * `targetVertices`), on the main thread and in the Worker of the host alike. A test makes them
 * smaller to have many pages of few rows.
 *
 * A page is built of the rows that came together, so the pages of a table are not those of its
 * rows cut at once until they are cut again. The record of each operation says which tables
 * changed (a page in or replaced, rows into or out of the delta, a row deleted or written another
 * shape in place: `deriveChanged`), and which of its pages changed. Once a table changed and nothing
 * is left to do of it (no new rows of it to build or take in, no next version of it pending, no row
 * of its delta to take), its live rows around the pages changed are counted: their coordinates and
 * the hashes of their ids, a page at a time within the budget of the frames, the count begun again
 * when the table changes meanwhile. The count begins at the end of a page before the pages changed
 * that is a cut, as the bounds the counts before left at the ends of the pages tell, and stops at the
 * head of a page after them where the rows counted, with the first live row of that page, cut as
 * before (`page-fill-range.ts`), so that it marks the pages as a count of every row of the table
 * would: pages added at the end of a table, or made by a version, are counted from their own heads
 * when the page before them ends at a cut. Pages changed far apart are counted in runs, one around
 * each place, the pages between them not read. The live rows counted are cut (`pageCuts`), and
 * a page counted whose live rows are not one of those pages is marked (`RowGroup.unsettled`); the
 * pages marked, counted or not, are due for their next version. That version starts at a cut and takes the
 * pages marked that follow (`inputOf`); the versions cut what they merge where `pageCuts` cuts
 * it (`GroupVersions`). A run of pages marked that reaches the end of the table is due as any
 * other: the end of the table moves no cut, so pages added there one after another cut again the
 * last page of the table and the pages added alone. Every way a table changes is found by the one
 * count, so no way of writing checks its pages itself; once nothing is left, the pages of a table
 * are those of its live rows cut at once.
 *
 * The rows cut again at once decide when the work is done, not where the rows are cut.
 */

import { KasaneError } from '../kasane-error.js';
import {
  type PageCutEnd,
  type PageCutEnds,
  pageCutEnds,
  pageCuts,
  readyCutRows,
} from '../row-blocks/page-cuts.js';
import { DEFAULT_TARGET_ROWS, DEFAULT_TARGET_VERTICES } from '../row-blocks/row-group-builder.js';
import { vertexCountOf } from '../row-blocks/row-group-merge.js';
import { ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import {
  boundsOf,
  type ChangedPlace,
  type ChangedPlaces,
  mayStopAt,
  type PageBounds,
  placesOfChanges,
  sameBounds,
  startOf,
  TABLE_HEAD,
  type TableChanges,
  WHOLE_REASONS,
  type WholeReason,
} from './page-fill-range.js';
import type { RowGroup } from './row-group.js';
import type { IdReads, RowPlaces } from './row-places.js';
import type { RowTable } from './row-table.js';
import type { TablesSignals } from './signals.js';
import { type TableRecord, WROTE_COUNT, WROTE_DELETED } from './table-record.js';
import type { RowGroupHandle, TableWorkBudget } from './types.js';

/**
 * The live rows at which a version that cuts pages again takes no more pages (the last page taken
 * may pass them; a first estimate, to be set from measured data). It decides when the work is done,
 * not where the rows are cut
 *
 * It is not below the row limit of a page and one (`readyCutRows`: 5,121 rows with the targets
 * of the tables). Live rows of that many from a cut hold a cut with a row after it (a ready cut: a
 * page is cut before the row that would pass the row limit), so the first page of a run cut again
 * is settled by any version. Fewer, the rows cut again with the rows after them not known may hold
 * no cut (no candidate past half of a target, and no more than the row limit): they are one page
 * again, and the run is cut again the same way for ever. A version that cuts pages again throws
 * when it is lower, checked with the targets of then (`pageWork`)
 *
 * @internal
 */
export const RECUT_RUN_ROWS = 8192;

/**
 * What a test sets of the pages: their target rows and coordinates (`targetRows`,
 * `targetVertices`: `DEFAULT_TARGET_ROWS`, `DEFAULT_TARGET_VERTICES`), the rows at which a version
 * that cuts pages again takes no more pages (`recutRunRows`: `RECUT_RUN_ROWS`), whether
 * `TablesStore.flushVersions` throws when work is left after the most passes it makes
 * (`strictFlush`: false, it stops), and whether
 * each count of the rows around the pages changed is checked against a count of every row of the
 * table, throwing when a page is marked otherwise, or holds other bounds (`PageBounds`)
 * (`checkNarrowed`: false)
 *
 * @internal
 */
export const pageWork = {
  targetRows: DEFAULT_TARGET_ROWS,
  targetVertices: DEFAULT_TARGET_VERTICES,
  recutRunRows: RECUT_RUN_ROWS,
  strictFlush: false,
  checkNarrowed: false,
};

/**
 * What the pages kept cut and the next versions did so far, read by the measurements
 * (`Pages.pageFillStats`). It decides nothing
 *
 * @internal
 */
export interface PageFillStats {
  /** The counts of the live rows of tables made */
  readonly recounts: number;
  /** The rows of the pages the counts read, those begun again included */
  readonly recountRows: number;
  /** Of the counts, the ones of the rows around the pages changed */
  readonly narrowedRecounts: number;
  /**
   * Of the counts, the ones of every row of a table (`WholeReason`): together, and by reason
   * (groups replaced by none, every row taken out, the groups moved while they were counted)
   */
  readonly wholeRecounts: number;
  readonly wholeReplacedNone: number;
  readonly wholeCleared: number;
  readonly wholeMovedDuringCount: number;
  /** The time the counts took together, those begun again included, and the longest count (ms) */
  readonly recountMs: number;
  readonly longestRecountMs: number;
  /** The next versions started that take the rows of the deltas, and the rows given to them */
  readonly versions: number;
  readonly versionRows: number;
  /** Of them, the ones that take a page marked (not cut as the rows), and the rows given to them */
  readonly recuts: number;
  readonly recutRows: number;
  /**
   * The time of the main thread of those versions (started, merged there or not, and swapped in),
   * together and the longest of one (ms)
   */
  readonly versionMs: number;
  readonly longestVersionMs: number;
  /** The bytes of the pages of those versions built and not swapped in yet, the most at once */
  readonly mostVersionBytes: number;
}

/**
 * The time now (ms), for the measurements
 *
 * @internal
 */
export function clockMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * The pages a next version that cuts rows again takes, in the order of their table, and what
 * follows the last of them (`'tableEnd'`: the end of the table or a page not marked, `'unknown'`:
 * a page marked)
 *
 * @internal
 */
export interface RecutInput {
  readonly groups: readonly RowGroup[];
  readonly end: PageCutEnd;
}

/** What the pages kept cut ask of the parts of the tables built after them */
export interface PageFillHooks {
  /** Whether new rows of a table are gathered, built or wait to be taken in */
  readonly hasNewRows: (table: RowTable) => boolean;
  /** Whether a next version of groups of a table is pending */
  readonly hasVersion: (table: RowTable) => boolean;
  /** Whether a group is locked by a next version being made */
  readonly locked: (group: RowGroupHandle) => boolean;
  /** Makes a group due for its next version */
  readonly markDue: (group: RowGroupHandle) => void;
  /** Withdraws what `markDue` made due of a group */
  readonly withdrawDue: (group: RowGroupHandle) => void;
}

/**
 * A run of pages a count read, from the head of a page: the pages around places changed near one
 * another (`page-fill-range.ts`)
 */
interface CountRun {
  /** The place in the table of the first page counted (0: from the head of the table) */
  start: number;
  /**
   * The bounds at the head of the run: the end of the page before the first counted, as the count
   * before left it (that of the head of the table from it)
   */
  before: PageBounds;
  /** The pages counted, in their order */
  groups: RowGroup[];
  /** The coordinates and the hash of the id of each live row counted */
  vertices: number[];
  hashes: number[];
  /** The number of live rows counted at the end of each page */
  ends: number[];
  /**
   * The place among the pages counted of the page the run stopped at the head of (-1: none): of
   * it, the first live row alone is counted
   */
  stop: number;
}

/** A count of the live rows of a table going on, a page at a time: its runs, the last going on */
interface TableCount extends CountRun {
  /**
   * The pages changed, at their places (`page-fill-range.ts`); null when nothing changed of the
   * pages, or every row is counted
   */
  readonly places: ChangedPlaces | null;
  /** Why every row is counted (null: around the pages changed) */
  whole: WholeReason | null;
  /** The runs counted before the one going on, each stopped at the head of a page */
  runs: CountRun[];
  /** The place in `places.order` of the first place changed the count did not come to yet */
  next: number;
  /** The last place changed the count came to (`ChangedPlace.last`): it stops only after it */
  last: number;
  /**
   * A cut of the rows of the run going on (a place among them) the cuts after which are the cuts
   * found from the head of the run: the cuts are found again from it as more rows are counted
   */
  anchor: number;
  /** Whether no page is left to count (the count stopped, or came to the end of the table) */
  done: boolean;
  /** The rows of the pages read so far */
  rowsRead: number;
  /** The time it took so far (ms) */
  ms: number;
}

/**
 * The pages of the tables kept cut as the rows of each table cut at once (see the module)
 *
 * @internal
 */
export class PageFills {
  /** The tables changed since they were last counted, with what changed of them */
  private readonly changed = new Map<RowTable, TableChanges>();
  /** The counts going on */
  private readonly counts = new Map<RowTable, TableCount>();
  /** The pages marked (`RowGroup.unsettled`) of the tables */
  private readonly unsettled = new Set<RowGroup>();
  /**
   * The bounds of each page a count read (`PageBounds`): where the next count of its table begins
   * and may stop (`page-fill-range.ts`)
   */
  private readonly bounds = new WeakMap<RowGroup, PageBounds>();
  private readonly ids: IdReads;
  /** The counts of tables made (diagnostics, and how `flushVersions` sees work done) */
  recounts = 0;
  /**
   * What the last count read (diagnostics): the place of its first page in the table, the pages it
   * counted, whether it stopped before the end of the table, and why it read every row
   */
  lastCount: {
    readonly start: number;
    readonly counted: number;
    readonly stopped: boolean;
    readonly whole: WholeReason | null;
  } | null = null;
  /** The place in the table of the first page of each run of the last count (diagnostics) */
  lastRunStarts: readonly number[] = [];
  /** What the measurements read (`PageFillStats`) */
  private recountMs = 0;
  private longestRecountMs = 0;
  private recountRows = 0;
  private narrowedRecounts = 0;
  private readonly wholeRecounts = new Map<WholeReason, number>();

  constructor(
    private readonly places: RowPlaces,
    private readonly signals: TablesSignals,
    private readonly hooks: PageFillHooks,
  ) {
    this.ids = places.ids;
  }

  /** Whether a table changed and is not counted yet, or a page is marked */
  get hasWork(): boolean {
    return this.changed.size > 0 || this.unsettled.size > 0;
  }

  /**
   * Marks the tables an operation changed the pages or the live rows of, and the pages changed,
   * from the lists of its record that may change where the rows are cut (`TableRecord.forCuts`,
   * every one of them read): a page taken in or made by a version, a page a version replaced (its
   * rows after the end of the page before its run, as the record keeps it), a row read in another
   * page or part (the pages it left and is read in), a row of a page deleted or written in place
   * as other coordinates, every row taken out. A part of the delta put in or taken out marks no
   * page: its rows are live in no page, a row of a page it reads is a row read elsewhere
   * (`deltaMoves`), and the version that takes its rows into the pages records the pages it
   * replaced and made. That record is told before any count goes on: a count goes on in an
   * operation of its own, after the end of every operation before it (`TablesStore.rebuild`).
   * When a version replaced pages by none, every row of the table is counted. The states of
   * rows written, and the boxes read again, change no table. What was made due of the pages of a
   * table whose pages were taken in or replaced is withdrawn until it is counted again: a version
   * started from it would cut the pages as they were, the ones swapped in since taken for cuts. A
   * table written in place keeps them (its pages are those it was counted with; the count that
   * follows makes due what it finds)
   */
  deriveChanged(record: TableRecord): void {
    const lists = record.forCuts;
    const whole = lists.whole.readForCuts();
    const groupsIn = lists.groupsIn.readForCuts();
    const replaced = lists.replaced.readForCuts();
    const written = lists.writtenGroups.readForCuts();
    const what = lists.writtenWhat.readForCuts();
    // The rows written of each page are not needed: the page is
    lists.writtenRows.readForCuts();
    const mainMoves = lists.mainMoves.readForCuts();
    const deltaMoves = lists.deltaMoves.readForCuts();
    let any = false;
    const cleared = whole.includes('cleared');
    if (cleared) {
      this.changed.clear();
      for (const count of this.counts.values()) this.recountRows += count.rowsRead;
      this.counts.clear();
      this.unsettled.clear();
    }
    const regrouped = new Set<RowTable>();
    const changesOf = (table: RowTable): TableChanges => {
      let changes = this.changed.get(table);
      if (!changes) {
        changes = { groups: new Map(), whole: null };
        this.changed.set(table, changes);
      }
      if (cleared) changes.whole = 'cleared';
      // A count going on is begun again, the rows it read counted
      const going = this.counts.get(table);
      if (going) {
        this.recountRows += going.rowsRead;
        this.counts.delete(table);
      }
      any = true;
      return changes;
    };
    const changeAll = (table: RowTable, reason: WholeReason): void => {
      const changes = changesOf(table);
      changes.whole ??= reason;
    };
    /** A page of a table changed, with the page before it */
    const changeGroup = (table: RowTable, group: RowGroup): void => {
      const changes = changesOf(table);
      if (changes.whole !== null || changes.groups.has(group)) return;
      const at = table.orderOf(group.handle);
      changes.groups.set(group, at > 0 ? table.groupAt(at - 1) : null);
    };
    /** A page of a table changed that left it, with the page its rows were after (null: none) */
    const changeGone = (table: RowTable, group: RowGroup, place: RowGroup | null): void => {
      const changes = changesOf(table);
      if (changes.whole !== null || changes.groups.has(group)) return;
      changes.groups.set(group, place);
    };
    /** The page of a handle changed, when it is one of a table */
    const changeHandle = (handle: RowGroupHandle): void => {
      const placed = this.places.rowGroup(handle);
      if (placed) changeGroup(placed.table, placed.group);
    };
    for (let i = 0; i < groupsIn.length; i++) {
      const placed = this.places.rowGroup(groupsIn[i].handle);
      if (placed?.group !== groupsIn[i]) continue;
      changeGroup(placed.table, placed.group);
      regrouped.add(placed.table);
    }
    for (let i = 0; i < replaced.length; i++) {
      const { table, before, after, placesBefore } = replaced[i];
      for (const group of before) this.unsettled.delete(group);
      regrouped.add(table);
      // The pages made by the version (one replaced again within the operation is where the
      // pages that replaced it are, replaced too)
      if (after.every((group) => group.data.length === 0)) {
        changeAll(table, 'replacedNone');
        continue;
      }
      changesOf(table);
      for (const group of after) if (table.group(group.handle) === group) changeGroup(table, group);
      // The pages replaced left the table: their rows were after the end of the page before their
      // run, which a count reaches, wherever the pages made by the version are
      for (let b = 0; b < before.length; b++) changeGone(table, before[b], placesBefore[b]);
    }
    for (let i = 0; i < written.length; i++) {
      if ((what[i] & (WROTE_DELETED | WROTE_COUNT)) === 0) continue;
      const placed = this.places.rowGroup(written[i].handle);
      if (placed?.group === written[i]) changeGroup(placed.table, placed.group);
    }
    // The pages a row is read in, before and now (the same pages follow each other)
    let lastBefore = -1;
    let lastNow = -1;
    for (let i = 0; i < mainMoves.length; i += 3) {
      const before = mainMoves[i + 1];
      if (before >= 0 && before !== lastBefore) {
        lastBefore = before;
        changeHandle(before);
      }
      const now = this.ids.mainGroup(mainMoves[i]);
      if (now >= 0 && now !== lastNow) {
        lastNow = now;
        changeHandle(now);
      }
    }
    // A row into or out of the delta is live in the page it is read in, or not any more
    lastNow = -1;
    for (let i = 0; i < deltaMoves.length; i += 4) {
      const now = this.ids.mainGroup(deltaMoves[i]);
      if (now >= 0 && now !== lastNow) {
        lastNow = now;
        changeHandle(now);
      }
    }
    if (!any) return;
    for (const group of this.unsettled) {
      const placed = this.places.rowGroup(group.handle);
      if (placed?.group !== group) {
        this.unsettled.delete(group);
        this.hooks.withdrawDue(group.handle);
      } else if (regrouped.has(placed.table)) {
        this.hooks.withdrawDue(group.handle);
      }
    }
    this.signals.workWaits();
  }

  /**
   * Counts the tables changed that have nothing left to do, a page per step of the budget, and
   * marks their pages that are not cut as their rows are
   */
  advance(budget: TableWorkBudget): void {
    for (const table of [...this.changed.keys()]) {
      if (!budget.canStep()) break;
      if (this.busy(table)) continue;
      let count = this.counts.get(table);
      if (!count) {
        count = this.begin(table);
        this.counts.set(table, count);
      }
      const counting = count;
      const began = clockMs();
      let finished = false;
      for (;;) {
        while (!counting.done && budget.canStep()) {
          budget.step(() => this.countStep(table, counting));
        }
        if (!counting.done) break;
        // Done, or begun again (from a head before, or every row)
        if (this.finish(table, counting)) {
          finished = true;
          break;
        }
      }
      this.spend(counting, began);
      if (!finished) break;
      this.counts.delete(table);
      this.changed.delete(table);
      this.recounts++;
      this.recountRows += counting.rowsRead;
      const runs = [...counting.runs, counting];
      this.lastCount = {
        start: runs[0].start,
        counted: runs.reduce((sum, run) => sum + run.groups.length, 0),
        stopped: counting.stop >= 0,
        whole: counting.whole,
      };
      this.lastRunStarts = runs.map((run) => run.start);
      if (counting.whole === null) this.narrowedRecounts++;
      else
        this.wholeRecounts.set(counting.whole, (this.wholeRecounts.get(counting.whole) ?? 0) + 1);
      this.longestRecountMs = Math.max(this.longestRecountMs, counting.ms);
    }
    if (this.hasWork) this.signals.workWaits();
  }

  /** Adds the time since `began` to a count */
  private spend(count: TableCount, began: number): void {
    const ms = clockMs() - began;
    count.ms += ms;
    this.recountMs += ms;
  }

  /** What the counts did so far (`PageFillStats`) */
  stats(): Pick<
    PageFillStats,
    | 'recounts'
    | 'recountRows'
    | 'narrowedRecounts'
    | 'wholeRecounts'
    | 'wholeReplacedNone'
    | 'wholeCleared'
    | 'wholeMovedDuringCount'
    | 'recountMs'
    | 'longestRecountMs'
  > {
    const by = (reason: WholeReason): number => this.wholeRecounts.get(reason) ?? 0;
    return {
      recounts: this.recounts,
      recountRows: this.recountRows,
      narrowedRecounts: this.narrowedRecounts,
      wholeRecounts: WHOLE_REASONS.reduce((sum, reason) => sum + by(reason), 0),
      wholeReplacedNone: by('replacedNone'),
      wholeCleared: by('cleared'),
      wholeMovedDuringCount: by('movedDuringCount'),
      recountMs: this.recountMs,
      longestRecountMs: this.longestRecountMs,
    };
  }

  /** Whether work is left of a table: new rows, a next version, rows of its delta to take */
  private busy(table: RowTable): boolean {
    return (
      this.hooks.hasNewRows(table) || this.hooks.hasVersion(table) || table.delta.hasFoldable()
    );
  }

  /**
   * A count of a table begun: of every row when the place of what changed is not known, else from
   * the end of a page before the pages changed (`startOf`). The first live row after the end of a
   * page that ended past half of a target is read to see whether it is a cut
   */
  private begin(table: RowTable): TableCount {
    const changes = this.changed.get(table);
    const whole = changes?.whole ?? null;
    const places = changes && whole === null ? placesOfChanges(table, changes, this.bounds) : null;
    const count = newCount(places, whole);
    if (whole === null && !places) {
      // No page changed: nothing to count
      count.done = true;
      return count;
    }
    const start = places ? Math.max(this.startBefore(table, count, places.order[0], 0), 0) : 0;
    this.again(table, count, start);
    return count;
  }

  /**
   * The place of the page a run of a count begins at the head of, before a place changed and after
   * the page at `floor` (`startOf`; -1: none)
   */
  private startBefore(
    table: RowTable,
    count: TableCount,
    place: ChangedPlace,
    floor: number,
  ): number {
    return startOf(
      table,
      place.first,
      floor,
      this.bounds,
      (at) => this.firstLiveAfter(table, at, count),
      pageWork.targetRows,
      pageWork.targetVertices,
    );
  }

  /**
   * The coordinates of the first live row after the page at a place of a table (-1: none), the rows
   * read to it counted as read by a count
   */
  private firstLiveAfter(table: RowTable, place: number, count: TableCount): number {
    for (let g = place + 1; g < table.groupCount; g++) {
      const group = table.groupAt(g);
      for (let r = 0; r < group.data.length; r++) {
        count.rowsRead++;
        if (this.isLive(group, r)) return groupRowVertices(group, r);
      }
    }
    return -1;
  }

  /**
   * A count begun again from the head of a page (what it counted is let go of), with the bounds the
   * count before left at that head
   */
  private again(table: RowTable, count: TableCount, start: number): void {
    count.runs = [];
    count.next = 0;
    count.last = Number.NEGATIVE_INFINITY;
    this.runFrom(table, count, start);
  }

  /** A run of a count begun at the head of a page, with the bounds the count before left there */
  private runFrom(table: RowTable, count: TableCount, start: number): void {
    const before = start > 0 ? this.bounds.get(table.groupAt(start - 1)) : undefined;
    count.start = start;
    count.before = before ?? TABLE_HEAD;
    count.groups = [];
    count.vertices = [];
    count.hashes = [];
    count.ends = [];
    count.anchor = 0;
    count.stop = -1;
    count.done = start >= table.groupCount;
  }

  /**
   * Counts the next page of a count. Once it passed the places changed it came to, at a page it may
   * stop at the head of, it counts the first live row of the page alone, and stops when the rows
   * counted cut there (`stopAt`); else it counts the rest of the page
   */
  private countStep(table: RowTable, count: TableCount): void {
    const at = count.start + count.groups.length;
    if (at >= table.groupCount) {
      count.done = true;
      return;
    }
    const group = table.groupAt(at);
    const places = count.whole === null ? count.places : null;
    let from = 0;
    if (places) {
      const { order } = places;
      while (count.next < order.length && order[count.next].first <= at) {
        count.last = Math.max(count.last, order[count.next++].last);
      }
    }
    if (
      places &&
      at > count.last &&
      count.groups.length > 0 &&
      mayStopAt(group, this.bounds, places.changed)
    ) {
      const head = count.vertices.length;
      from = this.countRows(count, group, 0, true);
      if (count.vertices.length > head && this.cutsAt(count, head) && this.stopAt(table, count)) {
        return;
      }
    }
    this.countRows(count, group, from, false);
    count.groups.push(group);
    count.ends.push(count.vertices.length);
    if (at === table.groupCount - 1) count.done = true;
  }

  /**
   * Stops the run of a count at the head of the page whose first live row it counted last: the
   * count is done when no place changed is left after it, else a run begins before the next one
   * (`startOf`, from the page stopped at). When none can begin after the head of that page, the
   * run does not stop, and that place is counted in it
   *
   * @returns whether the run stopped
   */
  private stopAt(table: RowTable, count: TableCount): boolean {
    const { order } = count.places as ChangedPlaces;
    const at = count.start + count.groups.length;
    let start = -1;
    if (count.next < order.length) {
      start = this.startBefore(table, count, order[count.next], at);
      if (start < 0) {
        count.last = Math.max(count.last, order[count.next++].last);
        return false;
      }
    }
    count.groups.push(table.groupAt(at));
    count.ends.push(count.vertices.length);
    count.stop = count.groups.length - 1;
    if (start < 0) {
      count.done = true;
      return true;
    }
    count.runs.push({
      start: count.start,
      before: count.before,
      groups: count.groups,
      vertices: count.vertices,
      hashes: count.hashes,
      ends: count.ends,
      stop: count.stop,
    });
    this.runFrom(table, count, start);
    return true;
  }

  /**
   * Whether the rows counted cut at a place among them, the rows after them not known (the row
   * after the place counted, so that a cut by a limit is seen). The cuts are found from the anchor
   * of the count: when they do not, the last cut found before the rows' end is the anchor from then
   * on. The head of the rows of a count that began at the end of a page is a cut (`startOf` saw it
   * with the first live row after that end): a place there, after pages of no live row, is that cut
   */
  private cutsAt(count: TableCount, head: number): boolean {
    if (head === 0) return count.start > 0;
    const n = count.vertices.length;
    const from = count.anchor;
    if (head <= from) return false;
    const cuts = pageCuts(
      {
        length: n - from,
        vertices: count.vertices.slice(from),
        hashes: count.hashes.slice(from),
        live: null,
      },
      pageWork.targetRows,
      pageWork.targetVertices,
      'unknown',
    );
    for (let k = 0; k < cuts.length; k++) {
      const at = from + cuts[k];
      if (at === head) return true;
      if (at < n) count.anchor = at;
    }
    return false;
  }

  /**
   * Ends a count done: begins it again of every row when a page counted moved meanwhile, by an
   * operation whose record was not told to the counts before (none does: a count goes on in an
   * operation of its own, `TablesStore.rebuild`; a guard of that order); else marks the pages
   * counted, and makes due the pages marked of the table. A count that came to the end of the
   * table ends there: the end of the table moves no cut before it
   *
   * @returns false when the count is begun again
   */
  private finish(table: RowTable, count: TableCount): boolean {
    if (count.whole === null && !count.places) {
      this.markDueOf(table);
      if (pageWork.checkNarrowed) this.checkNarrowed(table, []);
      return true;
    }
    const runs = [...count.runs, count];
    for (const run of runs) {
      for (let i = 0; i < run.groups.length; i++) {
        if (table.groupAt(run.start + i) !== run.groups[i]) {
          count.whole = 'movedDuringCount';
          this.again(table, count, 0);
          return false;
        }
      }
    }
    for (const run of runs) {
      const atEnd = run.stop < 0;
      const head = atEnd ? run.vertices.length : run.ends[run.stop - 1];
      const cuts = pageCutEnds(
        {
          length: head,
          vertices: atEnd ? run.vertices : run.vertices.slice(0, head),
          hashes: atEnd ? run.hashes : run.hashes.slice(0, head),
          live: null,
        },
        pageWork.targetRows,
        pageWork.targetVertices,
        'tableEnd',
      );
      this.markCounted(table, run, markedOf(run), cuts, atEnd);
    }
    this.markDueOf(table);
    if (pageWork.checkNarrowed && count.whole === null) this.checkNarrowed(table, runs);
    return true;
  }

  /**
   * Marks the pages counted before the place `marked` that are not one of the pages cut (a page
   * without a live row too, but for the only page of a table), and keeps their bounds; the page
   * stopped at keeps its own, its head a cut as seen
   */
  private markCounted(
    table: RowTable,
    count: CountRun,
    marked: number,
    cuts: PageCutEnds,
    atEnd: boolean,
  ): void {
    const { groups, ends: groupEnds } = count;
    const settled = settledOf(groupEnds, marked, cuts.ends, table.groupCount === 1);
    for (let g = 0; g < marked; g++) {
      const group = groups[g];
      group.unsettled = !settled[g];
      if (settled[g]) {
        this.unsettled.delete(group);
        // Made due by a count before, of pages since cut as the rows
        this.hooks.withdrawDue(group.handle);
      } else {
        this.unsettled.add(group);
      }
    }
    // The head the count began at is the head of the table, or a cut still but when no live row
    // follows it (the count came to the end of the table): it is the end of the live rows of the
    // table then, no cut. The head of the page stopped at is a cut, as seen: a page counted whose
    // head is at the same place (no live row of its own) has the same head
    const head = count.start === 0 ? 'table' : count.vertices.length === 0 ? 'none' : 'cut';
    const bounds = boundsOf(
      groupEnds,
      marked,
      cuts,
      count.vertices,
      { ...count.before, head },
      !atEnd,
    );
    for (let g = 0; g < marked; g++) this.bounds.set(groups[g], bounds[g]);
  }

  /** Makes due the pages marked of a table, counted or not */
  private markDueOf(table: RowTable): void {
    for (const group of this.unsettled) {
      if (table.group(group.handle) === group) this.hooks.markDue(group.handle);
    }
  }

  /**
   * Throws when a page of a table is marked otherwise than a count of every row of it marks it, or
   * a page holds other bounds (its head, the kind of its end and the page that ends there), after a
   * count of the rows around the pages changed (`pageWork.checkNarrowed`): the error names the
   * table, the pages each run counted, the pages marked otherwise and the pages whose bounds are
   * otherwise
   */
  private checkNarrowed(table: RowTable, runs: readonly CountRun[]): void {
    const all = newCount(null, null);
    for (let g = 0; g < table.groupCount; g++) {
      const group = table.groupAt(g);
      this.countRows(all, group, 0, false);
      all.groups.push(group);
      all.ends.push(all.vertices.length);
    }
    const cuts = pageCutEnds(
      { length: all.vertices.length, vertices: all.vertices, hashes: all.hashes, live: null },
      pageWork.targetRows,
      pageWork.targetVertices,
      'tableEnd',
    );
    const settled = settledOf(all.ends, all.groups.length, cuts.ends, table.groupCount === 1);
    const otherwise: number[] = [];
    for (let g = 0; g < all.groups.length; g++) {
      if (all.groups[g].unsettled === settled[g]) otherwise.push(g);
    }
    // The bounds of every page, as a count of every row leaves them. A page out of the runs of
    // pages counted (the page each stopped at in them) that holds none is left out: it is counted
    // as changed
    const bounds = boundsOf(all.ends, all.groups.length, cuts, all.vertices, TABLE_HEAD, false);
    const boundsOtherwise: number[] = [];
    const counted = new Set(runs.flatMap((run) => run.groups));
    for (let g = 0; g < all.groups.length; g++) {
      const held = this.bounds.get(all.groups[g]);
      if (held === undefined && !counted.has(all.groups[g])) continue;
      if (!sameBounds(held, bounds[g])) boundsOtherwise.push(g);
    }
    if (otherwise.length === 0 && boundsOtherwise.length === 0) return;
    const read = runs.map((run) => `${run.start} to ${run.start + markedOf(run)}`).join(', ');
    const stopped = runs.length > 0 && runs[runs.length - 1].stop >= 0 ? ', stopped' : '';
    throw new KasaneError(
      'invalidState',
      `PageFills: the count of ${table.tableId} of the pages ${read || '0 to 0'} (of ${table.groupCount}${stopped}) marks the pages ${otherwise.join()} and the bounds of the pages ${boundsOtherwise.join()} otherwise than a count of every row`,
    );
  }

  /**
   * Counts the live rows of a page from a row (to its end, or to its first live row from there
   * alone), and returns the row after the last read
   */
  private countRows(count: TableCount, group: RowGroup, from: number, first: boolean): number {
    const data = group.data;
    let r = from;
    while (r < data.length) {
      const live = this.isLive(group, r);
      if (live) {
        count.vertices.push(groupRowVertices(group, r));
        count.hashes.push(data.idHashes[r]);
      }
      r++;
      if (live && first) break;
    }
    count.rowsRead += r - from;
    return r;
  }

  /**
   * Whether a row of a page is live: not deleted, read there (not a copy left of a row read
   * elsewhere), and not read from the delta
   */
  private isLive(group: RowGroup, row: number): boolean {
    if ((group.data.flags[row] & ROW_FLAG_DELETED) !== 0) return false;
    const handle = group.data.rows[row];
    return this.ids.mainGroup(handle) === group.handle && this.ids.deltaTable(handle) < 0;
  }

  /** The live rows of a page */
  private liveRowsOf(group: RowGroup): number {
    let count = 0;
    for (let r = 0; r < group.data.length; r++) if (this.isLive(group, r)) count++;
    return count;
  }

  /**
   * The pages a next version of a group due takes (null while one of them is locked by another
   * version): from a cut (the end of the page before when it is not marked, the head of the table,
   * or the head of the run of pages marked before the group), the group and the pages marked that
   * follow it, until they hold `pageWork.recutRunRows` live rows (one page at least); and what
   * follows the last. Pages without a live row are taken with live rows, so that their rows join
   * a page: when the run of pages marked holds none, from the page before it (it holds some: it is
   * not marked), or, at the head of the table, with the pages that follow it until one holds some
   */
  inputOf(table: RowTable, group: RowGroup): RecutInput | null {
    checkRecutRunRows();
    const at = table.orderOf(group.handle);
    if (at < 0) return null;
    const count = table.groupCount;
    let head = at;
    while (head > 0 && table.groupAt(head - 1).unsettled) head--;
    let last = at;
    while (group.unsettled && last + 1 < count && table.groupAt(last + 1).unsettled) last++;
    let live = false;
    for (let g = head; g <= last && !live; g++) live = this.liveRowsOf(table.groupAt(g)) > 0;
    if (!live && head > 0) head--;
    const groups: RowGroup[] = [];
    let rows = 0;
    for (let g = head; g < count; g++) {
      const next = table.groupAt(g);
      if (g > head && rows >= pageWork.recutRunRows) break;
      if (g > at && !next.unsettled && rows > 0) break;
      if (this.hooks.locked(next.handle)) return null;
      groups.push(next);
      rows += this.liveRowsOf(next);
    }
    return { groups, end: this.endOf(table, head + groups.length - 1) };
  }

  /**
   * The pages of a next version with the page after its last (`'full'` when they hold
   * `pageWork.recutRunRows` live rows already, or there is none; null while it is locked by
   * another version)
   */
  nextInput(table: RowTable, input: RecutInput): RecutInput | 'full' | null {
    const last = table.orderOf(input.groups[input.groups.length - 1].handle);
    if (last < 0 || last + 1 >= table.groupCount) return 'full';
    let rows = 0;
    for (const group of input.groups) rows += this.liveRowsOf(group);
    if (rows >= pageWork.recutRunRows) return 'full';
    const next = table.groupAt(last + 1);
    if (this.hooks.locked(next.handle)) return null;
    return { groups: [...input.groups, next], end: this.endOf(table, last + 1) };
  }

  /** What follows the page at a place of a table */
  private endOf(table: RowTable, last: number): PageCutEnd {
    if (last === table.groupCount - 1) return 'tableEnd';
    return table.groupAt(last + 1).unsettled ? 'unknown' : 'tableEnd';
  }
}

/**
 * Throws when the rows cut again at once (`pageWork.recutRunRows`) are fewer than the targets of
 * now need for a run of pages cut again to settle (`readyCutRows`: see `RECUT_RUN_ROWS`). Not
 * checked when the bound is not a safe integer (targets made unbounded)
 */
function checkRecutRunRows(): void {
  const least = readyCutRows(pageWork.targetRows);
  if (Number.isSafeInteger(least) && pageWork.recutRunRows < least) {
    throw new RangeError(
      `PageFills: the rows cut again at once (${pageWork.recutRunRows}) are fewer than ${least}, the row limit of a page and one`,
    );
  }
}

/**
 * The number of coordinates of a row of a page, which the rows are cut into pages by, with the
 * geometry written in place of it (`RowGroup.geometries`)
 *
 * @internal
 */
export function groupRowVertices(group: RowGroup, row: number): number {
  const written = group.geometries?.geometry(row);
  if (!written) return vertexCountOf(group.data, row);
  return written.vertexStart(1) - written.vertexStart(0);
}

/** A count of a table, nothing counted yet, from the head of the table */
function newCount(places: ChangedPlaces | null, whole: WholeReason | null): TableCount {
  return {
    start: 0,
    before: TABLE_HEAD,
    places,
    whole,
    groups: [],
    vertices: [],
    hashes: [],
    ends: [],
    stop: -1,
    runs: [],
    next: 0,
    last: Number.NEGATIVE_INFINITY,
    anchor: 0,
    done: false,
    rowsRead: 0,
    ms: 0,
  };
}

/** The pages a run of a count marks: those before the page it stopped at, or every one */
function markedOf(run: CountRun): number {
  return run.stop >= 0 ? run.stop : run.groups.length;
}

/**
 * Whether each of the first `count` pages counted is one of the pages cut: it holds a live row, it
 * begins at a cut (or the head of the count) and ends at the next one; the only page of a table is
 * one when it holds every live row, or none
 *
 * @param groupEnds The live rows counted at the end of each page
 * @param cuts The ends of the pages cut, among the rows counted
 * @param sole Whether the table holds one page
 */
function settledOf(
  groupEnds: readonly number[],
  count: number,
  cuts: Int32Array,
  sole: boolean,
): boolean[] {
  const out: boolean[] = [];
  let k = 0;
  let start = 0;
  for (let g = 0; g < count; g++) {
    const end = groupEnds[g];
    while (k < cuts.length && cuts[k] <= start) k++;
    const fromCut = start === 0 || (k > 0 && cuts[k - 1] === start);
    out.push(
      sole
        ? end === 0 || (cuts.length === 1 && cuts[0] === end)
        : end > start && fromCut && k < cuts.length && cuts[k] === end,
    );
    start = end;
  }
  return out;
}
