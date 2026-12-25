// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What happened to the rows of the tables in one operation (`TableRecord`)
 *
 * An operation is one call of the tables that changes rows, groups or how they are drawn (and the
 * work done once a Worker answers). The modules that change what the rows are (where each row is
 * read, the row groups of the tables, the parts of the deltas, the new rows read before their
 * groups are taken in, the values and flags of rows, the values and keys of groups, the bits of
 * the state of handles) add what they changed here, as it happened, when they change it, and
 * update nothing derived from it. At the end of the operation the owners of what is derived (the
 * order of the rows of each table and its items, the copies of the state of the rows, the marks of
 * the index of the boxes, the groups fewer rows name, the revision of the tables) read the record
 * and derive from it, and the record is emptied.
 *
 * A row is added as numbers and references pushed onto lists: nothing is made per row. A list
 * names itself to the record as the first of an operation goes into it, in the call that adds it
 * (`RecordList.add`; none added, none named): whether the record holds anything, whether it holds
 * what the owners of what is derived read, whether it holds what may change what the reads give,
 * what the sides that draw the rows are told and which lists are emptied are all read from the
 * lists named, so the end of an operation looks at no list nothing was added to, an operation that
 * added nothing ends with a few comparisons, and one that added only what is told calls no owner.
 *
 * The lists are of two sets, by who reads them: what the owners of what is derived read (what
 * happened, and what the index of the boxes is asked), and what the sides that draw the rows are
 * told, which only `takeNotices` reads.
 */

import type { BBox } from '../bbox-type.js';
import { KasaneError } from '../kasane-error.js';
import type { Creation } from './creation.js';
import type { DeltaPart } from './delta.js';
import type { RowGroup } from './row-group.js';
import type { RowTable } from './row-table.js';
import type {
  DeltaRowsChange,
  GroupRef,
  InPlaceRowWrite,
  RowGroupHandle,
  RowRef,
} from './types.js';
import { recordWork } from './work-counts.js';

/** A write in place wrote what the state of the row is made of (a flag, a value giving bits) */
export const WROTE_STATE = 1;
/** A write in place deleted the row, or wrote it not deleted */
export const WROTE_DELETED = 2;
/** A write in place wrote the geometry of the row (its box moved) */
export const WROTE_BOX = 4;
/**
 * A write in place changed the number of coordinates of the row, which the rows are cut into pages
 * by, or they could not be compared: a shape written of another number of coordinates. A shape
 * written of as many coordinates is `WROTE_BOX` only
 */
export const WROTE_COUNT = 8;

/**
 * What happened to every row at once: the boxes the user of the tables gives were to be read
 * again (`refreshBBoxes`), every row was taken out (`clear`)
 */
export type WholeChange = 'boxesRead' | 'cleared';

/**
 * What the tables tell the sides that draw the rows of an operation, by kind, each kind in the
 * order it happened: the rows of the deltas of tables that changed (`Pages.onDeltaChanged`), the
 * rows of tables written in place (`Pages.onRowsWritten`), the extents of rows whose drawing
 * changed (`Pages.onTouched`)
 */
export interface TablesNotices {
  readonly deltaTables: readonly string[];
  readonly deltaChanges: readonly DeltaRowsChange[];
  readonly writtenTables: readonly string[];
  readonly writtenRows: ReadonlyArray<readonly InPlaceRowWrite[]>;
  readonly touchedTables: readonly string[];
  readonly touchedBounds: readonly BBox[];
}

/** A kind of notice none of was told in an operation */
const NONE: readonly never[] = Object.freeze([]);

/** A list of what happened, which may change what the reads of the tables give */
const CHANGES_READS = 0;
/** A list of what happened, or is asked, that changes nothing of what the reads give */
const READS_NOTHING = 1;
/** A list of what the sides that draw the rows are told */
const NOTICE = 2;

/** What a list of the record holds, for the record */
type ListKind = typeof CHANGES_READS | typeof READS_NOTHING | typeof NOTICE;

/**
 * A list of what may change where the rows of a table are cut into pages: the order of its rows,
 * which of them are live, or the coordinates they are counted as. The counts of the pages read it
 * (`PageFills.deriveChanged`)
 */
const CUTS = true;
/** A list of what changes none of that */
const NO_CUTS = false;

/**
 * A list of the record that may change where the rows are cut (`CUTS`), as the counts of the pages
 * read it: the times they read it while it held something, which a test compares with the lists
 *
 * @internal
 */
