// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The groups and their order (`GroupOrders`): the values of the groups written (`GroupTable`, which
 * only this module changes), the keys of the order of groups written whose reorder did not go in
 * yet, the groups deleted that rows still name or a token keeps, and the groups fewer rows name
 * since they were last checked, taken out once nothing names them
 */

import { KasaneError } from '../kasane-error.js';
import { compareRowKeys } from '../row-blocks/row-keys.js';
import { rowGroupsHolding } from './group-runs.js';
import type { GroupTable } from './group-table.js';
import type { ItemKey } from './item-walk.js';
import type { KeptDeletions } from './kept-deletions.js';
import type { NewRows } from './new-rows.js';
import type { WrittenKeys } from './order-sections.js';
import type { RowGroup } from './row-group.js';
import type { RowPlace, RowPlaces } from './row-places.js';
import { checkStateBits, USER_STATES } from './row-state.js';
import type { RowTable } from './row-table.js';
import { writesTo } from './row-values.js';
import type { TablesSignals } from './signals.js';
import type { StateCopies } from './state-copies.js';
import type { TableDefinition } from './table-definition.js';
import type { TableDeltas } from './table-deltas.js';
import type { TableRecord } from './table-record.js';
import type { TableGroupField, TableGroupPatch } from './tables-writer.js';
import type { GroupRef, RowRef } from './types.js';
import { groupWork, recordWork } from './work-counts.js';
import { checkGroupPatch } from './write-checks.js';

/** What a write of the values of groups leaves to the writes that follow (`writeValues`) */
export interface GroupValuesWritten {
  /** The members of the groups given another table, which go there with them */
  readonly following: RowRef[];
  /** The id of the group each member follows */
  readonly followed: string[];
  /** The keys of the order to put in, of the groups written */
  readonly orders: Map<GroupRef, string>;
  /** The tables whose reorder waiting holds a key that does not go in there any more */
  readonly undone: Set<RowTable>;
  /** The groups written deleted */
  readonly removed: GroupRef[];
}

/** The groups, their order, and the groups no row names any more */
export class GroupOrders {
  /**
   * The keys of the order of groups written whose reorder did not go in yet: the rows of their
   * members are read and drawn where the keys before put them until it does (the items are read in
   * the order written: `writtenKeysOf`; `Pages.writtenOrders`)
   */
  readonly writtenOrders: ReadonlyMap<GroupRef, string> = new Map();
  /** Changes with every change of `writtenOrders` (`setWritten`, `dropWritten`) */
  private writtenRevision = 0;
  /**
   * The groups deleted that rows still name or a token keeps (taken out once none
   * does)
   */
  private readonly deletedGroups = new Set<GroupRef>();
  /**
   * The groups fewer rows name since they were last checked, with the tables that hold fewer (none
   * for a group deleted, or let go of by its token): what may be taken out (`check`)
   */
  private readonly unnamed = new Map<GroupRef, Set<RowTable>>();

  constructor(
    private readonly definition: TableDefinition,
    private readonly groups: GroupTable,
    private readonly places: RowPlaces,
    private readonly states: StateCopies,
    private readonly record: TableRecord,
    private readonly kept: KeptDeletions,
    private readonly newRows: NewRows,
    private readonly deltas: TableDeltas,
    private readonly signals: TablesSignals,
  ) {}

  private setWritten(group: GroupRef, order: string): void {
    (this.writtenOrders as Map<GroupRef, string>).set(group, order);
    this.writtenRevision++;
  }

  /** @returns Whether a key of the group waited */
  private dropWritten(group: GroupRef): boolean {
    const waited = (this.writtenOrders as Map<GroupRef, string>).delete(group);
    if (waited) this.writtenRevision++;
    return waited;
  }

  /**
   * The keys of the groups of a table that wait for the reorder of their members, which its items
   * are read by (`OrderSections`)
   */
  writtenKeysOf(tableId: string): WrittenKeys {
    const revision = () => this.writtenRevision;
    const { writtenOrders, groups } = this;
    return {
      get revision(): number {
        return revision();
      },
      *waiting(): Iterable<readonly [GroupRef, ItemKey]> {
        for (const [group, order] of writtenOrders) {
          if (groups.tableOf(group) === tableId) yield [group, [order, groups.idOf(group) ?? '']];
        }
      },
    };
  }

