// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The implementation of the tables: rows held as pages of columns (`TablesStore`)
 *
 * Here are the tables themselves: the ids and their handles, the dictionary of the values the
 * tables keep, the groups, the state of the rows, the pages of every table and the rows
 * changed since (the delta of each table). The user of the tables reads them as they are drawn and
 * hit through the internals declared here (`Pages`), and adds what it makes of the rows by
 * extending the class.
 *
 * A row is read from one place: its row in its group, or its copy in the delta of a table when
 * it has one (the copy in its group is hidden then, `STATE_DELTA`). A write that fits the
 * columns of its row is written in place; a write that moves the row in the order or to another
 * table, and a new row, put a copy of the row in the delta.
 */

import { type ByteColumn, ValueStringCache } from '@sakuzu/tabane/columns';
import type { BBox } from '../bbox-type.js';
import { type CoordinateSystem, sortKeyOf } from '../coordinate-system.js';
import { KasaneError } from '../kasane-error.js';
import type { RowBBoxes } from '../row-blocks/row-boxes.js';
import type { RowDimensions } from '../row-blocks/row-dimensions.js';
import type { RowInput } from '../row-blocks/row-group-builder.js';
import type { PageData } from '../row-blocks/row-group-types.js';
import { GroupOrders } from './group-orders.js';
import { GroupTable, TableGroupKeys } from './group-table.js';
import { IdIndex } from './id-index.js';
import { InPlaceWrites } from './in-place-writes.js';
import { ItemWalk, type ItemWalkSource } from './item-walk.js';
import { KeptDeletions } from './kept-deletions.js';
import { CREATE_WAIT_FRAMES, NewRows } from './new-rows.js';
import { type PageFillStats, PageFills, pageWork } from './page-fills.js';
import { clockNow } from './row-box-index.js';
import type { RowGroup } from './row-group.js';
import { type RowPlace, RowPlaces } from './row-places.js';
import type { RowStates, ValueStates } from './row-state.js';
import type { RowTable } from './row-table.js';
import type { ReadValuesOptions, RowField, RowValues, TableColumns } from './row-values.js';
import { RowWrites } from './row-writes.js';
import { UNBOUNDED_BUDGET } from './shared-values.js';
import type { TablesSignals } from './signals.js';
import { StateCopies } from './state-copies.js';
import { StyleTable } from './style-table.js';
import { NO_ROWS } from './table-changes.js';
import { checkOrderFields, TableDefinition } from './table-definition.js';
import { type DeltaStats, TableDeltas } from './table-deltas.js';
import { type RowReadContext, TableReads } from './table-reads.js';
import { TableRecord, type TablesNotices } from './table-record.js';
import { givenBoxOf, givesBoxOf, TableRowBoxes } from './table-row-boxes.js';
import { RowTableView, type TableView } from './table-view.js';
import type {
  RebuildPagesOptions,
  TableGroupPatch,
  TablesWrite,
  TablesWriteOptions,
  TablesWriter,
} from './tables-writer.js';
import type {
  DeltaRowsChange,
  GroupRef,
  InPlaceRowWrite,
  RowCursor,
  RowGroupHandle,
  RowRef,
  ScheduleIdleWork,
  TableScanOptions,
  TableWorkBudget,
} from './types.js';
import { VersionSwaps } from './version-swaps.js';
import {
  type GroupVersion,
  type GroupVersionReceiver,
  type TablesWorker,
  VERSION_WAIT_FRAMES,
} from './versions.js';
import { WriteMarks } from './write-marks.js';

export type { RowPlace } from './row-places.js';
export type { DeltaStats } from './table-deltas.js';
export type { RowReadContext } from './table-reads.js';

/** The passes `TablesStore.flushVersions` makes at most */
const FLUSH_PASSES = 1024;

/** The passes `TablesStore.rebuildPages` makes for the rows written that wait for more to come */
const WAITING_PASSES = Math.max(CREATE_WAIT_FRAMES, VERSION_WAIT_FRAMES) + 1;

/**
 * The options of the tables (`createTables`): what the user of the tables declares of its rows,
 * and how the tables run their work
 */
