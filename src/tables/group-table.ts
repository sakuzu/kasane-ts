// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The table of the groups held as columns, and the keys of the groups as each table reads them
 *
 * A row in a group names the group by its handle; the id and the key of the order of the group
 * are here, so moving a group writes one entry and none of its members (`compareRowKeys`).
 *
 * The rows of a table are compared by the keys as the table reads them (`TableGroupKeys`): a group
 * that left the table keeps, there, the key it had when it left, so the copies of its members the
 * table still holds stay in the order they are in whatever key the group is given since.
 *
 * The columns (the ids and the keys, entry after entry, and the entry of each group and of each key
 * kept) are made of the values of the groups, in one place (`GroupTable`): a group written gets a
 * new entry after the others, its entry before named by nothing; once the columns hold more than
 * twice the entries named and a few, they are made again of what is named (`makeRoom`).
 */

import { type ByteColumn, utf8LengthOf, utf8String, writeUtf8 } from '@sakuzu/tabane/columns';
import type { GroupEntry } from '../row-blocks/row-group-builder.js';
import type { GroupKeySource } from '../row-blocks/row-keys.js';
import type { GroupRef } from './types.js';

/** One group */
interface GroupState {
  readonly id: string;
  order: string;
  tableId: string;
  /** The values of the `flag` columns of the group, a bit each (`flagBitOf`) */
  flags: number;
  /** A new number with every change of `order` (`GroupTable.nextVersion`) */
  orderVersion: number;
  /** The bits of the state of the group (`setGroupStates`) */
  states: number;
  /** The bits of the state its members take: its own, and those its flags give them */
  memberStates: number;
}

/** A `flag` column of the groups, and the bits of the state it gives the members of a group */
export interface GroupFlagStates {
  /** The bit of the column in the flags of a group (`GroupTable.flagBitOf`) */
  readonly flag: number;
  /** The bits of the state of the members of a group whose flag is set */
  readonly states: number;
}

/**
 * What a test counts of the columns of the groups: the entries of the columns and of the lists of
 * the keys of the groups made so far (`entriesMade`)
 *
 * @internal
 */
export const groupColumnWork: { entriesMade: number } = { entriesMade: 0 };

/**
 * The entries the columns may hold besides twice the ones named (the groups and the keys kept)
 * before they are made again
 */
const LOOSE_ENTRIES = 64;

/** A column of strings an entry is added to after the others (`ByteColumn`) */
class GrowingColumn {
  private offsets = new Int32Array(17);
  private bytes = new Uint8Array(128);
  private count = 0;
  /** The column of the entries, made again once one is added or they are taken out (null) */
  private column: ByteColumn | null = null;

  /** The entries added */
  get length(): number {
    return this.count;
  }

  /** The column of the entries added */
  get entries(): ByteColumn {
    if (!this.column) {
      this.column = {
        offsets: this.offsets.subarray(0, this.count + 1),
        bytes: this.bytes.subarray(0, this.offsets[this.count]),
      };
    }
    return this.column;
  }

  /** Adds an entry after the others */
  add(value: string): void {
    const at = this.offsets[this.count];
    // A UTF-8 string takes at most 3 bytes per UTF-16 code unit: its length is read only when
    // that much may not fit
    if (at + value.length * 3 > this.bytes.length) {
      const needed = at + utf8LengthOf(value);
      if (needed > this.bytes.length) {
        let size = Math.max(16, this.bytes.length * 2);
        while (size < needed) size *= 2;
        const next = new Uint8Array(size);
        next.set(this.bytes.subarray(0, at));
        this.bytes = next;
      }
    }
    if (this.count + 2 > this.offsets.length) {
      const next = new Int32Array(this.offsets.length * 2);
      next.set(this.offsets);
      this.offsets = next;
    }
    this.count++;
    this.offsets[this.count] = at + writeUtf8(value, this.bytes, at);
    this.column = null;
  }

  /**
   * Takes every entry out, into new arrays of the size of `expected` entries as large as the ones
   * held on average (a column read before keeps what it held)
   */
  restart(expected: number): void {
    const average = this.count > 0 ? this.offsets[this.count] / this.count : 8;
    this.offsets = new Int32Array(Math.max(2, expected + 1));
    this.bytes = new Uint8Array(Math.max(16, Math.ceil(average * expected)));
    this.count = 0;
    this.column = null;
  }
}

