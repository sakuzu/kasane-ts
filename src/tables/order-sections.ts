// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The order of the rows of a table and its items, held by sections (`OrderSections`)
 *
 * The order of a table is the rows of its row groups read there, with the rows read outside them
 * (its delta, its new rows read before their groups are taken in: the extras, `ReadExtras`) at
 * their places. It is held by sections, one of each row group: the rows of the row group read
 * there and the extras placed among them, in their order (a table without row groups holds one
 * section, of the extras only). The order of the table is the sections one after the other, and
 * every read of it is read from them.
 *
 * A section is made of three things, each written in one place by its owner, which changes a
 * version as it writes it: the row groups of the table (`RowTable.structureRevision`), whether a
 * row of its row group is read there, deleted or listed (the copies of the state,
 * `RowGroup.orderVersion`), and the extras (made again by the table when their versions changed:
 * see `RowTable`). What a section was made of is compared with what it is made of when it is read,
 * and a section is made again then, only where it changed: once the extras are made again, the
 * extras placed in each section are compared with the ones it was made with (the handle of each
 * row, its place, the group it names, whether it is deleted and whether it is listed), and only
 * the sections whose extras changed are made again. Nothing is made but when the order is read.
 *
 * The rows of a group follow each other among the rows not deleted: a group stands at one place
 * among the items, and its members are read from the place of the first of them.
 *
 * The order listed (`TableView.listed`) leaves out what holds a bit of the mask the user declares
 * (`unlistedMask`), as the order leaves out the deleted rows, by two rules: an item outside a group
 * by the state of its row, an item that is a group by the bits the group gives its members
 * (`GroupTable.memberStatesOf`), whatever the states of its members; a member of a group by the
 * state of its row (the bits of its group included). Each section keeps the items and the rows of
 * the order listed when it is first read, as places among its items and its rows not deleted, and
 * they are made again with the section. A change of a bit of the mask changes the version of the
 * order of the row group (`RowGroup.orderVersion`), as a row deleted does; so does a change of the
 * bits a group gives its members under the mask, the states of its members changed or not.
 *
 * While a reorder of groups waits, the sections hold the rows in the order before (the one they are
 * drawn in), and the items are read in the order written, listed or not: the groups whose keys wait
 * are put at the places of their keys written over the sections (`ItemMoves`), found again when a
 * section or a key that waits changed. The rows (`listRowRefs`, `rowOrder`) are read in the order
 * before, and the members of a group in their own order, which a reorder of groups does not change.
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import type { RowKeySource } from '../row-blocks/row-keys.js';
import { type ItemMoves, type MovedItem, movesOf } from './item-moves.js';
import { type ItemKey, probe } from './item-walk.js';
import type { RowGroup } from './row-group.js';
import { STATE_DELETED, STATE_ELSEWHERE } from './row-state.js';
import type { OrderRow, RowTable, TableItems, TableOrder } from './row-table.js';
import type { ReadExtras } from './table-order.js';
import { type GroupRef, ITEM_GROUP, ITEM_ROW, type ItemRefs, type RowRef } from './types.js';
import { orderWork } from './work-counts.js';

/** What the sections read of their table */
export type SectionsTable = Pick<
  RowTable,
  | 'structureRevision'
  | 'groupCount'
  | 'groupAt'
  | 'groupKeys'
  | 'rowNotBefore'
  | 'orderOf'
  | 'unlistedMask'
  | 'memberStatesOf'
  | 'writtenKeys'
>;

/** The keys of the order of groups written and not in the order the rows are read in yet */
export interface WrittenKeys {
  /** Changes with every key that starts or stops waiting */
  readonly revision: number;
  /** The groups of the table whose keys wait, with the key written of each and its id */
  waiting(): Iterable<readonly [GroupRef, ItemKey]>;
}

/** The order listed of a section: what of it the mask of the user leaves in */
interface ListedSection {
  /** The items left in, as places among the items of the section (null: every one) */
  readonly items: Int32Array | null;
  /** The number of the items left in */
  readonly itemCount: number;
  /** The rows not deleted left in, as places among them (null: every one) */
  readonly rows: Int32Array | null;
  /** The number of the rows left in */
  readonly rowCount: number;
}

/** The section of the order of one row group */
interface Section {
  /** The row group (null: the section of a table without row groups, of the extras only) */
  readonly group: RowGroup | null;
  /** The version of the order of the row group the section was made at */
  version: number;
  /** The first of the extras placed in the section, among the extras it was last compared with */
  extrasFrom: number;
  /** The end of the extras placed in the section */
  extrasTo: number;
  /**
   * The rows of the section in their order, deleted rows included (null: to be made): `r` for row
   * `r` of the row group, `~j` for the extra `extrasFrom + j`
   */
  entries: Int32Array | null;
  /** The entries of the rows not deleted, in their order (null: every row is not deleted) */
  live: Int32Array | null;
  /**
   * The first row not deleted of each item of the section, as a place in `live` (null: each
   * row not deleted is an item)
   */
  starts: Int32Array | null;
  /** The number of rows not deleted */
  liveCount: number;
  /** The number of items, the one a group of the section before goes on into included */
  itemCount: number;
  /** The group of the first row not deleted (-1: outside a group, or no row) */
  firstGroup: number;
  /** The group of the last row not deleted (-1: outside a group, or no row) */
  lastGroup: number;
  /** The order listed of the section (null: to be made, when first read) */
  listed: ListedSection | null;
}

