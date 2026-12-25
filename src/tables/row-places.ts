// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Where the rows of the tables are (`RowPlaces`): the tables, the row groups by their handles,
 * the handles of the rows and where each is read (its row in its group, its copy in the delta of
 * a table). A row is placed and taken out of its place here only; the rest of the tables reads
 * the places, and asks for the changes
 */

import type { ByteColumn } from '@sakuzu/tabane/columns';
import {
  createTablePageBuilder,
  type PageCount,
  type RowInput,
} from '../row-blocks/row-group-builder.js';
import type { PageData } from '../row-blocks/row-group-types.js';
import type { TableGroupKeys } from './group-table.js';
import type { IdIndex } from './id-index.js';
import type { WrittenKeys } from './order-sections.js';
import { overrideBytesOf, type RowGroup } from './row-group.js';
import { type PendingRows, RowTable } from './row-table.js';
import type { StyleTable } from './style-table.js';
import { numberStyles, type TableDefinition } from './table-definition.js';
import type { TableRecord } from './table-record.js';
import type { GroupRef, RowGroupHandle, RowRef } from './types.js';
import { recordWork } from './work-counts.js';

/** A size no group of rows reaches: a part of a delta is one group, whatever its rows */
export const UNBOUNDED = Number.MAX_SAFE_INTEGER;

/**
 * Where a row is read: its group (a group of a table, or the group of the delta of a table) and
 * its row there
 */
export interface RowPlace {
  /** The table of the row */
  readonly table: RowTable;
  /** The page, or the part of the delta, it is read from */
  readonly group: RowGroup;
  /** The row there */
  readonly row: number;
}

/** A row group of a table, by its handle */
export interface PlacedGroup {
  readonly table: RowTable;
  readonly group: RowGroup;
}

/** What the rest of the tables reads of the ids of the rows and of their places */
export type IdReads = Pick<
  IdIndex,
  | 'size'
  | 'live'
  | 'handleOf'
  | 'handleOfEntry'
  | 'idOf'
  | 'has'
  | 'isLinked'
  | 'mainGroup'
  | 'mainRow'
  | 'deltaSlot'
  | 'deltaTable'
  | 'deltaPart'
>;

/** What the places ask of the parts of the tables built on them */
export interface PlaceHooks {
  /** The keys of the groups as a table made reads them */
  readonly groupKeys: (tableId: string) => TableGroupKeys;
  /**
   * The new rows of a table read before their own groups are taken in (built to be read when
   * asked), which a table made reads outside its groups
   */
  readonly pendingGroups: (table: RowTable) => readonly PendingRows[];
  /**
   * Finds a new row read from the rows written before their groups are taken in: true when it is
   * found, given to `found` then (false for a row that is not one of them)
   */
  readonly findNew: (handle: RowRef) => boolean;
  /** The bits that leave a row out of the order listed of a table made (`RowTable.setListing`) */
  readonly unlistedMask: number;
  /** The bits a group gives its members, which an order listed reads of its groups */
  readonly memberStatesOf: (group: GroupRef) => number;
  /** The keys of the groups of a table made that wait for the reorder of their members */
  readonly writtenKeys: (tableId: string) => WrittenKeys;
}

/** The places of the rows of the tables */
export class RowPlaces {
  private readonly tables = new Map<string, RowTable>();
  /** The tables by their serial number */
  private readonly tableList: RowTable[] = [];
  private readonly groupsByHandle = new Map<RowGroupHandle, PlacedGroup>();
  private nextGroup = 0;
  private lastTable: RowTable | null = null;
  private lastGroup: RowGroup | null = null;
  private lastRow = -1;

  /** @param index The ids of the rows and their places */
  constructor(
    private readonly index: IdIndex,
    private readonly definition: TableDefinition,
    private readonly styles: StyleTable,
    private readonly record: TableRecord,
    private readonly hooks: PlaceHooks,
  ) {}

  /** The ids of the rows and their places, to be read */
  get ids(): IdReads {
    return this.index;
  }

  /** The table of the row the last `findPlace` found (read at once: the next search changes it) */
  get foundTable(): RowTable | null {
    return this.lastTable;
  }

  /** The group of the row the last `findPlace` found */
  get foundGroup(): RowGroup | null {
    return this.lastGroup;
  }