export interface TablesOptions {
  /**
   * Where the large merges and builds of rows run (on the main thread, within the time of the
   * frames, when omitted)
   */
  readonly worker?: TablesWorker;
  /**
   * Called by `TablesWriter.release` only, with the deleted rows that nothing keeps any more once
   * the token is let go of: the user of the tables forgets their ids (`TablesWriter.forgetIds`)
   * once it no longer needs them. The rows a write deletes without a token are in what it returns
   * (`TableRowsChange.deleted`), and are not told here
   */
  readonly onRelease?: (rows: Int32Array) => void;
  /**
   * The system of the coordinates the bbox of the rows and their spatial index are made in (the
   * plane when omitted)
   */
  readonly coordinateSystem?: CoordinateSystem;
  /** The number of strings read from the columns that are kept (50,000 when omitted) */
  readonly stringCacheSize?: number;
  /**
   * When the tables run their work, a slice at a time: the build of the index of the boxes of the
   * rows (none: it is left to the first search)
   */
  readonly scheduleIdleWork?: ScheduleIdleWork;
  /**
   * The columns of the rows of all the tables, by their names: what the names of the fields of the
   * values of rows written and read are checked against
   */
  readonly columns: TableColumns;
  /**
   * Where the dimensions of the rows come from: a `value` column of `columns`, and the dimensions
   * of a row by its value there (every row is `xy` when omitted). The points of a row have exactly
   * its dimensions, NaN for a value a point does not have; a page holds those of its rows
   * together. A row that has a shape is written other dimensions with its shape only. The rows a
   * Worker builds for the tables are to be built with the same
   */
  readonly rowDimensions?: RowDimensions;
  /**
   * The columns of the groups, by their names, besides their fixed fields (`id`, `parent`, `key`;
   * none when omitted): what the names of the fields of the values of groups written are checked
   * against
   */
  readonly groupColumns?: TableColumns;
  /**
   * The fields whose new value places a row again, as a new place does (none when omitted): what
   * the drawing cuts the rows by. A row written another value of one goes to the delta rather
   * than being written in place. A `value` column and a key of a `struct` column
   * (`<column>:<key>`) can be declared
   */
  readonly orderFields?: readonly RowField[];
  /**
   * The boxes of the rows whose box comes from more than their points (none when omitted: every
   * row has the box of its points). The value of one
   * `value` column tells which rows give their box (`RowBBoxes.column`). Asked each time the box of
   * a row is made, and asked again by `TablesWriter.refreshBBoxes`; a write of any value of a row
   * that gives its box makes its box again
   */
  readonly rowBBoxes?: RowBBoxes;
  /**
   * The number of bits of the state of each row (0 to 13; none when omitted): the lowest bits
   * of the copy of the state of a row, set with `TablesWriter.setRowStates`. Up to 8 take one byte
   * per row. The bits above them, up to the 13th, are left to `TablesWriter.setGroupStates` and
   * `valueStates`
   */
  readonly rowStateBitCount?: number;
  /**
   * The bits of the copy of the state of a row that leave it out of the visible rows
   * (`listVisibleRowRefs`; none when omitted). The rows deleted and read elsewhere are left out anyway
   */
  readonly hiddenMask?: number;
  /**
   * The bits of the copy of the state of a row that leave it out of the order listed
   * (`TableView.listed`; none when omitted): an item outside a group by the state of its row, a
   * group by the bits it gives its members (`setGroupStates`, `valueStates.groupFlags`), a member
   * of a group by the state of its row. Declared apart from `hiddenMask`: a row may be listed and
   * not drawn
   */
  readonly unlistedMask?: number;
  /**
   * The byte per row the drawing side reads, made of the copy of the state of the row each time it
   * is made (0 when omitted)
   */
  readonly getStateByte?: (state: number) => number;
  /**
   * The bits of the copy of the state of a row made from values (none when omitted): from `flag`
   * columns of the rows and of the groups, and from values of `value` columns kept by each page
   */
  readonly valueStates?: ValueStates;
  /**
   * What a read through the reading side of the tables (`Tables`) calls first (none: nothing): a
   * user that writes over several tasks finishes the write there, so that what is read is what the
   * write leaves. Each read of a view of a table and each batch of a scan goes through it, a view
   * kept from before included; the side that draws reads the pages, which do not
   */
  readonly beforeRead?: () => void;
}

/**
 * What the user of the tables reads of them besides their reading side: what draws the rows and
 * hits them
 */