/** No row */
const NONE = new Int32Array(0);

/** A column of one empty entry */
const EMPTY = byteColumnFromStrings(['']);

/**
 * The order of the rows of one table and its items, held by sections of its row groups
 *
 * @internal
 */
export class OrderSections {
  /** The sections, in the order of the row groups */
  private sections: Section[] = [];
  /** The row groups of the table the sections are of (`RowTable.structureRevision`) */
  private structure = -1;
  /** The extras the sections were placed with */
  private extras: ReadExtras | null = null;
  /** The rows before each section, deleted rows included (one more: every row) */
  private rowsBefore: Int32Array = NONE;
  /** The rows not deleted before each section (one more: every one) */
  private liveBefore: Int32Array = NONE;
  /** The items of the table before each section (one more: every item) */
  private itemsBefore: Int32Array = NONE;
  /** 1 for a section whose first item is a group the items before go on into */
  private goesOn: Uint8Array = new Uint8Array(0);
  /** Whether the numbers of the order listed before each section are the ones of the sections */
  private listedCounted = false;
  /** The rows of the order listed before each section (one more: every one) */
  private listedRowsBefore: Int32Array = NONE;
  /** The items of the order listed before each section (one more: every one) */
  private listedItemsBefore: Int32Array = NONE;
  /** 1 for a section whose first item is a group left in the items before go on into */
  private listedGoesOn: Uint8Array = new Uint8Array(0);
  /**
   * The items whose keys wait, as they were found among the sections (null: not an item), by
   * group: emptied when a section changed
   */
  private readonly found = new Map<GroupRef, { key: ItemKey; item: MovedItem | null }>();
  /** The items whose keys wait, at a revision of the keys written (null: to be found) */
  private moved: { readonly at: number; readonly items: readonly MovedItem[] } | null = null;
  /** The items in the order written (null: the order of the sections; undefined: to be made) */
  private moves: ItemMoves | null | undefined;
  /** As `moves`, of the order listed */
  private listedMoves: ItemMoves | null | undefined;

  /**
   * @param table The table
   * @param readExtras The rows read outside its groups, as the table keeps them
   */
  constructor(
    private readonly table: SectionsTable,
    private readonly readExtras: () => ReadExtras,
  ) {}

  /** The number of rows read, deleted rows included */
  get rowCount(): number {
    this.sync();
    return this.rowsBefore[this.sections.length];
  }

  /** The number of rows read and not deleted */
  get liveRowCount(): number {
    this.sync();
    return this.liveBefore[this.sections.length];
  }

  /** The number of items */
  get itemCount(): number {
    this.sync();
    return this.itemsBefore[this.sections.length];
  }

  /** `count` rows from the `start`-th one, deleted rows included */
  listRowRefs(start: number, count: number): Int32Array {
    const extras = this.sync();
    const [from, to] = windowOf(start, count, this.rowsBefore[this.sections.length]);
    const out = new Int32Array(to - from);
    if (out.length === 0) return out;
    let s = sectionAt(this.rowsBefore, from);
    let at = from - this.rowsBefore[s];
    for (let i = 0; i < out.length; i++) {
      let entries = this.sections[s].entries as Int32Array;
      while (at >= entries.length) {
        s++;
        at = 0;
        entries = this.sections[s].entries as Int32Array;
      }
      out[i] = this.handleOf(this.sections[s], entries[at], extras);
      at++;
    }
    return out;
  }

  /** `count` items from the `start`-th one, in the order written */
  listItems(start: number, count: number): ItemRefs {
    const extras = this.sync();
    const [from, to] = windowOf(start, count, this.itemsBefore[this.sections.length]);
    const out = { types: new Uint8Array(to - from), refs: new Int32Array(to - from) };
    const moves = this.movesNow(extras);
    if (!moves) this.readItems(out, 0, from, to - from, extras);
    else {
      readMoved(moves, out, from, (i, at, n) => this.readItems(out, i, at, n, extras));
    }
    return out;
  }

  /**
   * Reads `count` items of the sections from the `from`-th one into `out`, from its `first`-th
   * place on
   */
  private readItems(
    { types, refs }: ItemRefs,
    first: number,
    from: number,
    count: number,
    extras: ReadExtras,
  ): void {
    if (count === 0) return;
    let s = sectionAt(this.itemsBefore, from);
    let at = from - this.itemsBefore[s] + this.goesOn[s];
    for (let i = first; i < first + count; i++) {
      while (at >= this.sections[s].itemCount) {
        s++;
        at = this.goesOn[s];
      }
      const [data, row] = this.rowAt(
        this.sections[s],
        this.itemStart(this.sections[s], at),
        extras,
      );
      const group = data.groups[row];
      types[i] = group >= 0 ? ITEM_GROUP : ITEM_ROW;
      refs[i] = group >= 0 ? group : data.rows[row];
      at++;
    }
  }