  /** The key of the order of a group written whose reorder did not go in yet (undefined: none) */
  writtenOf(group: GroupRef): string | undefined {
    return this.writtenOrders.get(group);
  }

  /** A key of the order of a group written waits to go in with the reorder of its members */
  writeOrder(group: GroupRef, order: string): void {
    this.setWritten(group, order);
  }

  /** A key of the order of a group goes in: its members are in its order now */
  putIn(group: GroupRef, order: string): void {
    this.groups.setOrder(group, order);
    this.record.keyIn(group);
    this.dropWritten(group);
  }

  /** The keys of the order of the groups written go in at once (the rows are all taken out) */
  putWrittenIn(): void {
    for (const [group, key] of [...this.writtenOrders]) {
      this.groups.setOrder(group, key);
      this.record.keyIn(group);
      this.dropWritten(group);
    }
  }

  /** The tables hold no row any more that names a group that left them (the rows are all taken out) */
  forgetKeptKeys(): void {
    for (const table of this.places.allTables) table.groupKeys.forgetAll();
  }

  /** The groups deleted go, and nothing is to be checked (the rows are all taken out) */
  clearDeleted(): void {
    for (const group of [...this.deletedGroups]) this.takeOutGroup(group);
    this.unnamed.clear();
  }

  /**
   * The key of the order of a group last written: the one whose reorder did not go in yet (the rows
   * of its members are read in the order before until it does), or the one of the table of the
   * groups (undefined for an unknown group)
   */
  keyOf(group: GroupRef): string | undefined {
    if (!this.groups.has(group)) return undefined;
    return this.writtenOrders.get(group) ?? this.groups.orderOf(group);
  }

  /** The rows read in a table as members of a group (deleted ones included, `Pages.membersIn`) */
  membersIn(tableId: string, group: GroupRef): RowRef[] {
    const table = this.places.rowTable(tableId);
    if (!table) return [];
    const out: RowRef[] = [];
    const take = (rowGroup: RowGroup): void => {
      const data = rowGroup.data;
      for (let r = 0; r < data.length; r++) {
        if (data.groups[r] !== group) continue;
        const handle = data.rows[r];
        // A row whose id is forgotten is not a member any more (it is not moved with its group)
        if (this.kept.isForgotten(handle)) continue;
        const place = this.places.placeOf(handle);
        if (place?.group === rowGroup && place.row === r) out.push(handle);
      }
    };
    for (let g = 0; g < table.groupCount; g++) take(table.groupAt(g));
    // The rows of the delta that name the group, in their order
    const named = table.delta.membersOf(group);
    if (named) {
      const places: RowPlace[] = [];
      for (const handle of named) {
        this.deltas.countRead(1);
        if (this.kept.isForgotten(handle)) continue;
        const place = this.places.placeOf(handle);
        if (place) places.push(place);
      }
      const keys = table.groupKeys;
      places.sort((a, b) => compareRowKeys(a.group.data, a.row, b.group.data, b.row, keys));
      for (const place of places) out.push(place.group.data.rows[place.row]);
    }
    this.newRows.membersOf(table, group, out);
    return out;
  }

  /**
   * Tells that fewer rows name a group: it is checked at the end of the write or the work being
   * done (`check`)
   *
   * @param table The table that holds fewer (none when a group is deleted or let go of)
   */
  private groupUnnamed(group: GroupRef, table?: RowTable): void {
    let tables = this.unnamed.get(group);
    if (!tables) {
      tables = new Set();
      this.unnamed.set(group, tables);
    }
    if (table) tables.add(table);
  }

  /**
   * Takes the groups fewer rows name in an operation, from what the record holds, to be checked
   * (`check`): the groups no row of a part of a delta or of a creation of a table names any more,
   * the groups a token let go of, and the groups deleted and the keys kept of the rows of the row
   * groups replaced. Nothing is taken once every row was taken out (none is left to check): the
   * rows are taken out by an operation of its own (`TablesStore.clear`), which empties the groups
   * to check (`clearDeleted`) and does nothing else, so what is recorded in it is of rows and groups
   * that are no more
   */
  derive(record: TableRecord): void {
    recordWork.groupsDerived++;
    // Each list taken once, before it is gone through: one not added to is passed by one comparison
    const whole = record.whole;
    for (let i = 0; i < whole.length; i++) if (whole[i] === 'cleared') return;
    const unnamed = record.unnamed;
    if (unnamed.length > 0) {
      const tables = record.unnamedTables;
      for (let i = 0; i < unnamed.length; i++) this.groupUnnamed(unnamed[i], tables[i]);
    }
    const letGo = record.groupsLetGo;
    for (let i = 0; i < letGo.length; i++) this.groupUnnamed(letGo[i]);
    const replaced = record.replaced;
    for (let i = 0; i < replaced.length; i++) this.replaced(replaced[i].table, replaced[i].before);
  }