export interface Pages<V = unknown> {
  /** The ids of the rows, and their references */
  readonly ids: IdIndex;
  /** The values of the `whole` column the tables keep (`'tables'`), numbered */
  readonly styles: StyleTable<V>;
  /** The groups of the tables */
  readonly groups: GroupTable;
  /**
   * The keys of the order of groups written whose reorder did not go in yet: the rows of their
   * members are read and drawn where the keys before put them until it does. The writes
   * (`ItemWalk`) and the items of the tables (`OrderSections`) read the order written
   */
  readonly writtenOrders: ReadonlyMap<GroupRef, string>;
  /** The bits of the state of each handle (`setRowStates`) */
  readonly rowStates: RowStates;
  /** The strings read from the columns that are kept (`stringCacheSize`) */
  readonly strings: ValueStringCache;
  /** What the values of a row are read with */
  readonly readContext: RowReadContext<V>;
  /** Changes with every change of the rows drawn of any table */
  readonly revision: number;
  /** The write mark the rows written are stamped with (`write-marks.ts`) */
  readonly writeMarks: WriteMarks;
  /**
   * Sets the write mark the rows written from now on are stamped with. Give it before the first
   * write of values of a frame: a number that only goes up, of 32 bits
   *
   * @throws KasaneError (`invalidState`) for a mark below the one before
   */
  setWriteMark(mark: number): void;
  /** The rows of a table (undefined for a table that holds none) */
  rowTable(tableId: string): RowTable | undefined;
  /**
   * The state of a row as its copy in its row group is made: from the sets of the state, its
   * values, its group and where it is read (the checks compare the copy with it)
   */
  rowStateOf(group: RowGroup, row: number): number;
  /** The table and the row group of a handle of a row group */
  rowGroup(handle: RowGroupHandle):
    | {
        /** The table */
        table: RowTable;
        /** The page */
        group: RowGroup;
      }
    | undefined;
  /** Where the row of a handle is read (undefined for a handle of no row) */
  placeOf(handle: RowRef): RowPlace | undefined;
  /**
   * The rows of a table whose boxes meet a box, in the order of the table: the rows a click there
   * may hit. Every row of the tables is in one spatial index by the box it covers as it is drawn
   * (`row-box-index.ts`): the box of its positions, or the box the user of the tables gives for
   * it (`TablesOptions.rowBBoxes`)
   *
   * @param visit Receives each row, in order, with the group it is read from
   */
  searchRowBoxes(
    table: RowTable,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    visit: (group: RowGroup, row: number) => void,
  ): void;
  /**
   * The rows of a table whose boxes meet one of several boxes, each once, in the order of the
   * table (as {@link Pages.searchRowBoxes} for one)
   *
   * @param boxes The boxes, `[minX, minY, maxX, maxY]` one after another
   * @param visit Receives each row, in order, with the group it is read from
   */
  searchRowBoxesIn(
    table: RowTable,
    boxes: readonly number[],
    visit: (group: RowGroup, row: number) => void,
  ): void;
  /**
   * Reads every box the user of the tables gives (`TablesOptions.rowBBoxes`) again: what
   * they are worked out from changed (the size of the tiles, the calculation of a type), and
   * which rows give their box is asked again (`TablesWriter.refreshBBoxes`)
   */
  refreshBBoxes(): void;
  /** The rows in the index of the boxes, and the bytes it holds about */
  rowBoxIndexSize(): {
    /** The rows in the index */
    readonly rows: number;
    /** The bytes it holds, about */
    readonly bytes: number;
  };
  /**
   * The walk of the items of a table in the order written (`ItemWalk`; null for a table that holds
   * no row)
   */
  walkItems(tableId: string): ItemWalk | null;
  /** The handles of the row groups of a set of rows, the rows by group */
  groupsOfRows(handles: Int32Array): Map<RowGroupHandle, number[]>;
  /** The rows read in a table as members of a group (deleted ones included) */
  membersIn(tableId: string, group: GroupRef): RowRef[];
  /** Whether row groups built of new rows written are still waiting to be taken in */
  readonly hasQueuedBlocks: boolean;
  /**
   * Takes in the row groups built of new rows written that wait, one group per step, within the
   * budget of the frame (at least one group per call), but the ones of a table whose reorder of
   * groups waits (taken in once it is in). A group that cannot be taken in goes to the
   * delta
   *
   * @returns Whether groups are still waiting
   */
  advanceQueuedBlocks(budget: TableWorkBudget): boolean;
  /**
   * Builds the new rows written and takes in every row group waiting at once (a host without
   * frames, the tests), but the ones of a table whose reorder of groups waits (they are
   * taken in once it is in)
   */
  addQueuedPages(): void;
  /**
   * Calls `listener` when row groups start waiting, so the drawing asks for a frame. It is called
   * within an operation or its end: it asks for a frame, and the work of the frames (`rebuild`,
   * `flushVersions`) called from it throws
   *
   * @returns The function that stops the calls
   */
  onPendingWork(listener: () => void): () => void;
  /**
   * Calls `listener` with the rows of a table written in place, so the drawing writes them
   * into the chunks that draw them (a row of the delta of a table names the handle of the group
   * of its part, `DeltaPart.group`). The tables tell it at the end of the operation that made it, once
   * what they derive of the rows is derived: a write the listener makes is an operation of its
   * own. The kinds are told in one order, the rows of the deltas (`onDeltaChanged`), the rows written
   * in place (`onRowsWritten`), the extents (`onTouched`); each kind in the order it happened. A part
   * or a row told of may be gone when it is told
   *
   * @returns The function that stops the calls
   */
  onRowsWritten(
    listener: (tableId: string, writes: readonly InPlaceRowWrite[]) => void,
  ): () => void;
  /**
   * Calls `listener` when the rows of the delta of a table came in, left or were made again in
   * other parts, so the drawing packs the parts that changed again before its next frame: with the
   * rows that left it and the rows that came into it, the parts that came in and the parts that
   * left, and the parts some rows of which left (marked gone, `DeltaPart.gone`). Told once the rows
   * that left are read again where they are read. The tables tell it at the end of the operation that made it, once
   * what they derive of the rows is derived: a write the listener makes is an operation of its
   * own. The kinds are told in one order, the rows of the deltas (`onDeltaChanged`), the rows written
   * in place (`onRowsWritten`), the extents (`onTouched`); each kind in the order it happened. A part
   * or a row told of may be gone when it is told
   *
   * @returns The function that stops the calls
   */
  onDeltaChanged(listener: (tableId: string, change: DeltaRowsChange) => void): () => void;
  /**
   * Puts rows of groups into the delta of their table as they are: rows whose change the
   * drawing could not write into their places (more coordinates than the place holds, another
   * kind of run). Their copy in their group is hidden from then on
   */
  toDelta(handles: readonly RowRef[]): void;
  /**
   * The row groups whose values written in place hold more than `OVERRIDE_BYTES_LIMIT` bytes:
   * they are due for their next version
   */
  readonly groupsDue: ReadonlySet<RowGroupHandle>;
  /** The bytes the values written in place of every row group hold */
  overrideBytes(): number;
  /** The rows moved since their row groups were built, over every table */
  movedRowCount(): number;
  /** The rows held by the deltas of every table */
  deltaRowCount(): number;
  /**
   * What the deltas of every table hold, and the work done on them so far: their rows
   * (`rows`, as `deltaRowCount`), their parts (`parts`), the rows written into parts, the ones
   * that came in and the ones joined or made again (`rowsBuilt`), and the rows of the deltas the
   * writes read (`rowsRead`)
   */
  deltaStats(): DeltaStats;
  /**
   * Whether work is left: row groups to take in, next versions of row groups to make, tables to
   * count and row groups to cut again as the rows of their tables are cut
   */
  readonly hasPendingWork: boolean;
  /**
   * Starts the rebuilt pages of the row groups due and builds them within the budget of the
   * frame (`versions.ts`); without a side that draws the rows attached, a page rebuilt is
   * swapped in at once. Then counts the tables changed (`PageFills`), in an operation of its
   * own: a count goes on once what the operations before it did is known
   *
   * @throws `KasaneError` (`invalidState`) when called within an operation (a write, or work) or
   *   its end (from what the listeners of the tables are told, `onPendingWork` too)
   */
  rebuild(budget: TableWorkBudget): void;
  /**
   * Swaps in the rebuilt pages whose GPU side every side that draws the rows has (the pass
   * before the main one of a frame, after its uploads)
   */
  swap(): void;
  /**
   * Starts, builds and swaps every next version due at once, as far as the sides that draw the
   * rows let, and counts the tables changed and cuts their row groups again until no work is left
   * (a host without frames, the tests)
   *
   * @throws `KasaneError` (`invalidState`) when called within an operation (a write, or work) or
   *   its end (from what the listeners of the tables are told, `onPendingWork` too)
   */
  flushVersions(): void;
  /** The next versions built and waiting for the GPU side, of a table */
  builtVersions(tableId: string): GroupVersion[];
  /** Adds a side that draws the rows: the versions wait for its GPU side */
  attachReceiver(receiver: GroupVersionReceiver): () => void;
  /** Makes the next versions of groups go first (the frames cut them too much) */
  urgeVersions(groups: Iterable<RowGroupHandle>): void;
  /**
   * Calls `listener` with the extent of the rows whose drawing changed (rows of a delta that came
   * in, left or were written, row groups replaced): what a side that draws the rows in tiles
   * makes again. The tables tell it at the end of the operation that made it, once
   * what they derive of the rows is derived: a write the listener makes is an operation of its
   * own. The kinds are told in one order, the rows of the deltas (`onDeltaChanged`), the rows written
   * in place (`onRowsWritten`), the extents (`onTouched`); each kind in the order it happened. A part
   * or a row told of may be gone when it is told
   *
   * @returns The function that stops the calls
   */
  onTouched(listener: (tableId: string, bounds: BBox) => void): () => void;
  /**
   * What the versions did: swapped so far, pending, the most held at once, the time of the last
   * merge (ms)
   */
  versionStats(): {
    /** The rebuilt pages swapped in */
    swapped: number;
    /** Those built and not swapped in */
    pending: number;
    /** The most of them at once */
    mostPending: number;
    /** The time of the last merge */
    lastMergeMs: number;
  };
  /**
   * What the pages kept cut as the rows and the next versions did so far: the counts of the live
   * rows of tables, the versions and the rows they were given, their time on the main thread, the
   * bytes they held at once (the measurements)
   *
   * @internal
   */
  pageFillStats(): PageFillStats;
  /** Sets the bytes the versions held at once may take (the tests, the measurements) */
  setPendingVersionBytes(bytes: number): void;
  /** Takes every row out of the tables (see `TablesWriter.clear`) */
  clear(): void;
  /**
   * The rows the tables hold and the positions of their geometries: the rows of the blocks of
   * every table, of the rows changed since (the delta) and of the blocks waiting to be taken in
   * (deleted rows kept included), what the memory of the tables is estimated from
   */
  size(): {
    /** The rows */
    readonly rows: number;
    /** The points of their shapes */
    readonly positions: number;
  };
}