/**
 * The ids and the keys of the columns of the groups, by entry: an entry is added after the others,
 * and stays until the columns are made again (`generation`)
 */
class GroupColumns {
  private readonly idColumn = new GrowingColumn();
  private readonly keyColumn = new GrowingColumn();
  private generationCount = 0;

  /** The ids, by entry */
  get ids(): ByteColumn {
    return this.idColumn.entries;
  }

  /** The keys, by entry */
  get keys(): ByteColumn {
    return this.keyColumn.entries;
  }

  /** The number of entries */
  get length(): number {
    return this.idColumn.length;
  }

  /** Changes every time the entries are taken out: the entries before are no longer the same */
  get generation(): number {
    return this.generationCount;
  }

  /**
   * Adds an entry after the others
   *
   * @returns The entry
   */
  add(id: string, key: string): number {
    const entry = this.idColumn.length;
    this.idColumn.add(id);
    this.keyColumn.add(key);
    groupColumnWork.entriesMade++;
    return entry;
  }

  /**
   * Takes every entry out, into new arrays of the size of `expected` entries, to make them again
   * (the columns read before keep what they held)
   */
  restart(expected: number): void {
    this.idColumn.restart(expected);
    this.keyColumn.restart(expected);
    this.generationCount++;
  }
}

/** The key a table keeps of a group that left it */
interface KeptKey {
  readonly key: string;
  /** Its number, as `GroupTable.orderVersionOf` numbers the keys */
  readonly version: number;
  /** Its entry in the columns of the groups */
  entry: number;
}

/** The keys a table keeps, by group */
type KeptKeys = ReadonlyMap<GroupRef, KeptKey>;

/**
 * The groups of a document, by handle
 */
export class GroupTable implements GroupKeySource {
  private readonly entries = new Map<GroupRef, GroupState>();
  /** The bits of the flags of the groups, by the names of their columns */
  private readonly flagBits: ReadonlyMap<string, number>;
  /** The bits of the state the flags give the members */
  private memberFlags: readonly GroupFlagStates[] = [];

  /**
   * @param flagColumns - The names of the `flag` columns of the groups, in the order of their bits
   */
  constructor(flagColumns: readonly string[] = []) {
    // A bit each, in the order the columns are declared
    this.flagBits = new Map(flagColumns.map((name, at) => [name, 1 << at]));
  }

  /** The bit of a `flag` column in the flags of a group (0 for a name that is not one) */
  flagBitOf(name: string): number {
    return this.flagBits.get(name) ?? 0;
  }

  /**
   * Declares the bits of the state the flags of a group give its members (before any group is
   * set)
   */
  setMemberFlags(memberFlags: readonly GroupFlagStates[]): void {
    this.memberFlags = memberFlags;
  }
  /** The handle of each id */
  private readonly byId = new Map<string, GroupRef>();
  /** The ids and the keys of the groups and of the keys kept, by entry */
  private readonly columns = new GroupColumns();
  /** The entry of each group in the columns */
  private readonly entryIndex = new Map<GroupRef, number>();
  /**
   * The groups whose entries are to be made: written, taken out, or whose keys kept changed since
   * the columns were last read (at most as many as the entries named and `LOOSE_ENTRIES`: past
   * that, every entry is made again, `remakeAll`)
   */
  private readonly due = new Set<GroupRef>();
  /** Whether every entry is to be made again (the groups due were too many to hold) */
  private remakeAll = false;
  /** The number of the keys the tables keep (an entry each in the columns) */
  private keptCount = 0;
  private revisionCount = 0;
  private keysRevisionCount = 0;
  private lastVersion = 0;
  /** The tables that keep the key of each group (an entry each in the columns) */
  private readonly keepers = new Map<GroupRef, Set<TableGroupKeys>>();

  /** Changes with every change of a group */
  get revision(): number {
    return this.revisionCount;
  }

  /**
   * Changes with every change of the key or the id of a group there was: what may put the rows
   * that name groups in another order (a group made or taken out puts no row in another order: no
   * row names it)
   */
  get keysRevision(): number {
    return this.keysRevisionCount;
  }