  /** The number of the members of a group (deleted rows left out) */
  countGroupMembers(group: GroupRef): number {
    const extras = this.sync();
    const head = this.headOf(group, extras);
    return head < 0 ? 0 : this.membersFrom(head, group);
  }

  /** `count` members of a group from the `start`-th one, in their order */
  listGroupMembers(group: GroupRef, start: number, count: number): Int32Array {
    const extras = this.sync();
    const head = this.headOf(group, extras);
    if (head < 0) return NONE.slice();
    const [from, to] = windowOf(start, count, this.membersFrom(head, group));
    const out = new Int32Array(to - from);
    if (out.length === 0) return out;
    const at = head + from;
    let s = sectionAt(this.liveBefore, at);
    let a = at - this.liveBefore[s];
    for (let i = 0; i < out.length; i++) {
      while (a >= this.sections[s].liveCount) {
        s++;
        a = 0;
      }
      orderWork.rowsWalked++;
      const [data, row] = this.rowAt(this.sections[s], a, extras);
      out[i] = data.rows[row];
      a++;
    }
    return out;
  }

  // === The order listed ===

  /** The number of the items of the order listed */
  get listedItemCount(): number {
    if (this.table.unlistedMask === 0) return this.itemCount;
    this.syncListed();
    return this.listedItemsBefore[this.sections.length];
  }

  /** `count` items of the order listed from the `start`-th one, in the order written */
  listListedItems(start: number, count: number): ItemRefs {
    if (this.table.unlistedMask === 0) return this.listItems(start, count);
    const extras = this.syncListed();
    const [from, to] = windowOf(start, count, this.listedItemsBefore[this.sections.length]);
    const out = { types: new Uint8Array(to - from), refs: new Int32Array(to - from) };
    const moves = this.listedMovesNow(extras);
    if (!moves) this.readListedItems(out, 0, from, to - from, extras);
    else {
      readMoved(moves, out, from, (i, at, n) => this.readListedItems(out, i, at, n, extras));
    }
    return out;
  }

  /** As `readItems`, of the order listed of the sections */
  private readListedItems(
    { types, refs }: ItemRefs,
    first: number,
    from: number,
    count: number,
    extras: ReadExtras,
  ): void {
    if (count === 0) return;
    let s = sectionAt(this.listedItemsBefore, from);
    let at = from - this.listedItemsBefore[s] + this.listedGoesOn[s];
    for (let i = first; i < first + count; i++) {
      let listed = this.sections[s].listed as ListedSection;
      while (at >= listed.itemCount) {
        s++;
        at = this.listedGoesOn[s];
        listed = this.sections[s].listed as ListedSection;
        orderWork.rowsWalked++;
      }
      orderWork.rowsWalked++;
      const section = this.sections[s];
      const item = listed.items ? listed.items[at] : at;
      const [data, row] = this.rowAt(section, this.itemStart(section, item), extras);
      const group = data.groups[row];
      types[i] = group >= 0 ? ITEM_GROUP : ITEM_ROW;
      refs[i] = group >= 0 ? group : data.rows[row];
      at++;
    }
  }

  /** The number of the members of a group in the order listed */
  countListedMembers(group: GroupRef): number {
    if (this.table.unlistedMask === 0) return this.countGroupMembers(group);
    const extras = this.syncListed();
    const head = this.headOf(group, extras);
    if (head < 0) return 0;
    return this.listedPlaceOf(head + this.membersFrom(head, group)) - this.listedPlaceOf(head);
  }

  /** `count` members of a group in the order listed from the `start`-th one, in their order */
  listListedMembers(group: GroupRef, start: number, count: number): Int32Array {
    if (this.table.unlistedMask === 0) return this.listGroupMembers(group, start, count);
    const extras = this.syncListed();
    const head = this.headOf(group, extras);
    if (head < 0) return NONE.slice();
    const first = this.listedPlaceOf(head);
    const total = this.listedPlaceOf(head + this.membersFrom(head, group)) - first;
    const [from, to] = windowOf(start, count, total);
    const out = new Int32Array(to - from);
    if (out.length === 0) return out;
    const at = first + from;
    let s = sectionAt(this.listedRowsBefore, at);
    let k = at - this.listedRowsBefore[s];
    for (let i = 0; i < out.length; i++) {
      let listed = this.sections[s].listed as ListedSection;
      while (k >= listed.rowCount) {
        s++;
        k = 0;
        listed = this.sections[s].listed as ListedSection;
      }
      orderWork.rowsWalked++;
      const [data, row] = this.rowAt(this.sections[s], listed.rows ? listed.rows[k] : k, extras);
      out[i] = data.rows[row];
      k++;
    }
    return out;
  }

