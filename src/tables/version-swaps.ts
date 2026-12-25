// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The next versions of the row groups going in (`VersionSwaps`): the versions started, built and
 * swapped (`GroupVersions`, held here only), the row groups due for theirs, and what a version
 * swapped in decides again of each row from where it is now. A reorder of the groups of a table
 * is a version too: the pieces of its row groups put in the order of the keys written
 */

import { rebuildReads } from '../row-blocks/page-values.js';
import { hasShapeInPage, pageDimensionBits } from '../row-blocks/row-dimensions.js';
import type { RowInput } from '../row-blocks/row-group-builder.js';
import { mergePageData } from '../row-blocks/row-group-merge.js';
import { type PageData, ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import type { DeltaInput } from './creation.js';
import { holdsFoldable } from './delta.js';
import type { GroupOrders } from './group-orders.js';
import { groupRunCuts } from './group-runs.js';
import type { GroupReads } from './group-table.js';
import type { InPlaceWrites } from './in-place-writes.js';
import type { KeptDeletions } from './kept-deletions.js';
import type { NewRows } from './new-rows.js';
import type { PageFills } from './page-fills.js';
import { overrideBytesOf, type RowGroup } from './row-group.js';
import { type IdReads, type RowPlaces, UNBOUNDED } from './row-places.js';
import type { RowTable } from './row-table.js';
import type { RowField } from './row-values.js';
import { NO_HANDLES, NO_NUMBERS, UNBOUNDED_BUDGET } from './shared-values.js';
import type { TablesSignals } from './signals.js';
import type { StyleTable } from './style-table.js';
import { inputOfRow, type TableDefinition } from './table-definition.js';
import type { TableDeltas } from './table-deltas.js';
import type { TableRecord } from './table-record.js';
import type { RowsChange } from './tables-writer.js';
import type {
  GroupRef,
  InPlaceRowWrite,
  RowGroupHandle,
  RowRef,
  TableWorkBudget,
} from './types.js';
import { ValueChecks } from './value-checks.js';
import { OVERRIDE_BYTES_LIMIT } from './value-overrides.js';
import {
  type GroupVersion,
  type GroupVersionReceiver,
  GroupVersions,
  type InPlaceEntry,
  type TablesWorker,
  type VersionHost,
  type WaitingCopies,
} from './versions.js';
import { groupWork, swapWork } from './work-counts.js';
import { checkAnsweredPage } from './write-checks.js';
import type { WriteMarks } from './write-marks.js';

/**
 * The share of the rows of a group deleted and kept by nothing past which the group is due for
 * its next version (which leaves them out), and the number it always keeps before
 */
const DROPPED_ROWS_SHARE = 1 / 8;
const DROPPED_ROWS_MIN = 64;

/** Whether the next version of a page leaves out so many of its rows that it is due */
function manyLeft(count: number, length: number): boolean {
  return count > Math.max(DROPPED_ROWS_MIN, length * DROPPED_ROWS_SHARE);
}

/** The next versions of the row groups, and the reorders of the groups of the tables */
export class VersionSwaps {
  /**
   * The row groups whose values written in place hold more than `OVERRIDE_BYTES_LIMIT` bytes:
   * they are due for their next version (`Pages.groupsDue`; changed here only)
   */
  readonly groupsDue = new Set<RowGroupHandle>();
  /**
   * The row groups that may hold a dimension none of their rows has any more, or many copies nobody
   * reads any more, looked at before the next versions are started (`lookAtDimensions`,
   * `deltaRowStamped`)
   */
  private readonly groupsToSee = new Set<RowGroup>();
  private readonly versions: GroupVersions;
  private readonly ids: IdReads;

  constructor(
    private readonly definition: TableDefinition,
    private readonly groups: GroupReads,
    private readonly styles: StyleTable,
    private readonly writeMarks: WriteMarks,
    private readonly places: RowPlaces,
    private readonly record: TableRecord,
    private readonly kept: KeptDeletions,
    private readonly newRows: NewRows,
    private readonly deltas: TableDeltas,
    private readonly orders: GroupOrders,
    private readonly inPlace: InPlaceWrites,
    private readonly worker: TablesWorker | undefined,
    private readonly signals: TablesSignals,
    private readonly pageFills: PageFills,
  ) {
    this.ids = places.ids;
    this.versions = new GroupVersions(this.versionHost());
  }

  /** Whether next versions of row groups are left to make */
  get hasWork(): boolean {
    return this.versions.hasWork || this.groupsToSee.size > 0;
  }

  /**
   * Asks the host for a frame once the operation ending put rows into the deltas that a next
   * version takes: the version is work of the versions, whatever else the operation changed. Read at the end of the operation, from its
   * record (`TableRecord.partsIn`)
   */
  deriveWork(): void {
    const parts = this.record.partsIn;
    for (let i = 0; i < parts.length; i++) {
      if (holdsFoldable(parts[i])) {
        this.signals.workWaits();
        return;
      }
    }
  }

  /** Starts the next versions due and builds them within the budget of the frame */
  advance(budget: TableWorkBudget): void {
    this.seeGroups();
    this.versions.advance(budget);
  }

  /** Swaps in the next versions whose GPU side every side that draws the rows has */
  swapReady(): void {
    this.versions.swapReady();
  }

  /**
   * One pass of the work done at once (`TablesStore.flushVersions`): the row groups waiting taken
   * in, every next version due started and built, and swapped as far as the sides that draw the
   * rows let, and the row groups that waited for a reorder swapped in taken in
   */
  flushStep(): void {
    this.newRows.addQueued();
    this.seeGroups();
    this.versions.advance(UNBOUNDED_BUDGET, false);
    this.versions.swapReady();
    this.newRows.addQueued();
  }

  /** The next versions built and waiting for the GPU side, of a table */
  built(table: RowTable): GroupVersion[] {
    return this.versions.built(table);
  }

  /** Adds a side that draws the rows: the versions wait for its GPU side */
  attach(receiver: GroupVersionReceiver): () => void {
    return this.versions.attach(receiver);
  }

  /** Makes the next versions of groups go first */
  urge(groups: Iterable<RowGroupHandle>): void {
    this.versions.urge(groups);
  }

  /** What the versions did (`Pages.versionStats`) */
  stats(): { swapped: number; pending: number; mostPending: number; lastMergeMs: number } {
    return {
      swapped: this.versions.swapped,
      pending: this.versions.built().length,
      mostPending: this.versions.mostPending,
      lastMergeMs: this.versions.lastMergeMs,
    };
  }

  /** What the versions that take the rows of the deltas did (`Pages.pageFillStats`) */
  fillStats(): ReturnType<GroupVersions['stats']> {
    return this.versions.stats();
  }

  /** Sets the bytes the versions held at once may take */
  setPendingBytes(bytes: number): void {
    this.versions.pendingBytesLimit = bytes;
  }

  /** The number of the oldest version pending (undefined: none is) */
  get oldest(): number | undefined {
    return this.versions.oldest;
  }

  /** The number of the version started last */
  get lastStarted(): number {
    return this.versions.lastStarted;
  }

  /** Whether a next version of the groups of a table is pending */
  pending(table: RowTable): boolean {
    return this.versions.hasPending(table);
  }

  /**
   * A row of a part of a delta stamped with the write mark of now (told by the write marks): a row
   * written or come in under the mark a version started under stays for it, and its copy waiting
   * goes: nobody reads that copy any more, and its group is looked at
   */
  deltaRowStamped(handle: RowRef): void {
    const copy = this.versions.waiting.get(handle);
    this.versions.rowChanged(handle, this.writeMarks.mark);
    if (!copy) return;
    this.groupsToSee.add(copy.group);
    this.signals.workWaits();
  }

  /** The copy of a row a version keeps waiting in a group (undefined for none) */
  waitingCopyOf(handle: RowRef): { readonly group: RowGroup; readonly row: number } | undefined {
    return this.versions.waiting.get(handle);
  }

  /** Whether a version being made holds a row group (its writes in place are written again there) */
  locked(group: RowGroupHandle): boolean {
    return !!this.versions.lockOf(group);
  }

  /** A row of a group a version being made holds was written in place */
  logWrite(group: RowGroupHandle, entry: InPlaceEntry): void {
    this.versions.logWrite(group, entry);
  }

  /** A row group is due for its next version */
  markDue(group: RowGroupHandle): void {
    this.versions.markDue(group);
  }

  /** A row group is due because its page is not cut as the rows of its table */
  markRecut(group: RowGroupHandle): void {
    this.versions.markRecut(group);
  }

  /** Withdraws the mark of `markRecut` of a row group */
  withdrawRecut(group: RowGroupHandle): void {
    this.versions.withdrawRecut(group);
  }

  /** The values written in place of a row group hold too many bytes: it is due */
  overridden(group: RowGroupHandle): void {
    this.groupsDue.add(group);
    this.versions.markDue(group);
  }

  /** A row group whose rows were written in place: it is due once many of its rows moved */
  checkMoved(group: RowGroup): void {
    this.versions.checkMoved(group);
  }

  /**
   * The next versions and the work given to the Worker are dropped (what comes back is not taken
   * in), and no row group is due (the rows are all taken out)
   */
  clear(): void {
    this.versions.clear();
    this.groupsDue.clear();
    this.groupsToSee.clear();
  }

  /** What the versions read and write of the tables */
  private versionHost(): VersionHost {
    const marks = this.writeMarks;
    return {
      tables: () => this.places.allTables,
      get writeMark() {
        return marks.mark;
      },
      nextGroupHandle: () => this.places.newGroupHandle(),
      inDelta: (handle) => this.ids.deltaTable(handle) >= 0,
      mainGroup: (handle) => this.ids.mainGroup(handle),
      columns: this.definition.columns,
      rowDimensions: ({ sources, sourceRows: rows }) =>
        this.definition.mergeDimensions(this.styles, sources, rows),
      rowInput: (group, row, reads) => inputOfRow(this.definition, this.styles, group, row, reads),
      forgotten: (handle) => this.kept.isForgotten(handle),
      buildRows: (table, inputs) => this.places.buildRows(table, inputs),
      coordinates: this.definition.coordinates,
      swapIn: (version, waiting) => this.swapIn(version, waiting),
      retainStyles: (data, count) => {
        const kept = this.definition.keptNumbers(data);
        if (!kept) return;
        for (let r = 0; r < data.length; r++) {
          if (count > 0) this.styles.retain(kept[r]);
          else this.styles.release(kept[r]);
        }
      },
      drops: (handle, group, row) => this.drops(handle, group, row),
      worker: this.worker,
      checkMerged: (data) => checkAnsweredPage(this.definition, data, this.styles, true),
      keepStyles: (merge) => {
        if (this.definition.keptWhole < 0) return null;
        const numbers = new Uint32Array(merge.sourceRows.length / 2);
        for (let i = 0; i < numbers.length; i++) {
          const kept = this.definition.keptNumbers(
            merge.sources[merge.sourceRows[2 * i]],
          ) as Uint32Array;
          numbers[i] = kept[merge.sourceRows[2 * i + 1]];
          this.styles.retain(numbers[i]);
        }
        return numbers;
      },
      releaseStyles: (numbers) => {
        for (const number of numbers ?? NO_NUMBERS) this.styles.release(number);
      },
      requestWork: () => this.signals.workWaits(),
      ended: () => this.kept.freeGone(),
      report: (error) => console.error(error),
      recutInput: (table, group) => this.pageFills.inputOf(table, group),
      nextRecutInput: (table, input) => this.pageFills.nextInput(table, input),
    };
  }

  /**
   * Whether a reorder of the groups of a table waits to go in: the keys of its groups
   * are going to change, so nothing new is put among its row groups until then (row groups taken
   * in, new rows built into groups of their own, next versions): what is placed by the keys
   * written would be put among the groups by the keys before
   */
  reorderWaits(table: RowTable): boolean {
    return this.versions.reorders(table).length > 0;
  }

  /**
   * Marks a row group due for its next version when many of its rows are deleted and nothing
   * keeps them, or one of these has its id forgotten (they go with it; the handle of a row whose
   * id is forgotten is freed once its row is gone, as `TablesWriter.forgetIds` marks its group).
   * A copy waiting in the group is not counted: the next version takes its row again, deleted or
   * not, while another group reads it (the group is looked at when it is handed the row)
   */
  checkDeleted(group: RowGroup): void {
    if (group.delta || group.pending) return;
    const data = group.data;
    let count = 0;
    let forgotten = false;
    for (let r = 0; r < data.length; r++) {
      if ((data.flags[r] & ROW_FLAG_DELETED) === 0) continue;
      if (this.waitsIn(data.rows[r], group) || !this.drops(data.rows[r], group, r)) continue;
      count++;
      if (!forgotten && this.kept.isForgotten(data.rows[r])) forgotten = true;
    }
    if (forgotten || manyLeft(count, data.length)) {
      this.versions.markDue(group.handle);
      this.signals.workWaits();
    } else this.lookAtDimensions(group);
  }

  /**
   * A row group may hold a dimension none of its rows has any more: a row of it was written fewer
   * dimensions, deleted, let go of by a token or read elsewhere, or it came in. It is looked at
   * once, before the next versions are started: the operation has put its rows in their places then
   */
  lookAtDimensions(group: RowGroup): void {
    if (!this.definition.dimensions || group.delta || pageDimensionBits(group.data) === 0) return;
    this.groupsToSee.add(group);
    this.signals.workWaits();
  }

  /** Looks at the groups gathered (`groupsToSee`) that are still in their tables */
  private seeGroups(): void {
    for (const group of this.groupsToSee) {
      if (this.places.rowGroup(group.handle)?.group !== group) continue;
      this.checkUnread(group);
      this.checkDimensions(group);
    }
    this.groupsToSee.clear();
  }

  /**
   * Marks a row group due for its next version when nobody reads many of the copies it holds: they
   * are neither read there nor wait there
   */
  private checkUnread(group: RowGroup): void {
    if (group.pending) return;
    const { rows, length } = group.data;
    let unread = 0;
    for (let r = 0; r < length; r++) {
      if (this.ids.mainGroup(rows[r]) !== group.handle && !this.waitsIn(rows[r], group)) unread++;
    }
    if (manyLeft(unread, length)) this.versions.markDue(group.handle);
  }

  /**
   * Marks a row group due for its next version when its page holds a dimension none of the rows
   * that stay in its next version has: the next version holds fewer values per point. A row stays
   * when its copy waits in the group (deleted too: it is taken again while another group reads
   * it), or when it is read there and not left out; one without a shape has no points. Rows are
   * read until they have every dimension of the page
   */
  private checkDimensions(group: RowGroup): void {
    const reads = this.definition.dimensions;
    if (!reads || group.pending) return;
    const data = group.data;
    let unused = pageDimensionBits(data);
    for (let r = 0; r < data.length && unused !== 0; r++) {
      const handle = data.rows[r];
      const stays =
        this.waitsIn(handle, group) ||
        (this.ids.mainGroup(handle) === group.handle && !this.drops(handle, group, r));
      if (!stays || !hasShapeInPage(data, r)) continue;
      unused &= ~reads.ofRow(data, r, this.styles);
    }
    if (unused !== 0) this.versions.markDue(group.handle);
  }

  /** Whether the copy of a row a group holds waits there, another group reading the row */
  private waitsIn(handle: RowRef, group: RowGroup): boolean {
    return this.versions.waiting.get(handle)?.group === group;
  }

  /** Whether the next version of its group leaves a row out: deleted, and nothing keeps it */
  private drops(handle: RowRef, group: RowGroup, row: number): boolean {
    return (group.data.flags[row] & ROW_FLAG_DELETED) !== 0 && !this.kept.keeps(handle);
  }

  /**
   * Puts new keys of groups in, the groups of each table together (`reorderGroups`)
   *
   * @param undone The tables whose reorder waiting is dropped, and made again of the keys of it that
   *   still go in
   */
  putOrdersIn(orders: ReadonlyMap<GroupRef, string>, undone: ReadonlySet<RowTable>): void {
    const lists = new Map<string, Map<GroupRef, string>>();
    const listOf = (tableId: string): Map<GroupRef, string> => {
      let list = lists.get(tableId);
      if (!list) {
        list = new Map();
        lists.set(tableId, list);
      }
      return list;
    };
    for (const table of undone) {
      const waiting = this.ordersWaiting(table);
      this.versions.dropReorders(table);
      groupWork.reordersUndone++;
      for (const [group, order] of waiting) listOf(table.tableId).set(group, order);
    }
    for (const [group, order] of orders) {
      listOf(this.groups.tableOf(group) as string).set(group, order);
    }
    for (const [tableId, list] of lists) this.reorderGroups(tableId, list);
  }

  /** The keys of the reorders waiting of a table that still go in */
  private ordersWaiting(table: RowTable | undefined): Map<GroupRef, string> {
    const out = new Map<GroupRef, string>();
    for (const version of this.versions.reorders(table)) {
      for (const [group, order] of this.ordersGoingIn(version)) out.set(group, order);
    }
    return out;
  }

  /** The keys of a reorder that still go in: the ones last written, of the groups of its table */
  private ordersGoingIn(version: GroupVersion): Array<[GroupRef, string]> {
    return [...(version.orders ?? [])].filter(
      ([group, order]) =>
        this.orders.writtenOf(group) === order &&
        this.groups.tableOf(group) === version.table.tableId,
    );
  }

  /**
   * Puts the members of groups in the order of new keys of the groups: the row
   * groups of the table are cut at the runs of the members and at the places they go to, and
   * the pieces are put in their new order by a version swapped in once its chunks are up (the
   * keys go in then; until then the order before is read and drawn). The rows are not written.
   * A reorder still waiting is made again with its keys and the new ones
   */
  private reorderGroups(tableId: string, orders: Map<GroupRef, string>): void {
    const table = this.places.rowTable(tableId);
    // The keys of a reorder still waiting (a key written since is the one that goes in)
    for (const [group, order] of this.ordersWaiting(table)) {
      if (!orders.has(group)) orders.set(group, order);
    }
    // The cuts of each row group: the runs of the members, and where they go
    const { cuts, members } = table
      ? groupRunCuts(table, orders, table.groupKeys)
      : { cuts: new Map<RowGroup, Set<number>>(), members: false };
    if (!table || !members) {
      // No member in the groups: the keys go in now (the deltas in their new order)
      for (const [group, order] of orders) this.orders.putIn(group, order);
      for (const other of this.places.allTables) this.deltas.change(other, NO_HANDLES, []);
      return;
    }
    // The pieces
    const groups = [...cuts.keys()].sort(
      (a, b) => table.orderOf(a.handle) - table.orderOf(b.handle),
    );
    const pieces: PageData[] = [];
    const cutFrom: RowGroup[] = [];
    for (const group of groups) {
      const points = [
        0,
        ...[...(cuts.get(group) as Set<number>)].sort((a, b) => a - b),
        group.data.length,
      ];
      for (let k = 0; k + 1 < points.length; k++) {
        if (points[k + 1] > points[k]) {
          pieces.push(this.sliceRows(table, group, points[k], points[k + 1]));
          cutFrom.push(group);
        }
      }
    }
    for (const [group, order] of orders) this.orders.writeOrder(group, order);
    this.versions.startReorder(table, groups, pieces, orders, cutFrom);
  }

  /**
   * The rows `[from, to)` of a group as a group of their own (the values written in place built
   * into them)
   */
  private sliceRows(table: RowTable, group: RowGroup, from: number, to: number): PageData {
    const sources: PageData[] = [group.data];
    const pairs: number[] = [];
    const inputs: RowInput[] = [];
    const reads = rebuildReads();
    for (let r = from; r < to; r++) {
      // A row whose id is forgotten is taken as it is (a new row may hold its id)
      if (
        (group.values?.has(r) || group.geometries?.geometry(r) !== undefined) &&
        !this.kept.isForgotten(group.data.rows[r])
      ) {
        inputs.push(inputOfRow(this.definition, this.styles, group, r, reads));
      } else {
        pairs.push(0, r);
      }
    }
    const built = inputs.length > 0 ? this.places.buildRows(table, inputs) : null;
    if (built) {
      sources.push(built);
      for (let r = 0; r < built.length; r++) pairs.push(1, r);
    }
    const [data] = mergePageData({
      columns: this.definition.columns,
      sources,
      sourceRows: Int32Array.from(pairs),
      groups: table.groupKeys,
      targetRows: UNBOUNDED,
      targetVertices: UNBOUNDED,
      rowDimensionMasks: this.definition.mergeDimensions(this.styles, sources, pairs),
    });
    return data;
  }

  /**
   * Puts the groups of a next version in place of the ones it replaces, in one step. What the
   * version decided of each row when it started is decided again from where the row is now: the
   * copies of the version are read where the row is read in a group replaced, or in no group and
   * in the delta of the table (a row whose copy is still read in another group, and is in the
   * delta of the table as the version took it, waits in it; any other copy is read by nobody), a
   * row that left the groups replaced and waits in another group is handed to it, the rows of the
   * deltas the version took leave them, a row it left out that is not left out any more goes to
   * the delta, the values written in place since it started are written again into it, and the
   * copies of the state of its rows are made again
   */
  private swapIn(version: GroupVersion, waiting: WaitingCopies): RowsChange | null {
    const table = version.table;
    const groups = version.groups ?? [];
    const replaced = new Set(version.replaces.map((group) => group.handle));
    const replacedGroups = new Set<RowGroup>(version.replaces);
    // The rows the version left out that are read in a group it replaces and are not left out any
    // more (written not deleted, or kept by a token since it started) go to the delta as they are
    // (a row whose id is forgotten is not built again)
    const back: RowRef[] = [];
    for (const handle of version.dropped) {
      swapWork.rowsDecided++;
      const main = this.ids.mainGroup(handle);
      if (this.ids.deltaTable(handle) >= 0 || !replaced.has(main)) continue;
      const placed = this.places.rowGroup(main);
      if (!placed || this.drops(handle, placed.group, this.ids.mainRow(handle))) continue;
      back.push(handle);
    }
    if (back.length > 0) {
      swapWork.droppedToDelta += back.length;
      this.deltas.toDelta(back);
    }
    if (version.orders) {
      for (const [group, order] of this.ordersGoingIn(version)) this.orders.putIn(group, order);
      this.newRows.dropReadings();
    }
    // The rows of the version keep the write marks they have where they are read until now, and
    // its groups go in with the mark of now (rows were written since they were built)
    for (const group of groups) {
      this.writeMarks.stampGroup(group);
      const handles = group.data.rows;
      for (let r = 0; r < handles.length; r++) {
        if (this.places.findPlace(handles[r])) {
          const found = this.places.foundGroup as RowGroup;
          this.writeMarks.carry(group, r, found.marks[this.places.foundRow]);
        }
      }
    }
    this.places.replaceGroups(table, version.replaces, groups);
    for (const old of version.replaces) this.groupsDue.delete(old.handle);
    const leaving = new Map<RowTable, Set<RowRef>>();
    const leave = (handle: RowRef): void => {
      const serial = this.ids.deltaTable(handle);
      if (serial < 0) return;
      const delta = this.places.tableAt(serial);
      let set = leaving.get(delta);
      if (!set) {
        set = new Set();
        leaving.set(delta, set);
      }
      set.add(handle);
    };
    // Whether the copy of a row in a delta goes, for a version that took the rows of the deltas
    // up to a mark (-1: none): it was not written since
    const takes = (handle: RowRef, mark: number): boolean => {
      const serial = this.ids.deltaTable(handle);
      if (serial < 0) return false;
      const part = this.places.tableAt(serial).delta.part(this.ids.deltaPart(handle));
      const slot = this.ids.deltaSlot(handle);
      return !!part && part.group.marks[slot] <= mark;
    };
    const markOf = (handle: RowRef): number => (version.stays.has(handle) ? -1 : version.deltaMark);
    // The rows of the version
    const inNew = new Set<RowRef>();
    const unreadDue: RowGroupHandle[] = [];
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      const data = group.data;
      const cutFrom = version.cutFrom?.[i];
      if (cutFrom) {
        // A reorder moves each copy as what it is (a group holds one copy of a row at most): the
        // copy read is read here, the copy waiting waits here with its mark, and a copy left
        // stays one
        for (let r = 0; r < data.length; r++) {
          const handle = data.rows[r];
          inNew.add(handle);
          if (this.ids.mainGroup(handle) === cutFrom.handle) {
            this.places.setMain(handle, group.handle, r);
            continue;
          }
          const copy = waiting.get(handle);
          if (copy && copy.group === cutFrom) waiting.set(handle, { group, row: r });
        }
        // The look or the mark the group replaced waited for goes on with the groups cut from it
        this.groupsToSee.add(group);
        this.signals.workWaits();
        continue;
      }
      // The copies read by nobody: as if the version did not hold their rows (a row read in a
      // group replaced leaves it below)
      let unread = 0;
      for (let r = 0; r < data.length; r++) {
        const handle = data.rows[r];
        swapWork.rowsDecided++;
        const main = this.ids.mainGroup(handle);
        const serial = this.ids.deltaTable(handle);
        // A row of the delta of another table is a row of that table
        if (serial >= 0 && serial !== table.serial) {
          swapWork.unreadOfOtherTable++;
          unread++;
          continue;
        }
        if (replaced.has(main) || (main < 0 && serial >= 0)) {
          // The copy is read after the one read until now (of a group replaced, or of the delta:
          // a copy in the delta is read first)
          inNew.add(handle);
          this.places.setMain(handle, group.handle, r);
          // The copy waiting in another group is left (no one reads it any more) when this copy
          // holds the values of the row now: the row has no copy in a delta, or the version takes
          // it from there
          if (serial < 0 || takes(handle, markOf(handle))) {
            waiting.delete(handle);
          }
          continue;
        }
        if (main >= 0 && serial >= 0 && takes(handle, markOf(handle))) {
          // Read in another group until that one has its next version
          inNew.add(handle);
          waiting.set(handle, { group, row: r });
          continue;
        }
        unread++;
        if (main < 0) swapWork.unreadNowhere++;
        else if (serial < 0) swapWork.unreadReadElsewhere++;
        else swapWork.unreadWrittenSince++;
      }
      // A group many of whose copies nobody reads is due for its next version, as one many of
      // whose rows are left out is
      if (manyLeft(unread, data.length)) {
        unreadDue.push(group.handle);
      }
    }
    // The rows that left the groups replaced
    const handedDeleted = new Set<RowGroup>();
    for (const old of version.replaces) {
      const data = old.data;
      for (let r = 0; r < data.length; r++) {
        const handle = data.rows[r];
        swapWork.rowsDecided++;
        if (inNew.has(handle) || !replaced.has(this.ids.mainGroup(handle))) continue;
        // A copy waiting is the row of the delta of the table of its group: handed the row, which
        // leaves the delta (a copy whose group is not in a table any more goes)
        const copy = waiting.get(handle);
        waiting.delete(handle);
        if (copy && this.places.rowGroup(copy.group.handle)?.group === copy.group) {
          this.places.setMain(handle, copy.group.handle, copy.row);
          leave(handle);
          if (this.drops(handle, copy.group, copy.row)) handedDeleted.add(copy.group);
        } else {
          this.places.setMain(handle, -1, -1);
        }
      }
    }
    // The rows of the deltas the version took (a reorder takes none: its copies stay as they are)
    for (const group of version.takesDelta ? groups : []) {
      const data = group.data;
      for (let r = 0; r < data.length; r++) {
        const handle = data.rows[r];
        if (this.ids.mainGroup(handle) === group.handle && takes(handle, markOf(handle))) {
          leave(handle);
        }
      }
    }
    // The rows deleted the version left out: their copies in the delta of the table go too while
    // they are as the version took them and still left out (deleted, nothing keeps them), and no
    // group reads a copy of them
    for (const handle of version.dropped) {
      if (this.ids.deltaTable(handle) !== table.serial || !takes(handle, markOf(handle))) continue;
      if (this.ids.mainGroup(handle) >= 0) {
        swapWork.droppedReadElsewhere++;
        continue;
      }
      const part = table.delta.part(this.ids.deltaPart(handle));
      if (!part || !this.drops(handle, part.group, this.ids.deltaSlot(handle))) {
        swapWork.droppedNotLeftOut++;
        continue;
      }
      leave(handle);
    }
    // A copy waiting in a group replaced waits in the version, or not any more
    const newGroups = new Set<RowGroup>(groups);
    for (const [handle, copy] of waiting) {
      if (replacedGroups.has(copy.group) && !newGroups.has(copy.group)) waiting.delete(handle);
    }
    this.deltas.changeAll(
      [...leaving].map(([table, set]) => ({ table, leaving: set, coming: [] })),
    );
    // The values written in place since the version started (a row whose values its new page
    // does not hold goes to the delta)
    const writes = new Map<string, InPlaceRowWrite[]>();
    const moved = new Map<RowTable, Map<RowRef, DeltaInput>>();
    const reads = rebuildReads();
    for (const entry of version.log) {
      const place = this.places.placeOf(entry.handle);
      if (!place || place.group.delta || !groups.includes(place.group)) continue;
      const fields = new Map<RowField, unknown[]>();
      for (const [field, value] of entry.fields) fields.set(field as RowField, [value]);
      // The values are found in the pages by their canonical bytes, each encoded once
      const bytes = new ValueChecks();
      // A row a write before took to the delta is written again there, over what that write left
      const before = moved.get(place.table)?.get(entry.handle);
      if (
        before ||
        !this.definition.fitsInPlace(place.group, place.row, fields, bytes, this.styles)
      ) {
        // A row whose id is forgotten is not built again (a new row may hold its id): its
        // deletion alone is written
        if (this.kept.isForgotten(entry.handle)) {
          if (entry.deleted) {
            this.inPlace.write(place, 0, new Map(), Uint8Array.of(1), undefined, 'xy');
          }
          continue;
        }
        // Written deleted or not, as it is once written
        const deleted = Uint8Array.of(entry.deleted ? 1 : 0);
        const input = this.inPlace.patchedInput(
          entry.handle,
          before ? undefined : place,
          0,
          fields,
          deleted,
          [place.group.data.groups[place.row]],
          reads,
          false,
          undefined,
          before?.input,
        );
        let rows = moved.get(place.table);
        if (!rows) {
          rows = new Map();
          moved.set(place.table, rows);
        }
        rows.set(entry.handle, { handle: entry.handle, input });
        this.writeMarks.stampGroup(place.group);
        continue;
      }
      // A style written (`undefined`: none, 0), counted as used while it is written
      const style =
        this.definition.keptName === null ? undefined : fields.get(this.definition.keptName);
      const numbers = style
        ? [style[0] === undefined ? 0 : this.styles.internBytes(bytes.bytesOf(style[0]))]
        : undefined;
      const write = this.inPlace.write(
        place,
        0,
        fields,
        Uint8Array.of(entry.deleted ? 1 : 0),
        numbers,
        this.definition.dimensionsWritten(this.styles, place.group, place.row, fields, bytes),
        this.definition.patchColumns(fields, undefined, bytes),
      );
      if (numbers && numbers[0] !== 0 && this.styles.usesOf(numbers[0]) === 0) {
        this.styles.release(numbers[0]);
      }
      if (!write) continue;
      let list = writes.get(place.table.tableId);
      if (!list) {
        list = [];
        writes.set(place.table.tableId, list);
      }
      list.push(write);
    }
    for (const [delta, rows] of moved) this.deltas.change(delta, NO_HANDLES, [...rows.values()]);
    if (version.orders) {
      // The rows of the deltas in the order of the new keys
      for (const other of this.places.allTables) this.deltas.change(other, NO_HANDLES, []);
    }
    for (const [tableId, list] of writes) this.record.rowsWritten(tableId, list);
    this.record.touched(table.tableId, GroupVersions.boundsOf(version));
    // The rows left out are gone: the handles of the ones forgotten are freed
    for (const handle of version.dropped) this.kept.freeIfGone(handle);
    for (const handle of unreadDue) this.versions.markDue(handle);
    if (unreadDue.length > 0) this.signals.workWaits();
    // The groups put in are due as a write makes a group due: many of their rows deleted and kept
    // by nothing, or one of these whose id is forgotten, many moved, or many bytes written in
    // place. The marks the groups it replaces got for these while it waited went at the swap
    // (`GroupVersions.swap`), and the writes it waited for are in its groups now (above)
    let due = false;
    for (const group of groups) {
      this.checkDeleted(group);
      if (this.versions.checkMoved(group)) due = true;
      if (overrideBytesOf(group) > OVERRIDE_BYTES_LIMIT) {
        this.overridden(group.handle);
        due = true;
      }
    }
    if (due) this.signals.workWaits();
    // A row deleted that waited, which nothing keeps any more, is left out from now on
    for (const group of handedDeleted) this.checkDeleted(group);
    return null;
  }
}