export interface CutList<T> {
  /** Its name, as the record reads it */
  readonly name: string;
  /** The times `readForCuts` was called while it held something */
  readonly cutReads: number;
  /** What it holds, read only, read by the counts of the pages */
  readForCuts(): readonly T[];
}

/** The lists of a record something was added to in the operation going on */
class AddedLists {
  /** Every list named, emptied at the end of the operation */
  readonly lists: RecordList<unknown>[] = [];
  /** The lists named of what the sides that draw the rows are told */
  readonly notices: RecordList<unknown>[] = [];
  /** The number of the lists named that the owners of what is derived read (no notice) */
  ownersRead = 0;
  /** The number of the lists named of what may change what the reads give */
  readsChanged = 0;

  /** A list had the first of the operation added to it */
  named(list: RecordList<unknown>): void {
    recordWork.listsAdded++;
    this.lists.push(list);
    if (list.kind === NOTICE) {
      this.notices.push(list);
      return;
    }
    this.ownersRead++;
    if (list.kind === CHANGES_READS) this.readsChanged++;
  }

  /** Empties the lists named, and forgets them */
  clear(): void {
    const lists = this.lists;
    if (lists.length === 0) return;
    for (let i = 0; i < lists.length; i++) lists[i].empty();
    lists.length = 0;
    this.notices.length = 0;
    this.ownersRead = 0;
    this.readsChanged = 0;
  }
}

/**
 * A list of a record: it names itself to the record in the call that adds the first of an operation
 * to it, and only then (its array is not given out to be added to)
 */
class RecordList<T> implements CutList<T> {
  private items: T[] = [];
  cutReads = 0;

  constructor(
    private readonly added: AddedLists,
    readonly name: string,
    readonly kind: ListKind,
    readonly cuts: boolean,
  ) {}

  /** What the list holds, read only */
  get read(): readonly T[] {
    return this.items;
  }

  /**
   * What the list holds, read only, as the counts of the pages read it (counted when it holds
   * something)
   *
   * @throws when the list changes nothing of where the rows are cut (`NO_CUTS`)
   */
  readForCuts(): readonly T[] {
    if (!this.cuts) {
      throw new KasaneError(
        'invalidState',
        `TableRecord: the list ${this.name} changes nothing of the cuts of the rows`,
      );
    }
    if (this.items.length > 0) this.cutReads++;
    return this.items;
  }

  /** Adds one to the list, the list named to the record when it held nothing */
  add(value: T): void {
    if (this.items.length === 0) this.added.named(this);
    this.items.push(value);
  }

  /** Adds three to the list (one thing that happened, its fields one after the other) */
  add3(a: T, b: T, c: T): void {
    if (this.items.length === 0) this.added.named(this);
    this.items.push(a, b, c);
  }

  /** Adds four to the list (one thing that happened, its fields one after the other) */
  add4(a: T, b: T, c: T, d: T): void {
    if (this.items.length === 0) this.added.named(this);
    this.items.push(a, b, c, d);
  }

  /** Adds each of values to the list, the list named once when there is one (none: not named) */
  addAll(values: ArrayLike<T>): void {
    const count = values.length;
    if (count === 0) return;
    if (this.items.length === 0) this.added.named(this);
    const items = this.items;
    for (let i = 0; i < count; i++) items.push(values[i]);
  }

  /** Takes what the list holds out of it (it holds nothing after) */
  take(): T[] {
    recordWork.listsTaken++;
    const items = this.items;
    this.items = [];
    return items;
  }

  /** Empties the list (at the end of an operation) */
  empty(): void {
    recordWork.listsEmptied++;
    this.items.length = 0;
  }
}

/**
 * What happened to the rows of the tables in one operation
 *
 * @internal
 */