  /** The rows of the table in their order, deleted rows included: the sections one after another */
  rowOrder(): TableOrder {
    const extras = this.sync();
    const total = this.rowsBefore[this.sections.length];
    const handles = new Int32Array(total);
    const groups = new Array<RowGroup>(total);
    const rows = new Int32Array(total);
    let at = 0;
    for (const section of this.sections) {
      const entries = section.entries as Int32Array;
      for (let i = 0; i < entries.length; i++) {
        const [group, row] = this.groupRowOf(section, entries[i], extras);
        handles[at] = group.data.rows[row];
        groups[at] = group;
        rows[at] = row;
        at++;
      }
    }
    return { handles, groups, rows };
  }

  /**
   * The items of the table with the members of each group, in the order of the sections: the order
   * before for a group whose key waits
   */
  itemsOf(): TableItems {
    const extras = this.sync();
    const total = this.itemsBefore[this.sections.length];
    const kinds = new Uint8Array(total);
    const handles = new Int32Array(total);
    const members = new Map<number, number[]>();
    let at = 0;
    for (let s = 0; s < this.sections.length; s++) {
      const section = this.sections[s];
      for (let i = this.goesOn[s]; i < section.itemCount; i++) {
        const [data, row] = this.rowAt(section, this.itemStart(section, i), extras);
        const group = data.groups[row];
        kinds[at] = group >= 0 ? ITEM_GROUP : ITEM_ROW;
        handles[at] = group >= 0 ? group : data.rows[row];
        at++;
      }
      for (let a = 0; a < section.liveCount; a++) {
        const [data, row] = this.rowAt(section, a, extras);
        const group = data.groups[row];
        if (group < 0) continue;
        let list = members.get(group);
        if (!list) {
          list = [];
          members.set(group, list);
        }
        list.push(data.rows[row]);
      }
    }
    const byGroup = new Map<number, Int32Array>();
    for (const [group, list] of members) byGroup.set(group, Int32Array.from(list));
    return { kinds, handles, members: byGroup, rowCount: this.liveBefore[this.sections.length] };
  }

  // === Keeping the sections ===

  /**
   * Makes the sections what the table is made of now: of its row groups, the sections whose row
   * group or extras changed made again, and the numbers before each section counted again when a
   * section changed
   *
   * @returns The extras the sections are placed with
   */
  private sync(): ReadExtras {
    const table = this.table;
    const extras = this.readExtras();
    let changed = false;
    if (this.structure !== table.structureRevision) {
      this.align();
      changed = true;
    }
    if (this.extras !== extras) this.place(extras);
    for (const section of this.sections) {
      if (section.entries && (!section.group || section.version === section.group.orderVersion)) {
        continue;
      }
      this.make(section, extras);
      changed = true;
    }
    if (changed) {
      this.count();
      this.listedCounted = false;
      this.found.clear();
      this.moved = null;
    }
    return extras;
  }

  /**
   * Makes the sections what the table is made of now (`sync`), and the order listed of each
   * section not made yet, with the numbers of the order listed before each section
   *
   * @returns The extras the sections are placed with
   */
  private syncListed(): ReadExtras {
    const extras = this.sync();
    if (this.listedCounted) return extras;
    for (const section of this.sections) {
      if (!section.listed) section.listed = this.makeListed(section, extras);
    }
    this.countListed();
    this.listedCounted = true;
    return extras;
  }

  /**
   * The order listed of a section: its items and its rows not deleted the mask of the user leaves
   * in (an item outside a group by the state of its row, a group by the bits it gives its members,
   * a row by its state)
   */
  private makeListed(section: Section, extras: ReadExtras): ListedSection {
    orderWork.listedMade++;
    const mask = this.table.unlistedMask;
    const entries = section.entries as Int32Array;
    const stateAt = (a: number): number => {
      const [group, row] = this.groupRowOf(
        section,
        entries[section.live ? section.live[a] : a],
        extras,
      );
      return group.state[row];
    };
    const keptItems: number[] = [];
    for (let i = 0; i < section.itemCount; i++) {
      const a = this.itemStart(section, i);
      const [data, row] = this.rowAt(section, a, extras);
      const group = data.groups[row];
      const states = group >= 0 ? this.table.memberStatesOf(group) : stateAt(a);
      if ((states & mask) === 0) keptItems.push(i);
    }
    const keptRows: number[] = [];
    for (let a = 0; a < section.liveCount; a++) {
      if ((stateAt(a) & mask) === 0) keptRows.push(a);
    }
    return {
      items: keptItems.length < section.itemCount ? Int32Array.from(keptItems) : null,
      itemCount: keptItems.length,
      rows: keptRows.length < section.liveCount ? Int32Array.from(keptRows) : null,
      rowCount: keptRows.length,
    };
  }