  /**
   * Takes out what no row names any more, of the groups told (`groupUnnamed`): the key a table
   * keeps of a group, once the table holds no row that names the group, and a group deleted, once
   * no token keeps it, its table holds no row that names it and no table keeps its key
   */
  check(): void {
    if (this.unnamed.size === 0) return;
    for (const [group, tables] of this.unnamed) {
      groupWork.checked++;
      for (const table of tables) {
        const keys = table.groupKeys;
        if (keys.keeps(group) && !this.namesGroup(table, group)) keys.forget(group);
      }
      if (!this.deletedGroups.has(group) || this.kept.keepsGroup(group)) continue;
      if (this.groups.keepersOf(group).size > 0) continue;
      const table = this.places.rowTable(this.groups.tableOf(group) as string);
      if (!table || !this.namesGroup(table, group)) this.takeOutGroup(group);
    }
    this.unnamed.clear();
  }

  /**
   * Row groups of a table were replaced: fewer rows may name the groups of their rows, of which the
   * ones deleted and the ones the table keeps the key of are told (no row is read for none)
   */
  private replaced(table: RowTable, replaced: readonly RowGroup[]): void {
    const keys = table.groupKeys;
    if (this.deletedGroups.size === 0 && keys.keptCount === 0) return;
    for (const { data } of replaced) {
      let before = -1;
      for (const group of data.groups) {
        if (group < 0 || group === before) continue;
        before = group;
        if (this.deletedGroups.has(group) || keys.keeps(group)) this.groupUnnamed(group, table);
      }
    }
  }

  /** Takes a group deleted out of the table of the groups */
  private takeOutGroup(group: GroupRef): void {
    this.deletedGroups.delete(group);
    this.groups.delete(group);
    this.dropWritten(group);
  }

  /**
   * Whether a row a table holds names a group of it, or one whose key it keeps: the rows of its
   * delta and of its creations by their counts, those of its row groups by the key of the group
   */
  private namesGroup(table: RowTable, group: GroupRef): boolean {
    groupWork.tablesSearched++;
    if (table.delta.names(group)) return true;
    if (this.newRows.names(table, group)) return true;
    return rowGroupsHolding(table, [group], table.groupKeys).some((g) =>
      table.groupAt(g).data.groups.includes(group),
    );
  }

  /** Sets bits of the state of groups (`TablesWriter.setGroupStates`) */
  setStates(groups: Int32Array, mask: number, bits: number): void {
    checkStateBits('the bits of groups', mask, USER_STATES & ~this.states.mask);
    for (const group of groups) {
      if (!this.groups.has(group)) {
        throw new KasaneError('notFound', `Tables: no group ${group}`);
      }
    }
    let changed = false;
    for (const group of groups) {
      const before = this.groups.memberStatesOf(group);
      if (!this.groups.setStates(group, mask, bits)) continue;
      this.record.groupStatesSet(group, before);
      changed = true;
    }
    if (!changed) return;
    this.signals.workWaits();
  }

  /**
   * A group leaves a table for another: the table keeps the key the rows it holds that name the
   * group are in the order of (`TableGroupKeys`), and a key waiting to go in there does not. The
   * table it comes to, when it keeps a key of it, holds rows in the order of that key: the group is
   * given that key, and the one to go in is put in as a key written is
   *
   * @param undone Takes the table left when a reorder of it waits with a key of the group
   */
  private leaveTable(group: GroupRef, from: string, to: string, undone: Set<RowTable>): void {
    const left = this.places.rowTable(from);
    if (left) {
      left.groupKeys.keep(group);
      // Forgotten at the end of the write when the table holds no row that names the group
      this.groupUnnamed(group, left);
      if (this.writtenOrders.has(group)) undone.add(left);
    }
    this.dropWritten(group);
    groupWork.left++;
    const kept = this.places.rowTable(to)?.groupKeys.forget(group);
    if (kept === undefined) return;
    if (kept === this.groups.orderOf(group)) groupWork.cameBackSame++;
    else groupWork.cameBackOther++;
    this.groups.setOrder(group, kept);
    this.record.keyIn(group);
  }

