// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The new rows taken in (`NewRows`): the row groups given to the tables (`TablesWriter.addPages`)
 * and built of new rows written, each put at its place in the order of its table; and the new rows
 * of a write that are a run of keys of their own, gathered over the writes that continue them
 * (`Creation`), read from their inputs until their groups are built and taken in. What cannot be
 * taken in as a group goes to the delta of its table
 */

import { hashUtf8 } from '../hashes.js';
import {
  cutsAfterHead,
  type PageCutHead,
  type PageCutRows,
  readyCutRows,
  readyCuts,
} from '../row-blocks/page-cuts.js';
import type { PageCount, RowInput } from '../row-blocks/row-group-builder.js';
import { createTablePageBuilder } from '../row-blocks/row-group-builder.js';
import { mergePageData } from '../row-blocks/row-group-merge.js';
import { type PageData, ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import { compareRowKeys, type RowKeySource } from '../row-blocks/row-keys.js';
import {
  type Adoption,
  addKeysOfInput,
  Creation,
  type CreationReading,
  type CreationRow,
  type DeltaInput,
  inputVertexCount,
  keySourceOf,
  oneKey,
} from './creation.js';
import type { GroupReads } from './group-table.js';
import { groupRowVertices, pageWork } from './page-fills.js';
import { createRowGroup, KEYED_COLUMN, type RowGroup } from './row-group.js';
import type { IdReads, RowPlaces } from './row-places.js';
import { UNBOUNDED } from './row-places.js';
import type { PendingRows, RowTable } from './row-table.js';
import { NO_NUMBERS, UNBOUNDED_BUDGET } from './shared-values.js';
import type { TablesSignals } from './signals.js';
import type { StateCopies } from './state-copies.js';
import type { StyleTable } from './style-table.js';
import { draftOf, finishChanges, type TableChangeDraft } from './table-changes.js';
import { numberStyles, type TableDefinition } from './table-definition.js';
import type { TableDeltas } from './table-deltas.js';
import type { TableRecord } from './table-record.js';
import type { RowsChange, TablesWrite } from './tables-writer.js';
import type { GroupRef, RowRef, TableWorkBudget } from './types.js';
import type { TablesWorker } from './versions.js';
import { creationWork } from './work-counts.js';
import { pagesAnswered } from './worker-answers.js';
import {
  checkAnsweredPage,
  checkNoRows,
  checkPageDimensions,
  checkPages,
  checkStyleNumbers,
  type PageCheckReads,
} from './write-checks.js';
import type { WriteMarks } from './write-marks.js';

/**
 * The fewest new rows of one write built into row groups of their own rather than put in the
 * delta (fewer go to the delta, drawn from the frame they are written in, unless they continue new
 * rows being gathered; a first estimate, to be set from measured data). It decides how the rows come
 * into the pages, not where the rows are cut once the work is done
 *
 * @internal
 */
export const CREATE_GROUP_MIN_ROWS = 64;

/**
 * The frames the new rows of a creation wait for more written after them before they are built
 * (the writes of a large import come a part at a time). It decides when the work is done, not where
 * the rows are cut
 *
 * @internal
 */
export const CREATE_WAIT_FRAMES = 2;

/** What the new rows taken in ask of the parts of the tables built on them */
export interface NewRowHooks {
  /**
   * Whether a reorder of the groups of a table waits to go in: nothing new is put among its row
   * groups until then
   */
  readonly reorderWaits: (table: RowTable) => boolean;
  /** Told a row group taken in, its rows read in it */
  readonly takenIn: (group: RowGroup) => void;
}

/** The row groups and the new rows waiting to be taken in */
export class NewRows {
  /** The row groups given to `adopt` and not taken in yet, in the order they were given */
  private readonly adoptions: Adoption[] = [];
  /** The new rows built into groups of their own, being gathered or built */
  private readonly creations: Creation[] = [];
  /** The creation of each row in one */
  private readonly creationOf = new Map<RowRef, Creation>();
  private readonly ids: IdReads;
  /** What the checks of the pages taken in read of the tables */
  private readonly pageReads: PageCheckReads;

  constructor(
    private readonly definition: TableDefinition,
    groups: GroupReads,
    private readonly styles: StyleTable,
    private readonly writeMarks: WriteMarks,
    private readonly places: RowPlaces,
    private readonly states: StateCopies,
    private readonly record: TableRecord,
    private readonly deltas: TableDeltas,
    private readonly worker: TablesWorker | undefined,
    private readonly signals: TablesSignals,
    private readonly hooks: NewRowHooks,
  ) {
    this.ids = places.ids;
    this.pageReads = { ids: this.ids, groups, styles };
  }

  /** Whether a row is a new row read from its creation (its handle is not freed while it is) */
  holds(handle: RowRef): boolean {
    return this.creationOf.has(handle);
  }

  /** Whether work is left: row groups to take in, new rows to build */
  get hasWork(): boolean {
    return this.adoptions.length > 0 || this.creations.length > 0;
  }

  /**
   * Whether new rows of a table are left to build or take in: a creation of it (gathering, being
   * built, or queued) or a row group of it waiting
   */
  hasWorkFor(table: RowTable): boolean {
    for (const creation of this.creations) if (creation.table === table) return true;
    for (const adoption of this.adoptions) if (adoption.table === table) return true;
    return false;
  }

  /** Whether row groups built of new rows written are still waiting to be taken in */
  get hasQueued(): boolean {
    return this.adoptions.length > 0;
  }

  /** The rows of the row groups waiting to be taken in, and the positions of their geometries */
  queuedSize(): { rows: number; positions: number } {
    let rows = 0;
    let positions = 0;
    for (const { data } of this.adoptions) {
      rows += data.length;
      positions += data.vertexCount;
    }
    return { rows, positions };
  }

  /** Finds a new row read from its creation until its group is taken in (`RowPlaces.findPlace`) */
  findNew(handle: RowRef): boolean {
    const creation = this.creationOf.get(handle);
    const reading = creation ? this.readingOf(creation) : null;
    const row = reading?.rows.get(handle);
    if (!creation || !reading || row === undefined) return false;
    return this.places.found(creation.table, reading.group, row);
  }

  /**
   * The creation of a new row read from it until its group is taken in (undefined for a row read
   * in a row group or a delta, or no row): the place of the row and whether it is deleted are read
   * from its input (`Creation.inputOf`), without building the creation to be read
   */
  newRowOf(handle: RowRef): Creation | undefined {
    if (this.creationOf.size === 0) return undefined;
    const creation = this.creationOf.get(handle);
    if (!creation) return undefined;
    if (this.places.isPlaced(handle)) return undefined;
    return creation;
  }

  /**
   * The input of a new row read from its creation, while its creation is not built to be read
   * (undefined for a row placed elsewhere, or once its creation is built to be read): a value of
   * the row is read from it without building the creation
   */
  newRowInputOf(handle: RowRef): RowInput | undefined {
    if (this.ids.deltaTable(handle) >= 0 || this.places.rowGroup(this.ids.mainGroup(handle))) {
      return undefined;
    }
    const creation = this.creationOf.get(handle);
    if (!creation || creation.reading) return undefined;
    return creation.inputOf(handle);
  }

  /**
   * Takes row groups into a table at once (`TablesWriter.addPages`): every group is checked
   * before any is taken in, then each is put at its place in the order of the table (into the
   * delta when it cannot be), and its rows are told as created
   */
  addPages(tableId: string, groups: readonly PageData[]): TablesWrite {
    const existing = this.places.rowTable(tableId);
    // The groups of a table whose reorder waits go to the delta, where their rows are given new
    // handles: the handles a page holds are read only when it is taken in as a group
    const adopted = !existing || !this.hooks.reorderWaits(existing);
    checkPages(this.definition, tableId, groups, existing?.groupKeys, adopted, this.pageReads);
    // Nothing is changed before every page is checked
    const table = this.places.tableOf(tableId);
    const drafts = new Map<string, TableChangeDraft>();
    const draft = draftOf(drafts, tableId);
    for (const data of groups) {
      if (this.hooks.reorderWaits(table)) this.deltas.pageToDelta(table, data);
      else this.adoptGroup(table, data);
      for (let r = 0; r < data.length; r++) draft.created.push(data.rows[r]);
      for (const field of this.definition.addedFields) draft.fields.add(field);
      for (const key of data.keyed[KEYED_COLUMN]?.keys ?? []) {
        draft.fields.add(`${this.definition.keyedStart}${key}`);
      }
    }
    const rows: RowsChange = { tables: finishChanges(drafts) };
    this.signals.workWaits();
    return { rows, kept: false, emptied: false };
  }

  /**
   * Takes in the row groups built of new rows written that wait, one group per step, within the
   * budget (`Pages.advanceQueuedBlocks`)
   *
   * @returns Whether groups are still waiting
   */
  takeInQueued(budget: TableWorkBudget): boolean {
    let at = 0;
    while (at < this.adoptions.length && budget.canStep()) {
      const next = this.adoptions[at];
      // The groups of a table whose reorder waits wait with it, in their order
      if (this.hooks.reorderWaits(next.table)) {
        at++;
        continue;
      }
      this.adoptions.splice(at, 1);
      budget.step(() => this.takeIn(next));
    }
    return this.adoptions.length > 0;
  }

  /**
   * Takes in a row group of new rows written, built and waiting: one that cannot be taken in goes
   * to the delta, and its rows are no longer read from their creation
   */
  private takeIn(adoption: Adoption): void {
    const creation = adoption.creation;
    // Its groups were built with rows whose ids are forgotten since (a new row may hold their ids):
    // built again without them
    if (this.writtenForgotten(creation)) {
      this.letGo(adoption);
      this.buildCreationAgain(creation);
      return;
    }
    try {
      // Before anything is changed
      creationWork.beforeTakingOut?.();
      // The rows written or forgotten since the group was built left it
      const data = creation.written
        ? this.withoutRows(adoption.table, adoption.data, creation.written)
        : adoption.data;
      if (data) {
        try {
          this.adoptGroup(adoption.table, data);
        } catch {
          this.deltas.pageToDelta(adoption.table, data);
        }
      }
    } catch (error) {
      this.giveBack(adoption);
      throw error;
    }
    // Once the group, or the delta, counts its rows as users of their styles: none is given again
    this.letGo(adoption);
    this.settleCreated(creation, adoption.data);
  }

  /**
   * Lets go of the numbers of the styles a group taken of the rows of its creation built to be read
   * holds (`Adoption.held`), once it is taken in or dropped
   */
  private letGo(adoption: Adoption): void {
    const kept = adoption.held ? this.definition.keptNumbers(adoption.data) : null;
    if (kept) for (let r = 0; r < kept.length; r++) this.styles.release(kept[r]);
  }

  /**
   * Gives the numbers of the styles a group taken of the rows of its creation built to be read
   * holds back to those rows, as when they were not taken, once it could not be taken in (a throw):
   * the rows built to be read are still read, and let go of the numbers when they are dropped. When
   * they were dropped since (or built again), the group lets go of them
   */
  private giveBack(adoption: Adoption): void {
    const reading = adoption.creation.reading;
    if (adoption.held && reading?.taken && reading.group.data === adoption.data) {
      reading.taken = false;
    } else {
      this.letGo(adoption);
    }
  }

  /**
   * A row group built of new rows without some of its rows, as the rows of a group are cut out
   * of it (`sliceRows`): the group itself when it holds none of them, null when it holds only
   * them. The group is given its handles and the numbers of its styles first (as it is when it is
   * taken in)
   */
  private withoutRows(
    table: RowTable,
    data: PageData,
    left: ReadonlyMap<RowRef, string>,
  ): PageData | null {
    numberStyles(this.definition, this.styles, data);
    if (data.rows.some((handle) => handle < 0)) {
      data.rows.set(this.places.allocate(data.ids, data.idHashes));
    }
    creationWork.rowsRead += data.length;
    const pairs: number[] = [];
    for (let r = 0; r < data.length; r++) if (!left.has(data.rows[r])) pairs.push(0, r);
    if (pairs.length === data.length * 2) return data;
    if (pairs.length === 0) return null;
    const [kept] = mergePageData({
      columns: this.definition.columns,
      sources: [data],
      sourceRows: Int32Array.from(pairs),
      groups: table.groupKeys,
      isSorted: true,
      targetRows: UNBOUNDED,
      targetVertices: UNBOUNDED,
      rowDimensionMasks: this.definition.mergeDimensions(this.styles, [data], pairs),
    });
    return kept;
  }

  /**
   * Takes the rows of a group of a creation taken in (or put in the delta) out of the creation,
   * and ends it once its last group is: only the rows of the group are read (they leave the rows
   * of the creation when those are next read)
   */
  private settleCreated(creation: Creation, data: PageData): void {
    for (let r = 0; r < data.length; r++) {
      const handle = data.rows[r];
      if (this.creationOf.get(handle) === creation) this.creationOf.delete(handle);
      creation.takeOut(handle);
    }
    creationWork.rowsRead += data.length;
    this.dropReading(creation);
    creation.queued--;
    if (creation.queued <= 0) this.endCreation(creation);
  }

  /**
   * Builds the creations whose rows stopped coming, and the pages cut out of the rows gathered
   * (`cutGathered`), into row groups, in the Worker of the host when it has one, and queues them to
   * be taken in
   *
   * @param wait Whether a creation waits for more rows (false: every one is built now)
   */
  advance(budget: TableWorkBudget, wait: boolean): void {
    for (const creation of this.creations) {
      if (creation.status === 'gathering') creation.idle++;
    }
    for (const creation of [...this.creations]) {
      // Its rows are read from it until the reorder of its table is in, and built then
      if (creation.status !== 'gathering' || this.hooks.reorderWaits(creation.table)) continue;
      if (wait && creation.idle <= CREATE_WAIT_FRAMES) continue;
      // Nothing to build: all its rows were cut out, or left it
      if (creation.size === 0) {
        this.endCreation(creation);
        continue;
      }
      const worker = this.worker;
      if (worker && wait && !creation.refused) {
        // Its rows built to be read are taken as its group on the main thread, not built: out of
        // the budget, as the creations given to the Worker are, so that those after it are given
        const taken = this.takeReading(creation);
        if (taken) {
          this.queueCreation(creation, [taken], true);
          continue;
        }
        creation.status = 'building';
        const inputs = creation.rows.map((row) => row.input);
        const options = {
          groups: creation.table.groupKeys.entriesOf(groupsNamedBy(inputs)),
          targetRows: pageWork.targetRows,
          targetVertices: pageWork.targetVertices,
        };
        pagesAnswered(inputs.length, () => worker.build(inputs, options))
          .then((groups) => {
            if (creation.status !== 'building') return;
            for (const data of groups) {
              checkAnsweredPage(this.definition, data, this.styles, false);
            }
            this.signals.run(() => this.queueCreation(creation, groups));
          })
          .catch((error) => {
            // Refused, or the pages that came back could not be queued
            console.error(error);
            if (creation.status === 'building') this.buildOnMainThread(creation);
          });
        continue;
      }
      if (!budget.canStep()) break;
      budget.step(() => this.queueBuilt(creation));
    }
  }

  /**
   * Queues the groups of a creation to be taken in: the rows built to be read when they are its
   * group (`readingAsPage`), else the groups built on the main thread (`buildCreation`)
   */
  private queueBuilt(creation: Creation): void {
    const taken = this.takeReading(creation);
    if (taken) this.queueCreation(creation, [taken], true);
    else this.queueCreation(creation, this.buildCreation(creation));
  }

  /**
   * The rows of a creation built to be read (`readingOf`) when they are the one row group it is
   * built into on the main thread (`buildCreation`), or null. They are when they hold its rows now
   * and the builder that built them counted them as one page, cut as the builder of the main thread
   * cuts them (in the order of their keys, after the head of the creation, at the targets of a page)
   * with the head and the targets of now: the builder then builds the rows of the same inputs in the
   * same order into a group of the same values (the rows built to be read are given their handles
   * and the numbers of their styles, as a group is when it is taken in). The pages are not counted
   * again here, of the rows built: their coordinates are counted otherwise there
   * (`groupRowVertices`). They hold its rows now when they were built of the list of its rows it
   * holds now, as long as it was then (`CreationReading.built`): rows that leave it put its rows in
   * a new list, and rows that come are added to the list. Not taken twice
   */
  private readingAsPage(creation: Creation): PageData | null {
    const reading = creation.reading;
    if (!reading || reading.taken || reading.pages !== 1) return null;
    const built = reading.built;
    if (creation.rows !== built || built.length !== reading.group.data.length) return null;
    const count = reading.count;
    if (
      count.head !== creation.head ||
      count.targetRows !== pageWork.targetRows ||
      count.targetVertices !== pageWork.targetVertices
    ) {
      return null;
    }
    return reading.group.data;
  }

  /**
   * Takes the rows of a creation built to be read as its row group (`readingAsPage`), or null: the
   * numbers of the styles counted for them are the group's (`Adoption.held`), and they are still
   * read until they are dropped
   */
  private takeReading(creation: Creation): PageData | null {
    const data = this.readingAsPage(creation);
    if (!data) return null;
    (creation.reading as CreationReading).taken = true;
    creationWork.readingsTaken++;
    return data;
  }

  /**
   * Cuts the rows a creation gathers as the tables cut rows, from its first row (after its head,
   * when it has one), the rows after them not known: each page that ends at a ready cut
   * (`readyCuts`) goes into a creation of its own, built from the next frame, and the rest keeps
   * gathering. The rows after the last ready cut stay, as the next rows, or the end of the rows once
   * it is built, decide where they are cut. The pages are cut of its rows alone, not of the group
   * before it: the ones that are not those of the table cut at once are cut again once it is
   * counted (`PageFills`). Once rows are cut out, the rest begins at a ready cut: its head is
   * dropped (the first creation cut out takes it)
   *
   * A creation gathering holds the row limit of a page and one at most (`readyCutRows`), every row
   * counted, live or not (so the work of a write stays within its rows and that many): live rows
   * that many hold a ready cut. Rows not live weigh nothing, so the rest may hold more: then it
   * goes too, ended after the rows not live that follow its last live row (the end of the rows),
   * and the creation keeps gathering, empty, from its last row: the writes that continue the run
   * continue it, whatever their size. Its live rows are cut where they were, as rows not live are
   * in the page of the live row before them. When none of its rows is live, they go that many at a
   * time
   */
  private cutGathered(creation: Creation): void {
    const rows = creation.rows;
    const n = rows.length;
    const cutRows = cutRowsOf(rows);
    const live = cutRows.live;
    let lives = 0;
    for (let i = 0; i < n; i++) lives += live[i];
    // Each less than the number of rows
    const ends = cutsAfterHead(cutRows, creation.head, (rows) =>
      readyCuts(rows, pageWork.targetRows, pageWork.targetVertices),
    );
    const cut = ends.length;
    const start = cut === 0 ? 0 : ends[cut - 1];
    // Past the bound, every row goes
    const most = readyCutRows(pageWork.targetRows);
    const all = n - start > most;
    if (cut === 0 && !all) return;
    for (let k = 0; k < cut; k++) {
      this.cutOut(creation, rows.slice(k === 0 ? 0 : ends[k - 1], ends[k]));
    }
    if (!all) {
      const rest = rows.slice(start);
      creation.rows = rest;
      creation.first = keySourceOf([rest[0].input]);
      return;
    }
    // Live rows past the bound hold a ready cut: only rows not live take them past it
    let livesAfter = 0;
    for (let i = start; i < n; i++) livesAfter += live[i];
    if (livesAfter > most) creationWork.liveCutOut++;
    if (lives > 0) this.cutOut(creation, rows.slice(start));
    else for (let at = 0; at < n; at += most) this.cutOut(creation, rows.slice(at, at + most));
    // It keeps gathering the rows that follow, from its last row
    creation.rows = [];
    creation.first = keySourceOf([rows[n - 1].input]);
  }

  /**
   * Puts rows cut of a creation gathering into a creation of their own, before it: the first rows
   * cut out of it take its head, which it holds no more
   */
  private cutOut(creation: Creation, page: CreationRow[]): void {
    const out = this.newCreation(
      creation.table,
      keySourceOf([page[0].input]),
      keySourceOf([page[page.length - 1].input]),
    );
    out.rows = page;
    out.head = creation.head;
    creation.head = null;
    // Built from the next frame
    out.idle = CREATE_WAIT_FRAMES + 1;
    out.cutOut = true;
    this.creations.splice(this.creations.indexOf(creation), 0, out);
    for (const row of page) this.creationOf.set(row.handle, out);
  }

  /** A new creation, whose groups no longer named are recorded (checked at the end) */
  private newCreation(table: RowTable, first: RowKeySource, last: RowKeySource): Creation {
    return new Creation(table, first, last, (group) => this.record.groupUnnamed(group, table));
  }

  /**
   * Builds the rows of a creation into row groups on the main thread, cut after its head (the live
   * rows of the delta before it at the head of the table) when it has one
   */
  private buildCreation(creation: Creation): PageData[] {
    const builder = createTablePageBuilder(
      {
        columns: this.definition.columns,
        rowDimensions: this.definition.rowDimensions,
        targetRows: pageWork.targetRows,
        targetVertices: pageWork.targetVertices,
        coordinateSystem: this.definition.coordinates,
      },
      // The rows of a write, checked before it changed anything
      creation.table.groupKeys,
      creation.head,
    );
    creationWork.rowsRead += creation.rows.length;
    for (const row of creation.rows) builder.addRow(row.input);
    return builder.finish();
  }

  /**
   * Queues the groups of a creation built, to be taken in (its rows are read from it until they
   * are)
   */
  private queueCreation(creation: Creation, groups: PageData[], held = false): void {
    if (groups.length === 0) {
      this.endCreation(creation);
      return;
    }
    creation.status = 'queued';
    creation.queued = groups.length;
    const wasPending = this.adoptions.length > 0;
    for (const data of groups) this.adoptions.push({ table: creation.table, data, creation, held });
    if (!wasPending && this.adoptions.length > 0) this.signals.workWaits();
  }

  /** Ends a creation: its rows not taken in are no longer read from it */
  private endCreation(creation: Creation): void {
    creation.status = 'done';
    creation.head = null;
    const at = this.creations.indexOf(creation);
    if (at >= 0) this.creations.splice(at, 1);
    for (const row of creation.rows) {
      if (this.creationOf.get(row.handle) === creation) this.creationOf.delete(row.handle);
    }
    creation.leaveGroups();
    this.dropReading(creation);
  }

  /**
   * Whether the id of a row that left a creation since its groups were built is forgotten (its
   * groups hold the row by its id, which a new row may hold now)
   */
  private writtenForgotten(creation: Creation): boolean {
    if (!creation.written) return false;
    for (const [handle, id] of creation.written) if (this.ids.handleOf(id) !== handle) return true;
    return false;
  }

  /**
   * Builds a creation whose groups are built and queued again, without the rows that left it since,
   * and takes it in now
   */
  private buildCreationAgain(creation: Creation): void {
    for (const adoption of this.adoptions.filter((entry) => entry.creation === creation)) {
      this.adoptions.splice(this.adoptions.indexOf(adoption), 1);
      this.letGo(adoption);
    }
    const taken = this.takeReading(creation);
    const groups = taken ? [taken] : this.buildCreation(creation);
    // Built of its rows as they are: no group holds a row that left it
    creation.written = null;
    creation.status = 'queued';
    creation.queued = groups.length;
    if (groups.length === 0) this.endCreation(creation);
    for (const data of groups) {
      this.takeIn({ table: creation.table, data, creation, held: taken !== null });
    }
  }

  /**
   * The new rows of a table not taken in yet, built to be read: one group per creation of the
   * table, with the rows gone from it (`readingOf`)
   */
  pendingGroups(table: RowTable): PendingRows[] {
    const out: PendingRows[] = [];
    for (const creation of this.creations) {
      if (creation.table !== table || creation.size === 0) continue;
      const reading = this.readingOf(creation);
      if (reading) out.push(reading);
    }
    return out;
  }

  /**
   * The rows of a creation not taken in yet, built to be read (made when first read): the place of
   * a row and the table are both read from here, so they read the same rows
   */
  private readingOf(creation: Creation): CreationReading | null {
    if (creation.reading || creation.size === 0) return creation.reading;
    const built = creation.rows;
    creationWork.rowsRead += built.length;
    // Counted as pages as they are built, as the main thread builds them now (`readingAsPage`)
    const count: PageCount = {
      targetRows: pageWork.targetRows,
      targetVertices: pageWork.targetVertices,
      head: creation.head,
    };
    const counted = this.places.buildCounted(
      creation.table,
      built.map((row) => row.input),
      count,
    );
    if (!counted) return null;
    const data = counted.data;
    const group = createRowGroup(-1, data, this.writeMarks.mark, false, true);
    const rows = new Map<RowRef, number>();
    const kept = this.definition.keptNumbers(data);
    for (let r = 0; r < data.length; r++) {
      rows.set(data.rows[r], r);
      if (kept) this.styles.retain(kept[r]);
    }
    creation.reading = {
      group,
      rows,
      gone: null,
      built,
      count,
      pages: counted.pages,
      taken: false,
    };
    this.states.fillGroup(group);
    return creation.reading;
  }

  /**
   * Drops what was built to read the rows of a creation (they are built again when next read): the
   * numbers of the styles counted for them are let go of, but when they were taken as its group
   * (the group lets go of them)
   */
  private dropReading(creation: Creation): void {
    const reading = creation.reading;
    creation.reading = null;
    const kept = reading && !reading.taken ? this.definition.keptNumbers(reading.group.data) : null;
    if (kept) {
      for (let r = 0; r < kept.length; r++) this.styles.release(kept[r]);
    }
    this.record.readingDropped(creation);
  }

  /**
   * A row leaves what was built to read the rows of its creation (nothing when they are not built):
   * it is marked gone there, and found there no more, and the table is told. The others are not
   * built again
   */
  private leaveReading(creation: Creation, handle: RowRef): void {
    const reading = creation.reading;
    const row = reading?.rows.get(handle);
    if (reading && row !== undefined) {
      reading.rows.delete(handle);
      if (!reading.gone) reading.gone = new Uint8Array(reading.group.data.length);
      reading.gone[row] = 1;
    }
    this.record.readingLeft(creation, handle);
  }

  /**
   * Takes a new row out of its creation, written (it goes to the delta) or about to have its id
   * forgotten (its id is read here): only the row is read. The groups built of the creation leave
   * it out when they are taken in, and it leaves the rows built to read the creation
   */
  takeWrittenOut(creation: Creation, handle: RowRef): void {
    if (this.creationOf.get(handle) === creation) this.creationOf.delete(handle);
    creation.takeOut(handle);
    if (creation.status === 'building' || creation.status === 'queued') {
      if (!creation.written) creation.written = new Map();
      creation.written.set(handle, this.ids.idOf(handle) as string);
    }
    this.leaveReading(creation, handle);
  }

  /**
   * Leaves a creation the Worker refused to be built on the main thread, from the next frame,
   * within the budget (`queueBuilt`): of its rows as they are, so no group holds a row that left it
   */
  private buildOnMainThread(creation: Creation): void {
    creation.status = 'gathering';
    creation.refused = true;
    // No write continues it, and it waits for no more rows
    creation.cutOut = true;
    creation.idle = CREATE_WAIT_FRAMES + 1;
    creation.written = null;
    this.signals.workWaits();
  }

  /**
   * Takes new rows of one write into a creation when their keys are a run no row of the table is
   * within, at a place between two groups: a new one when they are many, or the creation at the
   * same place whose rows they follow. Past the size of a group of the delta, a run gathers wherever
   * it is, and goes into the delta when it is taken in
   *
   * @returns Whether they were taken (they go to the delta otherwise)
   */
  tryCreate(table: RowTable, rows: DeltaInput[]): boolean {
    const keys = keySourceOf(rows.map((row) => row.input));
    const order = rows.map((_, i) => i);
    const groupKeys = table.groupKeys;
    order.sort((a, b) => compareRowKeys(keys, a, keys, b, groupKeys));
    const first = order[0];
    const last = order[order.length - 1];
    // Past the size of a group of rows in the delta, the rows of a run among the rows of the table
    // gather too, and go into it a group at a time when they are taken in
    const large = table.delta.length >= pageWork.targetRows;
    if (!large && !this.withinGap(table, keys, first, keys, last)) return false;
    const cmp = (a: RowKeySource, i: number, b: RowKeySource, j: number): number =>
      compareRowKeys(a, i, b, j, groupKeys);
    // The creation whose rows these follow, with no row of the table between them
    let target: Creation | null = null;
    // Whether rows of another creation of the table are before them (a new creation has no head)
    let afterCreation = false;
    for (const creation of this.creations) {
      if (creation.table !== table) continue;
      const before = cmp(creation.last, 0, keys, first) < 0;
      const after = cmp(keys, last, creation.first, 0) < 0;
      // Within the run of another creation: not a run of its own
      if (!before && !after) return false;
      if (before && creation.size > 0) afterCreation = true;
      if (
        before &&
        creation.status === 'gathering' &&
        !creation.cutOut &&
        (!target || cmp(target.last, 0, creation.last, 0) < 0)
      ) {
        target = creation;
      }
    }
    // A creation whose rows were all cut out holds none: the write follows its last row
    const continues = (creation: Creation): boolean =>
      creation.size === 0
        ? this.rightAfter(table, creation.last, keys, first) &&
          this.withinGap(table, keys, first, keys, last)
        : this.withinGap(table, creation.first, 0, keys, last);
    if (target && !large && !continues(target)) target = null;
    // Rows of the delta within the run (from the last row of the creation continued)
    const from = target ? target.last : keys;
    if (!large && this.deltas.within(table, from, target ? 0 : first, keys, last)) return false;
    if (!target) {
      if (rows.length < CREATE_GROUP_MIN_ROWS) return false;
      target = this.newCreation(table, oneKey(keys, first), oneKey(keys, last));
      if (!large && !afterCreation) target.head = this.headOf(table, keys, first);
      this.creations.push(target);
    } else {
      if (target.size === 0) target.first = oneKey(keys, first);
      target.last = oneKey(keys, last);
      target.idle = 0;
    }
    // In the order of their keys, after the rows of the creation: each counted once, as it comes
    for (const i of order) {
      const row = rows[i];
      target.add({
        handle: row.handle,
        input: row.input,
        vertices: inputVertexCount(this.definition, row.input),
        hash: hashUtf8(keys.ids, i),
      });
      this.creationOf.set(row.handle, target);
    }
    this.cutGathered(target);
    this.dropReading(target);
    this.signals.workWaits();
    return true;
  }

  /**
   * The live rows of the delta of a table before a key, when no row group of the table is before it
   * (null when one is, or no such row is there): the rows a creation that begins at the key is cut
   * after (`Creation.head`), their coordinates and the hashes of their ids, in the order of the
   * table. It is not asked for when rows of another creation of the table are before the key (cut
   * out and waiting, or being built): they are between the rows of the delta and the key, and are
   * not in the head, so the creation is cut from its own first row, as after a row group. Every part of the delta is read, the rows gone and deleted left out: the parts overlap,
   * and are in the order of the keys only while the keys of the groups are those they were put in
   * with, so the rows are put in their order here
   */
  private headOf(table: RowTable, keys: RowKeySource, first: number): PageCutHead | null {
    if (table.groupCount > 0) {
      const at = table.positionOfKey(keys, first);
      if (!at || table.orderOf(at.group) !== 0 || at.slot !== 0) return null;
    }
    const groupKeys = table.groupKeys;
    const before: { data: PageData; group: RowGroup; row: number }[] = [];
    for (const part of table.delta.parts) {
      const data = part.group.data;
      this.deltas.countRead(data.length);
      for (let r = 0; r < data.length; r++) {
        if (part.gone[r] === 1 || (data.flags[r] & ROW_FLAG_DELETED) !== 0) continue;
        if (compareRowKeys(data, r, keys, first, groupKeys) < 0) {
          before.push({ data, group: part.group, row: r });
        }
      }
    }
    if (before.length === 0) return null;
    before.sort((a, b) => compareRowKeys(a.data, a.row, b.data, b.row, groupKeys));
    const vertices = new Int32Array(before.length);
    const hashes = new Uint32Array(before.length);
    for (let i = 0; i < before.length; i++) {
      const { data, group, row } = before[i];
      vertices[i] = groupRowVertices(group, row);
      hashes[i] = hashUtf8(data.ids, row);
    }
    return { vertices, hashes };
  }

  /**
   * Whether a key comes right after another in a table: no row of a group is between them (the one
   * before may be a row of a group, the last of it then)
   */
  private rightAfter(
    table: RowTable,
    beforeKeys: RowKeySource,
    afterKeys: RowKeySource,
    after: number,
  ): boolean {
    if (table.groupCount === 0) return true;
    const a = table.positionOfKey(beforeKeys, 0);
    const b = table.positionOfKey(afterKeys, after);
    if (!a || !b || a.group !== b.group || b.slot % 2 === 1) return false;
    return b.slot - a.slot <= 1;
  }

  /**
   * Whether a run of keys `[first, last]` falls between two groups of a table (or before the
   * first, after the last): no row of a group is within it
   */
  private withinGap(
    table: RowTable,
    firstKeys: RowKeySource,
    first: number,
    lastKeys: RowKeySource,
    last: number,
  ): boolean {
    if (table.groupCount === 0) return true;
    const a = table.positionOfKey(firstKeys, first);
    const b = table.positionOfKey(lastKeys, last);
    if (!a || !b || a.group !== b.group || a.slot !== b.slot || a.slot % 2 === 1) return false;
    const g = table.orderOf(a.group);
    return a.slot === 2 * table.groupAt(g).data.length || (g === 0 && a.slot === 0);
  }

  /** Takes in one row group: the handles and the numbers of its styles */
  private adoptGroup(table: RowTable, data: PageData): void {
    if (data.rows.some((handle) => handle < 0)) {
      data.rows.set(this.places.allocate(data.ids, data.idHashes));
    }
    checkNoRows(data, this.ids);
    // The styles of a group built in a Worker get the numbers of the table of styles
    numberStyles(this.definition, this.styles, data);
    const styles = this.definition.keptNumbers(data) ?? NO_NUMBERS;
    checkStyleNumbers(styles, this.styles);
    checkPageDimensions(this.definition, data, this.styles);
    // A group whose rows are not in the order of their keys, or whose keys overlap the rows of
    // another group (one taken in, or built of rows written, since it was made), is not left
    // out: its rows go to the delta, read and drawn at their places at once, and into the row
    // groups with their next versions
    if (data.length > 0 && (!table.inKeyOrder(data) || table.overlaps(data))) {
      this.deltas.pageToDelta(table, data);
      return;
    }
    const group = createRowGroup(this.places.newGroupHandle(), data, this.writeMarks.mark);
    this.places.insertGroup(table, group);
    for (let r = 0; r < data.length; r++) {
      const handle = data.rows[r];
      this.places.setMain(handle, group.handle, r);
      this.places.rehome(handle, data.ids, r);
    }
    this.hooks.takenIn(group);
  }

  /**
   * The rows built to be read of the creation of a new row read from it (null for a row of no
   * creation, or a creation not built to be read): nothing is built
   */
  newCopyOf(handle: RowRef): CreationReading | null {
    return this.creationOf.get(handle)?.reading ?? null;
  }

  /**
   * The rows built to be read of the creations of a table that hold rows, or keys of their ends,
   * that name groups (nothing is built)
   */
  newCopiesNaming(table: RowTable, groups: ReadonlySet<GroupRef>): RowGroup[] {
    const out: RowGroup[] = [];
    for (const creation of this.creations) {
      if (creation.table !== table || !creation.reading) continue;
      for (const group of groups) {
        if (!creation.names(group)) continue;
        out.push(creation.reading.group);
        break;
      }
    }
    return out;
  }

  /**
   * Builds the new rows written and takes in every row group waiting at once
   * (`Pages.addQueuedPages`), but the ones of a table whose reorder of groups waits
   */
  addQueued(): void {
    this.advance(UNBOUNDED_BUDGET, false);
    this.takeInQueued(UNBOUNDED_BUDGET);
  }

  /** The new rows read from their creations are built again (the groups changed) */
  dropReadings(): void {
    for (const creation of this.creations) this.dropReading(creation);
  }

  /** Adds the new rows of a table that name a group, in the order of their creations */
  membersOf(table: RowTable, group: GroupRef, out: RowRef[]): void {
    for (const creation of this.creations) {
      if (creation.table !== table) continue;
      for (const row of creation.rows) {
        if (row.input.group === group) out.push(row.handle);
      }
    }
  }

  /** Adds the keys the new rows hold in the `struct` column, deleted rows left out */
  addKeys(column: string, found: Set<string>): void {
    for (const creation of this.creations) {
      for (const row of creation.rows) {
        if (this.creationOf.get(row.handle) === creation) addKeysOfInput(row.input, column, found);
      }
    }
  }

  /** Whether a new row of a table, or the key of an end of one of its creations, names a group */
  names(table: RowTable, group: GroupRef): boolean {
    for (const creation of this.creations) {
      if (creation.table === table && creation.names(group)) return true;
    }
    return false;
  }

  /** The row groups queued and the new rows gathered go (the rows are all taken out) */
  clear(): void {
    for (const creation of [...this.creations]) this.endCreation(creation);
    this.creations.length = 0;
    this.creationOf.clear();
    for (const adoption of this.adoptions) this.letGo(adoption);
    this.adoptions.length = 0;
  }
}

/** The rows of a creation as they are cut (`pageCuts`), in their order */
function cutRowsOf(rows: readonly CreationRow[]): PageCutRows & { readonly live: Uint8Array } {
  const n = rows.length;
  const vertices = new Int32Array(n);
  const hashes = new Uint32Array(n);
  const live = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    vertices[i] = rows[i].vertices;
    hashes[i] = rows[i].hash;
    live[i] = rows[i].input.deleted === true ? 0 : 1;
  }
  return { length: n, vertices, hashes, live };
}

/** The groups new rows name, each once */
function groupsNamedBy(inputs: readonly RowInput[]): Set<GroupRef> {
  const named = new Set<GroupRef>();
  for (const input of inputs) {
    if (input.group !== undefined && input.group >= 0) named.add(input.group);
  }
  return named;
}