/**
 * The implementation of the tables
 *
 * A class that extends the tables changes what they do through `givenRowBox`, `hasGivenBox` and
 * `statesForgotten` only: the tables do not call their other methods on themselves, so one
 * overridden changes nothing of what the others do.
 *
 * @typeParam V - The values of the `whole` column the tables keep (`'tables'`)
 */
export class TablesStore<V = unknown> implements Pages<V>, TablesWriter {
  readonly ids = new IdIndex();
  readonly styles = new StyleTable<V>();
  readonly groups: GroupTable;
  readonly writtenOrders: ReadonlyMap<GroupRef, string>;
  readonly strings: ValueStringCache;
  readonly readContext: RowReadContext<V>;
  readonly rowStates: RowStates;
  /** The bits that leave a row out of the rows drawn: those declared, and those of the tables */
  readonly drawnHidden: number;
  readonly writeMarks = new WriteMarks((handle) => this.swaps.deltaRowStamped(handle));
  readonly groupsDue: ReadonlySet<RowGroupHandle>;
  /** What the tables are made of (the columns declared, and what the rows are built with) */
  private readonly definition: TableDefinition;
  /** The tables, their row groups, and where each row is read */
  private readonly places: RowPlaces;
  /** The state of the rows, and its copies in their groups */
  private readonly states: StateCopies;
  /** The deletions of this client kept by their tokens, and the rows let go of */
  private readonly kept: KeptDeletions;
  /** The boxes of every row, in one spatial index (the rows a click may hit) */
  private readonly rowBoxes: TableRowBoxes;
  /** The deltas of the tables */
  private readonly deltas: TableDeltas;
  /** The row groups given and the new rows written waiting to be taken in */
  private readonly newRows: NewRows;
  /** The groups, their order, and the groups no row names any more */
  private readonly orders: GroupOrders;
  /** The next versions of the row groups, and the reorders of the groups */
  private readonly swaps: VersionSwaps;
  /** The row groups kept cut as the rows of each table cut at once */
  private readonly pageFills: PageFills;
  /** The writes of the rows and of the groups */
  private readonly writes: RowWrites;
  /** The reads of the rows */
  private readonly reads: TableReads<V>;
  /** What the walks of the items read of the tables (`walkItems`): the places and the orders */
  private readonly itemSource: ItemWalkSource;
  /** What happened to the rows in the operation going on */
  private readonly record: TableRecord;
  private revisionCount = 0;
  /** The number of the writes and of the work being done (`checked`) */
  private working = 0;
  /**
   * The number of the ends of operations going on (`checked`): what is derived of the record, and
   * the sides that draw the rows and the listeners of the work told
   */
  private ending = 0;
  private readonly workListeners = new Set<() => void>();
  private readonly touchListeners = new Set<(tableId: string, bounds: BBox) => void>();
  private readonly writeListeners = new Set<
    (tableId: string, writes: readonly InPlaceRowWrite[]) => void
  >();
  private readonly deltaListeners = new Set<(tableId: string, change: DeltaRowsChange) => void>();