  /** The number of groups */
  get size(): number {
    return this.entries.size;
  }

  /** The ids of the groups, by entry */
  get ids(): ByteColumn {
    this.sync();
    return this.columns.ids;
  }

  /** The keys of the order of the groups, by entry */
  get keys(): ByteColumn {
    this.sync();
    return this.columns.keys;
  }

  /** The entry of a group in `ids` and `keys` (-1 for an unknown handle) */
  entryOf(group: GroupRef): number {
    this.sync();
    return this.entryIndex.get(group) ?? -1;
  }

  /** Whether the handle names a group */
  has(group: GroupRef): boolean {
    return this.entries.has(group);
  }

  /** The id of a group */
  idOf(group: GroupRef): string | undefined {
    return this.entries.get(group)?.id;
  }

  /** The values of the `flag` columns of a group, a bit each (0 for an unknown handle) */
  flagsOf(group: GroupRef): number {
    return this.entries.get(group)?.flags ?? 0;
  }

  /** The handle of a group by its id (-1 for an unknown id) */
  handleOfId(id: string): GroupRef {
    return this.byId.get(id) ?? -1;
  }

  /** The key of the order of a group (undefined for an unknown handle) */
  orderOf(group: GroupRef): string | undefined {
    return this.entries.get(group)?.order;
  }

  /** The table of a group (undefined for an unknown handle) */
  tableOf(group: GroupRef): string | undefined {
    return this.entries.get(group)?.tableId;
  }

  /**
   * The version of the key of the order of a group: a number no key had before, with every change
   * of the key and every group made (-1 for an unknown handle)
   */
  orderVersionOf(group: GroupRef): number {
    return this.entries.get(group)?.orderVersion ?? -1;
  }

  /** Sets a group (its handle is given by the caller) */
  set(group: GroupRef, entry: { id: string; order: string; tableId: string; flags: number }): void {
    const old = this.entries.get(group);
    if (old) this.byId.delete(old.id);
    const orderVersion = old && old.order === entry.order ? old.orderVersion : this.nextVersion();
    if (old && (old.order !== entry.order || old.id !== entry.id)) this.keysRevisionCount++;
    const states = old?.states ?? 0;
    this.entries.set(group, {
      ...entry,
      orderVersion,
      states,
      memberStates: states | this.flagStates(entry.flags),
    });
    this.byId.set(entry.id, group);
    if (!old || old.id !== entry.id || old.order !== entry.order) this.markDue(group);
    this.revisionCount++;
  }

  /** The bits of the state of a group (`setGroupStates`; 0 for an unknown handle) */
  statesOf(group: GroupRef): number {
    return this.entries.get(group)?.states ?? 0;
  }

  /**
   * The bits of the state the members of a group take: its own, and those its flags give them (0
   * for an unknown handle)
   */
  memberStatesOf(group: GroupRef): number {
    return this.entries.get(group)?.memberStates ?? 0;
  }

  /**
   * Sets the bits under a mask of the state of a group
   *
   * @returns Whether they changed (false for an unknown handle)
   */
  setStates(group: GroupRef, mask: number, bits: number): boolean {
    const entry = this.entries.get(group);
    if (!entry) return false;
    const next = (entry.states & ~mask) | (bits & mask);
    if (next === entry.states) return false;
    entry.states = next;
    entry.memberStates = next | this.flagStates(entry.flags);
    return true;
  }

  /** The bits of the state the flags of a group give its members */
  private flagStates(flags: number): number {
    let states = 0;
    for (const { flag, states: bits } of this.memberFlags) if ((flags & flag) !== 0) states |= bits;
    return states;
  }

  /** Writes the key of the order of a group */
  setOrder(group: GroupRef, order: string): void {
    const entry = this.entries.get(group);
    if (!entry || entry.order === order) return;
    entry.order = order;
    entry.orderVersion = this.nextVersion();
    this.markDue(group);
    this.revisionCount++;
    this.keysRevisionCount++;
  }

  /** Takes a group out */
  delete(group: GroupRef): void {
    const old = this.entries.get(group);
    if (!old) return;
    this.entries.delete(group);
    this.byId.delete(old.id);
    this.markDue(group);
    this.revisionCount++;
  }

