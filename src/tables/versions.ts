// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The next versions of the row groups (`GroupVersions`)
 *
 * A row group never changes its shape: a row of it placed elsewhere, a new row in its range, its
 * values written in place past a limit, its rows moved far, are kept beside it (the delta, the
 * overrides, the marks of the moved rows) until the next version of the group takes them. The
 * next version is the rows that stay of the groups it takes and the rows of the delta whose keys
 * fall in their range and the gaps around them, merged in the order of the table (`mergePageData`,
 * on the main thread or in the Worker of the host). The groups it takes start at a cut and run
 * over the groups marked as not cut as the rows of the table are (`PageFills.inputOf`); the rows
 * are put in their order and cut here (`pageCuts`, around the targets of `pageWork`), on the main
 * thread, and the merge is given the ends of its pages.
 *
 * A version goes through: started (its groups locked, the write mark it takes the rows of the
 * delta up to kept), built (its columns are made), uploaded (every side that draws the rows
 * has its GPU side, `GroupVersionReceiver`), and swapped. The swap replaces the groups in one
 * step, in the pass before the main one of the frame its GPU side is up in: the rows it took
 * leave the delta, the values written in place of its groups since it started are written again
 * into it, and the copies of the state of its rows are made again. Until then the groups it
 * replaces are read and drawn.
 *
 * A row moved from a group A to a group B is in the next version of B before A has its next
 * version when B goes first: there it waits (its copy in B is hidden and not read, the row is
 * read from the delta) until A has its next version, which hands the row to B. Each group is
 * replaced on its own, whatever order they go in.
 */

