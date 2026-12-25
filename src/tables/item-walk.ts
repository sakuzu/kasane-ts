// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The items of a table held as rows read a few at a time (`ItemWalk`): where an item stands, the
 * items just below and above it, the first and the last item of a table or of the members of a
 * group
 *
 * The order of the rows of a table and its items are held by the sections of its row groups
 * (`OrderSections`), made again when read, after a write, where what they are made of changed.
 * What a write of a few items reads of the order (where to put them, the items around them, the
 * changes of the order it made) is read here instead, from the rows next to the items, so it
 * costs the items it reads and not the rows of the table.
 *
 * The items are numbered as the changes of the order number them: a row by twice its handle, a
 * group by twice its handle plus one. A container is the table (-1), or a group whose members
 * are its items.
 *
 * The order walked is the order written, which the writes read: a group given a new
 * key stands at the place of that key at once, though its members are read and drawn in the order
 * before until their reorder goes in (`ItemWalkSource.writtenOrders`). Its rows are passed where
 * they stand, and the group is put among the other items by its new key.
 */

import { byteColumnFromStrings, utf8String } from '@sakuzu/tabane/columns';
import { ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import { compareRowKeys, type GroupKeySource, type RowKeySource } from '../row-blocks/row-keys.js';
import type { GroupTable } from './group-table.js';
import type { RowGroup } from './row-group.js';
import type { OrderRow, RowTable } from './row-table.js';
import type { GroupRef, RowRef } from './types.js';

/**
 * The number of a row as an item
 *
 * @internal
 */
export function rowCode(handle: RowRef): number {
  return handle * 2;
}

/**
 * The number of a group as an item
 *
 * @internal
 */
export function groupCode(group: GroupRef): number {
  return group * 2 + 1;
}

/**
 * What the items are read from
 */
export interface ItemWalkSource {
  /** The groups of the tables */
  readonly groups: GroupTable;
  /** Where a row is read (undefined for no row) */
  placeOf(handle: RowRef):
    | {
        /** The table of the row */
        readonly table: RowTable;
        /** The page it is read from */
        readonly group: RowGroup;
        /** The row there */
        readonly row: number;
      }
    | undefined;
  /**
   * The keys of the order of groups written and not in the order read yet: their
   * members are read where the keys before put them until their reorder goes in (none when
   * omitted)
   */
  readonly writtenOrders?: ReadonlyMap<GroupRef, string>;
  /**
   * The table a group is in as the walk reads it (the one of the table of the groups when
   * omitted): what reads the order before a write of groups that gives some another table reads
   * them in the tables the write leaves them in
   */
  groupTableOf?(group: GroupRef): string | undefined;
}

/**
 * The key an item is ordered by in its container: the key of its order and its id (a row or a
 * group in a table), or the key of its order in its group and its id (a member)
 */
export type ItemKey = readonly [string, string];

/**
 * The order of two items by their keys, then their ids (the order of their UTF-8 bytes)
 *
 * @internal
 */
export function compareItemKeys(a: ItemKey, b: ItemKey): number {
  return compareCodePoints(a[0], b[0]) || compareCodePoints(a[1], b[1]);
}

/** What `down` and `up` pass */
interface Skip {
  has(code: number): boolean;
}

/** The rows an item spans in the order of its table, deleted rows at its ends left out */
interface ItemSpan {
  readonly first: OrderRow;
  readonly last: OrderRow;
}

/**
 * The items of one table, read from the rows next to them
 */
export class ItemWalk {
  /** The groups of the table whose keys written are not in the order read yet, with those keys */
  private readonly written = new Map<GroupRef, string>();
  /** The keys of the groups the rows are ordered by, the keys written among them (made once) */
  private rowGroupKeys: GroupKeySource | null = null;

  constructor(
    private readonly table: RowTable,
    private readonly source: ItemWalkSource,
  ) {
    const written = source.writtenOrders;
    if (written && written.size > 0) {
      const tableOf = source.groupTableOf
        ? (group: GroupRef) => source.groupTableOf?.(group)
        : (group: GroupRef) => source.groups.tableOf(group);
      for (const [group, order] of written) {
        if (tableOf(group) === table.tableId) this.written.set(group, order);
      }
    }
  }

  /**
   * The rows an item spans (null when it is not an item of the container: a row of another
   * table or group, a deleted row, a group without a member that is not deleted)
   *
   * @param container -1 for the table, or the group whose members are the items
   *
   * @internal
   */
  span(code: number, container: GroupRef): ItemSpan | null {
    if ((code & 1) === 0) {
      const place = this.source.placeOf(code >> 1);
      if (!place || place.table !== this.table || isDeleted(place)) return null;
      if (place.group.data.groups[place.row] !== Math.max(-1, container)) return null;
      const at: OrderRow = { group: place.group, row: place.row };
      return { first: at, last: at };
    }
    const group = code >> 1;
    if (container >= 0 || !this.source.groups.has(group)) return null;
    // The members are next to each other: the rows deleted among them are passed together
    const first = this.table.liveRowAtOrAfter(this.table.rowNotBefore(this.groupStart(group), 0));
    if (!first || !inGroup(first, group)) return null;
    const after = this.rowAfterGroup(group);
    const last = this.table.liveRowAtOrBefore(
      after ? this.table.previousRow(after) : this.table.lastRow(),
    );
    return last ? { first, last } : null;
  }

  /**
   * The item just below an item in its container (null when it is the first, or not an item of
   * the container), the items `skip` holds passed
   */
  below(code: number, container: GroupRef, skip?: ReadonlySet<number>): number | null {
    const span = this.span(code, container);
    if (!span) return null;
    if (container >= 0 || this.written.size === 0) {
      return this.down(this.table.previousRow(span.first), container, skip);
    }
    const key = this.keyOf(code);
    const from = this.isWritten(code) ? this.rowBefore(key) : this.table.previousRow(span.first);
    return this.later(this.down(from, -1, this.passing(skip)), this.writtenBefore(key, skip), -1);
  }

  /**
   * The item just above an item in its container (null when it is the last, or not an item of
   * the container), the items `skip` holds passed
   */
  above(code: number, container: GroupRef, skip?: ReadonlySet<number>): number | null {
    const span = this.span(code, container);
    if (!span) return null;
    if (container >= 0 || this.written.size === 0) {
      return this.up(this.table.nextRow(span.last), container, skip);
    }
    const key = this.keyOf(code);
    const from = this.isWritten(code)
      ? this.table.rowNotBefore(probe(key, true), 0)
      : this.table.nextRow(span.last);
    return this.later(this.up(from, -1, this.passing(skip)), this.writtenAfter(key, skip), 1);
  }

  /** The first item of a container from the back (null for none), the items `skip` holds passed */
  bottom(container: GroupRef, skip?: ReadonlySet<number>): number | null {
    if (container < 0) {
      const first = this.up(this.table.firstRow(), container, this.passing(skip));
      return this.later(first, this.writtenAfter(null, skip), 1);
    }
    if (!this.source.groups.has(container)) return null;
    return this.up(this.table.rowNotBefore(this.groupStart(container), 0), container, skip);
  }

  /** The last item of a container (null for none), the items `skip` holds passed */
  top(container: GroupRef, skip?: ReadonlySet<number>): number | null {
    if (container < 0) {
      const last = this.down(this.table.lastRow(), container, this.passing(skip));
      return this.later(last, this.writtenBefore(null, skip), -1);
    }
    if (!this.source.groups.has(container)) return null;
    const after = this.rowAfterGroup(container);
    return this.down(after ? this.table.previousRow(after) : this.table.lastRow(), container, skip);
  }

  /**
   * The first item of the table whose key does not come before a key (null for none), the items
   * `skip` holds passed
   */
  itemNotBefore(key: ItemKey, skip?: ReadonlySet<number>): number | null {
    const at = this.table.rowNotBefore(probe(key, false), 0);
    return this.later(this.up(at, -1, this.passing(skip)), this.writtenFrom(key, skip), 1);
  }

  /**
   * The last item of the table whose key comes before a key (null for none), the items `skip`
   * holds passed
   */
  itemBefore(key: ItemKey, skip?: ReadonlySet<number>): number | null {
    const last = this.down(this.rowBefore(key), -1, this.passing(skip));
    return this.later(last, this.writtenBefore(key, skip), -1);
  }

  /** The handles of the members of a group, in their order, from `start` on */
  members(group: GroupRef, start = 0, count = Number.POSITIVE_INFINITY): RowRef[] {
    const out: RowRef[] = [];
    if (!this.source.groups.has(group)) return out;
    let index = 0;
    for (
      let at = this.table.liveRowAtOrAfter(this.table.rowNotBefore(this.groupStart(group), 0));
      at && inGroup(at, group) && out.length < count;
      at = this.table.liveRowAtOrAfter(this.table.nextRow(at))
    ) {
      if (index++ >= start) out.push(at.group.data.rows[at.row]);
    }
    return out;
  }

  /** The number of the members of a group (deleted rows left out) */
  memberCount(group: GroupRef): number {
    return this.members(group).length;
  }

  /**
   * The order of two items of the table, by their keys written (an item it is not gives 0
   * against anything)
   *
   * @returns A negative number when `a` comes first
   */
  compare(a: number, b: number): number {
    if (!this.span(a, -1) || !this.span(b, -1)) return 0;
    return compareItemKeys(this.keyOf(a), this.keyOf(b));
  }

  /**
   * The order of two rows, by their keys written: the members of a group at the key written of
   * the group (the order the rows will have once the keys written are in)
   *
   * @returns A negative number when `a` comes first, 0 for the same row
   */
  compareRows(a: OrderRow, b: OrderRow): number {
    if (!this.rowGroupKeys) {
      const written = this.source.writtenOrders;
      const groups = this.table.groupKeys;
      this.rowGroupKeys = written && written.size > 0 ? groups.withOrders(written) : groups;
    }
    return compareRowKeys(a.group.data, a.row, b.group.data, b.row, this.rowGroupKeys);
  }

  /**
   * The key an item of the table is ordered by: the key written of a group, the key
   * of the order of a row
   */
  keyOf(code: number): ItemKey {
    const groups = this.source.groups;
    if ((code & 1) === 1) {
      const group = code >> 1;
      return [this.written.get(group) ?? groups.orderOf(group) ?? '', groups.idOf(group) ?? ''];
    }
    const place = this.source.placeOf(code >> 1);
    if (!place) return ['', ''];
    return [
      utf8String(place.group.data.keys, place.row),
      utf8String(place.group.data.ids, place.row),
    ];
  }

  /** Whether an item is a group whose key written is not in the order read yet */
  private isWritten(code: number): boolean {
    return (code & 1) === 1 && this.written.has(code >> 1);
  }

  /** The items `skip` holds and the groups whose keys written are not read yet, passed */
  private passing(skip: ReadonlySet<number> | undefined): Skip | undefined {
    if (this.written.size === 0) return skip;
    return { has: (code) => this.isWritten(code) || (skip?.has(code) ?? false) };
  }

  /** The last row of the order whose key comes before a key (null for none) */
  private rowBefore(key: ItemKey): OrderRow | null {
    const at = this.table.rowNotBefore(probe(key, false), 0);
    return at ? this.table.previousRow(at) : this.table.lastRow();
  }

  /**
   * Of the groups whose keys written are not read yet and that are items of the table, the one
   * of the largest key before a key (null for none; the largest of all for no key)
   */
  private writtenBefore(key: ItemKey | null, skip: ReadonlySet<number> | undefined): number | null {
    let best: number | null = null;
    for (const code of this.writtenItems(skip)) {
      const own = this.keyOf(code);
      if (key && compareItemKeys(own, key) >= 0) continue;
      if (best === null || compareItemKeys(own, this.keyOf(best)) > 0) best = code;
    }
    return best;
  }

  /**
   * Of the groups whose keys written are not read yet and that are items of the table, the one
   * of the smallest key after a key (null for none; the smallest of all for no key)
   */
  private writtenAfter(key: ItemKey | null, skip: ReadonlySet<number> | undefined): number | null {
    let best: number | null = null;
    for (const code of this.writtenItems(skip)) {
      const own = this.keyOf(code);
      if (key && compareItemKeys(own, key) <= 0) continue;
      if (best === null || compareItemKeys(own, this.keyOf(best)) < 0) best = code;
    }
    return best;
  }

  /** As `writtenAfter`, the key itself counted */
  private writtenFrom(key: ItemKey, skip: ReadonlySet<number> | undefined): number | null {
    let best: number | null = null;
    for (const code of this.writtenItems(skip)) {
      const own = this.keyOf(code);
      if (compareItemKeys(own, key) < 0) continue;
      if (best === null || compareItemKeys(own, this.keyOf(best)) < 0) best = code;
    }
    return best;
  }

  /** The groups whose keys written are not read yet that are items of the table, not skipped */
  private *writtenItems(skip: ReadonlySet<number> | undefined): Iterable<number> {
    for (const group of this.written.keys()) {
      const code = groupCode(group);
      if (!skip?.has(code) && this.span(code, -1)) yield code;
    }
  }

  /**
   * Of two items of the table, the one that comes later in a direction (1: the smaller key, the
   * one met first going up; -1: the larger, the one met first going down), or the one there is
   */
  private later(a: number | null, b: number | null, direction: 1 | -1): number | null {
    if (a === null) return b;
    if (b === null) return a;
    const order = compareItemKeys(this.keyOf(a), this.keyOf(b));
    return direction === 1 ? (order <= 0 ? a : b) : order >= 0 ? a : b;
  }

  /**
   * The first item at or below a row, read down (null when there is none in the container)
   */
  private down(from: OrderRow | null, container: GroupRef, skip: Skip | undefined): number | null {
    // The rows deleted are passed together (`RowTable.liveRowAtOrBefore`)
    let at = this.table.liveRowAtOrBefore(from);
    while (at) {
      const data = at.group.data;
      const group = data.groups[at.row];
      if (container >= 0 && group !== container) return null;
      const code = container < 0 && group >= 0 ? groupCode(group) : rowCode(data.rows[at.row]);
      if (!skip?.has(code)) return code;
      if ((code & 1) === 1) {
        // Past the group: the row before its first one
        const first = this.table.rowNotBefore(this.groupStart(group), 0);
        at = this.table.liveRowAtOrBefore(first ? this.table.previousRow(first) : null);
      } else {
        at = this.table.liveRowAtOrBefore(this.table.previousRow(at));
      }
    }
    return null;
  }

  /** The first item at or above a row, read up (null when there is none in the container) */
  private up(from: OrderRow | null, container: GroupRef, skip: Skip | undefined): number | null {
    let at = this.table.liveRowAtOrAfter(from);
    while (at) {
      const data = at.group.data;
      const group = data.groups[at.row];
      if (container >= 0 && group !== container) return null;
      const code = container < 0 && group >= 0 ? groupCode(group) : rowCode(data.rows[at.row]);
      if (!skip?.has(code)) return code;
      // Past the group: the row after its last one
      at = this.table.liveRowAtOrAfter(
        (code & 1) === 1 ? this.rowAfterGroup(group) : this.table.nextRow(at),
      );
    }
    return null;
  }

  /** The first row of the order after the members of a group (null when they are the last) */
  private rowAfterGroup(group: GroupRef): OrderRow | null {
    return this.table.rowNotBefore(this.groupEnd(group), 0);
  }

  /** A key before every member of a group and after every item before the group */
  private groupStart(group: GroupRef): RowKeySource {
    return {
      ids: EMPTY,
      keys: EMPTY,
      groups: Int32Array.of(group),
    };
  }

  /** A key after every member of a group and before every item after the group */
  private groupEnd(group: GroupRef): RowKeySource {
    const groups = this.source.groups;
    // The id of the group followed by the smallest character: no item id comes between them
    return {
      ids: byteColumnFromStrings([`${groups.idOf(group) ?? ''}\u0000`]),
      keys: byteColumnFromStrings([groups.orderOf(group) ?? '']),
      groups: NO_GROUP,
    };
  }
}

/** A column of one empty entry */
const EMPTY = byteColumnFromStrings(['']);

/** The group of a row outside a group */
const NO_GROUP = Int32Array.of(-1);

/**
 * A key of the order of no row: the place just before the rows of an item of a key (or just
 * after them)
 *
 * @internal
 */
export function probe(key: ItemKey, after: boolean): RowKeySource {
  // The id followed by the smallest character: no item id comes between them
  return {
    ids: byteColumnFromStrings([after ? `${key[1]}\u0000` : key[1]]),
    keys: byteColumnFromStrings([key[0]]),
    groups: NO_GROUP,
  };
}

/** The order of two strings by their code points (the order of their UTF-8 bytes) */
function compareCodePoints(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.codePointAt(i) as number;
    const y = b.codePointAt(i) as number;
    if (x !== y) return x - y;
    if (x > 0xffff) i++;
  }
  return a.length - b.length;
}

/** Whether a row is deleted */
function isDeleted(at: { readonly group: RowGroup; readonly row: number }): boolean {
  return (at.group.data.flags[at.row] & ROW_FLAG_DELETED) !== 0;
}

/** Whether a row is a member of a group */
function inGroup(at: OrderRow, group: GroupRef): boolean {
  return at.group.data.groups[at.row] === group;
}