  /**
   * Every group, as the builder of the row groups takes them
   *
   * @param kept The keys a table keeps, in place of the keys of the groups (`TableGroupKeys`)
   *
   * @internal
   */
  keyList(kept?: KeptKeys): GroupEntry[] {
    groupColumnWork.entriesMade += this.entries.size;
    return [...this.entries].map(([group, entry]) => ({
      group,
      id: entry.id,
      key: kept?.get(group)?.key ?? entry.order,
    }));
  }

  /**
   * The keys of the groups with the keys of some of them replaced (the order the rows will have
   * once the new keys are in): the keys replaced are read over the keys as they are
   *
   * @param reads The keys of the groups as a table reads them, whose keys kept stay
   *   (`TableGroupKeys`; the table of the groups when omitted)
   *
   * @internal
   */
  withOrders(orders: ReadonlyMap<GroupRef, string>, reads?: TableGroupKeys): GroupKeySource {
    const replaced = new Map<GroupRef, string>();
    for (const [group, key] of orders) {
      if (this.entries.has(group) && !reads?.keeps(group)) replaced.set(group, key);
    }
    const base = reads ?? this;
    if (replaced.size === 0) return base;
    const entries = new Map<GroupRef, number>();
    return new ReplacedGroupKeys(
      base,
      this.columns,
      entries,
      () => this.sync(),
      () => this.addReplaced(replaced, entries),
    );
  }

  /**
   * Adds the entries of keys replaced after the others, the columns made again before when they
   * would hold too many (`withOrders`)
   *
   * @param into Takes the entry of each group
   */
  private addReplaced(orders: ReadonlyMap<GroupRef, string>, into: Map<GroupRef, number>): void {
    this.sync();
    this.makeRoom(orders.size);
    into.clear();
    for (const [group, key] of orders) {
      into.set(group, this.columns.add(this.columnIdOf(group), key));
    }
  }

  /**
   * The keys of the groups as the tables that keep the key of a group read them
   *
   * @internal
   */
  keepersOf(group: GroupRef): ReadonlySet<TableGroupKeys> {
    return this.keepers.get(group) ?? NO_KEEPERS;
  }

  /**
   * Adds a table that keeps the key of a group: the key has an entry in the columns
   *
   * @internal
   */
  addKeeper(group: GroupRef, keys: TableGroupKeys): void {
    let set = this.keepers.get(group);
    if (!set) {
      set = new Set();
      this.keepers.set(group, set);
    }
    if (!set.has(keys)) {
      set.add(keys);
      this.keptCount++;
    }
    this.markDue(group);
    this.revisionCount++;
  }

  /**
   * Takes out a table that keeps the key of a group (the entry of the key stays in the columns,
   * named by nothing, until they are made again)
   *
   * @internal
   */
  removeKeeper(group: GroupRef, keys: TableGroupKeys): void {
    const set = this.keepers.get(group);
    if (!set?.delete(keys)) return;
    this.keptCount--;
    if (set.size === 0) this.keepers.delete(group);
    // The columns may hold too many entries now
    this.markDue(group);
  }

  /**
   * The entry of a key kept in `ids` and `keys`
   *
   * @internal
   */
  entryOfKept(kept: KeptKey): number {
    this.sync();
    return kept.entry;
  }

  /** A version of a key of the order no key had before */
  nextVersion(): number {
    return ++this.lastVersion;
  }

  /**
   * Tells that the entries of a group are to be made; past as many groups due as the entries named
   * and `LOOSE_ENTRIES`, every entry is made again instead
   */
  private markDue(group: GroupRef): void {
    if (this.remakeAll) return;
    this.due.add(group);
    if (this.due.size > this.entries.size + this.keptCount + LOOSE_ENTRIES) {
      this.due.clear();
      this.remakeAll = true;
    }
  }

  /** Makes the entries of the groups due, when there are */
  private sync(): void {
    if (this.due.size > 0 || this.remakeAll) this.makeEntries();
  }

  /**
   * Makes the entries of the groups due after the others (their entries before named by nothing),
   * or every entry again (`remakeAll`)
   */
  private makeEntries(): void {
    if (this.remakeAll) {
      this.remakeAll = false;
      this.remake();
      return;
    }
    for (const group of this.due) this.addEntries(group);
    this.due.clear();
    this.makeRoom(0);
  }