  constructor(options: TablesOptions) {
    const signals: TablesSignals = {
      run: (work) => this.checked(work),
      workWaits: () => this.notifyWork(),
    };
    const styles = this.styles as StyleTable;
    const definition = new TableDefinition(options);
    this.definition = definition;
    const groups = new GroupTable(definition.groupFlags);
    this.groups = groups;
    this.strings = new ValueStringCache(options.stringCacheSize);
    const record = new TableRecord();
    this.record = record;
    const places = new RowPlaces(this.ids, definition, styles, record, {
      groupKeys: (tableId) => new TableGroupKeys(tableId, groups),
      pendingGroups: (table) => this.newRows.pendingGroups(table),
      findNew: (handle) => this.newRows.findNew(handle),
      unlistedMask: options.unlistedMask ?? 0,
      memberStatesOf: (group) => groups.memberStatesOf(group),
      writtenKeys: (tableId) => this.orders.writtenKeysOf(tableId),
    });
    this.places = places;
    const states = new StateCopies(options, definition, groups, places, record, {
      newCopyOf: (handle) => this.newRows.newCopyOf(handle),
      newCopiesNaming: (table, named) => this.newRows.newCopiesNaming(table, named),
      waitingCopyOf: (handle) => this.swaps.waitingCopyOf(handle),
    });
    this.states = states;
    this.rowStates = states.rowStates;
    this.drawnHidden = states.drawnHidden;
    checkOrderFields(definition, options.orderFields);
    const kept = new KeptDeletions(
      places,
      states,
      record,
      {
        isNew: (handle) => this.newRows.holds(handle),
        oldestVersion: () => this.swaps.oldest,
        lastVersion: () => this.swaps.lastStarted,
        statesForgotten: (handle, bits) => this.statesForgotten(handle, bits),
      },
      options.onRelease,
    );
    this.kept = kept;
    const rowBoxes = new TableRowBoxes(
      places,
      {
        givenRowBox: (place, out, inBuild) => this.givenRowBox(place, out, inBuild),
        hasGivenBox: (group, row) => this.hasGivenBox(group, row),
      },
      {
        scheduleIdleWork: options.scheduleIdleWork,
        sortKey: sortKeyOf(definition.coordinates),
      },
    );
    this.rowBoxes = rowBoxes;
    const deltas = new TableDeltas(definition, styles, this.writeMarks, places, record, kept, {
      versionPending: (table) => this.swaps.pending(table),
      listened: () => this.deltaListeners.size > 0,
    });
    this.deltas = deltas;
    const newRows = new NewRows(
      definition,
      groups,
      styles,
      this.writeMarks,
      places,
      states,
      record,
      deltas,
      options.worker,
      signals,
      {
        reorderWaits: (table) => this.swaps.reorderWaits(table),
        takenIn: (group) => this.swaps.lookAtDimensions(group),
      },
    );
    this.newRows = newRows;
    const orders = new GroupOrders(
      definition,
      groups,
      places,
      states,
      record,
      kept,
      newRows,
      deltas,
      signals,
    );
    this.orders = orders;
    this.writtenOrders = orders.writtenOrders;
    const inPlace = new InPlaceWrites(definition, styles, places.ids, states, record);
    // The versions are made after it: what it asks of them is asked through functions
    const pageFills = new PageFills(places, signals, {
      hasNewRows: (table) => this.newRows.hasWorkFor(table),
      hasVersion: (table) => this.swaps.pending(table),
      locked: (group) => this.swaps.locked(group),
      markDue: (group) => this.swaps.markRecut(group),
      withdrawDue: (group) => this.swaps.withdrawRecut(group),
    });
    this.pageFills = pageFills;
    const swaps = new VersionSwaps(
      definition,
      groups,
      styles,
      this.writeMarks,
      places,
      record,
      kept,
      newRows,
      deltas,
      orders,
      inPlace,
      options.worker,
      signals,
      pageFills,
    );
    this.swaps = swaps;
    this.groupsDue = swaps.groupsDue;
    this.writes = new RowWrites(
      definition,
      groups,
      styles,
      this.writeMarks,
      places,
      record,
      states,
      kept,
      rowBoxes,
      newRows,
      deltas,
      orders,
      swaps,
      inPlace,
      signals,
    );
    this.reads = new TableReads(
      definition,
      groups,
      this.styles,
      this.strings,
      places,
      kept,
      rowBoxes,
      newRows,
      (table) => new RowTableView(this as TablesStore, table),
    );
    this.readContext = this.reads.readContext;
    this.itemSource = {
      groups,
      placeOf: (handle) => places.placeOf(handle),
      writtenOrders: orders.writtenOrders,
    };
  }

  /**
   * The box the user of the tables gives a row that is not deleted, written to `out`: true when
   * it gives one, false when it gives one that is not finite (no box), null for a row that takes
   * the box of its positions. The rows that give their box (`rowBBoxes`) have the box
   * given: `hasBBox` and `writeBBox` are asked each time, their answers not kept
   *
   * @param inBuild Whether the box is read for a build of every box
   */
  protected givenRowBox(place: RowPlace, out: Float64Array, _inBuild: boolean): boolean | null {
    return givenBoxOf(this.definition, place, out, this.styles);
  }

  /**
   * Whether the user of the tables gives the box of a row (`givenRowBox`): a write of any value
   * of it marks its box (the rows that give their box, `rowBBoxes`)
   */
  protected hasGivenBox(group: RowGroup, row: number): boolean {
    return givesBoxOf(this.definition, group, row, this.styles);
  }

  /**
   * The box of a row as the ranges read it, written to `out`: the box the user of the tables
   * gives (`givenRowBox`), or the box of its points (false for a row without one)
   */
  rowBoxAt(place: RowPlace, out: Float64Array): boolean {
    return this.rowBoxes.rowBoxAt(place, out);
  }

  searchRowBoxes(
    table: RowTable,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    visit: (group: RowGroup, row: number) => void,
  ): void {
    this.rowBoxes.searchTable(table, [minX, minY, maxX, maxY], visit);
  }

  searchRowBoxesIn(
    table: RowTable,
    boxes: readonly number[],
    visit: (group: RowGroup, row: number) => void,
  ): void {
    this.rowBoxes.searchTable(table, boxes, visit);
  }

  refreshBBoxes(): void {
    this.checked(() => this.record.wholeChanged('boxesRead'));
  }

  rowBoxIndexSize(): { readonly rows: number; readonly bytes: number } {
    return this.rowBoxes.sizeBuilt();
  }