  /** Counts the rows and the items of the order listed before each section */
  private countListed(): void {
    const n = this.sections.length;
    if (this.listedRowsBefore.length !== n + 1) {
      this.listedRowsBefore = new Int32Array(n + 1);
      this.listedItemsBefore = new Int32Array(n + 1);
      this.listedGoesOn = new Uint8Array(n + 1);
    }
    let rows = 0;
    let items = 0;
    for (let s = 0; s < n; s++) {
      const listed = this.sections[s].listed as ListedSection;
      this.listedRowsBefore[s] = rows;
      this.listedItemsBefore[s] = items;
      // The first item is the group the items before go on into: left in, it is counted there
      const on =
        this.goesOn[s] === 1 && listed.itemCount > 0 && (listed.items ? listed.items[0] : 0) === 0;
      this.listedGoesOn[s] = on ? 1 : 0;
      rows += listed.rowCount;
      items += listed.itemCount - (on ? 1 : 0);
    }
    this.listedRowsBefore[n] = rows;
    this.listedItemsBefore[n] = items;
    this.listedGoesOn[n] = 0;
  }

  /**
   * The place in the order listed of a place among the rows not deleted of the table: the number of
   * the rows listed before it
   */
  private listedPlaceOf(place: number): number {
    const n = this.sections.length;
    if (place >= this.liveBefore[n]) return this.listedRowsBefore[n];
    const s = sectionAt(this.liveBefore, place);
    const rows = (this.sections[s].listed as ListedSection).rows;
    const a = place - this.liveBefore[s];
    return this.listedRowsBefore[s] + (rows ? this.firstAtOrAfter(rows, a) : a);
  }

  /** Makes a section of each row group of the table, the sections of the row groups kept kept */
  private align(): void {
    const table = this.table;
    const kept = new Map<RowGroup, Section>();
    for (const section of this.sections) if (section.group) kept.set(section.group, section);
    const sections: Section[] = [];
    if (table.groupCount === 0) {
      const only = this.sections.length === 1 && !this.sections[0].group ? this.sections[0] : null;
      sections.push(only ?? newSection(null));
    }
    for (let g = 0; g < table.groupCount; g++) {
      const group = table.groupAt(g);
      sections.push(kept.get(group) ?? newSection(group));
    }
    this.sections = sections;
    this.structure = table.structureRevision;
  }

  /**
   * Places the extras made again in the sections: each section gets the run of the extras placed
   * among the rows of its row group, and is made again when they are not the ones it was made
   * with (each row's handle, its place, the group it names, whether it is deleted or listed)
   */
  private place(extras: ReadExtras): void {
    const before = this.extras;
    const groups = extras.places.groups;
    const n = extras.rows.length;
    let k = 0;
    for (let s = 0; s < this.sections.length; s++) {
      const section = this.sections[s];
      const from = k;
      if (s === this.sections.length - 1) k = n;
      else while (k < n && groups[k] <= s) k++;
      if (section.entries && before) {
        if (!sameExtras(before, section.extrasFrom, section.extrasTo, extras, from, k)) {
          section.entries = null;
        }
      }
      section.extrasFrom = from;
      section.extrasTo = k;
    }
    this.extras = extras;
  }

  /** Makes a section again: its rows in their order, its rows not deleted and its items */
  private make(section: Section, extras: ReadExtras): void {
    orderWork.built++;
    const group = section.group;
    const from = section.extrasFrom;
    const to = section.extrasTo;
    const cuts = extras.places.cuts;
    // Counted first, so the arrays are made at their size
    let count = to - from;
    if (group) {
      const state = group.state;
      for (let r = 0; r < state.length; r++) if ((state[r] & STATE_ELSEWHERE) === 0) count++;
    }
    const entries = new Int32Array(count);
    let at = 0;
    let next = from;
    if (group) {
      const state = group.state;
      for (let r = 0; r < state.length; r++) {
        if ((state[r] & STATE_ELSEWHERE) !== 0) continue;
        // The extras that come before the row
        while (next < to && comesBefore(~(next - from), r, cuts, from)) {
          entries[at++] = ~(next++ - from);
        }
        entries[at++] = r;
      }
    }
    while (next < to) entries[at++] = ~(next++ - from);
    orderWork.rowsPlaced += count;
    section.entries = entries;
    section.version = group ? group.orderVersion : 0;
    // The rows not deleted and the items: an item is a row outside a group, or a run of the rows
    // of a group
    let live = 0;
    let items = 0;
    let first = -1;
    let last = -1;
    for (let i = 0; i < count; i++) {
      const [read, row] = this.groupRowOf(section, entries[i], extras);
      // Deleted, as the copy of its state says (`STATE_DELETED`)
      if ((read.state[row] & STATE_DELETED) !== 0) continue;
      const of = read.data.groups[row];
      if (live === 0) first = of < 0 ? -1 : of;
      live++;
      if (of < 0 || of !== last) items++;
      last = of < 0 ? -1 : of;
    }
    orderWork.itemsMade += items;
    const liveEntries = live < count ? new Int32Array(live) : null;
    const starts = items < live ? new Int32Array(items) : null;
    if (liveEntries || starts) {
      let a = 0;
      let item = 0;
      let run = -1;
      for (let i = 0; i < count; i++) {
        const [read, row] = this.groupRowOf(section, entries[i], extras);
        if ((read.state[row] & STATE_DELETED) !== 0) continue;
        if (liveEntries) liveEntries[a] = i;
        const of = read.data.groups[row];
        if (of < 0 || of !== run) {
          if (starts) starts[item] = a;
          item++;
        }
        run = of < 0 ? -1 : of;
        a++;
      }
    }
    section.live = liveEntries;
    section.starts = starts;
    section.liveCount = live;
    section.itemCount = items;
    section.firstGroup = first;
    section.lastGroup = last;
    section.listed = null;
  }