  /**
   * Makes the columns again of the entries named when, with `extra` entries more, they would hold
   * more than twice those and `LOOSE_ENTRIES` (no group is due)
   */
  private makeRoom(extra: number): void {
    const named = this.entries.size + this.keptCount;
    if (this.columns.length + extra <= 2 * named + LOOSE_ENTRIES) return;
    this.remake();
  }

  /**
   * Makes the columns again, in new arrays, of the entries named: of every group, and of every key
   * kept (no group is due)
   */
  private remake(): void {
    this.columns.restart(this.entries.size + this.keptCount);
    this.entryIndex.clear();
    for (const group of this.entries.keys()) this.addEntries(group);
    // The keys kept of groups taken out
    for (const group of this.keepers.keys()) if (!this.entries.has(group)) this.addEntries(group);
  }

  /**
   * Adds the entries of a group after the others: its own when it is there (and none when it is
   * not), and the one of each key of it a table keeps. What the entries of a group are is decided
   * here only
   */
  private addEntries(group: GroupRef): void {
    const entry = this.entries.get(group);
    if (entry) this.entryIndex.set(group, this.columns.add(entry.id, entry.order));
    else this.entryIndex.delete(group);
    const tables = this.keepers.get(group);
    if (!tables) return;
    const id = this.columnIdOf(group);
    for (const table of tables) {
      const kept = table.keptKeyOf(group) as KeptKey;
      kept.entry = this.columns.add(id, kept.key);
    }
  }

  /** The id the entries of a group hold (the empty string for a group taken out) */
  private columnIdOf(group: GroupRef): string {
    return this.entries.get(group)?.id ?? '';
  }
}

/**
 * What the parts of the tables read of the groups, besides the one that changes them (the groups
 * and their order, `GroupOrders`): the methods that change no value of a group
 */
export type GroupReads = Pick<
  GroupTable,
  'has' | 'idOf' | 'tableOf' | 'handleOfId' | 'flagBitOf' | 'memberStatesOf'
>;

/** No table */
const NO_KEEPERS: ReadonlySet<TableGroupKeys> = new Set();

/**
 * The keys of the groups as one table reads them: the key of a group as the table of the groups
 * holds it, or, for a group that left the table, the key it had when it left (kept until the table
 * holds no row that names the group: `TablesStore`). A table holds no row of any other group
 *
 * A key kept is an entry of the columns of the groups: only the entry a group is read from is the
 * one of the table. A table that keeps no key reads as the table of the groups does
 *
 * @internal
 */
export class TableGroupKeys implements GroupKeySource {
  private readonly kept = new Map<GroupRef, KeptKey>();

  /**
   * @param tableId The table
   * @param groups The table of the groups
   */
  constructor(
    readonly tableId: string,
    private readonly groups: GroupTable,
  ) {}

  /** The ids of the groups and of the keys kept, by entry */
  get ids(): ByteColumn {
    return this.groups.ids;
  }

  /** The keys of the groups and the keys kept, by entry */
  get keys(): ByteColumn {
    return this.groups.keys;
  }

  /** Changes with every change of a group (`GroupTable.revision`) */
  get revision(): number {
    return this.groups.revision;
  }

  /** Changes with every change of the key of a group (`GroupTable.keysRevision`) */
  get keysRevision(): number {
    return this.groups.keysRevision;
  }

  /** The number of the keys the table keeps */
  get keptCount(): number {
    return this.kept.size;
  }

  /** The entry of a group in `ids` and `keys` (-1 for an unknown handle) */
  entryOf(group: GroupRef): number {
    const kept = this.kept.size === 0 ? undefined : this.kept.get(group);
    return kept ? this.groups.entryOfKept(kept) : this.groups.entryOf(group);
  }

  /** Whether the handle names a group */
  has(group: GroupRef): boolean {
    return this.groups.has(group);
  }

  /** The id of a group */
  idOf(group: GroupRef): string | undefined {
    return this.groups.idOf(group);
  }

  /** The key of the order of a group (undefined for an unknown handle) */
  orderOf(group: GroupRef): string | undefined {
    return this.kept.get(group)?.key ?? this.groups.orderOf(group);
  }