  /** The row in its group the last `findPlace` found */
  get foundRow(): number {
    return this.lastRow;
  }

  /** The rows of a table (undefined for a table that holds none) */
  rowTable(tableId: string): RowTable | undefined {
    return this.tables.get(tableId);
  }

  /** The table of a serial number */
  tableAt(serial: number): RowTable {
    return this.tableList[serial];
  }

  /** The tables, in the order they were made */
  get tableIds(): IterableIterator<string> {
    return this.tables.keys();
  }

  /** The tables, in the order they were made */
  get allTables(): readonly RowTable[] {
    return this.tableList;
  }

  /** The table and the row group of a handle of a row group */
  rowGroup(handle: RowGroupHandle): PlacedGroup | undefined {
    return this.groupsByHandle.get(handle);
  }

  /** The rows of a table, made when first written */
  tableOf(tableId: string): RowTable {
    let table = this.tables.get(tableId);
    if (!table) {
      const keys = this.hooks.groupKeys(tableId);
      table = new RowTable(tableId, keys, this.tableList.length);
      // What it reads of the rows not in its groups (asked when read)
      const made = table;
      table.setPendingSource(() => this.hooks.pendingGroups(made));
      table.setListing(this.hooks.unlistedMask, this.hooks.memberStatesOf);
      table.setWrittenKeys(this.hooks.writtenKeys(tableId));
      this.tables.set(tableId, table);
      this.tableList.push(table);
    }
    return table;
  }

  /** A new handle of a row group */
  newGroupHandle(): RowGroupHandle {
    return this.nextGroup++;
  }

  /**
   * Puts a row group taken in at its place in the order of its table: it is one by its handle,
   * and its rows count as users of their styles (a style no row uses is given again)
   */
  insertGroup(table: RowTable, group: RowGroup): void {
    table.insert(group);
    this.groupsByHandle.set(group.handle, { table, group });
    this.record.groupIn(group);
    const kept = this.definition.keptNumbers(group.data);
    if (kept) for (let r = 0; r < kept.length; r++) this.styles.retain(kept[r]);
  }

  /**
   * Puts the row groups of a next version in place of the ones they replace in the order of their
   * table, in one step: the ones replaced are none by their handles any more, and their rows users
   * of their styles no more; the new ones are (their rows count as users of their styles since the
   * version was built). The record keeps, for each one replaced, the group just before its run of
   * groups replaced: the place of its rows once it is gone
   */
  replaceGroups(table: RowTable, replaced: readonly RowGroup[], groups: readonly RowGroup[]): void {
    const placesBefore = placesBeforeRuns(table, replaced);
    table.replaceGroups(replaced, groups);
    for (const old of replaced) {
      this.groupsByHandle.delete(old.handle);
      const kept = this.definition.keptNumbers(old.data);
      if (kept) for (let r = 0; r < kept.length; r++) this.styles.release(kept[r]);
    }
    for (const group of groups) this.groupsByHandle.set(group.handle, { table, group });
    this.record.groupsReplaced(table, replaced, groups, placesBefore);
  }

  /**
   * Finds where a row is read, as `placeOf` does, without making an object: true when it is
   * found, its table, group and row then in `foundTable`, `foundGroup` and `foundRow` (a read of a
   * value of each row of many makes nothing per row)
   */
  findPlace(handle: RowRef): boolean {
    if (this.findPlaced(handle)) return true;
    // A new row read from its creation until its group is taken in
    return this.hooks.findNew(handle);
  }

  /**
   * Finds where a row is read in a row group or a delta, as `findPlace` does, a new row read from
   * its creation left out (false for it)
   */
  findPlaced(handle: RowRef): boolean {
    const ids = this.index;
    const serial = ids.deltaTable(handle);
    if (serial >= 0) {
      const table = this.tableList[serial];
      const part = table.delta.part(ids.deltaPart(handle));
      if (part) return this.found(table, part.group, ids.deltaSlot(handle));
    }
    const placed = this.groupsByHandle.get(ids.mainGroup(handle));
    if (placed) return this.found(placed.table, placed.group, ids.mainRow(handle));
    return false;
  }

  /** A row found: its table, group and row are read from `foundTable`, `foundGroup`, `foundRow` */
  found(table: RowTable, group: RowGroup, row: number): true {
    this.lastTable = table;
    this.lastGroup = group;
    this.lastRow = row;
    return true;
  }