export class TableRecord {
  /** The lists something was added to in the operation going on */
  private readonly added = new AddedLists();
  /** Every list of the record, in the order they are made */
  private readonly lists: RecordList<unknown>[] = [];
  /**
   * The handles read in another row group of a table (or in none) from then on: the handle, the
   * group it was read in before and its row there (-1, -1 for none), one after the other
   */
  private readonly mainMovesList = this.list<number>('mainMoves', CHANGES_READS, CUTS);
  /**
   * The handles read in another part of the delta of a table (or in none) from then on: the
   * handle, the table of the part it was read in before, the part and its row there (-1, -1, -1
   * for none), one after the other
   */
  private readonly deltaMovesList = this.list<number>('deltaMoves', CHANGES_READS, CUTS);
  /** The row groups taken into tables */
  private readonly groupsInList = this.list<RowGroup>('groupsIn', CHANGES_READS, CUTS);
  /**
   * The row groups of tables replaced by others (next versions), with their tables, and for each
   * group replaced the group just before the run of the groups replaced it is in, in the table as
   * it was then (null: the run was at the head of the table): where its rows were, once it is gone
   */
  private readonly replacedList = this.list<{
    readonly table: RowTable;
    readonly before: readonly RowGroup[];
    readonly after: readonly RowGroup[];
    readonly placesBefore: readonly (RowGroup | null)[];
  }>('replaced', CHANGES_READS, CUTS);
  /**
   * The parts put into the deltas of tables, with their tables. They change no cut: their rows are
   * live in no group, a row of a group read in them is `deltaMoves`, and the version that takes
   * their rows into the groups is `replaced`
   */
  private readonly partsInList = this.list<DeltaPart>('partsIn', CHANGES_READS, NO_CUTS);
  private readonly partsInTablesList = this.list<RowTable>('partsInTables', CHANGES_READS, NO_CUTS);
  /**
   * The parts taken out of the deltas of tables (joined into others, made again, or every row of
   * them gone). A row marked gone in its part is a handle read in another part (or in none),
   * `deltaMoves`. With their tables. They change no cut, as the parts put in
   */
  private readonly partsOutList = this.list<DeltaPart>('partsOut', CHANGES_READS, NO_CUTS);
  private readonly partsOutTablesList = this.list<RowTable>(
    'partsOutTables',
    CHANGES_READS,
    NO_CUTS,
  );
  /**
   * The rows written in place that wrote what their state or their place in the items is made of:
   * their groups, their rows there and what they wrote (`WROTE_STATE`, `WROTE_DELETED`,
   * `WROTE_BOX`, `WROTE_COUNT`)
   */
  private readonly writtenGroupsList = this.list<RowGroup>('writtenGroups', CHANGES_READS, CUTS);
  private readonly writtenRowsList = this.list<number>('writtenRows', CHANGES_READS, CUTS);
  private readonly writtenWhatList = this.list<number>('writtenWhat', CHANGES_READS, CUTS);
  /** The handles whose bits of the state were set to others (`setRowStates`) */
  private readonly stateBitsList = this.list<RowRef>('stateBits', CHANGES_READS, NO_CUTS);
  /** The groups that give their members other bits of their states */
  private readonly groupStatesList = this.list<GroupRef>('groupStates', CHANGES_READS, NO_CUTS);
  /**
   * The bits each of those gave its members before, at the same places: what changes the reads is
   * named by the list of the groups
   */
  private readonly groupStatesBeforeList = this.list<number>(
    'groupStatesBefore',
    READS_NOTHING,
    NO_CUTS,
  );
  /**
   * The groups whose keys of the order went into the table of the groups: read by no owner, it
   * changes what the reads give (`changesReads`: the order of the rows that name them). It changes
   * nothing of where the rows of row groups are cut: a key goes in with the row groups of the
   * members put in its order (a next version, `replaced`), when no row of a row group names the
   * group (its members are in the delta or new rows), or as the key the table already reads them
   * in (a group come back to a table), and every key at once when every row is taken out
   */
  private readonly keysInList = this.list<GroupRef>('keysIn', CHANGES_READS, NO_CUTS);
  /** The creations whose rows built to be read were dropped (they are built again when read) */
  private readonly readingsDroppedList = this.list<Creation>(
    'readingsDropped',
    CHANGES_READS,
    NO_CUTS,
  );
  /** The rows that left the rows built to be read of their creations, and the creations */
  private readonly readingsLeftList = this.list<RowRef>('readingsLeft', CHANGES_READS, NO_CUTS);
  private readonly readingsLeftOfList = this.list<Creation>(
    'readingsLeftOf',
    CHANGES_READS,
    NO_CUTS,
  );
  /**
   * What the index of the boxes is asked to read again: the rows a patch names fields their boxes
   * are made of (the geometry, the column that tells which rows give their box, the table, the group, whether they are deleted; any field
   * of a row that gives its box), and its new rows. Taken from the fields the patch names,
   * before it is written and whether their values change or not: not what happened. Only the index
   * of the boxes reads it, and it changes nothing of what the reads give (`changesReads`): a box
   * the tables make of the positions of a row that changes is told by what happened to it
   */
  private readonly boxValuesList = this.list<RowRef>('boxValues', READS_NOTHING, NO_CUTS);
  /** The rows of pages taken into the deltas of their tables (not as row groups) */
  private readonly pagesInList = this.list<Int32Array>('pagesIn', CHANGES_READS, NO_CUTS);
  /**
   * The groups no row of a part of a delta or of a creation of a table names any more (a part
   * taken out, a creation ended or its rows taken out), and the tables
   */
  private readonly unnamedList = this.list<GroupRef>('unnamed', READS_NOTHING, NO_CUTS);
  private readonly unnamedTablesList = this.list<RowTable>('unnamedTables', READS_NOTHING, NO_CUTS);
  /** The groups deleted a token let go of */
  private readonly groupsLetGoList = this.list<GroupRef>('groupsLetGo', READS_NOTHING, NO_CUTS);
  /** What happened to every row at once */
  private readonly wholeList = this.list<WholeChange>('whole', CHANGES_READS, CUTS);
  /** What the sides that draw the rows are told, by kind (`TablesNotices`) */
  private readonly deltaNoticeTables = this.list<string>('deltaNoticeTables', NOTICE, NO_CUTS);
  private readonly deltaNotices = this.list<DeltaRowsChange>('deltaNotices', NOTICE, NO_CUTS);
  private readonly writtenNoticeTables = this.list<string>('writtenNoticeTables', NOTICE, NO_CUTS);
  private readonly writtenNotices = this.list<readonly InPlaceRowWrite[]>(
    'writtenNotices',
    NOTICE,
    NO_CUTS,
  );
  private readonly touchedNoticeTables = this.list<string>('touchedNoticeTables', NOTICE, NO_CUTS);
  private readonly touchedNotices = this.list<BBox>('touchedNotices', NOTICE, NO_CUTS);

