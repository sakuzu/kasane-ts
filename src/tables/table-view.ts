// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows of one table read without an object per row (`TableView`), and the items of a table in
 * their order (`ItemRefs`, declared with the references of the rows and the groups)
 *
 * The view reads the tables where the side that draws reads them: the visible rows are found by the
 * index of their boxes, the order of the table is the one it reads, and a group of rows stands at
 * one place among the items, its members following each other there.
 */

import type { BBox } from '../bbox-type.js';
import type { RowGroup } from './row-group.js';
import type { RowTable } from './row-table.js';
import type { TablesStore } from './tables-store.js';
import type { GroupRef, ItemRefs, RowRef } from './types.js';

export { ITEM_GROUP, ITEM_ROW, type ItemRefs } from './types.js';

/**
 * The items of one table and the members of its groups in the order listed: the order of the
 * table with what holds a bit of `unlistedMask` left out (`TablesOptions.unlistedMask`). An item
 * outside a group is left out by the state of its row, an item that is a group by the bits the
 * group gives its members (a group whose members are all left out stays an item, of no member),
 * and a member of a group by the state of its row. The places are the places in the order listed
 */
export interface TableListedView {
  /** The number of the items in the order listed */
  readonly itemCount: number;
  /** `count` items in the order listed from the `start`-th one */
  listItems(start: number, count: number): ItemRefs;
  /** The number of the members of a group in the order listed */
  countGroupMembers(group: GroupRef): number;
  /** `count` members of a group in the order listed from the `start`-th one */
  listGroupMembers(group: GroupRef, start: number, count: number): Int32Array;
}

/**
 * The rows of one table, read without an object per row (`Tables.get`)
 */
export interface TableView {
  /** The table */
  readonly tableId: string;
  /** The number of rows, deleted rows left out */
  readonly rowCount: number;
  /**
   * The number of rows read, deleted rows included until they are dropped (a deleted row kept by a
   * `RestoreToken` among them)
   */
  readonly rowCountWithDeleted: number;
  /**
   * The number of items of the table: its rows outside a group, and its groups (a group is one
   * item, at the place of its members), deleted rows left out
   */
  readonly itemCount: number;
  /**
   * The visible rows whose box meets a box `[minX, minY, maxX, maxY]`, in the order of the table
   * (a row whose state holds a bit of `hiddenMask` is not visible). The box of a row is the one the
   * user gives (`TablesOptions.rowBBoxes`), or the box of its points
   */
  listVisibleRowRefs(bbox: Readonly<BBox>): Int32Array;
  /**
   * The box of a row, `[minX, minY, maxX, maxY]`, as it is now: the one the user gives
   * (`TablesOptions.rowBBoxes`), or the box of its points (null for a row without a box or not in
   * this table)
   */
  getRowBBox(row: RowRef): BBox | null;
  /** Changes whenever the visible rows may have changed (added, hidden, shown) */
  getVisibleRowsVersion(): number;
  /**
   * `count` rows from the `start`-th one, in the order of the table: the rows read, deleted rows
   * included until they are dropped (`rowCountWithDeleted` of them)
   */
  listRowRefs(start: number, count: number): Int32Array;
  /**
   * `count` items from the `start`-th one, in the order of the table: by the keys last written, a
   * group given a new key at its new place at once (its rows are drawn, and read by `listRowRefs`,
   * where they were until the pages are rebuilt)
   */
  listItems(start: number, count: number): ItemRefs;
  /** The number of the rows of a group in this table (deleted rows left out) */
  countGroupMembers(group: GroupRef): number;
  /**
   * `count` rows of a group from the `start`-th one, in the order of the table (they follow each
   * other at the place of the group)
   */
  listGroupMembers(group: GroupRef, start: number, count: number): Int32Array;
  /**
   * The items and the members of the groups of the table in the order listed: what holds a bit of
   * `unlistedMask` left out (with no mask declared, the order of the table)
   */
  readonly listed: TableListedView;
}

/**
 * The view of a table of the tables, as the tables hand it out (`TablesStore.tableView`); a user
 * of the tables that reads more of its rows extends it
 *
 * @internal
 */
export class RowTableView implements TableView {
  constructor(
    protected readonly store: TablesStore,
    protected readonly table: RowTable,
  ) {}

  get tableId(): string {
    return this.table.tableId;
  }

  get rowCount(): number {
    return this.table.liveRowCount;
  }

  get rowCountWithDeleted(): number {
    return this.table.rowCount;
  }

  get itemCount(): number {
    return this.table.itemCount;
  }

  listVisibleRowRefs(bbox: Readonly<BBox>): Int32Array {
    const out: number[] = [];
    const hidden = this.store.drawnHidden;
    this.store.searchRowBoxes(this.table, bbox[0], bbox[1], bbox[2], bbox[3], (group, row) => {
      if ((group.state[row] & hidden) === 0) out.push(group.data.rows[row]);
    });
    return Int32Array.from(out);
  }

  getRowBBox(row: RowRef): BBox | null {
    if (!this.locate(row)) return null;
    const b = new Float64Array(4);
    const place = {
      table: this.table,
      group: this.store.foundGroup as RowGroup,
      row: this.store.foundRow,
    };
    if (!this.store.rowBoxAt(place, b)) return null;
    return [b[0], b[1], b[2], b[3]];
  }

  getVisibleRowsVersion(): number {
    return this.store.revision;
  }

  listRowRefs(start: number, count: number): Int32Array {
    return this.table.listRowRefs(start, count);
  }

  listItems(start: number, count: number): ItemRefs {
    return this.table.listItems(start, count);
  }

  countGroupMembers(group: GroupRef): number {
    return this.table.countGroupMembers(group);
  }

  listGroupMembers(group: GroupRef, start: number, count: number): Int32Array {
    return this.table.listGroupMembers(group, start, count);
  }

  get listed(): TableListedView {
    return this.table.listed;
  }

  /**
   * Whether a row is read from this table: its group and row are then the ones the tables found
   * (`foundGroup`, `foundRow`), read at once
   */
  protected locate(row: RowRef): boolean {
    return this.store.findPlace(row) && this.store.foundTable === this.table;
  }
}