  /** Counts the rows, the rows not deleted and the items before each section */
  private count(): void {
    const n = this.sections.length;
    if (this.rowsBefore.length !== n + 1) {
      this.rowsBefore = new Int32Array(n + 1);
      this.liveBefore = new Int32Array(n + 1);
      this.itemsBefore = new Int32Array(n + 1);
      this.goesOn = new Uint8Array(n + 1);
    }
    let rows = 0;
    let live = 0;
    let items = 0;
    /** The group of the last row not deleted before (-1: outside a group, or none) */
    let last = -1;
    for (let s = 0; s < n; s++) {
      const section = this.sections[s];
      this.rowsBefore[s] = rows;
      this.liveBefore[s] = live;
      this.itemsBefore[s] = items;
      // A group the last row not deleted before is in goes on into the section: one item
      const on = section.liveCount > 0 && section.firstGroup >= 0 && section.firstGroup === last;
      this.goesOn[s] = on ? 1 : 0;
      rows += (section.entries as Int32Array).length;
      live += section.liveCount;
      items += section.itemCount - (on ? 1 : 0);
      if (section.liveCount > 0) last = section.lastGroup;
    }
    this.rowsBefore[n] = rows;
    this.liveBefore[n] = live;
    this.itemsBefore[n] = items;
    this.goesOn[n] = 0;
  }

  // === The groups whose keys wait ===

  /** The items in the order written (null: the order of the sections), the sections made */
  private movesNow(extras: ReadExtras): ItemMoves | null {
    const items = this.movedNow(extras);
    if (this.moves === undefined) {
      this.moves = items.length > 0 ? movesOf(items, this.itemsBefore[this.sections.length]) : null;
    }
    return this.moves;
  }

  /** As `movesNow`, of the order listed: the groups the mask leaves out are not items of it */
  private listedMovesNow(extras: ReadExtras): ItemMoves | null {
    const items = this.movedNow(extras);
    if (this.listedMoves === undefined) {
      const { unlistedMask } = this.table;
      const listed = items
        .filter((item) => (this.table.memberStatesOf(item.group) & unlistedMask) === 0)
        .map((item) => ({
          ...item,
          from: this.listedItemOf(item.from),
          to: this.listedItemOf(item.to),
        }));
      const total = this.listedItemsBefore[this.sections.length];
      this.listedMoves = listed.length > 0 ? movesOf(listed, total) : null;
    }
    return this.listedMoves;
  }

  /**
   * The items whose keys wait: found again when a section or a key that waits changed, the ones
   * found before kept while no section changed
   */
  private movedNow(extras: ReadExtras): readonly MovedItem[] {
    const written = this.table.writtenKeys;
    const at = written.revision;
    if (this.moved?.at === at) return this.moved.items;
    const items: MovedItem[] = [];
    for (const [group, key] of written.waiting()) {
      let entry = this.found.get(group);
      if (!entry || entry.key[0] !== key[0]) {
        entry = { key, item: this.movedItemOf(group, key, extras) };
        this.found.set(group, entry);
      }
      if (entry.item) items.push(entry.item);
    }
    this.moved = { at, items };
    this.moves = undefined;
    this.listedMoves = undefined;
    return items;
  }

  /** Where a group whose key waits stands, and where its key puts it (null: not an item) */
  private movedItemOf(group: GroupRef, key: ItemKey, extras: ReadExtras): MovedItem | null {
    orderWork.movesFound++;
    const head = this.headOf(group, extras);
    if (head < 0) return null;
    const next = this.table.rowNotBefore(probe(key, false), 0);
    const total = this.itemsBefore[this.sections.length];
    const to = next ? this.itemOf(this.livePlaceOf(next, extras)) : total;
    return { group, key, from: this.itemOf(head), to };
  }

  /**
   * The number of the items of the sections that start before a place among the rows not deleted
   * of the table: the item that starts there, when one does
   */
  private itemOf(place: number): number {
    const n = this.sections.length;
    if (place >= this.liveBefore[n]) return this.itemsBefore[n];
    const s = sectionAt(this.liveBefore, place);
    const starts = this.sections[s].starts;
    const a = place - this.liveBefore[s];
    return this.itemsBefore[s] + (starts ? this.firstAtOrAfter(starts, a) : a) - this.goesOn[s];
  }