  /**
   * Writes the values of groups (see `TablesWriter.writeGroups`): their fixed fields and flags,
   * the table a group leaves for another, and the copies of the state of the members of a group
   * shown or hidden. Every value is checked before anything is written. The members that go with
   * their group to another table, the keys of the order to put in, and the groups deleted are
   * left to the writes that follow (`GroupValuesWritten`)
   */
  writeValues(patch: TableGroupPatch): GroupValuesWritten {
    const { groups: handles, fields, deleted, selected } = patch;
    const n = handles.length;
    checkGroupPatch(this.definition, patch, this.groups);
    /** The value written to a field of a group (undefined: not written, the field not selected) */
    const value = (field: TableGroupField, i: number) =>
      writesTo(selected?.get(field as string), i) ? fields.get(field)?.[i] : undefined;
    /** The keys to put in, of the groups written */
    const orders = new Map<GroupRef, string>();
    /** The tables whose reorder waiting holds a key that does not go in there any more */
    const undone = new Set<RowTable>();
    const removed: GroupRef[] = [];
    // The members of the groups given another parent, which go there with them
    const following: RowRef[] = [];
    const followed: string[] = [];
    for (let i = 0; i < n; i++) {
      const group = handles[i];
      if (deleted?.[i]) {
        removed.push(group);
        continue;
      }
      const parent = value('parent', i) as string | undefined;
      const before = this.groups.tableOf(group);
      // The key written, or the one last written (a reorder waiting among them: `keyOf`); a group
      // is named once in a patch, so no earlier entry of it has put one in `orders`
      const order = (value('key', i) as string | undefined) ?? this.keyOf(group);
      if (parent !== undefined && before !== undefined && parent !== before) {
        const id = this.groups.idOf(group) as string;
        for (const member of this.membersIn(before, group)) {
          following.push(member);
          followed.push(id);
        }
        this.leaveTable(group, before, parent, undone);
      }
      this.deletedGroups.delete(group);
      this.kept.unkeepGroup(group);
      // The flags written (raised by `true` only; `undefined` and `null` are no flag), the others
      // kept (none set for a new group)
      let flags = this.groups.flagsOf(group);
      for (const field of this.definition.groupFlags) {
        const values = fields.get(field as TableGroupField);
        if (!values || !writesTo(selected?.get(field), i)) continue;
        const bit = this.groups.flagBitOf(field);
        flags = values[i] === true ? flags | bit : flags & ~bit;
      }
      if (!this.groups.has(group)) {
        this.groups.set(group, {
          id: value('id', i) as string,
          order: value('key', i) as string,
          tableId: value('parent', i) as string,
          flags,
        });
        continue;
      }
      const memberStates = this.groups.memberStatesOf(group);
      const next = {
        id: this.groups.idOf(group) as string,
        // A new key goes in with the members in their new order
        order: this.groups.orderOf(group) as string,
        tableId:
          (value('parent', i) as string | undefined) ?? (this.groups.tableOf(group) as string),
        flags,
      };
      this.groups.set(group, next);
      if (this.groups.memberStatesOf(group) !== memberStates) {
        this.record.groupStatesSet(group, memberStates);
      }
      if (order === undefined) continue;
      if (order === next.order) {
        // The key its rows are in the order of is the one written: no other goes in
        orders.delete(group);
        if (this.dropWritten(group)) {
          const table = this.places.rowTable(next.tableId);
          if (table) undone.add(table);
        }
      } else if (order === this.writtenOrders.get(group)) orders.delete(group);
      else orders.set(group, order);
    }
    return { following, followed, orders, undone, removed };
  }

  /**
   * Deletes groups written deleted: a group deleted with a token is kept until the token is let go
   * of, and taken out once no row names it
   *
   * @returns Whether the token keeps a group
   */
  deleteGroups(removed: readonly GroupRef[], token: number | undefined): boolean {
    // A group deleted with a token is kept until the token is let go of
    let kept = false;
    for (const group of removed) {
      if (!this.groups.has(group)) continue;
      if (token !== undefined) {
        this.kept.keepGroup(group, token);
        kept = true;
      }
      this.deletedGroups.add(group);
      this.groupUnnamed(group);
    }
    return kept;
  }
}