  /** Where the row of a handle is read (undefined for a handle of no row) */
  placeOf(handle: RowRef): RowPlace | undefined {
    if (!this.findPlace(handle)) return undefined;
    return {
      table: this.lastTable as RowTable,
      group: this.lastGroup as RowGroup,
      row: this.lastRow,
    };
  }

  /** Where a row is read in a row group or a delta (undefined for a new row, or no row) */
  placedOf(handle: RowRef): RowPlace | undefined {
    if (!this.findPlaced(handle)) return undefined;
    return {
      table: this.lastTable as RowTable,
      group: this.lastGroup as RowGroup,
      row: this.lastRow,
    };
  }

  /**
   * Whether a row is read in a row group or in a part of the delta of a table (false for a new
   * row read from its creation, or no row)
   */
  isPlaced(handle: RowRef): boolean {
    const ids = this.index;
    const serial = ids.deltaTable(handle);
    if (serial >= 0 && this.tableList[serial].delta.part(ids.deltaPart(handle))) return true;
    return this.groupsByHandle.has(ids.mainGroup(handle));
  }

  /** Gives handles to ids (the ids that have one keep it) */
  allocate(ids: ByteColumn, hashes?: Uint32Array): Int32Array {
    return this.index.allocate(ids, hashes);
  }

  /** The row of a handle is read in a row group (-1: in none) */
  setMain(handle: RowRef, group: RowGroupHandle, row: number): void {
    const index = this.index;
    this.record.movedMain(handle, index.mainGroup(handle), index.mainRow(handle));
    index.setMain(handle, group, row);
  }

  /** The row of a handle is read in a part of the delta of a table (-1: in none) */
  setDelta(handle: RowRef, table: number, part: RowGroupHandle, slot: number): void {
    const index = this.index;
    this.record.movedDelta(
      handle,
      index.deltaTable(handle),
      index.deltaPart(handle),
      index.deltaSlot(handle),
    );
    index.setDelta(handle, table, part, slot);
  }

  /** The id of a handle is read from a page taken in from now on */
  rehome(handle: RowRef, ids: ByteColumn, index: number): void {
    this.index.rehome(handle, ids, index);
  }

  /** The id of a handle is forgotten: a new row may be given it */
  unlink(handle: RowRef): void {
    this.index.unlink(handle);
  }

  /** A handle is freed */
  free(handle: RowRef): void {
    this.index.free(handle);
  }

  /** The handles of the row groups of a set of rows, the rows by group */
  groupsOfRows(handles: Int32Array): Map<RowGroupHandle, number[]> {
    const ids = this.index;
    const out = new Map<RowGroupHandle, number[]>();
    for (const handle of handles) {
      const group = ids.mainGroup(handle);
      if (group < 0) continue;
      let rows = out.get(group);
      if (!rows) {
        rows = [];
        out.set(group, rows);
      }
      rows.push(ids.mainRow(handle));
    }
    return out;
  }

  /**
   * Builds rows of a table into one row group of their dimensions together, numbered and with their handles (null for no row)
   */
  buildRows(table: RowTable, inputs: readonly RowInput[]): PageData | null {
    return this.buildCounted(table, inputs, null)?.data ?? null;
  }

  /**
   * Builds rows of a table into one row group as `buildRows` does, and the number of pages they are
   * cut into at the targets and after the head of a count, counted by the builder as it builds them
   * (`TablePageBuilder.pagesCounted`; null for no row)
   */
  buildCounted(
    table: RowTable,
    inputs: readonly RowInput[],
    count: PageCount | null,
  ): { readonly data: PageData; readonly pages: number } | null {
    const definition = this.definition;
    const builder = createTablePageBuilder(
      {
        columns: definition.columns,
        rowDimensions: definition.rowDimensions,
        targetRows: UNBOUNDED,
        targetVertices: UNBOUNDED,
        coordinateSystem: definition.coordinates,
      },
      // The rows of the tables, and the rows of a write checked before it changed anything
      table.groupKeys,
      null,
      count,
    );
    for (const input of inputs) builder.addRow(input);
    const [data] = builder.finish();
    if (!data) return null;
    numberStyles(definition, this.styles, data);
    data.rows.set(this.index.allocate(data.ids, data.idHashes));
    return { data, pages: builder.pagesCounted };
  }