  /** The number of the items of the order listed before an item of the sections */
  private listedItemOf(item: number): number {
    const n = this.sections.length;
    if (item >= this.itemsBefore[n]) return this.listedItemsBefore[n];
    const s = sectionAt(this.itemsBefore, item);
    const items = (this.sections[s].listed as ListedSection).items;
    const i = item - this.itemsBefore[s] + this.goesOn[s];
    return (
      this.listedItemsBefore[s] + (items ? this.firstAtOrAfter(items, i) : i) - this.listedGoesOn[s]
    );
  }

  // === Reading the sections ===

  /** The group an entry of a section is read from, and its row there */
  private groupRowOf(section: Section, entry: number, extras: ReadExtras): [RowGroup, number] {
    if (entry >= 0) return [section.group as RowGroup, entry];
    const k = section.extrasFrom + ~entry;
    return [extras.groups[k], extras.rows[k]];
  }

  /** The columns an entry of a section is read from, and its row there */
  private dataRowOf(
    section: Section,
    entry: number,
    extras: ReadExtras,
  ): [RowGroup['data'], number] {
    const [group, row] = this.groupRowOf(section, entry, extras);
    return [group.data, row];
  }

  /** The handle of the row of an entry of a section */
  private handleOf(section: Section, entry: number, extras: ReadExtras): RowRef {
    const [data, row] = this.dataRowOf(section, entry, extras);
    return data.rows[row];
  }

  /** The columns of the `a`-th row not deleted of a section, and its row there */
  private rowAt(section: Section, a: number, extras: ReadExtras): [RowGroup['data'], number] {
    const entries = section.entries as Int32Array;
    return this.dataRowOf(section, entries[section.live ? section.live[a] : a], extras);
  }

  /** The place among the rows not deleted of a section of the first row of its `i`-th item */
  private itemStart(section: Section, i: number): number {
    return section.starts ? section.starts[i] : i;
  }

  // === The members of a group ===

  /**
   * The place among the rows not deleted of the table of the first member of a group (-1 when no
   * row not deleted names it): the first row not before the key of the group, found by the keys of
   * the groups as the table reads them (the keys before, while a reorder waits)
   */
  private headOf(group: GroupRef, extras: ReadExtras): number {
    const table = this.table;
    if (table.groupKeys.entryOf(group) < 0) return -1;
    const start: RowKeySource = { ids: EMPTY, keys: EMPTY, groups: Int32Array.of(group) };
    const at = table.rowNotBefore(start, 0);
    if (!at) return -1;
    const place = this.livePlaceOf(at, extras);
    if (place >= this.liveBefore[this.sections.length]) return -1;
    const s = sectionAt(this.liveBefore, place);
    const [data, row] = this.rowAt(this.sections[s], place - this.liveBefore[s], extras);
    return data.groups[row] === group ? place : -1;
  }

  /**
   * The place among the rows not deleted of the table of the first one at or after a row of the
   * order (their number when there is none)
   */
  private livePlaceOf(at: OrderRow, extras: ReadExtras): number {
    const s = this.sectionOf(at, extras);
    const section = this.sections[s];
    const entry = this.entryOf(section, at, extras);
    return this.liveBefore[s] + (section.live ? this.firstAtOrAfter(section.live, entry) : entry);
  }

  /**
   * The number of the members of a group, the first of them at a place among the rows not deleted
   * of the table: the run of its item in the section of the place, and in the sections after it
   * while its rows go on into them
   */
  private membersFrom(head: number, group: GroupRef): number {
    let s = sectionAt(this.liveBefore, head);
    let section = this.sections[s];
    const a = head - this.liveBefore[s];
    const item = section.starts ? this.lastAtOrBefore(section.starts, a) : a;
    if (item + 1 < section.itemCount) return this.itemStart(section, item + 1) - a;
    let count = section.liveCount - a;
    for (s++; s < this.sections.length; s++) {
      orderWork.rowsWalked++;
      section = this.sections[s];
      if (section.liveCount === 0) continue;
      if (this.goesOn[s] === 0 || section.firstGroup !== group) break;
      if (section.itemCount > 1) return count + this.itemStart(section, 1);
      count += section.liveCount;
    }
    return count;
  }