import type { BBox } from '../bbox-type.js';
import type { CoordinateSystem } from '../coordinate-system.js';
import { pageCuts } from '../row-blocks/page-cuts.js';
import { type FreshPageValues, rebuildReads } from '../row-blocks/page-values.js';
import {
  blockTransferList,
  type RowInput,
  type TablesWorkerBuildOptions,
} from '../row-blocks/row-group-builder.js';
import {
  mergePageData,
  type PageDataMerge,
  type PageMerge,
  vertexCountOf,
} from '../row-blocks/row-group-merge.js';
import { type Page, type PageData, ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import { compareRowKeys } from '../row-blocks/row-keys.js';
import { clockMs, type PageFillStats, pageWork, type RecutInput } from './page-fills.js';
import { createRowGroup, type RowGroup } from './row-group.js';
import type { RowTable } from './row-table.js';
import type { TableColumns } from './row-values.js';
import type { RowsChange } from './tables-writer.js';
import type { GroupRef, RowGroupHandle, RowRef, TableWorkBudget } from './types.js';
import { pagesAnswered } from './worker-answers.js';

/**
 * The work the tables hand to a Worker of their user: the builder and the merge of the pages,
 * run there on copies of the columns. What is handed over can be posted as it is: it holds no
 * function, so the Worker gives the builder what the user of the tables declares (the columns,
 * the dimensions of the rows, the system of the coordinates)
 *
 * What a call is given is read by the tables still: it is copied to the Worker (`postMessage`
 * without a transfer list), not moved. A call always answers: with the pages of exactly the rows
 * given, made with the same version of this package, or with a refusal (a rejection, a throw, or
 * anything else than pages of as many rows, with the columns of the tables and an entry of each for
 * every row). Rows refused are not lost: the refusal is written to the console, and the tables
 * merge or build the same rows on the main thread, within the budget of the frames, then hand their
 * next work to the Worker again. The contents of the pages are not checked: pages of other rows or
 * values than those given are taken as they are, or fail where they are read. The tables wait for a
 * call that never answers: a Worker that stopped is to be told as a rejection
 */
export interface TablesWorker {
  /** Merges rows of pages: the rebuilt pages */
  merge(merge: PageMerge): Promise<Page[]>;
  /** Builds rows into pages: many new rows written at once */
  build(rows: readonly RowInput[], options: TablesWorkerBuildOptions): Promise<Page[]>;
}

/**
 * The frames the changes of a group are gathered for before its next version starts (a first
 * estimate, to be set from measured data). It decides when the work is done, not where the rows are
 * cut
 *
 * @internal
 */
export const VERSION_WAIT_FRAMES = 2;

/**
 * The rows a next version is merged with on the main thread at most; larger ones go to the
 * Worker of the host when it has one (set from measured data: at 8,192 a version of 6,335 rows of
 * lines took more than 130 ms on the main thread). It decides where the work is done, not where the
 * rows are cut
 *
 * @internal
 */
export const FOLD_INLINE_ROWS = 4096;

/**
 * What a test sets of the versions: the rows a next version is merged with on the main thread at
 * most (`inlineRows`, `FOLD_INLINE_ROWS`)
 *
 * @internal
 */
export const versionWork = { inlineRows: FOLD_INLINE_ROWS };

/**
 * The bytes the versions started and not swapped yet may hold together (a whole-table change
 * goes a group at a time within it)
 *
 * @internal
 */
export const PENDING_VERSION_BYTES = 64 * 1024 * 1024;

/** The bytes a row of a version is counted as (a polygon of 5 corners) */
const ROW_BYTES = 342;

/**
 * The share of the rows of a group moved since it was built past which the group is due for its
 * next version
 *
 * @internal
 */
export const MOVED_ROWS_SHARE = 1 / 8;

/** The number of moved rows a group always keeps before it is due */
const MOVED_ROWS_MIN = 64;

/** Where a version is in its life */
export type GroupVersionStatus = 'building' | 'built' | 'uploaded' | 'swapped' | 'dropped';

/**
 * A next version of row groups of a table
 */
export interface GroupVersion {
  /** The number of the rebuild */
  readonly id: number;
  /** The table */
  readonly table: RowTable;
  /** The groups it replaces, in their order (none for the first group of a table) */
  readonly replaces: readonly RowGroup[];
  /** The groups of the version once built */
  groups: RowGroup[] | null;
  /**
   * The write mark when it started: it takes the rows of the delta last written up to it (but the
   * ones in `stays`)
   */
  readonly deltaMark: number;
  /**
   * The rows of the delta that stay there when it is swapped in, whatever their marks: written
   * or come in since it started, under its mark
   */
  readonly stays: Set<RowRef>;
  /**
   * The groups its rows name, and the versions of their keys it was made with (a
   * version whose rows are in the order of other keys is dropped)
   */
  readonly keys: ReadonlyMap<GroupRef, number>;
  /**
   * Whether it takes the rows of the deltas in its range (a next version), or only puts the rows
   * of its groups in another order (a reorder of groups)
   */
  readonly takesDelta: boolean;
  /** The keys of groups the swap puts in (a reorder; null for none) */
  readonly orders: ReadonlyMap<GroupRef, string> | null;
  /**
   * The group of `replaces` each of its groups is cut from (a reorder: its copies of rows keep
   * what they are there; null for a next version)
   */
  readonly cutFrom: readonly RowGroup[] | null;
  /** How far it is */
  status: GroupVersionStatus;
  /**
   * Whether it went in without waiting for part of its GPU side (a side that draws the rows in
   * parts, a draped drawing: what it does not wait for keeps its old copy until it is made)
   */
  partial: boolean;
  /** The values written in place of the rows of its groups since it started, in their order */
  readonly log: InPlaceEntry[];
  /** The rows deleted it leaves out (nothing keeps them), of its groups and of the delta */
  readonly dropped: RowRef[];
  /** The rows of the delta it takes: none for a reorder */
  readonly took: readonly RowRef[];
}

/** A write in place of a row of a group whose next version is being made */
export interface InPlaceEntry {
  /** The row */
  readonly handle: RowRef;
  /** The fields written */
  readonly fields: ReadonlyMap<string, unknown>;
  /** Whether the row is deleted once written */
  readonly deleted: boolean;
}

/**
 * A side that draws the rows: the versions wait for its GPU side before they are swapped
 */
export interface GroupVersionReceiver {
  /**
   * Whether the GPU side of a version built is up: `true`, `'partial'` when the side does not
   * wait for part of it, or `false`
   */
  uploaded(version: GroupVersion): boolean | 'partial';
  /** The version replaced its groups */
  swapped(version: GroupVersion): void;
  /** The version was dropped (its groups are not replaced) */
  dropped(version: GroupVersion): void;
}

/**
 * What the versions read and write of the tables
 *
 * @internal
 */
export interface VersionHost {
  /** The tables */
  tables(): Iterable<RowTable>;
  /** The write mark the rows written now are stamped with (`write-marks.ts`) */
  readonly writeMark: number;
  /** The handle a new group gets */
  nextGroupHandle(): RowGroupHandle;
  /** Whether the row of a handle has a copy in a delta */
  inDelta(handle: RowRef): boolean;
  /** Whether a next version leaves a row out: deleted, and nothing keeps it */
  drops(handle: RowRef, group: RowGroup, row: number): boolean;
  /** The group of the copy of the row of a handle read in a group (-1 for none) */
  mainGroup(handle: RowRef): RowGroupHandle;
  /** The columns of the rows, as the tables declare them (what a merge is given) */
  readonly columns: TableColumns;
  /** The dimensions of the rows a merge takes, as it takes them (`PageMerge.rowDimensionMasks`) */
  rowDimensions(merge: PageDataMerge): Uint8Array | undefined;
  /**
   * The values of a row with what was written in place, as the builder takes them (the values its
   * page keeps made for the rows built again together, `reads`)
   */
  rowInput(group: RowGroup, row: number, reads: FreshPageValues): RowInput;
  /**
   * Whether the id of the row of a handle is forgotten: the row is not built again (a new row may
   * hold its id), and is taken as it is
   */
  forgotten(handle: RowRef): boolean;
  /**
   * Builds rows of a table into one row group, numbered and with their handles (null for none)
   */
  buildRows(table: RowTable, inputs: readonly RowInput[]): PageData | null;
  /** The system of the coordinates of the rows */
  readonly coordinates: CoordinateSystem;
  /** Puts the groups of a version in place of the ones it replaces (see `GroupVersions.swap`) */
  swapIn(version: GroupVersion, waiting: WaitingCopies): RowsChange | null;
  /** Counts the styles of the rows of groups as used (or not any more) */
  retainStyles(data: PageData, count: 1 | -1): void;
  /**
   * Counts the styles of the rows a merge takes as used: the numbers they have now, kept until
   * `releaseStyles` (null when the tables keep no style)
   */
  keepStyles(merge: PageDataMerge): Uint32Array | null;
  /** Counts the numbers of styles `keepStyles` kept as not used any more */
  releaseStyles(numbers: Uint32Array | null): void;
  /** Checks a page the Worker merged before anything is changed for it (`checkAnsweredPage`) */
  checkMerged(data: PageData): void;
  /** The Worker of the host (none: everything on the main thread) */
  readonly worker: TablesWorker | undefined;
  /** Asks for a frame (work is left) */
  requestWork(): void;
  /** A version ended: it was swapped in or dropped */
  ended(): void;
  /** Reports a version that went wrong (there is no caller to throw to) */
  report(error: unknown): void;
  /**
   * The groups the next version of a group due takes, and what follows them (null while one of
   * them is locked: `PageFills.inputOf`)
   */
  recutInput(table: RowTable, group: RowGroup): RecutInput | null;
  /**
   * The groups of a next version with the group after its last (`'full'`: no more; null while
   * that one is locked: `PageFills.nextInput`)
   */
  nextRecutInput(table: RowTable, input: RecutInput): RecutInput | 'full' | null;
}

/**
 * The copies of rows waiting in a group for the next version of the group they are read in: by
 * handle, the group and the row. A copy waits while the row is the row of the delta of the table of
 * its group as the version that made the copy took it, and is read in another group: written, or
 * come in again, the row of the delta is not the copy any more, and the copy goes
 *
 * @internal
 */
export type WaitingCopies = Map<RowRef, { group: RowGroup; row: number }>;

/**
 * The next versions of the row groups of the tables
 *
 * @internal
 */
export class GroupVersions {
  /** The versions started and not swapped or dropped */
  private readonly pending = new Map<number, GroupVersion>();
  /** The version each group being replaced is locked by */
  private readonly locked = new Map<RowGroupHandle, GroupVersion>();
  /** The groups due for their next version, with the frame they were first seen due in */
  private readonly due = new Map<RowGroupHandle, number>();
  /**
   * The groups of `due` made due by something other than the rows of the deltas (`markDue`): the
   * others are due only while a row of a delta asks for their next version, found again in every
   * frame (`findDue`)
   */
  private readonly marked = new Set<RowGroupHandle>();
  /** The groups the rows of the deltas no version pending takes made due in the frame (`findDue`) */
  private readonly found = new Set<RowGroupHandle>();
  /**
   * The groups whose rows of the deltas a version pending of other groups takes (the rows of a
   * gap), found again in every frame (`findDue`): due of no other cause, they keep their marks and
   * wait for that version to end. It may hold groups that are not due, which nothing asks about.
   * The groups a version started in the frame took such rows of are added at its start
   * (`startGroups`), even when other rows make them due: they wait for the rest of the frame (or of
   * the pass of `flushVersions`), and the next `findDue` keeps them only if those rows are their
   * only cause
   */
  private readonly held = new Set<RowGroupHandle>();
  /**
   * The rows of the deltas a version pending takes, and that version: they make due none of its
   * groups (they hold them once it is in), and the other groups they would make due wait for it to
   * end. A row written or come in again since is not taken any more (`rowChanged`)
   */
  private readonly takenBy = new Map<RowRef, GroupVersion>();
  /**
   * The groups due because their pages are not cut as the rows of their table (`markRecut`), with
   * the frame they were marked in: kept apart, as they are withdrawn once their table changes
   */
  private readonly recutDue = new Map<RowGroupHandle, number>();
  /** The groups whose next version goes first (the frames cut them too much) */
  private readonly urged = new Set<RowGroupHandle>();
  /**
   * The groups of the versions the Worker refused (`TablesWorker`), until their next version
   * starts or they leave their table: that version is merged on the main thread, so that the work
   * ends though the Worker refuses every time
   */
  private readonly refused = new Set<RowGroupHandle>();
  /** The tables whose first groups (a version of no group) the Worker refused, likewise */
  private refusedTables = new WeakSet<RowTable>();
  private readonly receivers = new Set<GroupVersionReceiver>();
  readonly waiting: WaitingCopies = new Map();
  private frame = 0;
  private nextId = 1;
  /** The versions swapped (diagnostics) */
  swapped = 0;
  /** The bytes the versions held at once may take (`PENDING_VERSION_BYTES`) */
  pendingBytesLimit = PENDING_VERSION_BYTES;
  /** The most versions held at once so far (diagnostics) */
  mostPending = 0;
  /** The time the last merge on the main thread took (ms) */
  lastMergeMs = 0;
  /** What the versions that take the rows of the deltas did (`PageFillStats`) */
  private readonly fillStats = {
    versions: 0,
    versionRows: 0,
    recuts: 0,
    recutRows: 0,
    versionMs: 0,
    longestVersionMs: 0,
    mostVersionBytes: 0,
  };
  /**
   * The time of the main thread each of those versions pending took so far (ms), and the bytes of
   * its pages once built
   */
  private readonly spent = new Map<number, { ms: number; bytes: number }>();
  /** The bytes of the pages of the versions built and pending */
  private heldBytes = 0;

  constructor(private readonly host: VersionHost) {}

  /** What the versions that take the rows of the deltas did so far (`PageFillStats`) */
  stats(): Pick<
    PageFillStats,
    | 'versions'
    | 'versionRows'
    | 'recuts'
    | 'recutRows'
    | 'versionMs'
    | 'longestVersionMs'
    | 'mostVersionBytes'
  > {
    return { ...this.fillStats };
  }

  /** Whether a version is started and not swapped, a group is due, or a delta has rows */
  get hasWork(): boolean {
    if (this.pending.size > 0 || this.due.size > 0 || this.recutDue.size > 0) return true;
    for (const table of this.host.tables()) if (table.delta.hasFoldable()) return true;
    return false;
  }

  /** The versions built and waiting for the GPU side, of a table (of every table when omitted) */
  built(table?: RowTable): GroupVersion[] {
    const out: GroupVersion[] = [];
    for (const version of this.pending.values()) {
      if (version.status !== 'built' && version.status !== 'uploaded') continue;
      if (!table || version.table === table) out.push(version);
    }
    return out;
  }

  /** Whether a version of the groups of a table is pending (it may hold rows of its delta) */
  hasPending(table: RowTable): boolean {
    for (const version of this.pending.values()) if (version.table === table) return true;
    return false;
  }

  /** The version a group is locked by (undefined when none) */
  lockOf(group: RowGroupHandle): GroupVersion | undefined {
    return this.locked.get(group);
  }

  /** Adds a side that draws the rows; returns the function that takes it out */
  attach(receiver: GroupVersionReceiver): () => void {
    this.receivers.add(receiver);
    return () => {
      this.receivers.delete(receiver);
    };
  }

  /** Marks groups due for their next version first (the frames cut them too much) */
  urge(groups: Iterable<RowGroupHandle>): void {
    for (const group of groups) this.urged.add(group);
    this.host.requestWork();
  }

  /** Marks a group due for its next version (whatever the rows of the deltas) */
  markDue(group: RowGroupHandle): void {
    this.marked.add(group);
    if (!this.due.has(group)) this.due.set(group, this.frame);
  }

  /** Lets go of every mark of due of a group (its next version started, or it left its table) */
  private unmark(group: RowGroupHandle): void {
    this.due.delete(group);
    this.marked.delete(group);
    this.refused.delete(group);
  }

  /** Marks a group due because its page is not cut as the rows of its table */
  markRecut(group: RowGroupHandle): void {
    if (!this.recutDue.has(group)) this.recutDue.set(group, this.frame);
  }

  /** Withdraws the mark of `markRecut` of a group (its table changed since: it is counted again) */
  withdrawRecut(group: RowGroupHandle): void {
    this.recutDue.delete(group);
  }

  /**
   * Records a write in place of a row of a group being replaced, to write it again into the
   * next version when it is swapped in
   */
  logWrite(group: RowGroupHandle, entry: InPlaceEntry): void {
    this.locked.get(group)?.log.push(entry);
  }

  /**
   * A row of a delta was written, or came in, under a mark: the versions started under the same
   * mark leave it in the delta (the rows written in later frames have later marks), and the copy of
   * it waiting goes, whatever the mark (the row of the delta is not the copy any more). Called for
   * each row of a delta stamped: the versions are visited without an object made (no iterator, no
   * function), and none when none is pending
   */
  rowChanged(handle: RowRef, mark: number): void {
    if (this.pending.size > 0) {
      this.changedRow = handle;
      this.changedMark = mark;
      this.pending.forEach(this.keepChanged);
      this.takenBy.delete(handle);
    }
    this.waiting.delete(handle);
  }

  /** The row of a delta changed and its mark, while the versions are visited (`rowChanged`) */
  private changedRow = -1;
  private changedMark = 0;
  /** Leaves the row changed in the delta for a version started under its mark (`rowChanged`) */
  private readonly keepChanged = (version: GroupVersion): void => {
    if (version.deltaMark === this.changedMark) version.stays.add(this.changedRow);
  };

  /**
   * Starts the next versions of the groups due, and builds them on the main thread within the
   * budget (a large one in the Worker of the host). Without a side that draws the rows, a
   * version built is swapped at once
   *
   * @param wait Whether the changes are gathered for a few frames first (false: start every
   *   version due now, the hosts without frames and the tests)
   */
  advance(budget: TableWorkBudget, wait = true): void {
    this.frame++;
    this.findDue();
    const entries = [...this.due];
    for (const entry of this.recutDue) if (!this.due.has(entry[0])) entries.push(entry);
    const order = entries.sort(([a, af], [b, bf]) => {
      const urgent = Number(this.urged.has(b)) - Number(this.urged.has(a));
      return urgent !== 0 ? urgent : af - bf;
    });
    for (const [handle, since] of order) {
      if (!budget.canStep()) break;
      // The changes are gathered for the groups due of a change only: a table is counted, and its
      // pages made due, once no work of it is left, so what made them due is gathered already
      const gathers = this.due.has(handle) && !this.urged.has(handle);
      if (wait && gathers && this.frame - since < VERSION_WAIT_FRAMES) continue;
      if (this.locked.has(handle) || this.waitsForRows(handle)) continue;
      const located = this.findGroup(handle);
      if (!located) {
        this.unmark(handle);
        this.recutDue.delete(handle);
        continue;
      }
      // While a reorder of the table waits, the keys of its groups are going to
      // change: the rows of the deltas written meanwhile are placed by the keys written, which a
      // version made now would read by the keys before. It is made once the reorder is in
      if (this.reorders(located.table).length > 0) continue;
      // The groups it takes, from a cut (none while one of them is locked: it waits)
      const input = this.host.recutInput(located.table, located.group);
      if (!input) continue;
      let rows = 0;
      for (const group of input.groups) rows += group.data.length;
      if (this.pendingBytes() + rows * ROW_BYTES > this.pendingBytesLimit) {
        // The ones started are swapped first
        if (this.pending.size > 0) break;
      }
      budget.step(() => this.startGroups(located.table, input));
    }
    // The first group of a table that has only rows of its delta
    for (const table of this.host.tables()) {
      if (table.groupCount > 0 || !table.delta.hasFoldable() || !budget.canStep()) continue;
      if ([...this.pending.values()].some((v) => v.table === table)) continue;
      budget.step(() => this.startGroups(table, { groups: [], end: 'tableEnd' }));
    }
    if (this.receivers.size === 0) this.swapReady();
    if (this.hasWork) this.host.requestWork();
  }

  /**
   * Swaps in the versions built whose GPU side every side that draws the rows has (called in
   * the pass before the main one, after the uploads)
   *
   * @returns The rows the swaps wrote (null when none was swapped)
   */
  swapReady(): RowsChange[] {
    const out: RowsChange[] = [];
    for (const version of [...this.pending.values()]) {
      if (version.status !== 'built' && version.status !== 'uploaded') continue;
      let partial = false;
      let ready = true;
      for (const receiver of this.receivers) {
        const answer = receiver.uploaded(version);
        if (answer === false) ready = false;
        if (answer === 'partial') partial = true;
      }
      if (!ready) continue;
      version.status = 'uploaded';
      version.partial = partial;
      const change = this.swap(version);
      if (change) out.push(change);
    }
    return out;
  }

  /**
   * Drops every version started, and forgets the groups due and the copies waiting (the rows are
   * taken out of the tables): a version a Worker is building is not taken in when it comes back
   */
  clear(): void {
    for (const version of [...this.pending.values()]) this.drop(version);
    this.pending.clear();
    this.locked.clear();
    this.due.clear();
    this.marked.clear();
    this.held.clear();
    this.takenBy.clear();
    this.recutDue.clear();
    this.urged.clear();
    this.refused.clear();
    this.refusedTables = new WeakSet();
    this.waiting.clear();
  }

  /** Drops the version a group is locked by (its groups are cut or reordered meanwhile) */
  dropLock(group: RowGroupHandle): void {
    const version = this.locked.get(group);
    if (version) this.drop(version);
  }

  // === The versions ===

  /**
   * The groups that need their next version, found again from the rows of the deltas in every
   * frame, a part at a time: the group a row of a delta comes into, and the group its copy left (in
   * this table or another). A row a version pending takes makes due none of the groups that version
   * replaces; the group its copy left is due all the same when that version does not replace it
   * (the row was moved out of it into the version's range), and the group it comes into otherwise
   * (it is in the gap next to the version's groups) keeps its mark and waits for the version to
   * end, as a group whose next version would take a group locked waits: swapped in, the row left
   * the delta, and the mark goes; dropped, the row asks for it again. A row written since into such a
   * gap, which no version takes while the group on its other side is locked, keeps the mark the same
   * way. A row whose copy waits in a
   * group of its table makes that group due no more (the group the copy left hands it the row). A
   * group due only for rows of the deltas is due no more once none asks for it
   */
  private findDue(): void {
    const found = this.found;
    const held = this.held;
    found.clear();
    held.clear();
    const taking = this.takenBy.size > 0;
    const waits = this.waiting.size > 0;
    for (const table of this.host.tables()) {
      for (const part of table.delta.parts) {
        const data = part.group.data;
        const places = table.partPlaces(part);
        for (let k = 0; k < data.length; k++) {
          // A row gone is not a row of the delta
          if (part.gone[k] === 1) continue;
          const handle = data.rows[k];
          const main = this.host.mainGroup(handle);
          const g = places.groups[k];
          const by = taking ? this.takenBy.get(handle) : undefined;
          if (by) {
            if (main >= 0 && this.locked.get(main) !== by) found.add(main);
            if (g >= 0) {
              const into = table.groupAt(g).handle;
              if (this.locked.get(into) !== by) held.add(into);
            }
            continue;
          }
          if (waits && main >= 0 && this.waitsIn(table, handle)) {
            found.add(main);
            continue;
          }
          if (g >= 0) {
            const into = table.groupAt(g).handle;
            (this.besideLocked(table, g, places.cuts[k]) ? held : found).add(into);
          }
          if (main >= 0) found.add(main);
        }
      }
    }
    for (const group of found) if (!this.due.has(group)) this.due.set(group, this.frame);
    for (const group of this.due.keys()) {
      if (found.has(group) || this.marked.has(group)) held.delete(group);
      else if (!held.has(group)) this.due.delete(group);
    }
  }

  /**
   * Whether a row of the delta placed in a group is in the gap after it, the group on the other side
   * locked: the next version of the group would leave the row in the delta (`gapsTaken`)
   */
  private besideLocked(table: RowTable, group: number, cut: number): boolean {
    return (
      group + 1 < table.groupCount &&
      cut === table.groupAt(group).data.length &&
      this.locked.has(table.groupAt(group + 1).handle)
    );
  }

  /**
   * Whether a group due waits for a version pending of other groups that takes the rows of the
   * deltas it is due for (`findDue`), or that a version started in the frame took (the rows of a
   * gap next to its groups)
   */
  private waitsForRows(group: RowGroupHandle): boolean {
    return (
      this.held.has(group) &&
      !this.marked.has(group) &&
      !this.recutDue.has(group) &&
      !this.urged.has(group)
    );
  }

  /** Whether the copy of a row of the delta of a table waits in a group of the table */
  private waitsIn(table: RowTable, handle: RowRef): boolean {
    const copy = this.waiting.get(handle);
    return !!copy && table.group(copy.group.handle) === copy.group;
  }

  /**
   * Marks a group due when many of its rows moved since it was built
   *
   * @returns Whether it is due for them
   */
  checkMoved(group: RowGroup): boolean {
    const moved = Math.max(MOVED_ROWS_MIN, group.data.length * MOVED_ROWS_SHARE);
    if (group.unindexedCount <= moved) return false;
    this.markDue(group.handle);
    return true;
  }

  private findGroup(handle: RowGroupHandle): { table: RowTable; group: RowGroup } | null {
    for (const table of this.host.tables()) {
      const group = table.group(handle);
      if (group) return { table, group };
    }
    return null;
  }

  private pendingBytes(): number {
    let rows = 0;
    for (const version of this.pending.values()) {
      for (const group of version.replaces) rows += group.data.length;
    }
    return rows * ROW_BYTES;
  }

  /**
   * Starts the next version of groups next to each other in the order (none: the first group of
   * a table from its delta): takes their rows that stay and the rows of the delta in their range,
   * puts them in their order and cuts them (with the group after the last while what follows is
   * not known and the cuts leave rows after the last: see `cutRows`), and merges them on the main
   * thread, or in the Worker of the host when they are many and it did not refuse their last
   * version. Not started while a group it would take is locked (its groups stay due)
   */
  private startGroups(table: RowTable, first: RecutInput): void {
    const began = clockMs();
    const host = this.host;
    let input = first;
    let dropped: RowRef[];
    let took: RowRef[];
    let beside: Set<RowGroupHandle>;
    let merge: PageDataMerge;
    for (;;) {
      dropped = [];
      took = [];
      beside = new Set();
      const made = this.mergeOf(table, input.groups, dropped, took, beside);
      const cut = cutRows(made, table, input.end);
      merge = cut.merge;
      if (!cut.open) break;
      const more = host.nextRecutInput(table, input);
      if (more === null) return;
      if (more !== 'full') {
        input = more;
        continue;
      }
      // The rows after the last cut are one group of their own, cut again with what follows them
      const count = merge.sourceRows.length / 2;
      merge = { ...merge, ends: Int32Array.from([...(merge.ends ?? []), count]) };
      break;
    }
    merge = { ...merge, rowDimensionMasks: host.rowDimensions(merge) };
    const groups = [...input.groups];
    const version: GroupVersion = {
      id: this.nextId++,
      table,
      replaces: groups,
      groups: null,
      deltaMark: host.writeMark,
      stays: new Set(),
      keys: new Map(),
      takesDelta: true,
      orders: null,
      cutFrom: null,
      status: 'building',
      partial: false,
      log: [],
      dropped,
      took,
    };
    const refused =
      groups.length === 0
        ? this.refusedTables.delete(table)
        : groups.some((group) => this.refused.has(group.handle));
    for (const group of groups) {
      this.locked.set(group.handle, version);
      this.unmark(group.handle);
      this.recutDue.delete(group.handle);
      this.urged.delete(group.handle);
    }
    for (const handle of took) this.takenBy.set(handle, version);
    for (const group of beside) this.held.add(group);
    (version as { keys: ReadonlyMap<GroupRef, number> }).keys = this.keysOf(table, merge);
    this.pending.set(version.id, version);
    this.mostPending = Math.max(this.mostPending, this.pending.size);
    const rows = merge.sourceRows.length / 2;
    this.counted(version, rows, groups);
    const worker = host.worker;
    if (worker && !refused && rows > versionWork.inlineRows) {
      // The styles of the rows handed over are kept while the Worker builds: the pages that come
      // back hold the numbers the rows have now, and the rows may be written other styles
      // meanwhile. They are let go of once it answers, whatever it answers
      const styles = host.keepStyles(merge);
      const groupEntries = table.groupKeys.entriesOf(version.keys.keys());
      pagesAnswered(rows, () => worker.merge({ ...merge, groups: groupEntries }))
        .then((built) => {
          if (version.status !== 'building') return;
          // The keys of the groups of its rows changed meanwhile: dropped (the
          // rows are in another order), and the groups are due again
          if (!this.sameKeys(version)) {
            this.drop(version);
            for (const group of groups) this.markDue(group.handle);
            return;
          }
          for (const data of built) host.checkMerged(data);
          this.finish(version, built);
          host.requestWork();
        })
        .catch((error) => {
          // Refused, or what was done with the pages that came back threw: reported, and the
          // version dropped (it is not left building). Its groups are due again, and merged on the
          // main thread then
          host.report(error);
          if (version.status !== 'building') return;
          this.drop(version);
          for (const group of groups) this.refused.add(group.handle);
          if (groups.length === 0) this.refusedTables.add(table);
          host.requestWork();
        })
        .finally(() => host.releaseStyles(styles));
      this.spend(version, began);
      return;
    }
    const start = clockMs();
    this.finish(version, mergePageData(merge));
    this.lastMergeMs = clockMs() - start;
    this.spend(version, began);
  }

  /** Counts a version started (`PageFillStats`): a recut when it takes a page marked */
  private counted(version: GroupVersion, rows: number, groups: readonly RowGroup[]): void {
    const stats = this.fillStats;
    stats.versions++;
    stats.versionRows += rows;
    if (groups.some((group) => group.unsettled)) {
      stats.recuts++;
      stats.recutRows += rows;
    }
    this.spent.set(version.id, { ms: 0, bytes: 0 });
  }

  /** Adds the time of the main thread since `began` to a version counted */
  private spend(version: GroupVersion, began: number): void {
    const spent = this.spent.get(version.id);
    if (spent) spent.ms += clockMs() - began;
  }

  /** A version counted was swapped in or dropped: its time is added up, its bytes let go of */
  private endCounted(version: GroupVersion): void {
    const spent = this.spent.get(version.id);
    if (!spent) return;
    this.spent.delete(version.id);
    const stats = this.fillStats;
    stats.versionMs += spent.ms;
    stats.longestVersionMs = Math.max(stats.longestVersionMs, spent.ms);
    this.heldBytes -= spent.bytes;
  }

  /**
   * What a next version merges: the rows that stay, and the rows of the delta in its range and in
   * the gaps before its first group and after its last, but a gap another version being made takes
   * (the group on its other side is locked) (the rows deleted that nothing keeps are left out, into
   * `dropped`; the rows of the delta it takes go into `took`)
   */
  private mergeOf(
    table: RowTable,
    groups: readonly RowGroup[],
    dropped: RowRef[],
    took: RowRef[],
    beside: Set<RowGroupHandle>,
  ): PageDataMerge {
    const host = this.host;
    const sources: PageData[] = [];
    const pairs: number[] = [];
    const inputs: RowInput[] = [];
    const reads = rebuildReads();
    for (const group of groups) {
      const source = sources.length;
      sources.push(group.data);
      for (let r = 0; r < group.data.length; r++) {
        const handle = group.data.rows[r];
        // A row with a copy in a delta is read there, and a copy waiting for another group is
        // not the row
        if (host.inDelta(handle) || host.mainGroup(handle) !== group.handle) continue;
        if (host.drops(handle, group, r)) {
          dropped.push(handle);
          continue;
        }
        if (writtenInPlace(group, r)) inputs.push(host.rowInput(group, r, reads));
        else pairs.push(source, r);
      }
    }
    // The rows of the delta whose places are in the range of the groups and the gaps around them, a
    // part at a time (the swap takes them out of their parts)
    const indices = new Set(groups.map((group) => table.orderOf(group.handle)));
    if (groups.length === 0) indices.add(-1);
    const taken = gapsTaken(table, groups, this.locked, this.waiting);
    for (const part of table.delta.parts) {
      const delta = part.group;
      const data = delta.data;
      const places = table.partPlaces(part);
      let source = -1;
      for (let k = 0; k < data.length; k++) {
        const handle = data.rows[k];
        if (part.gone[k] === 1 || !taken(indices, places.groups[k], places.cuts[k], handle)) {
          continue;
        }
        took.push(handle);
        // A row of a gap placed in the group on its other side
        if (!indices.has(places.groups[k])) beside.add(table.groupAt(places.groups[k]).handle);
        // A row deleted read here is left out when its copy in a group goes with the version too
        const main = host.mainGroup(handle);
        if (
          host.drops(handle, delta, k) &&
          (main < 0 || groups.some((group) => group.handle === main))
        ) {
          dropped.push(handle);
          continue;
        }
        // A row whose id is forgotten is taken as it is (its copy in another group waits)
        if (writtenInPlace(delta, k) && !host.forgotten(handle)) {
          inputs.push(host.rowInput(delta, k, reads));
          continue;
        }
        if (source < 0) {
          source = sources.length;
          sources.push(data);
        }
        pairs.push(source, k);
      }
    }
    if (inputs.length > 0) {
      const built = host.buildRows(table, inputs);
      if (built) {
        sources.push(built);
        for (let r = 0; r < built.length; r++) pairs.push(sources.length - 1, r);
      }
    }
    return {
      columns: host.columns,
      sources,
      sourceRows: Int32Array.from(pairs),
      groups: table.groupKeys,
      targetRows: pageWork.targetRows,
      targetVertices: pageWork.targetVertices,
    };
  }

  /**
   * The versions of the keys of the groups the rows of a merge of a table name, as the table reads
   * them (a version built with other keys has its rows in another order)
   */
  private keysOf(table: RowTable, merge: PageDataMerge): Map<GroupRef, number> {
    const out = new Map<GroupRef, number>();
    for (let i = 0; i < merge.sourceRows.length; i += 2) {
      const group = merge.sources[merge.sourceRows[i]].groups[merge.sourceRows[i + 1]];
      if (group >= 0 && !out.has(group)) out.set(group, table.groupKeys.orderVersionOf(group));
    }
    return out;
  }

  /** Whether the keys of the groups of the rows of a version are the ones it has */
  private sameKeys(version: GroupVersion): boolean {
    for (const [group, generation] of version.keys) {
      if (version.table.groupKeys.orderVersionOf(group) !== generation) return false;
    }
    return true;
  }

  /** Makes the groups of a version built (their styles counted while they are held) */
  private finish(version: GroupVersion, built: PageData[]): void {
    const host = this.host;
    const reuse = version.replaces.length === 1 && built.length === 1;
    const groups = built.map((data) => {
      const handle = reuse ? version.replaces[0].handle : host.nextGroupHandle();
      return createRowGroup(handle, data, host.writeMark);
    });
    // Once every group is made: making one may throw, and a version dropped lets go of the styles of
    // its groups only
    for (const data of built) host.retainStyles(data, 1);
    version.groups = groups;
    const spent = this.spent.get(version.id);
    if (spent) {
      for (const buffer of blockTransferList(built)) spent.bytes += buffer.byteLength;
      this.heldBytes += spent.bytes;
      const stats = this.fillStats;
      stats.mostVersionBytes = Math.max(stats.mostVersionBytes, this.heldBytes);
    }
    // Last: a version a throw above left is still building, and is dropped
    version.status = 'built';
  }

  /** Puts a version in place of its groups (see the module) */
  private swap(version: GroupVersion): RowsChange | null {
    const began = clockMs();
    for (const group of version.replaces) {
      if (version.table.group(group.handle) !== group) {
        this.drop(version);
        return null;
      }
    }
    // Made with other keys of groups (a reorder swapped since): made again
    if (!this.sameKeys(version)) {
      this.drop(version);
      return null;
    }
    // A group taken in within its range since it started (the rows of a run built into groups
    // of their own, while the first group of the delta of the table was made): its groups would
    // overlap it. Dropped: its rows stay where they are read now (the delta), and the next
    // version of the group they fall in takes them
    if (
      version.orders === null &&
      version.table.overlapsAfter(version.replaces, version.groups ?? [])
    ) {
      this.drop(version);
      this.host.requestWork();
      return null;
    }
    // The marks of due its groups got while it was pending go: the groups it puts in are due for
    // what they hold, whether they keep a handle or not. A write in place made while it waited may
    // have marked one for rows it left out (their ids forgotten), and a group built from one keeps
    // its handle. The writes in place since are in its groups, which the swap checks as a write
    // would (`VersionSwaps.swapIn`; before it, so that the marks it makes stay), and the rows of
    // the deltas left there mark them again (`findDue`)
    for (const group of version.replaces) this.unmark(group.handle);
    const change = this.host.swapIn(version, this.waiting);
    this.release(version);
    version.status = 'swapped';
    this.swapped++;
    for (const receiver of this.receivers) receiver.swapped(version);
    this.spend(version, began);
    this.endCounted(version);
    return change;
  }

  /** Drops a version: its groups are not replaced, and are due again */
  private drop(version: GroupVersion): void {
    if (version.status === 'dropped' || version.status === 'swapped') return;
    for (const group of version.groups ?? []) this.host.retainStyles(group.data, -1);
    this.release(version);
    version.status = 'dropped';
    for (const group of version.replaces) this.markDue(group.handle);
    for (const receiver of this.receivers) receiver.dropped(version);
    this.endCounted(version);
  }

  /**
   * A version ended (swapped in or dropped): its groups are unlocked, and the rows of the deltas it
   * took are taken by none (swapped in, they left the deltas, but the ones that wait in its groups
   * for the group they are read in)
   */
  private release(version: GroupVersion): void {
    this.pending.delete(version.id);
    for (const group of version.replaces) {
      if (this.locked.get(group.handle) === version) this.locked.delete(group.handle);
    }
    for (const handle of version.took) {
      if (this.takenBy.get(handle) === version) this.takenBy.delete(handle);
    }
    this.host.ended();
  }

  /** The number of the oldest version pending (undefined for none) */
  get oldest(): number | undefined {
    for (const id of this.pending.keys()) return id;
    return undefined;
  }

  /** The number of the version started last (0 for none) */
  get lastStarted(): number {
    return this.nextId - 1;
  }

  /**
   * Starts a version that puts the rows of groups in another order (the keys of groups
   * changed): its groups are the groups cut at the runs of the members, built already,
   * and the keys go in when it is swapped. It is the only version of its table while it waits:
   * every version of the table started is dropped (their groups are due again), and none starts
   * until it is in
   */
  startReorder(
    table: RowTable,
    groups: RowGroup[],
    built: PageData[],
    orders: ReadonlyMap<GroupRef, string>,
    cutFrom: readonly RowGroup[],
  ): GroupVersion {
    for (const other of [...this.pending.values()]) if (other.table === table) this.drop(other);
    const version: GroupVersion = {
      id: this.nextId++,
      table,
      replaces: groups,
      groups: null,
      deltaMark: this.host.writeMark,
      stays: new Set(),
      keys: new Map(),
      takesDelta: false,
      orders,
      cutFrom,
      status: 'building',
      partial: false,
      log: [],
      dropped: [],
      took: [],
    };
    for (const group of groups) {
      this.locked.set(group.handle, version);
      this.unmark(group.handle);
      this.recutDue.delete(group.handle);
    }
    this.pending.set(version.id, version);
    const host = this.host;
    version.groups = built.map((data) => {
      host.retainStyles(data, 1);
      return createRowGroup(host.nextGroupHandle(), data, host.writeMark);
    });
    version.status = 'built';
    if (this.receivers.size === 0) this.swapReady();
    host.requestWork();
    return version;
  }

  /** Drops the reorders pending of a table */
  dropReorders(table: RowTable): void {
    for (const version of this.reorders(table)) this.drop(version);
  }

  /** The versions pending that put keys of a group in */
  reordersOf(group: GroupRef): GroupVersion[] {
    return [...this.pending.values()].filter((version) => version.orders?.has(group));
  }

  /** The reorders pending of a table */
  reorders(table: RowTable | undefined): GroupVersion[] {
    return [...this.pending.values()].filter(
      (version) => version.orders !== null && version.table === table,
    );
  }

  /** The bounds of the groups a version replaces and of its new ones */
  static boundsOf(version: GroupVersion): BBox | null {
    let out: BBox | null = null;
    for (const group of [...version.replaces, ...(version.groups ?? [])]) {
      const b = group.bounds;
      if (!b) continue;
      out = out
        ? [
            Math.min(out[0], b[0]),
            Math.min(out[1], b[1]),
            Math.max(out[2], b[2]),
            Math.max(out[3], b[3]),
          ]
        : [b[0], b[1], b[2], b[3]];
    }
    return out;
  }
}

/**
 * Whether a row holds values written in place (it is built again with them)
 *
 * @internal
 */
export function writtenInPlace(group: RowGroup, row: number): boolean {
  return group.values?.has(row) === true || group.geometries?.geometry(row) !== undefined;
}

/**
 * Which rows of the delta a next version of groups takes, by their places
 * (`DeltaPlaces`): the rows placed in its groups, and the rows in the gaps before its first group
 * and after its last. A row of a gap whose copy waits in a group goes with the version of that
 * group (the group would be replaced without the row otherwise, and the row handed to it lost);
 * any other row of a gap is taken while the group on the other side of the gap is not locked (the
 * version of that group took it). The last row of the group before, written since, is left to the
 * version of that group: a version that takes it would overlap the copy that group still holds
 */
function gapsTaken(
  table: RowTable,
  groups: readonly RowGroup[],
  locked: ReadonlyMap<RowGroupHandle, GroupVersion>,
  waiting: WaitingCopies,
): (indices: ReadonlySet<number>, group: number, cut: number, handle: RowRef) => boolean {
  if (groups.length === 0) return (indices, group) => indices.has(group);
  const first = table.orderOf(groups[0].handle);
  const last = table.orderOf(groups[groups.length - 1].handle);
  const free = (at: number): boolean =>
    at >= 0 && at < table.groupCount && !locked.has(table.groupAt(at).handle);
  const before = first - 1;
  const takesBefore = free(before);
  const beforeRows = before >= 0 ? table.groupAt(before).data.rows : null;
  const lastBefore = beforeRows?.[beforeRows.length - 1];
  const after = last + 1;
  const lastLength = table.groupAt(last).data.length;
  const takesAfter = after >= table.groupCount || free(after);
  const gap = (handle: RowRef, free: boolean): boolean => {
    const copy = waiting.get(handle);
    return copy ? groups.includes(copy.group) : free;
  };
  return (indices, group, cut, handle) => {
    if (group === last && cut === lastLength) return gap(handle, takesAfter);
    if (indices.has(group)) return true;
    if (group === before && cut === table.groupAt(before).data.length) {
      return gap(handle, takesBefore && handle !== lastBefore);
    }
    return group === after && cut === 0 && gap(handle, takesAfter);
  };
}

/**
 * The rows of a merge put in the order of the table and cut into pages (`pageCuts`, around the
 * targets of `pageWork`), the merge given them in that order (`isSorted`) with the ends of its
 * pages. A row is live when it is not deleted. What follows the rows is `end`: the end of the table
 * or a cut (`'tableEnd'`), the rows after the last cut then the last page whatever their size; or
 * not known (`'unknown'`), the rows after the last cut then in no page (`open`)
 */
function cutRows(
  merge: PageDataMerge,
  table: RowTable,
  end: RecutInput['end'],
): { merge: PageDataMerge; open: boolean } {
  const { sources, sourceRows: rows } = merge;
  const count = rows.length / 2;
  const keys = table.groupKeys;
  const order = Array.from({ length: count }, (_, i) => i);
  order.sort((a, b) =>
    compareRowKeys(
      sources[rows[a * 2]],
      rows[a * 2 + 1],
      sources[rows[b * 2]],
      rows[b * 2 + 1],
      keys,
    ),
  );
  const pairs = new Int32Array(count * 2);
  const vertices = new Int32Array(count);
  const hashes = new Uint32Array(count);
  const live = new Uint8Array(count);
  for (let k = 0; k < count; k++) {
    const data = sources[rows[order[k] * 2]];
    const row = rows[order[k] * 2 + 1];
    pairs[k * 2] = rows[order[k] * 2];
    pairs[k * 2 + 1] = row;
    vertices[k] = vertexCountOf(data, row);
    hashes[k] = data.idHashes[row];
    live[k] = (data.flags[row] & ROW_FLAG_DELETED) === 0 ? 1 : 0;
  }
  const ends = pageCuts(
    { length: count, vertices, hashes, live },
    pageWork.targetRows,
    pageWork.targetVertices,
    end,
  );
  const last = ends.length > 0 ? ends[ends.length - 1] : 0;
  return { merge: { ...merge, sourceRows: pairs, isSorted: true, ends }, open: last < count };
}