  /** The bytes the values written in place of every row group hold */
  overrideBytes(): number {
    let bytes = 0;
    for (const { group } of this.groupsByHandle.values()) bytes += overrideBytesOf(group);
    return bytes;
  }

  /** The rows moved since their row groups were built, over every table */
  movedRowCount(): number {
    let count = 0;
    for (const table of this.tables.values()) count += table.movedRowCount;
    return count;
  }

  /** The rows held by the deltas of every table */
  deltaRowCount(): number {
    let count = 0;
    for (const table of this.tables.values()) count += table.delta.length;
    return count;
  }

  /** The parts the deltas of every table hold */
  deltaPartCount(): number {
    let parts = 0;
    for (const table of this.tables.values()) parts += table.delta.parts.length;
    return parts;
  }

  /**
   * The rows of the row groups and of the deltas of every table and the positions of their
   * geometries (deleted rows kept included)
   */
  size(): { rows: number; positions: number } {
    let rows = 0;
    let positions = 0;
    for (const table of this.tables.values()) {
      for (let g = 0; g < table.groupCount; g++) {
        const data = table.groupAt(g).data;
        rows += data.length;
        positions += data.vertexCount;
      }
      rows += table.delta.length;
      positions += table.delta.positions;
    }
    return { rows, positions };
  }

  /**
   * Makes the rows the tables read outside their groups be found again when their new rows read
   * before their groups are taken in changed in an operation (`RowTable.touchPending`), from what
   * the record holds: the new rows dropped or left. The order of the rows and the items of a table are not derived of
   * the record: the sections of the order compare the versions of what they are made of when they
   * are read (`OrderSections`). A list nothing was added to is passed by one comparison
   */
  derive(record: TableRecord): void {
    recordWork.placesDerived++;
    // Each list taken once, before it is gone through: one not added to is passed by one comparison
    const readingsDropped = record.readingsDropped;
    for (let i = 0; i < readingsDropped.length; i++) readingsDropped[i].table.touchPending();
    const readingsLeftOf = record.readingsLeftOf;
    for (let i = 0; i < readingsLeftOf.length; i++) readingsLeftOf[i].table.touchPending();
  }

  /**
   * Takes every row out of the tables: their styles let go of, and their handles placed nowhere
   * (an id keeps its handle until it is forgotten). The keys of the groups a table keeps are
   * forgotten before (`GroupOrders.forgetKeptKeys`)
   */
  clear(): void {
    const ids = this.index;
    const release = (group: RowGroup, gone: Uint8Array | null): void => {
      const data = group.data;
      const kept = this.definition.keptNumbers(data);
      for (let r = 0; r < data.length; r++) {
        if (kept) this.styles.release(kept[r]);
        const handle = data.rows[r];
        if (handle < 0 || gone?.[r] === 1) continue;
        if (group.delta) ids.setDelta(handle, -1, -1, -1);
        else if (ids.mainGroup(handle) === group.handle) ids.setMain(handle, -1, -1);
      }
    };
    for (const table of this.tables.values()) {
      for (let g = 0; g < table.groupCount; g++) release(table.groupAt(g), null);
      for (const part of table.delta.parts) release(part.group, part.gone);
    }
    this.tables.clear();
    this.tableList.length = 0;
    this.groupsByHandle.clear();
    // Every row is placed nowhere: one change of every row, not one per row
    this.record.wholeChanged('cleared');
  }
}

/**
 * For each group of a table given, the group just before the run of the groups given it is in, in
 * the order of the table (null: the run is at the head of the table)
 */
function placesBeforeRuns(table: RowTable, groups: readonly RowGroup[]): (RowGroup | null)[] {
  const at = groups.map((group) => table.orderOf(group.handle));
  const order = Array.from(at.keys()).sort((a, b) => at[a] - at[b]);
  const places = new Array<RowGroup | null>(groups.length);
  let place: RowGroup | null = null;
  let last = Number.NEGATIVE_INFINITY;
  for (const i of order) {
    if (at[i] !== last + 1) place = at[i] > 0 ? table.groupAt(at[i] - 1) : null;
    places[i] = place;
    last = at[i];
  }
  return places;
}
