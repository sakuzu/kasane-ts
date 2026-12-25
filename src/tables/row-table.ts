// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows of one table held as columns (`RowTable`)
 *
 * A table holds its rows as row groups in the order of the table: the rows of a group are in the
 * order of their keys, and every row of a group comes before every row of the next group. A
 * group is never changed in its shape once it is in the table; its handle names it in the order,
 * so the place of a row is its group and its row there.
 *
 * A place in the order of the table (`TablePosition`) is a group and a slot: the slot of row `r`
 * is `2r + 1`, the slot of what is drawn just before row `p` is `2p`, and `k` orders the things
 * at the same slot. The slots of a group never change while it is in the table, so a place found
 * once keeps its meaning until the group is replaced.
 */

import { KasaneError } from '../kasane-error.js';
import { pageRowBox } from '../row-blocks/row-bounds.js';
import { type PageData, ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import { compareRowKeys, type GroupKeySource, type RowKeySource } from '../row-blocks/row-keys.js';
import { type DeltaPart, DeltaRows } from './delta.js';
import type { TableGroupKeys } from './group-table.js';
import { OrderSections, type WrittenKeys } from './order-sections.js';
import type { RowGroup } from './row-group.js';
import { elsewhereSkipsOf, skipsOf } from './row-skips.js';
import { STATE_ELSEWHERE } from './row-state.js';
import { buildReadExtras, placesOfPart, type ReadExtras } from './table-order.js';
import type { TableListedView } from './table-view.js';
import type { GroupRef, ItemRefs, RowGroupHandle } from './types.js';

/**
 * A place in the order of a table
 */
export interface TablePosition {
  /** The row group */
  readonly group: RowGroupHandle;
  /** `2r + 1` for row `r` of the group, `2p` for what comes just before row `p` */
  readonly slot: number;
  /** The order of the things at the same slot */
  readonly k: number;
}

/**
 * The items of a table in their order, and the members of its groups
 */
export interface TableItems {
  /** The kind of each item (0: a row, 1: a group) */
  readonly kinds: Uint8Array;
  /** The handle of the row or of the group of each item */
  readonly handles: Int32Array;
  /** The handles of the rows of each group, in their order */
  readonly members: ReadonlyMap<number, Int32Array>;
  /** The number of the rows that are not deleted */
  readonly rowCount: number;
}

/**
 * The rows of a table in their order: the rows of its groups that are read there, and the rows
 * of its delta at their places
 */
export interface TableOrder {
  /** The handle of each row */
  readonly handles: Int32Array;
  /** The group each row is read from (a group of the table, or the group of its delta) */
  readonly groups: readonly RowGroup[];
  /** The row of each in its group */
  readonly rows: Int32Array;
}

/**
 * A row of the order of a table: the group it is read from (a group of the table, the group of
 * its delta, or a group of its new rows read before their groups are taken in) and its row there
 */
export interface OrderRow {
  /** The page */
  readonly group: RowGroup;
  /** The row there */
  readonly row: number;
}

/**
 * Where the rows of a part of the delta of a table are drawn and read: before row `cuts[k]` of the
 * group at `groups[k]` of the order (the rows of a part are in their order, so the places are
 * too)
 */
export interface DeltaPlaces {
  /** The place of the group of each row of the part in the order of the table (-1: no group) */
  readonly groups: Int32Array;
  /** The row of that group the row of the part comes before (its length: after every row) */
  readonly cuts: Int32Array;
}

/**
 * New rows of a table read before their own groups are taken in: a row group of them, read and not
 * drawn, and the rows that are not read there any more
 *
 * @internal
 */
export interface PendingRows {
  /** The rows (`RowGroup.pending` is true) */
  readonly group: RowGroup;
  /** 1 for a row that is not there any more: read and counted by nobody (null for none) */
  readonly gone: Uint8Array | null;
}

/** No key waits */
const NONE_WRITTEN: WrittenKeys = { revision: 0, waiting: () => [] };

/**
 * The rows of one table
 *
 * The members that change its values are the ones of what holds the table (the places of the rows
 * of the tables, `RowPlaces`). The order of its rows and its items are held by sections of its
 * row groups (`OrderSections`), made when first read and made again, when read, where what they
 * are made of changed: its row groups (`structureRevision`), whether a row of a row group is read
 * there or deleted (`RowGroup.orderVersion`), and the rows read outside its groups (made again when
 * its delta, its new rows read before their groups are taken in, the keys of the groups or whether
 * a row of them is deleted changed: `touchPending` for the new rows). Nothing drops them
 */
export class RowTable {
  private readonly order: RowGroupHandle[] = [];
  private readonly groups = new Map<RowGroupHandle, RowGroup>();
  private readonly indexOf = new Map<RowGroupHandle, number>();
  private rows = 0;
  private revision = 0;
  /** The order of the rows and the items, held by sections of the row groups */
  private readonly sections: OrderSections;
  /** The group of each row moved since its group was built, by handle */
  private readonly moved = new Map<number, RowGroup>();
  /** The rows of the table changed since their groups were built */
  readonly delta: DeltaRows;
  /** The new rows read before their own groups are taken in (`setPendingSource`) */
  private pendingSource: (() => readonly PendingRows[]) | null = null;
  private pendingRevision = 0;
  /** The rows read outside the groups, and what they were found with */
  private extras: ReadExtras | null = null;
  private extrasAt = { revision: -1, delta: -1, keys: -1, pending: -1, versions: -1 };
  /**
   * The bits of the copy of the state of a row that leave it out of the order listed (`listed`;
   * 0: none, the order listed is the order). Set once, when the table is made (`setListing`)
   */
  unlistedMask = 0;
  /** The bits a group gives its members (`GroupTable.memberStatesOf`), as `setListing` gives it */
  memberStatesOf: (group: GroupRef) => number = () => 0;
  /**
   * The order of the table with what holds a bit of `unlistedMask` left out: the items outside a
   * group by the state of their rows, the groups by the bits they give their members, and the
   * members of a group by the states of their rows
   */
  readonly listed: TableListedView;
  /**
   * The keys of its groups written and not in the order of its rows yet (`setWrittenKeys`)
   *
   * @internal
   */
  writtenKeys: WrittenKeys = NONE_WRITTEN;

  /**
   * @param tableId The table
   * @param groupKeys The keys of the groups the rows name, as the table reads them: every compare
   *   of rows of the table is by these
   * @param serial The number of the table among the tables of its tables
   */
  constructor(
    readonly tableId: string,
    /** @internal */
    readonly groupKeys: TableGroupKeys,
    readonly serial = 0,
  ) {
    this.delta = new DeltaRows();
    this.sections = new OrderSections(this, () => this.readExtras());
    const sections = this.sections;
    this.listed = {
      get itemCount(): number {
        return sections.listedItemCount;
      },
      listItems: (start, count) => sections.listListedItems(start, count),
      countGroupMembers: (group) => sections.countListedMembers(group),
      listGroupMembers: (group, start, count) => sections.listListedMembers(group, start, count),
    };
  }

  /** The number of rows read in the table (deleted ones included until they are dropped) */
  get rowCount(): number {
    return this.sections.rowCount;
  }

  /** The number of rows read in the table and not deleted */
  get liveRowCount(): number {
    return this.sections.liveRowCount;
  }

  /**
   * The number of the items of the table: its rows outside a group, and its groups (one item at
   * the place of their members), deleted rows left out
   */
  get itemCount(): number {
    return this.sections.itemCount;
  }

  /** `count` rows read from the `start`-th one, in the order of the table, deleted rows included */
  listRowRefs(start: number, count: number): Int32Array {
    return this.sections.listRowRefs(start, count);
  }

  /**
   * `count` items from the `start`-th one, in the order of the table: the type of each
   * (`ITEM_ROW`, `ITEM_GROUP`) and the handle of its row or of its group. A group whose key waits
   * for the reorder of its members is read at the place of its key at once, while its rows are
   * read in the order before (`listRowRefs`)
   */
  listItems(start: number, count: number): ItemRefs {
    return this.sections.listItems(start, count);
  }

  /** The number of the rows of a group read in the table (deleted rows left out) */
  countGroupMembers(group: GroupRef): number {
    return this.sections.countGroupMembers(group);
  }

  /**
   * `count` rows of a group from the `start`-th one, in the order of the table (they follow each
   * other at the place of the group)
   */
  listGroupMembers(group: GroupRef, start: number, count: number): Int32Array {
    return this.sections.listGroupMembers(group, start, count);
  }

  /** The number of rows held by the groups of the table, the copies not read included */
  get groupRowCount(): number {
    return this.rows;
  }

  /** The number of row groups */
  get groupCount(): number {
    return this.order.length;
  }

  /** Changes with every row group added or taken out */
  get structureRevision(): number {
    return this.revision;
  }

  /**
   * Changes whenever the rows read outside the groups but the delta may have changed: the new
   * rows read before their groups are taken in (`touchPending`)
   */
  get pendingRowsRevision(): number {
    return this.pendingRevision;
  }

  /** The handles of the row groups, in the order of the table */
  get groupHandles(): readonly RowGroupHandle[] {
    return this.order;
  }

  /** The row group at a place of the order */
  groupAt(index: number): RowGroup {
    return this.groups.get(this.order[index]) as RowGroup;
  }

  /** A row group by handle */
  group(handle: RowGroupHandle): RowGroup | undefined {
    return this.groups.get(handle);
  }

  /** The place of a row group in the order (-1 when it is not in the table) */
  orderOf(handle: RowGroupHandle): number {
    return this.indexOf.get(handle) ?? -1;
  }

  /** Whether the rows of a row group are in the order of their keys */
  inKeyOrder(data: PageData): boolean {
    for (let r = 1; r < data.length; r++) {
      if (compareRowKeys(data, r - 1, data, r, this.groupKeys) >= 0) return false;
    }
    return true;
  }

  /**
   * Whether the keys of the rows of a row group overlap the keys of the rows of a group of the
   * table: it then cannot be put among them (its rows are not in the order of their keys
   * otherwise: see `insert`)
   */
  overlaps(data: PageData): boolean {
    return this.placeOfGroup(data) < 0;
  }

  /**
   * The place in the order of a row group (the number of groups whose first row comes before
   * its first row), or -1 when its rows overlap the rows of the group before or after it there
   */
  private placeOfGroup(data: PageData): number {
    let lo = 0;
    let hi = this.order.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const other = this.groupAt(mid).data;
      if (compareRowKeys(other, 0, data, 0, this.groupKeys) < 0) lo = mid + 1;
      else hi = mid;
    }
    const before = lo > 0 ? this.groupAt(lo - 1).data : null;
    const after = lo < this.order.length ? this.groupAt(lo).data : null;
    if (before && compareRowKeys(before, before.length - 1, data, 0, this.groupKeys) >= 0) {
      return -1;
    }
    if (after && compareRowKeys(data, data.length - 1, after, 0, this.groupKeys) >= 0) return -1;
    return lo;
  }

  /**
   * Puts a row group at its place in the order (the order of its first row). The order and the
   * items are read of it once they are next read (`structureRevision`)
   *
   * @throws when the keys of its rows overlap the keys of the rows of another group, or when
   *   its rows are not in the order of their keys
   */
  insert(group: RowGroup): void {
    const data = group.data;
    if (data.length === 0) throw new KasaneError('invalidInput', 'RowTable: an empty row group');
    if (!this.inKeyOrder(data)) {
      throw new KasaneError(
        'invalidState',
        'RowTable: the rows of a group are not in the order of their keys',
      );
    }
    const lo = this.placeOfGroup(data);
    if (lo < 0) {
      throw new KasaneError(
        'invalidState',
        'RowTable: the rows of a group overlap the rows of another group',
      );
    }
    this.order.splice(lo, 0, group.handle);
    this.groups.set(group.handle, group);
    this.rows += data.length;
    this.reindex();
    this.revision++;
  }

  /**
   * The groups of the table once some are replaced by others, in the order of their rows (null
   * when the rows of two of them would overlap)
   *
   * @throws when a group replaced is not in the table
   */
  private groupsAfter(
    before: readonly RowGroup[],
    after: readonly RowGroup[],
    groupKeys: GroupKeySource,
  ): RowGroup[] | null {
    const replaced = new Set<RowGroup>();
    for (const group of before) {
      if (this.groups.get(group.handle) !== group) {
        throw new KasaneError('invalidState', 'RowTable: a group replaced is not in the table');
      }
      replaced.add(group);
    }
    const groups = [...this.groups.values()].filter((group) => !replaced.has(group));
    for (const group of after) if (group.data.length > 0) groups.push(group);
    groups.sort((a, b) => compareRowKeys(a.data, 0, b.data, 0, groupKeys));
    for (let i = 1; i < groups.length; i++) {
      const a = groups[i - 1].data;
      const b = groups[i].data;
      if (compareRowKeys(a, a.length - 1, b, 0, groupKeys) >= 0) return null;
    }
    return groups;
  }

  /**
   * Whether the rows of a group would overlap the rows of another once some groups are replaced
   * by others (a next version built while a group was taken in within its range)
   */
  overlapsAfter(
    before: readonly RowGroup[],
    after: readonly RowGroup[],
    groupKeys: GroupKeySource = this.groupKeys,
  ): boolean {
    return this.groupsAfter(before, after, groupKeys) === null;
  }

  /**
   * Replaces row groups of the table by others (the next versions of groups, groups cut or
   * joined, the order of their rows changed) and puts the groups in the order of their rows. The
   * order and the items are read of them once they are next read (`structureRevision`)
   *
   * @throws when the rows of two groups would overlap (the table is left as it was)
   */
  replaceGroups(
    before: readonly RowGroup[],
    after: readonly RowGroup[],
    groupKeys: GroupKeySource = this.groupKeys,
  ): void {
    const groups = this.groupsAfter(before, after, groupKeys);
    if (!groups) throw new KasaneError('invalidState', 'RowTable: the rows of two groups overlap');
    for (const group of before) {
      this.groups.delete(group.handle);
      this.rows -= group.data.length;
      this.dropMoved(group);
    }
    for (const group of after) {
      if (group.data.length === 0) continue;
      this.groups.set(group.handle, group);
      this.rows += group.data.length;
    }
    this.order.length = 0;
    for (const group of groups) this.order.push(group.handle);
    this.reindex();
    this.revision++;
  }

  /**
   * The rows of the table in their order: the rows of its groups read there (not the ones read
   * from the delta, nor the ones waiting for another group), the rows of the delta and the new
   * rows read before their groups are taken in at their places, deleted rows included. Made of the
   * sections of the order at each read (none is kept)
   */
  rowOrder(): TableOrder {
    return this.sections.rowOrder();
  }

  /**
   * Sets where the new rows of the table read before their own groups are taken in come from: row
   * groups in no particular order whose runs of keys do not overlap, with the rows gone from them
   * (`touchPending` when they change)
   *
   * @internal
   */
  setPendingSource(source: () => readonly PendingRows[]): void {
    this.pendingSource = source;
    this.touchPending();
  }

  /**
   * Sets what leaves a row out of the order listed (`listed`): the bits of the copy of its state
   * (`unlistedMask`), and the bits each group gives its members. Called once, before the table is
   * read
   */
  setListing(mask: number, memberStatesOf: (group: GroupRef) => number): void {
    this.unlistedMask = mask;
    this.memberStatesOf = memberStatesOf;
  }

  /**
   * Sets where the keys of its groups written and not in the order of its rows yet are read: the
   * items are read in the order they make. Called once, before the table is read
   *
   * @internal
   */
  setWrittenKeys(keys: WrittenKeys): void {
    this.writtenKeys = keys;
  }

  /** Makes the order and the searches read the new rows read before their groups again */
  touchPending(): void {
    this.pendingRevision++;
  }

  /**
   * The rows read outside the groups of the table, in the order of their keys: the rows of the
   * parts of the delta and the new rows read before their groups are taken in, with their places
   * among the rows of the groups (found again when the groups, the delta, the new rows, the keys
   * of the groups or whether a row of them is deleted changed). The keys of the parts overlap:
   * their rows are merged by their keys
   */
  private readExtras(): ReadExtras {
    const keys = this.groupKeys.revision;
    if (
      this.extras &&
      this.extrasAt.revision === this.revision &&
      this.extrasAt.delta === this.delta.revision &&
      this.extrasAt.keys === keys &&
      this.extrasAt.pending === this.pendingRevision &&
      this.extrasAt.versions === orderVersionsOf(this.extras.sources)
    ) {
      return this.extras;
    }
    this.extras = buildReadExtras(this, this.pendingSource?.() ?? [], (part) =>
      this.partPlaces(part),
    );
    this.extrasAt = {
      revision: this.revision,
      delta: this.delta.revision,
      keys,
      pending: this.pendingRevision,
      versions: orderVersionsOf(this.extras.sources),
    };
    return this.extras;
  }

  /**
   * The places of the rows of a part of the delta among the rows of the groups (found again when
   * the groups or the keys of the groups changed; the rows gone have places too)
   */
  partPlaces(part: DeltaPart): DeltaPlaces {
    const key = `${this.revision}:${this.groupKeys.keysRevision}`;
    if (part.places && part.placesKey === key) return part.places;
    part.places = placesOfPart(this, part);
    part.placesKey = key;
    return part.places;
  }

  /**
   * The items of the table in the order of its rows (the order before for a group whose key waits,
   * which `listItems` reads at its new place): its rows outside a group and its groups (one item at
   * the place of their members, which follow each other), deleted rows left out; with the members
   * of each group in their order. Made of the sections of the order at each read (none is kept)
   */
  itemsOf(): TableItems {
    return this.sections.itemsOf();
  }

  // === Walking the order a row at a time ===
  //
  // The rows of the order (`rowOrder`) are the rows of the groups read there and the rows read
  // outside them (the delta, the new rows) at their places. A row is found from its place and
  // the rows next to it are read from the groups and the places of the rows outside them, so a
  // step costs the rows not read it passes, not the rows of the table.

  /** The first row of the order (null for a table without rows) */
  firstRow(): OrderRow | null {
    return this.earlier(this.mainFrom(0, 0), this.readExtras().rows.length > 0 ? 0 : -1);
  }

  /** The last row of the order (null for a table without rows) */
  lastRow(): OrderRow | null {
    const extras = this.readExtras();
    const last = this.order.length - 1;
    const main = last >= 0 ? this.mainBefore(last, this.groupAt(last).data.length) : null;
    return this.later(main, extras.rows.length - 1);
  }

  /**
   * The row just before a row of the order (null for the first one)
   *
   * @throws when the row is not read in the table
   */
  previousRow(at: OrderRow): OrderRow | null {
    const extras = this.readExtras();
    const k = this.extraOf(at);
    if (k >= 0) {
      const g = extras.places.groups[k];
      const main = g >= 0 ? this.mainBefore(g, extras.places.cuts[k]) : null;
      return this.later(main, k - 1);
    }
    const [g, r] = this.mainOf(at);
    return this.later(this.mainBefore(g, r), this.lastExtraBefore(g, r));
  }

  /**
   * The row just after a row of the order (null for the last one)
   *
   * @throws when the row is not read in the table
   */
  nextRow(at: OrderRow): OrderRow | null {
    const extras = this.readExtras();
    const k = this.extraOf(at);
    if (k >= 0) {
      const g = extras.places.groups[k];
      const main = g >= 0 ? this.mainFrom(g, extras.places.cuts[k]) : this.mainFrom(0, 0);
      return this.earlier(main, k + 1 < extras.rows.length ? k + 1 : -1);
    }
    const [g, r] = this.mainOf(at);
    const next = this.lastExtraBefore(g, r) + 1;
    return this.earlier(this.mainFrom(g, r + 1), next < extras.rows.length ? next : -1);
  }

  /**
   * The row at or before a row of the order that is not deleted (null when there is none): a run
   * of deleted rows of a group is passed in a few steps (`RowSkips`), so a walk costs the rows it
   * reads, not the rows deleted before them
   *
   * @throws when the row is not read in the table
   */
  liveRowAtOrBefore(at: OrderRow | null): OrderRow | null {
    if (!at || (at.group.data.flags[at.row] & ROW_FLAG_DELETED) === 0) return at;
    const extras = this.readExtras();
    const k = this.extraOf(at);
    if (k >= 0) {
      const g = extras.places.groups[k];
      const main = g >= 0 ? this.mainLiveBefore(g, extras.places.cuts[k]) : null;
      return this.later(main, this.extraLiveAtOrBefore(k - 1));
    }
    const [g, r] = this.mainOf(at);
    return this.later(
      this.mainLiveBefore(g, r),
      this.extraLiveAtOrBefore(this.lastExtraBefore(g, r)),
    );
  }

  /**
   * The row at or after a row of the order that is not deleted (null when there is none), as
   * `liveRowAtOrBefore` finds it up
   *
   * @throws when the row is not read in the table
   */
  liveRowAtOrAfter(at: OrderRow | null): OrderRow | null {
    if (!at || (at.group.data.flags[at.row] & ROW_FLAG_DELETED) === 0) return at;
    const extras = this.readExtras();
    const k = this.extraOf(at);
    if (k >= 0) {
      const g = extras.places.groups[k];
      const main = g >= 0 ? this.mainLiveFrom(g, extras.places.cuts[k]) : this.mainLiveFrom(0, 0);
      return this.earlier(main, this.extraLiveAtOrAfter(k + 1));
    }
    const [g, r] = this.mainOf(at);
    return this.earlier(
      this.mainLiveFrom(g, r + 1),
      this.extraLiveAtOrAfter(this.lastExtraBefore(g, r) + 1),
    );
  }

  /** The last row of the groups read there and not deleted before row `r` of the group at `g` */
  private mainLiveBefore(g: number, r: number): [number, number] | null {
    for (let i = g; i >= 0; i--) {
      const group = this.groupAt(i);
      const row = skipsOf(group).lastAtOrBefore((i === g ? r : group.data.length) - 1);
      if (row >= 0) return [i, row];
    }
    return null;
  }

  /** The first row of the groups read there and not deleted at or after row `r` of the group at `g` */
  private mainLiveFrom(g: number, r: number): [number, number] | null {
    for (let i = g; i < this.order.length; i++) {
      const group = this.groupAt(i);
      const row = skipsOf(group).firstAtOrAfter(i === g ? r : 0);
      if (row < group.data.length) return [i, row];
    }
    return null;
  }

  /**
   * The last row read outside the groups at or before entry `k` that is not deleted (-1 for
   * none): a run of deleted rows of the same group is passed in a few steps
   */
  private extraLiveAtOrBefore(k: number): number {
    const extras = this.readExtras();
    let j = k;
    while (j >= 0) {
      const group = extras.groups[j];
      const row = skipsOf(group).lastAtOrBefore(extras.rows[j]);
      const entry = row >= 0 ? (extras.entries.get(group)?.[row] ?? -1) : -1;
      if (entry === j) return j;
      if (row >= 0 && entry < 0) {
        // A row of the group read for this client only (not in the order): one step down
        j--;
        continue;
      }
      // The rows of the group in the run are passed: the one found, or the run before
      if (entry >= extras.runStarts[j]) return entry;
      j = extras.runStarts[j] - 1;
    }
    return -1;
  }

  /** As `extraLiveAtOrBefore`, up: the first at or after entry `k` (-1 for none) */
  private extraLiveAtOrAfter(k: number): number {
    const extras = this.readExtras();
    const n = extras.rows.length;
    let j = k;
    while (j < n) {
      const group = extras.groups[j];
      const row = skipsOf(group).firstAtOrAfter(extras.rows[j]);
      const entry = row < group.data.length ? (extras.entries.get(group)?.[row] ?? -1) : -1;
      if (entry === j) return j;
      if (row < group.data.length && entry < 0) {
        j++;
        continue;
      }
      if (entry >= 0 && entry <= extras.runEnds[j]) return entry;
      j = extras.runEnds[j] + 1;
    }
    return -1;
  }

  /**
   * The first row of the order that does not come before a key (null when every row does)
   *
   * @param keys The columns the key is read from
   * @param row The entry of the key in them
   */
  rowNotBefore(keys: RowKeySource, row: number): OrderRow | null {
    const extras = this.readExtras();
    let main: [number, number] | null = null;
    const place = this.positionOfKey(keys, row);
    if (place) {
      const g = this.orderOf(place.group);
      main = this.mainFrom(g, place.slot >> 1);
    }
    // The first row outside the groups that does not come before the key
    let lo = 0;
    let hi = extras.rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const group = extras.groups[mid];
      if (compareRowKeys(group.data, extras.rows[mid], keys, row, this.groupKeys) < 0) {
        lo = mid + 1;
      } else hi = mid;
    }
    return this.earlier(main, lo < extras.rows.length ? lo : -1);
  }

  /** The entry of a row among the rows read outside the groups (-1 for a row of a group) */
  private extraOf(at: OrderRow): number {
    if (!at.group.delta && !at.group.pending) return -1;
    const k = this.readExtras().entries.get(at.group)?.[at.row] ?? -1;
    if (k < 0) throw new KasaneError('invalidState', 'RowTable: the row is not read in the table');
    return k;
  }

  /** The place in the order of the groups of a row of a group */
  private mainOf(at: OrderRow): [number, number] {
    const g = this.orderOf(at.group.handle);
    if (g < 0 || this.groupAt(g) !== at.group || (at.group.state[at.row] & STATE_ELSEWHERE) !== 0) {
      throw new KasaneError('invalidState', 'RowTable: the row is not read in the table');
    }
    return [g, at.row];
  }

  /** The first row of the groups read there at or after row `r` of the group at `g` */
  private mainFrom(g: number, r: number): [number, number] | null {
    for (let i = g; i < this.order.length; i++) {
      const group = this.groupAt(i);
      // The rows read elsewhere are passed together (`RowSkips`)
      const row = elsewhereSkipsOf(group).firstAtOrAfter(i === g ? r : 0);
      if (row < group.data.length) return [i, row];
    }
    return null;
  }

  /** The last row of the groups read there before row `r` of the group at `g` */
  private mainBefore(g: number, r: number): [number, number] | null {
    for (let i = g; i >= 0; i--) {
      const group = this.groupAt(i);
      const row = elsewhereSkipsOf(group).lastAtOrBefore((i === g ? r : group.data.length) - 1);
      if (row >= 0) return [i, row];
    }
    return null;
  }

  /** Whether the row `k` read outside the groups comes before row `r` of the group at `g` */
  private extraBefore(k: number, g: number, r: number, places = this.readExtras().places): boolean {
    return places.groups[k] < g || (places.groups[k] === g && places.cuts[k] <= r);
  }

  /** The last row read outside the groups that comes before row `r` of the group at `g` (-1) */
  private lastExtraBefore(g: number, r: number): number {
    const extras = this.readExtras();
    let lo = 0;
    let hi = extras.rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.extraBefore(mid, g, r, extras.places)) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  /** The earlier of a row of the groups and a row read outside them (-1 for none) */
  private earlier(main: [number, number] | null, k: number): OrderRow | null {
    if (k >= 0 && (!main || this.extraBefore(k, main[0], main[1]))) return this.extraRow(k);
    return main ? { group: this.groupAt(main[0]), row: main[1] } : null;
  }

  /** The later of a row of the groups and a row read outside them (-1 for none) */
  private later(main: [number, number] | null, k: number): OrderRow | null {
    if (k >= 0 && (!main || !this.extraBefore(k, main[0], main[1]))) return this.extraRow(k);
    return main ? { group: this.groupAt(main[0]), row: main[1] } : null;
  }

  private extraRow(k: number): OrderRow {
    const extras = this.readExtras();
    return { group: extras.groups[k], row: extras.rows[k] };
  }

  /**
   * The place in the order of a key: the slot just before the first row that does not come
   * before it, or the row itself when a row has the same keys
   *
   * @param keys The columns the key is read from
   * @param row The entry of the key in them
   * @param k The order of the things at the same slot
   * @returns The place, or null when the table has no row
   */
  positionOfKey(keys: RowKeySource, row: number, k = 0): TablePosition | null {
    if (this.order.length === 0) return null;
    // The last group whose first row does not come after the key
    let lo = 0;
    let hi = this.order.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (compareRowKeys(this.groupAt(mid).data, 0, keys, row, this.groupKeys) <= 0) lo = mid;
      else hi = mid - 1;
    }
    const group = this.groupAt(lo);
    const data = group.data;
    // The first row of the group that does not come before the key
    let first = 0;
    let last = data.length;
    while (first < last) {
      const mid = (first + last) >> 1;
      if (compareRowKeys(data, mid, keys, row, this.groupKeys) < 0) first = mid + 1;
      else last = mid;
    }
    const same =
      first < data.length && compareRowKeys(data, first, keys, row, this.groupKeys) === 0;
    return { group: group.handle, slot: same ? 2 * first + 1 : 2 * first, k };
  }

  /**
   * The order of two places of this table
   *
   * @returns A negative number when `a` comes first
   * @throws when a place names a group that is not in the table
   */
  comparePositions(a: TablePosition, b: TablePosition): number {
    const ai = this.orderOf(a.group);
    const bi = this.orderOf(b.group);
    if (ai < 0 || bi < 0)
      throw new KasaneError('invalidState', 'RowTable: a place names a group not in the table');
    if (ai !== bi) return ai - bi;
    if (a.slot !== b.slot) return a.slot - b.slot;
    return a.k - b.k;
  }

  /** The number of rows moved since their groups were built */
  get movedRowCount(): number {
    return this.moved.size;
  }

  /**
   * Records that a row moved since its group was built, with its new bbox (the index of the boxes
   * of the rows reads it again from what the tables record of the write)
   */
  moveRow(group: RowGroup, row: number, hasBox: boolean): void {
    const handle = group.data.rows[row];
    group.unindexed ??= new Uint8Array(group.data.length);
    if (group.unindexed[row] === 0) group.unindexedCount++;
    group.unindexed[row] = 1;
    if (!hasBox) this.moved.delete(handle);
    else this.moved.set(handle, group);
  }

  /**
   * Calls `visit` with rows found in the table, in the order of the table: the rows of its groups
   * read there, and the rows of its delta and its new rows read before their groups are taken in at
   * their places. A row not read in the table (a row of a group of the order read elsewhere, a
   * group the table does not read) is left out
   *
   * @param found The rows found, by the group they are read from (in no particular order; the
   *   arrays are sorted in place)
   * @param visit Receives each row, in order, with the group it is read from
   */
  visitInOrder(
    found: ReadonlyMap<RowGroup, number[]>,
    visit: (group: RowGroup, row: number) => void,
  ): void {
    if (found.size === 0) return;
    const extras = this.readExtras();
    const hits: number[] = [];
    if (extras.rows.length > 0) {
      for (const [group, entries] of extras.entries) {
        const rows = found.get(group);
        if (!rows) continue;
        for (const row of rows) {
          if (entries[row] >= 0) hits.push(entries[row]);
        }
      }
      hits.sort((a, b) => a - b);
    }
    const places = extras.places;
    let next = 0;
    const flush = (g: number, before: number): void => {
      while (
        next < hits.length &&
        (places.groups[hits[next]] < g ||
          (places.groups[hits[next]] === g && places.cuts[hits[next]] <= before))
      ) {
        visit(extras.groups[hits[next]], extras.rows[hits[next]]);
        next++;
      }
    };
    for (let g = 0; g < this.order.length; g++) {
      const group = this.groupAt(g);
      const rows = found.get(group);
      if (rows) {
        for (const row of inOrder(rows, group.data.length)) {
          flush(g, row);
          if ((group.state[row] & STATE_ELSEWHERE) === 0) visit(group, row);
        }
      }
      if (next < hits.length) flush(g, group.data.length);
    }
    flush(Number.MAX_SAFE_INTEGER, 0);
  }

  /**
   * Whether a row is read in the table from a group: a row of a group of the order not read
   * elsewhere, or a row of its delta or its new rows
   */
  readsRow(group: RowGroup, row: number): boolean {
    if (this.indexOf.has(group.handle) && this.groups.get(group.handle) === group) {
      return (group.state[row] & STATE_ELSEWHERE) === 0;
    }
    return (this.readExtras().entries.get(group)?.[row] ?? -1) >= 0;
  }

  /**
   * The box of the positions of a row as it is now (its bbox is written again with every write
   * of its geometry in place): written into `out` as minX, minY, maxX, maxY
   *
   * @returns false for a row without positions
   */
  rowBox(group: RowGroup, row: number, out: Float64Array): boolean {
    return pageRowBox(group.data, row, out);
  }

  /** Forgets the rows of a group moved since it was built (the group left the table) */
  dropMoved(group: RowGroup): void {
    if (group.unindexedCount === 0) return;
    for (const [handle, of] of this.moved) {
      if (of === group) this.moved.delete(handle);
    }
  }

  private reindex(): void {
    this.indexOf.clear();
    this.order.forEach((handle, i) => {
      this.indexOf.set(handle, i);
    });
  }
}

/**
 * The versions of the order of row groups added (`RowGroup.orderVersion`: each only grows, so
 * their sum changes once one changed, the groups the same)
 */
function orderVersionsOf(groups: readonly RowGroup[]): number {
  let sum = 0;
  for (let i = 0; i < groups.length; i++) sum += groups[i].orderVersion;
  return sum;
}

/**
 * Rows of a group in their order: marked and read off in order when they are many of the group,
 * else sorted
 *
 * @param length The number of rows of the group
 */
function inOrder(rows: readonly number[], length: number): Int32Array {
  if (rows.length * 8 < length) return Int32Array.from(rows).sort();
  const marked = new Uint8Array(length);
  for (const row of rows) marked[row] = 1;
  const out = new Int32Array(rows.length);
  let n = 0;
  for (let row = 0; row < length; row++) if (marked[row] === 1) out[n++] = row;
  return n === out.length ? out : out.subarray(0, n);
}