  /** The list of the same name, read only */
  get mainMoves(): readonly number[] {
    return this.mainMovesList.read;
  }

  /** The list of the same name, read only */
  get deltaMoves(): readonly number[] {
    return this.deltaMovesList.read;
  }

  /** The list of the same name, read only */
  get groupsIn(): readonly RowGroup[] {
    return this.groupsInList.read;
  }

  /** The list of the same name, read only */
  get partsIn(): readonly DeltaPart[] {
    return this.partsInList.read;
  }

  /** The list of the same name, read only */
  get partsInTables(): readonly RowTable[] {
    return this.partsInTablesList.read;
  }

  /** The list of the same name, read only */
  get partsOut(): readonly DeltaPart[] {
    return this.partsOutList.read;
  }

  /** The list of the same name, read only */
  get partsOutTables(): readonly RowTable[] {
    return this.partsOutTablesList.read;
  }

  /**
   * The lists that may change where the rows of the tables are cut into pages, as the counts of
   * the pages read them (`CutList.readForCuts`): read there only. `cutLists` gives every one of
   * them
   */
  get forCuts(): {
    readonly mainMoves: CutList<number>;
    readonly deltaMoves: CutList<number>;
    readonly groupsIn: CutList<RowGroup>;
    readonly replaced: CutList<{
      readonly table: RowTable;
      readonly before: readonly RowGroup[];
      readonly after: readonly RowGroup[];
      readonly placesBefore: readonly (RowGroup | null)[];
    }>;
    readonly writtenGroups: CutList<RowGroup>;
    readonly writtenRows: CutList<number>;
    readonly writtenWhat: CutList<number>;
    readonly whole: CutList<WholeChange>;
  } {
    return {
      mainMoves: this.mainMovesList,
      deltaMoves: this.deltaMovesList,
      groupsIn: this.groupsInList,
      replaced: this.replacedList,
      writtenGroups: this.writtenGroupsList,
      writtenRows: this.writtenRowsList,
      writtenWhat: this.writtenWhatList,
      whole: this.wholeList,
    };
  }

  /**
   * Every list of the record that may change where the rows are cut (`CUTS`), with the times the
   * counts of the pages read it: a test sees that each is read
   *
   * @internal
   */
  cutLists(): readonly CutList<unknown>[] {
    return this.lists.filter((list) => list.cuts);
  }

  /** The list of the same name, read only */
  get writtenGroups(): readonly RowGroup[] {
    return this.writtenGroupsList.read;
  }

  /** The list of the same name, read only */
  get writtenRows(): readonly number[] {
    return this.writtenRowsList.read;
  }

  /** The list of the same name, read only */
  get writtenWhat(): readonly number[] {
    return this.writtenWhatList.read;
  }

  /** The list of the same name, read only */
  get stateBits(): readonly RowRef[] {
    return this.stateBitsList.read;
  }