  /**
   * The section a row of the order is read in: the one of its row group, or the one whose extras
   * hold it (as `place` gave them their runs)
   */
  private sectionOf(at: OrderRow, extras: ReadExtras): number {
    const group = at.group;
    if (!group.delta && !group.pending) return this.table.orderOf(group.handle);
    const k = extras.entries.get(group)?.[at.row] ?? -1;
    // The last section whose extras start at or before it: its run holds it
    let lo = 0;
    let hi = this.sections.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.sections[mid].extrasFrom <= k) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /**
   * The entry of a row of the order in its section: found among its entries in their order, as
   * `make` put them (`comesBefore`)
   */
  private entryOf(section: Section, at: OrderRow, extras: ReadExtras): number {
    const entries = section.entries as Int32Array;
    const cuts = extras.places.cuts;
    const from = section.extrasFrom;
    const extra = at.group.delta || at.group.pending;
    const target = extra ? ~((extras.entries.get(at.group)?.[at.row] ?? 0) - from) : at.row;
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      orderWork.rowsWalked++;
      const mid = (lo + hi) >> 1;
      if (comesBefore(entries[mid], target, cuts, from)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** The first place in a list in order of a value at or after a value */
  private firstAtOrAfter(list: Int32Array, value: number): number {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      orderWork.rowsWalked++;
      const mid = (lo + hi) >> 1;
      if (list[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** The last place in a list in order of a value at or before a value */
  private lastAtOrBefore(list: Int32Array, value: number): number {
    return this.firstAtOrAfter(list, value + 1) - 1;
  }
}

/**
 * Whether an entry of a section comes before another in its order: by their slots (`slotOf`), the
 * extras of the same slot in their order. What the order of a section is made by (`make`), and
 * searched by (`entryOf`)
 *
 * @param cuts The places of the extras (`DeltaPlaces.cuts`)
 * @param from The first of the extras of the section among them
 */
function comesBefore(a: number, b: number, cuts: Int32Array, from: number): boolean {
  const x = slotOf(a, cuts, from);
  const y = slotOf(b, cuts, from);
  return x < y || (x === y && a < 0 && b < 0 && ~a < ~b);
}

/**
 * The slot of an entry of a section: `2r + 1` for row `r` of the row group, `2c` for an extra
 * placed before row `c` (`DeltaPlaces.cuts`)
 */
function slotOf(entry: number, cuts: Int32Array, from: number): number {
  return entry >= 0 ? 2 * entry + 1 : 2 * cuts[from + ~entry];
}

/** A section not made yet */
function newSection(group: RowGroup | null): Section {
  return {
    group,
    version: -1,
    extrasFrom: 0,
    extrasTo: 0,
    entries: null,
    live: null,
    starts: null,
    liveCount: 0,
    itemCount: 0,
    firstGroup: -1,
    lastGroup: -1,
    listed: null,
  };
}

/**
 * Reads a window of the items in the order written into `out`: the groups moved, and the items of
 * the sections between them by `read`
 *
 * @param from The place of the first item of the window, in the order written
 * @param read Reads `count` items of the sections from the `at`-th one into the places of `out`
 *   from the `first`-th one on
 */
function readMoved(
  { starts, runs }: ItemMoves,
  { types, refs }: ItemRefs,
  from: number,
  read: (first: number, at: number, count: number) => void,
): void {
  if (types.length === 0) return;
  let run = sectionAt(starts, from);
  let offset = from - starts[run];
  for (let i = 0; i < types.length; run++) {
    if (runs[run] < 0) {
      types[i] = ITEM_GROUP;
      refs[i] = ~runs[run];
      i++;
    } else {
      const count = Math.min(types.length - i, starts[run + 1] - starts[run] - offset);
      read(i, runs[run] + offset, count);
      i += count;
    }
    offset = 0;
  }
}

/**
 * The section a place falls in, by the numbers before each section: the last whose number before
 * is at or before the place (the sections holding nothing before it passed)
 */
function sectionAt(before: Int32Array, place: number): number {
  let lo = 0;
  let hi = before.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (before[mid] <= place) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The window of `count` entries from the `start`-th one of `total` entries, as the reads of a
 * list of them give it (`slice`)
 */
function windowOf(start: number, count: number, total: number): [number, number] {
  const from = Math.max(0, Math.min(start, total));
  const to = Math.max(from, Math.min(total, from + Math.max(0, count)));
  const a = toIndex(from);
  return [a, Math.max(a, toIndex(to))];
}

/** A number as `slice` reads it as an index */
function toIndex(value: number): number {
  return Number.isNaN(value) ? 0 : Math.trunc(value);
}

/**
 * Whether two runs of extras are the same in what a section reads of them: each row's handle,
 * its place among the rows of the row group, the group it names, whether it is deleted, and
 * whether the mask of the user leaves it out of the order listed
 */
function sameExtras(
  a: ReadExtras,
  aFrom: number,
  aTo: number,
  b: ReadExtras,
  bFrom: number,
  bTo: number,
): boolean {
  if (aTo - aFrom !== bTo - bFrom) return false;
  for (let i = 0; i < aTo - aFrom; i++) {
    orderWork.extrasCompared++;
    const j = aFrom + i;
    const k = bFrom + i;
    if (
      a.places.cuts[j] !== b.places.cuts[k] ||
      a.deleted[j] !== b.deleted[k] ||
      a.unlisted[j] !== b.unlisted[k]
    ) {
      return false;
    }
    const x = a.groups[j].data;
    const y = b.groups[k].data;
    if (x.rows[a.rows[j]] !== y.rows[b.rows[k]] || x.groups[a.rows[j]] !== y.groups[b.rows[k]]) {
      return false;
    }
  }
  return true;
}