  walkItems(tableId: string): ItemWalk | null {
    const table = this.places.rowTable(tableId);
    return table ? new ItemWalk(table, this.itemSource) : null;
  }

  rebuildPages(options: RebuildPagesOptions = {}): boolean {
    this.notWithin('rebuildPages');
    const { budgetMs } = options;
    if (budgetMs === undefined) {
      this.flushVersions();
      return this.hasPendingWork;
    }
    if (typeof budgetMs !== 'number' || !(budgetMs >= 0)) {
      throw new KasaneError(
        'invalidInput',
        `rebuildPages: budgetMs is ${String(budgetMs)}, not a number of 0 or more`,
      );
    }
    const deadline = clockNow() + budgetMs;
    let steps = 0;
    let idle = 0;
    const budget: TableWorkBudget = {
      canStep: () => steps === 0 || clockNow() < deadline,
      step: (work) => {
        steps++;
        return work(deadline);
      },
    };
    do {
      const work = this.workDone();
      const before = steps;
      this.rebuild(budget);
      this.swap();
      if (this.hasQueuedBlocks) this.advanceQueuedBlocks(budget);
      // The rows written wait a few passes for more to come. A pass past those that does nothing
      // leaves nothing to do now: a Worker, or a side that draws the rows, is awaited
      idle = steps === before && this.workDone() === work ? idle + 1 : 0;
    } while (
      this.hasPendingWork &&
      idle <= WAITING_PASSES &&
      (steps === 0 || clockNow() < deadline)
    );
    return this.hasPendingWork;
  }

  get hasPendingWork(): boolean {
    return this.newRows.hasWork || this.swaps.hasWork || this.pageFills.hasWork;
  }

  /**
   * Two operations: the new rows and the next versions, then the counts. Without a side that draws
   * the rows, a version swaps in within the first; the end of it tells its record to the counts
   * (`PageFills.deriveChanged`), so that a count going on begins again from the pages as they are
   * now, not from the places it began at
   */
  rebuild(budget: TableWorkBudget): void {
    this.notWithin('rebuild');
    this.checked(() => {
      this.newRows.advance(budget, true);
      this.swaps.advance(budget);
    });
    this.checked(() => this.pageFills.advance(budget));
  }

  swap(): void {
    this.checked(() => this.swaps.swapReady());
  }

  /**
   * Does the work left at once: a pass of the versions (`VersionSwaps.flushStep`), then the count
   * of the tables changed and the groups marked made due, each an operation of its own (the tables
   * it changed are known at its end), until no work is left. It stops when a pass does nothing
   * (what is left waits for a Worker or a side that draws the rows), and after `FLUSH_PASSES`
   * passes (a throw then when `pageWork.strictFlush`)
   */
  flushVersions(): void {
    this.notWithin('flushVersions');
    for (let pass = 0; pass < FLUSH_PASSES; pass++) {
      const before = this.workDone();
      this.checked(() => this.swaps.flushStep());
      this.checked(() => this.pageFills.advance(UNBOUNDED_BUDGET));
      if (!this.hasPendingWork || this.workDone() === before) return;
    }
    if (pageWork.strictFlush) {
      throw new KasaneError(
        'invalidState',
        `Tables: work is left after ${FLUSH_PASSES} passes of flushVersions`,
      );
    }
  }

  /**
   * Throws when the work of the frames is called within an operation, or within its end (what is
   * derived of its record, and what the sides that draw the rows and the listeners of the work are
   * told): its operations would be one with it, and a count would go on before the record of the
   * versions made in it is told. A listener of the work is refused alike after a write and in a
   * frame
   */
  private notWithin(name: string): void {
    if (this.working > 0 || this.ending > 0) {
      throw new KasaneError(
        'invalidState',
        `Tables: ${name} is called within an operation (a write, or work, or the end of one)`,
      );
    }
  }

  /** A number that changes with the work done: the reads changed, a version started, a count */
  private workDone(): number {
    return this.revisionCount + this.swaps.lastStarted + this.pageFills.recounts;
  }

  builtVersions(tableId: string): GroupVersion[] {
    const table = this.places.rowTable(tableId);
    return table ? this.swaps.built(table) : [];
  }

  attachReceiver(receiver: GroupVersionReceiver): () => void {
    return this.swaps.attach(receiver);
  }

  urgeVersions(groups: Iterable<RowGroupHandle>): void {
    this.swaps.urge(groups);
  }

  onTouched(listener: (tableId: string, bounds: BBox) => void): () => void {
    this.touchListeners.add(listener);
    return () => {
      this.touchListeners.delete(listener);
    };
  }

  versionStats(): { swapped: number; pending: number; mostPending: number; lastMergeMs: number } {
    return this.swaps.stats();
  }

  pageFillStats(): PageFillStats {
    return { ...this.pageFills.stats(), ...this.swaps.fillStats() };
  }

  setPendingVersionBytes(bytes: number): void {
    this.swaps.setPendingBytes(bytes);
  }

  clear(): TablesWrite {
    return this.checked(() => this.clearAll());
  }

  /** Takes every row out of the tables (`clear`) */
  private clearAll(): TablesWrite {
    this.reads.clear();
    // The next versions and the work given to the Worker are dropped (what comes back is not
    // taken in), no row group is due, and the blocks queued and the new rows gathered go
    this.swaps.clear();
    this.newRows.clear();
    // The keys of the order of the groups written go into the table of the groups at once
    this.orders.putWrittenIn();
    // The rows of every table: their styles let go of, and their handles placed nowhere (an id
    // keeps its handle until the Store forgets it); they hold no row any more that names a group
    // that left them
    this.orders.forgetKeptKeys();
    this.places.clear();
    // The deletions kept: their rows are gone, and the groups deleted that they kept go too
    this.kept.clear();
    this.orders.clearDeleted();
    // The ids forgotten are freed now that no row holds them (no version is pending)
    this.kept.freeForgotten();
    this.notifyWork();
    return { rows: NO_ROWS, kept: false, emptied: true };
  }