  /**
   * The version of the key of the order of a group (`GroupTable.orderVersionOf`; -1 for a group
   * that is not of the table and whose key it does not keep: no row that names it goes in)
   */
  orderVersionOf(group: GroupRef): number {
    const kept = this.kept.get(group);
    if (kept) return kept.version;
    return this.groups.tableOf(group) === this.tableId ? this.groups.orderVersionOf(group) : -1;
  }

  /** Every group, as the builder of the row groups takes them */
  keyList(): GroupEntry[] {
    return this.groups.keyList(this.kept);
  }

  /**
   * Some groups, as the builder of the row groups takes them: each one the table reads (a group
   * it does not read is left out), with the id and the key of its entry in the columns
   *
   * @param groups The groups, each once (the ones the rows handed to a Worker name)
   */
  entriesOf(groups: Iterable<GroupRef>): GroupEntry[] {
    const out: GroupEntry[] = [];
    for (const group of groups) {
      const entry = this.entryOf(group);
      if (entry < 0) continue;
      out.push({ group, id: utf8String(this.ids, entry), key: utf8String(this.keys, entry) });
    }
    groupColumnWork.entriesMade += out.length;
    return out;
  }

  /** The keys with the ones of some groups replaced, but the keys kept (`GroupTable.withOrders`) */
  withOrders(orders: ReadonlyMap<GroupRef, string>): GroupKeySource {
    return this.groups.withOrders(orders, this);
  }

  /** Whether the table keeps the key of a group */
  keeps(group: GroupRef): boolean {
    return this.kept.has(group);
  }

  /** The key the table keeps of a group, as the columns hold it (undefined for none) */
  keptKeyOf(group: GroupRef): KeptKey | undefined {
    return this.kept.get(group);
  }

  /** Keeps the key a group has now: it leaves the table */
  keep(group: GroupRef): void {
    const key = this.groups.orderOf(group);
    if (key === undefined) return;
    this.kept.set(group, { key, version: this.groups.nextVersion(), entry: -1 });
    this.groups.addKeeper(group, this);
  }

  /**
   * Forgets the key the table keeps of a group
   *
   * @returns The key (undefined for none)
   */
  forget(group: GroupRef): string | undefined {
    const kept = this.kept.get(group);
    if (!kept) return undefined;
    this.kept.delete(group);
    this.groups.removeKeeper(group, this);
    return kept.key;
  }

  /** Forgets every key the table keeps */
  forgetAll(): void {
    for (const group of [...this.kept.keys()]) this.forget(group);
  }
}

/**
 * The keys of the groups as a table or the table of the groups reads them, with the keys of some
 * groups replaced: their entries are added to the columns of the groups (`GroupTable.withOrders`),
 * and added again once the columns are made again
 */
class ReplacedGroupKeys implements GroupKeySource {
  /** The generation of the columns the entries of the keys replaced are of */
  private generation: number;

  /**
   * @param base The keys read of the groups not replaced
   * @param entries The entry of each group replaced (made by `place`)
   * @param sync Makes the entries of what is written (the columns may be made again)
   * @param place Adds the entries of the keys replaced to the columns
   */
  constructor(
    private readonly base: GroupKeySource,
    private readonly columns: GroupColumns,
    private readonly entries: ReadonlyMap<GroupRef, number>,
    private readonly sync: () => void,
    private readonly place: () => void,
  ) {
    place();
    this.generation = columns.generation;
  }

  /** The ids of the groups, by entry */
  get ids(): ByteColumn {
    this.ready();
    return this.base.ids;
  }

  /** The keys of the groups, by entry: the keys replaced among them */
  get keys(): ByteColumn {
    this.ready();
    return this.base.keys;
  }

  /** The entry of a group: of its key replaced, or as the keys read of it (-1 for none) */
  entryOf(group: GroupRef): number {
    this.ready();
    const replaced = this.entries.get(group);
    return replaced === undefined ? this.base.entryOf(group) : replaced;
  }

  /**
   * Makes the entries of what is written, and adds the keys replaced again once the columns were
   * made again
   */
  private ready(): void {
    this.sync();
    if (this.generation === this.columns.generation) return;
    this.place();
    this.generation = this.columns.generation;
  }
}