  /** The list of the same name, read only */
  get groupStates(): readonly GroupRef[] {
    return this.groupStatesList.read;
  }

  /** The list of the same name, read only */
  get groupStatesBefore(): readonly number[] {
    return this.groupStatesBeforeList.read;
  }

  /** The list of the same name, read only */
  get readingsDropped(): readonly Creation[] {
    return this.readingsDroppedList.read;
  }

  /** The list of the same name, read only */
  get readingsLeft(): readonly RowRef[] {
    return this.readingsLeftList.read;
  }

  /** The list of the same name, read only */
  get readingsLeftOf(): readonly Creation[] {
    return this.readingsLeftOfList.read;
  }

  /** The list of the same name, read only */
  get boxValues(): readonly RowRef[] {
    return this.boxValuesList.read;
  }

  /** The list of the same name, read only */
  get pagesIn(): readonly Int32Array[] {
    return this.pagesInList.read;
  }

  /** The list of the same name, read only */
  get unnamed(): readonly GroupRef[] {
    return this.unnamedList.read;
  }

  /** The list of the same name, read only */
  get unnamedTables(): readonly RowTable[] {
    return this.unnamedTablesList.read;
  }

  /** The list of the same name, read only */
  get groupsLetGo(): readonly GroupRef[] {
    return this.groupsLetGoList.read;
  }

  /** The list of the same name, read only */
  get whole(): readonly WholeChange[] {
    return this.wholeList.read;
  }

  /** The list of the same name, read only */
  get replaced(): ReadonlyArray<{
    readonly table: RowTable;
    readonly before: readonly RowGroup[];
    readonly after: readonly RowGroup[];
    readonly placesBefore: readonly (RowGroup | null)[];
  }> {
    return this.replacedList.read;
  }

  /** Whether nothing happened (no list was added to) */
  get empty(): boolean {
    return this.added.lists.length === 0;
  }

  /**
   * Whether anything the owners of what is derived read was added (anything but what the sides
   * that draw the rows are told): an operation that added none of it calls no owner
   */
  get readByOwners(): boolean {
    return this.added.ownersRead > 0;
  }

  /**
   * Whether what happened may change what the reads of the tables give (the order of a table, the
   * copies of the state of the rows read, the boxes the tables make of their positions): what the
   * revision of the tables changes with. Only what happened counts: the groups fewer rows name,
   * what the sides that draw the rows are told and what the index of the boxes is asked to read
   * again (`boxValues`) count for nothing
   */
  get changesReads(): boolean {
    return this.added.readsChanged > 0;
  }

  /** A handle is read in another row group from then on (-1: in none) */
  movedMain(handle: RowRef, before: RowGroupHandle, row: number): void {
    this.mainMovesList.add3(handle, before, row);
  }

  /** A handle is read in another part of a delta from then on (-1: in none) */
  movedDelta(handle: RowRef, table: number, part: RowGroupHandle, slot: number): void {
    this.deltaMovesList.add4(handle, table, part, slot);
  }

  /** A row group was taken into a table */
  groupIn(group: RowGroup): void {
    this.groupsInList.add(group);
  }

  /**
   * Row groups of a table were replaced by others, each of the ones replaced after the group given
   * (`placesBefore`: the group just before its run in the table then, null at its head)
   */
  groupsReplaced(
    table: RowTable,
    before: readonly RowGroup[],
    after: readonly RowGroup[],
    placesBefore: readonly (RowGroup | null)[],
  ): void {
    this.replacedList.add({ table, before, after, placesBefore });
  }

  /** A part was put into the delta of a table */
  partIn(table: RowTable, part: DeltaPart): void {
    this.partsInList.add(part);
    this.partsInTablesList.add(table);
  }

  /** A part was taken out of the delta of a table */
  partOut(table: RowTable, part: DeltaPart): void {
    this.partsOutList.add(part);
    this.partsOutTablesList.add(table);
  }

  /** A row was written in place what its state or its place in the items is made of */
  written(group: RowGroup, row: number, what: number): void {
    this.writtenGroupsList.add(group);
    this.writtenRowsList.add(row);
    this.writtenWhatList.add(what);
  }

  /** The bits of the state of handles were set to others */
  statesSet(handles: Int32Array): void {
    this.stateBitsList.addAll(handles);
  }

  /**
   * A group gives its members other bits of their states
   *
   * @param before The bits it gave them before
   */
  groupStatesSet(group: GroupRef, before: number): void {
    this.groupStatesList.add(group);
    this.groupStatesBeforeList.add(before);
  }