  size(): { readonly rows: number; readonly positions: number } {
    const placed = this.places.size();
    const queued = this.newRows.queuedSize();
    return { rows: placed.rows + queued.rows, positions: placed.positions + queued.positions };
  }

  /**
   * Tells the sides that draw the rows what happened in an operation, each kind in the order it
   * happened: the rows of the deltas that changed, the rows written in place, the extents touched
   */
  private tell(notices: TablesNotices): void {
    const { deltaTables, deltaChanges, writtenTables, writtenRows, touchedTables, touchedBounds } =
      notices;
    for (let i = 0; i < deltaTables.length; i++) {
      for (const listener of this.deltaListeners) listener(deltaTables[i], deltaChanges[i]);
    }
    for (let i = 0; i < writtenTables.length; i++) {
      if (this.writeListeners.size === 0) break;
      for (const listener of this.writeListeners) listener(writtenTables[i], writtenRows[i]);
    }
    for (let i = 0; i < touchedTables.length; i++) {
      for (const listener of this.touchListeners) listener(touchedTables[i], touchedBounds[i]);
    }
  }

  get revision(): number {
    return this.revisionCount;
  }

  rowTable(tableId: string): RowTable | undefined {
    return this.places.rowTable(tableId);
  }

  rowGroup(handle: RowGroupHandle): { table: RowTable; group: RowGroup } | undefined {
    return this.places.rowGroup(handle);
  }

  placeOf(handle: RowRef): RowPlace | undefined {
    return this.places.placeOf(handle);
  }

  /** The table of the row the last `findPlace` found (read at once: the next search changes it) */
  get foundTable(): RowTable | null {
    return this.places.foundTable;
  }

  /** The group of the row the last `findPlace` found */
  get foundGroup(): RowGroup | null {
    return this.places.foundGroup;
  }

  /** The row in its group the last `findPlace` found */
  get foundRow(): number {
    return this.places.foundRow;
  }

  /**
   * Finds where a row is read, as `placeOf` does, without making an object: true when it is
   * found, its table, group and row then in `foundTable`, `foundGroup` and `foundRow` (a read of a
   * value of each row of many makes nothing per row)
   */
  findPlace(handle: RowRef): boolean {
    return this.places.findPlace(handle);
  }

  /**
   * The input of a new row read from its creation, while its creation is not built to be read
   * (undefined for a row placed elsewhere, or once its creation is built to be read): a value of
   * the row is read from it without building the creation
   */
  newRowInputOf(handle: RowRef): RowInput | undefined {
    return this.newRows.newRowInputOf(handle);
  }

  /** The view of the rows of a table (undefined for a table that holds no rows) */
  tableView(tableId: string): TableView | undefined {
    return this.reads.tableView(tableId);
  }

  /**
   * The key of the order of a group last written: the one whose reorder did not go in yet (the rows
   * of its members are read in the order before until it does), or the one of the table of the
   * groups (undefined for an unknown group)
   */
  getGroupKey(group: GroupRef): string | undefined {
    return this.orders.keyOf(group);
  }

  /**
   * The values the fields given have now, for the rows given (see `Tables.readValues`): the place
   * (`parent`, `key`), a `shape` column as its name, depth and points (or, read as columns, into
   * `RowValues.shapes`), a `value` column as its value, a `struct` column as an object of its keys
   * and a key of it as its value, a `flag` column as a boolean, and the deletion (`deleted`) into
   * `RowValues.deleted`
   *
   * Only the fields named are read: how each is read is worked out once, before the rows, and no
   * other value of a row is made
   */
  readValues(
    rows: Int32Array,
    read: readonly RowField[],
    options: ReadValuesOptions = {},
  ): RowValues {
    return this.reads.readValues(rows, read, options);
  }

  /**
   * The handle of the row of an id (undefined for an id of no row, or of a row deleted, and for a
   * string with a lone surrogate, which is the id of no row)
   */
  handleOf(id: string): RowRef | undefined {
    return this.reads.handleOf(id);
  }

  membersIn(tableId: string, group: GroupRef): RowRef[] {
    return this.orders.membersIn(tableId, group);
  }

  groupsOfRows(handles: Int32Array): Map<RowGroupHandle, number[]> {
    return this.places.groupsOfRows(handles);
  }

  /**
   * Takes row groups into a table at once: every group is checked before any is taken in (its
   * shape, its dimensions, that its groups are groups of the table, and that none of its ids is a
   * row already), then
   * each is put at its place in the order of the table (into the delta when its rows are not in the
   * order of their keys, overlap another group, or a reorder of the groups of the table waits),
   * and its rows are told as created
   */
  addPages(tableId: string, groups: readonly PageData[]): TablesWrite {
    return this.checked(() => this.newRows.addPages(tableId, groups));
  }

  get hasQueuedBlocks(): boolean {
    return this.newRows.hasQueued;
  }

  advanceQueuedBlocks(budget: TableWorkBudget): boolean {
    return this.checked(() => this.newRows.takeInQueued(budget));
  }

  addQueuedPages(): void {
    this.checked(() => this.newRows.addQueued());
  }

  onPendingWork(listener: () => void): () => void {
    this.workListeners.add(listener);
    return () => {
      this.workListeners.delete(listener);
    };
  }

  private notifyWork(): void {
    for (const listener of this.workListeners) listener();
  }

  overrideBytes(): number {
    return this.places.overrideBytes();
  }

  movedRowCount(): number {
    return this.places.movedRowCount();
  }

  deltaRowCount(): number {
    return this.places.deltaRowCount();
  }

  deltaStats(): DeltaStats {
    return this.deltas.stats();
  }