  /** The key of the order of a group went into the table of the groups */
  keyIn(group: GroupRef): void {
    this.keysInList.add(group);
  }

  /** The rows built to be read of a creation were dropped */
  readingDropped(creation: Creation): void {
    this.readingsDroppedList.add(creation);
  }

  /** A row left the rows built to be read of its creation */
  readingLeft(creation: Creation, handle: RowRef): void {
    this.readingsLeftList.add(handle);
    this.readingsLeftOfList.add(creation);
  }

  /** Rows were written values their boxes are made of (or are new rows written) */
  boxesWritten(handles: ArrayLike<RowRef>): void {
    this.boxValuesList.addAll(handles);
  }

  /** A row was written values its box is made of (or is a new row written) */
  boxWritten(handle: RowRef): void {
    this.boxValuesList.add(handle);
  }

  /** The rows of a page were taken into the delta of their table */
  pageIn(rows: Int32Array): void {
    this.pagesInList.add(rows);
  }

  /** No row of a part of the delta or of a creation of a table names a group any more */
  groupUnnamed(group: GroupRef, table: RowTable): void {
    this.unnamedList.add(group);
    this.unnamedTablesList.add(table);
  }

  /** A token let go of a group deleted */
  groupLetGo(group: GroupRef): void {
    this.groupsLetGoList.add(group);
  }

  /** Something happened to every row at once */
  wholeChanged(change: WholeChange): void {
    this.wholeList.add(change);
  }

  /** The rows of the delta of a table changed (what the sides that draw the rows are told) */
  deltaChanged(tableId: string, change: DeltaRowsChange): void {
    this.deltaNoticeTables.add(tableId);
    this.deltaNotices.add(change);
  }

  /** Rows of a table were written in place (what the sides that draw the rows are told) */
  rowsWritten(tableId: string, writes: readonly InPlaceRowWrite[]): void {
    if (writes.length === 0) return;
    this.writtenNoticeTables.add(tableId);
    this.writtenNotices.add(writes);
  }

  /** The drawing of rows of a table changed within an extent (none: null, nothing told) */
  touched(tableId: string, bounds: BBox | null): void {
    if (!bounds) return;
    this.touchedNoticeTables.add(tableId);
    this.touchedNotices.add(bounds);
  }

  /**
   * Takes what the sides that draw the rows are to be told out of the record: told once whatever
   * happens while they are told (a write they make is an operation of its own). Only the kinds
   * told are taken
   *
   * @returns null when nothing is to be told
   */
  takeNotices(): TablesNotices | null {
    const lists = this.added.notices;
    if (lists.length === 0) return null;
    let deltaTables: readonly string[] = NONE;
    let deltaChanges: readonly DeltaRowsChange[] = NONE;
    let writtenTables: readonly string[] = NONE;
    let writtenRows: ReadonlyArray<readonly InPlaceRowWrite[]> = NONE;
    let touchedTables: readonly string[] = NONE;
    let touchedBounds: readonly BBox[] = NONE;
    for (let i = 0; i < lists.length; i++) {
      const list = lists[i];
      if (list === this.deltaNoticeTables) deltaTables = this.deltaNoticeTables.take();
      else if (list === this.deltaNotices) deltaChanges = this.deltaNotices.take();
      else if (list === this.writtenNoticeTables) writtenTables = this.writtenNoticeTables.take();
      else if (list === this.writtenNotices) writtenRows = this.writtenNotices.take();
      else if (list === this.touchedNoticeTables) touchedTables = this.touchedNoticeTables.take();
      else if (list === this.touchedNotices) touchedBounds = this.touchedNotices.take();
    }
    return { deltaTables, deltaChanges, writtenTables, writtenRows, touchedTables, touchedBounds };
  }

  /** Empties the record (at the end of an operation): the lists added to, no other */
  clear(): void {
    this.added.clear();
  }

  /**
   * A list of the record, of a kind
   *
   * @param name Its name, as the record reads it
   * @param cuts Whether what it holds may change where the rows of a table are cut into pages
   *   (`CUTS`: the counts of the pages read it) or not (`NO_CUTS`); given for every list, so that
   *   a list made is read by the counts or said not to change them
   */
  private list<T>(name: string, kind: ListKind, cuts: boolean): RecordList<T> {
    const list = new RecordList<T>(this.added, name, kind, cuts);
    this.lists.push(list as RecordList<unknown>);
    return list;
  }
}