  onRowsWritten(
    listener: (tableId: string, writes: readonly InPlaceRowWrite[]) => void,
  ): () => void {
    this.writeListeners.add(listener);
    return () => {
      this.writeListeners.delete(listener);
    };
  }

  onDeltaChanged(listener: (tableId: string, change: DeltaRowsChange) => void): () => void {
    this.deltaListeners.add(listener);
    return () => {
      this.deltaListeners.delete(listener);
    };
  }

  /**
   * Reads the handles of the rows of tables a batch at a time. The rows of a table in its order
   * are read from the order as each batch is asked for (no list of every row is made); the rows a
   * box finds are found when the table is reached. The rows of a table are the ones of its order
   * when the scan reaches it: a row created or moved after is not read; a row of it deleted after
   * is not read by a later batch.
   *
   * @param after A row the scan starts after: the tables before its table are not read, and its
   *   table is read from the row that follows it in the order (in the rows a box finds, from the
   *   one that follows it there; none when the box does not find it). Nothing is read when its
   *   table is not one of the tables read, or when the row is not there. Every row when omitted
   */
  scan(options: TableScanOptions, after?: RowRef): RowCursor {
    return this.reads.scan(options, after);
  }

  /** Puts rows of groups into the delta of their table as they are */
  toDelta(handles: readonly RowRef[]): void {
    this.checked(() => this.deltas.toDelta(handles));
  }

  /** Writes values of rows (see `TablesWriter.writeRows`) */
  writeRows(patch: RowValues, options: TablesWriteOptions = {}): TablesWrite {
    return this.checked(() => this.writes.writeRows(patch, options));
  }

  allocateRowRefs(ids: ByteColumn, hashes?: Uint32Array): Int32Array {
    return this.writes.allocateRowRefs(ids, hashes);
  }

  /**
   * The keys the rows hold in the `struct` column (see `Tables.listKeys`): of the rows given (a
   * deleted row the tables still hold with the keys it had), or, when none is given, of every row
   * of every table read where it is (in a page, the delta or a creation), deleted rows left out. A
   * key is looked for in a page until a row there holds it, and no value is read
   */
  listKeys(column: string, rows?: Int32Array): string[] {
    return this.reads.listKeys(column, rows);
  }

  createRestoreToken(): number {
    return this.kept.createToken();
  }

  release(token: number): void {
    this.writes.release(token);
  }

  /**
   * Does an operation: a write or work, every one that changes rows, groups or how they are drawn.
   * At its end (the end of the outermost one), what is derived of the rows is derived of what the
   * record holds of it, the record is emptied (whether the operation threw or not), the sides that
   * draw the rows are told what happened (what they write as they are told is an operation of its
   * own; the work of the frames called within the end throws, `notWithin`), and the groups fewer
   * rows name are checked (`GroupOrders.check`). An operation that recorded nothing ends with a
   * few comparisons: nothing derived, taken, emptied or told
   */
  private checked<R>(work: () => R): R {
    this.working++;
    let out: R;
    let notices: TablesNotices | null = null;
    try {
      out = work();
    } finally {
      this.working--;
      if (this.working === 0) {
        this.ending++;
        try {
          try {
            this.derive();
            notices = this.record.takeNotices();
          } finally {
            this.record.clear();
          }
          if (notices) this.tell(notices);
        } finally {
          this.ending--;
        }
      }
    }
    if (this.working === 0) this.orders.check();
    return out;
  }

  /**
   * Derives what the record of the operation ending holds, the owners of what is derived in the
   * order of the modules: the rows the tables read outside their groups found again (the order of
   * the rows and the items are not derived: their sections compare versions when read), the
   * copies of the state of the rows (the rows of the deltas they read counted where the deltas
   * count them), the marks of the index of the boxes, the groups fewer rows name, the tables whose
   * row groups are to be counted (`PageFills`), the frame the next versions ask for the rows put
   * into the deltas (`VersionSwaps.deriveWork`); and the
   * revision, which changes once when what happened may change what the reads give
   * (`TableRecord.changesReads`). Each owner is called once when anything they read was added,
   * none when nothing was or only what the sides that draw the rows are told
   * (`TableRecord.readByOwners`)
   */
  private derive(): void {
    const record = this.record;
    if (!record.readByOwners) return;
    this.places.derive(record);
    this.deltas.countRead(this.states.derive(record));
    this.rowBoxes.derive(record);
    this.orders.derive(record);
    this.pageFills.deriveChanged(record);
    this.swaps.deriveWork();
    if (record.changesReads) this.revisionCount++;
  }

  getRowRefWithDeleted(id: string): { row: RowRef; deleted: boolean } | undefined {
    return this.reads.lookup(id);
  }

  forgetIds(handles: Int32Array): void {
    this.checked(() => this.writes.forgetIds(handles));
  }

  /**
   * Told the bits of the state of a handle freed (`setRowStates`), which go with it: what the user
   * of the tables keeps of them is let go of (nothing of the tables)
   */
  protected statesForgotten(_handle: RowRef, _bits: number): void {}

  setRowStates(handles: Int32Array, mask: number, bits: number): void {
    this.checked(() => this.writes.setRowStates(handles, mask, bits));
  }

  setGroupStates(groups: Int32Array, mask: number, bits: number): void {
    this.checked(() => this.orders.setStates(groups, mask, bits));
  }

  setWriteMark(mark: number): void {
    this.writeMarks.set(mark);
  }

  /**
   * Writes values of groups (see `TablesWriter.writeGroups`): a new key of
   * the order of a group puts its members in another order (`reorderGroups`), a new parent takes
   * its members to that table with it (they are told as written), a group shown or hidden makes
   * the copies of the state of its members again
   */
  writeGroups(patch: TableGroupPatch, options: TablesWriteOptions = {}): TablesWrite {
    return this.checked(() => this.writes.writeGroups(patch, options));
  }

  rowStateOf(group: RowGroup, row: number): number {
    return this.states.rowStateOf(group, row);
  }
}
