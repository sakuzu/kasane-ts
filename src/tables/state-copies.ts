// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The state of the rows and its copies (`StateCopies`): the bits of the state of each handle
 * (`TablesWriter.setRowStates`), and the copy of the state of each row in its group (`state`)
 * with the byte the drawing side reads of it (`gpuState`), made of the sets of the state, the
 * values of the row, its group and where it is read. The copies are made here only: a copy made
 * now is filled, and the copies of the rows that changed are made again at the end of each
 * operation, of what its record holds (`derive`)
 */

import { encodeCanonicalValue } from '@sakuzu/tabane';
import { hashByteRun } from '../hashes.js';
import { KasaneError } from '../kasane-error.js';
import { derivedOfColumn } from '../row-blocks/page-values.js';
import { type PageValues, ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import { rowGroupsHolding } from './group-runs.js';
import type { GroupReads, GroupTable } from './group-table.js';
import type { RowGroup } from './row-group.js';
import type { RowPlaces } from './row-places.js';
import { noteRowState } from './row-skips.js';
import {
  checkStateBits,
  RowStates,
  STATE_DELETED,
  STATE_DELTA,
  STATE_ELSEWHERE,
  STATE_WAIT,
  TABLE_STATES,
  USER_STATES,
  type ValueStates,
} from './row-state.js';
import type { RowTable } from './row-table.js';
import { NO_HANDLES } from './shared-values.js';
import type { TableDefinition } from './table-definition.js';
import { type TableRecord, WROTE_STATE } from './table-record.js';
import type { GroupRef, RowRef } from './types.js';
import { recordWork } from './work-counts.js';

/** What the user of the tables declares of the state of the rows, as `TablesOptions` gives it */
export interface StateDeclaration {
  readonly rowStateBitCount?: number;
  readonly hiddenMask?: number;
  readonly unlistedMask?: number;
  readonly getStateByte?: (state: number) => number;
  readonly valueStates?: ValueStates;
}

/** What the copies of the state ask of the parts of the tables built on them */
export interface CopyHooks {
  /**
   * The new rows built to be read that hold a row read from them before its group is taken in
   * (null for a row read elsewhere, or new rows not built to be read): nothing is built for it
   */
  readonly newCopyOf: (handle: RowRef) => {
    readonly group: RowGroup;
    readonly rows: ReadonlyMap<RowRef, number>;
  } | null;
  /** The new rows of a table built to be read that hold members of groups (none built for it) */
  readonly newCopiesNaming: (table: RowTable, groups: ReadonlySet<GroupRef>) => RowGroup[];
  /** The copy of a row a version keeps waiting in a group (undefined for none) */
  readonly waitingCopyOf: (
    handle: RowRef,
  ) => { readonly group: RowGroup; readonly row: number } | undefined;
}

/**
 * The values of a `whole` column kept by each page that give a row bits of its state: the values
 * declared by their canonical bytes, and the bits of each value of a page worked out once per value
 * of the page (kept with the column, `derivedOfColumn`), never per row
 */
interface WholeStates {
  /** The place of the column in `PageData.wholes` */
  readonly at: number;
  /** The bits each value declared gives, by the hash of its canonical bytes */
  readonly byHash: ReadonlyMap<
    number,
    ReadonlyArray<{ readonly bytes: Uint8Array; states: number }>
  >;
  /** The bits of a row that holds no value (`undefined` among the values declared) */
  noValue: number;
}

/**
 * The bits of the copy of the state of a row the order of its table is made of, whatever the user
 * declares (`StateCopies.orderStates` adds the bits of the order listed)
 */
const ORDER_STATES = STATE_ELSEWHERE | STATE_DELETED;

/** The byte per row of the drawing side of tables whose user gives none */
const noStateByte = (): number => 0;

/** The state of the rows of the tables, and its copies in their groups */
export class StateCopies {
  /** The bits of the state of each handle (`setRowStates`) */
  readonly rowStates: RowStates;
  /** The bits that leave a row out of the rows drawn: those declared, and those of the tables */
  readonly drawnHidden: number;
  /** The bits that leave a row out of the order listed (`unlistedMask`; 0 for none) */
  readonly unlisted: number;
  /**
   * The bits of the copy of the state of a row the order of its table is made of: read there or
   * not, deleted, and the bits of the order listed
   */
  private readonly orderStates: number;
  /** The byte per row the drawing side reads, made of the copy of the state of the row */
  private readonly stateByte: (state: number) => number;
  /**
   * The bits of the copy of the state of a row its flags give it, by the byte of its flags: the
   * deleted mark, and the `flag` columns declared (`valueStates.rowFlags`)
   */
  private readonly flagStates = new Uint16Array(256);
  /** The values of `whole` columns kept by each page that give a row bits of its state */
  private readonly wholeStates: readonly WholeStates[];
  /** 1 for each place of a `whole` column in `PageData.wholes` whose values give bits of states */
  private readonly statesOfWholes: Uint8Array;
  /** The groups, read only (what their flags give their members is declared once, here) */
  private readonly groups: GroupReads & Pick<GroupTable, 'keepersOf'>;

  /**
   * @param groups The groups, given what their flags give their members (declared once)
   * @param record What happened to the rows in the operation going on
   * @throws `KasaneError` with the code `invalidInput` for bits or columns that are not ones of
   *   the kind declared
   */
  constructor(
    declared: StateDeclaration,
    private readonly definition: TableDefinition,
    groups: GroupTable,
    private readonly places: RowPlaces,
    private readonly record: TableRecord,
    private readonly hooks: CopyHooks,
  ) {
    this.groups = groups;
    this.rowStates = new RowStates(declared.rowStateBitCount ?? 0);
    const hiddenMask = declared.hiddenMask ?? 0;
    checkStateBits('the hidden states', hiddenMask, USER_STATES);
    this.drawnHidden = hiddenMask | TABLE_STATES;
    const unlistedMask = declared.unlistedMask ?? 0;
    checkStateBits('the unlisted states', unlistedMask, USER_STATES);
    this.unlisted = unlistedMask;
    this.orderStates = ORDER_STATES | unlistedMask;
    this.wholeStates = this.declareValueStates(declared.valueStates ?? {}, groups);
    this.statesOfWholes = new Uint8Array(
      this.wholeStates.reduce((most, { at }) => Math.max(most, at + 1), 0),
    );
    for (const { at } of this.wholeStates) this.statesOfWholes[at] = 1;
    this.stateByte = declared.getStateByte ?? noStateByte;
  }

  /** The bits of the state of the handles that the user of the tables sets */
  get mask(): number {
    return this.rowStates.mask;
  }

  /**
   * Reads the bits of the state of the rows declared from values once: the bits of each byte of
   * the flags of a row, those the flags of a group give its members, and the values of the
   * `whole` columns
   *
   * @throws `KasaneError` with the code `invalidInput` for a column that is not one of the kind
   * named, or bits that are not bits of the user besides those of the handles
   */
  private declareValueStates(declared: ValueStates, groups: GroupTable): WholeStates[] {
    const among = USER_STATES & ~this.rowStates.mask;
    const rowFlags = (declared.rowFlags ?? []).map(({ column, mask: states }) => {
      const flag = this.definition.flagBits.get(column);
      if (flag === undefined) {
        throw new KasaneError('invalidInput', `Tables: "${column}" is not a flag column`);
      }
      checkStateBits(`the states of "${column}"`, states, among);
      return { flag, states };
    });
    for (let flags = 0; flags < 256; flags++) {
      let states = (flags & ROW_FLAG_DELETED) !== 0 ? STATE_DELETED : 0;
      for (const { flag, states: bits } of rowFlags) if ((flags & flag) !== 0) states |= bits;
      this.flagStates[flags] = states;
    }
    groups.setMemberFlags(
      (declared.groupFlags ?? []).map(({ column, mask: states }) => {
        const flag = groups.flagBitOf(column);
        if (flag === 0) {
          throw new KasaneError(
            'invalidInput',
            `Tables: "${column}" is not a flag column of the groups`,
          );
        }
        checkStateBits(`the states of "${column}"`, states, among);
        return { flag, states };
      }),
    );
    // The declarations of one column are worked out together
    const byColumn = new Map<number, WholeStates>();
    for (const { column, values, mask: states } of declared.columnValues ?? []) {
      const at = this.definition.blockWholes.get(column);
      if (at === undefined) {
        throw new KasaneError(
          'invalidInput',
          `Tables: "${column}" is not a value column each page keeps`,
        );
      }
      checkStateBits(`the states of "${column}"`, states, among);
      let whole = byColumn.get(at);
      if (!whole) {
        whole = { at, byHash: new Map(), noValue: 0 };
        byColumn.set(at, whole);
      }
      for (const value of values) addValueStates(whole, column, value, states);
    }
    return [...byColumn.values()];
  }

  /**
   * Sets bits of the state of handles (`TablesWriter.setRowStates`)
   *
   * @returns Whether the bits of a handle changed
   */
  set(handles: Int32Array, mask: number, bits: number): boolean {
    const changed = this.rowStates.set(handles, mask, bits);
    if (changed.length > 0) this.record.statesSet(changed);
    return changed.length > 0;
  }

  /** Whether the values of a `whole` column a page keeps give rows bits of their state */
  givesStates(whole: number): boolean {
    return this.statesOfWholes[whole] === 1;
  }

  /**
   * The state of a handle freed goes with it
   *
   * @returns The bits it held
   */
  clear(handle: RowRef): number {
    return this.rowStates.clear(handle);
  }

  /**
   * The state of a row as its copy in its row group is made: from the sets of the state, its
   * values, its group and where it is read
   */
  rowStateOf(group: RowGroup, row: number): number {
    const data = group.data;
    const handle = data.rows[row];
    const flags = data.flags[row];
    let state = this.rowStates.of(handle) | this.flagStates[flags];
    const inGroup = data.groups[row];
    if (inGroup >= 0) state |= this.groups.memberStatesOf(inGroup);
    for (const whole of this.wholeStates) {
      const column = data.wholes[whole.at] as PageValues | null;
      state |= column ? statesOfValues(whole, column)[column.indexes[row]] : whole.noValue;
    }
    if (!group.delta && !group.pending) {
      // The copy of a row read elsewhere: in the delta, or in another group until it is in this
      const ids = this.places.ids;
      if (ids.deltaTable(handle) >= 0) state |= STATE_DELTA;
      if (ids.mainGroup(handle) !== group.handle) state |= STATE_WAIT;
    }
    return state;
  }

  /**
   * Makes the copy of the state of a row again, the version of the copies of its group not
   * changed (the callers below change it); the version of the order of its group changes when
   * the copy changes whether the row is read there, deleted or listed (`RowGroup.orderVersion`;
   * changed here, and where a group a row is a member of is listed or left out: `relist`). A row
   * of a part of a delta that is not read there any more (gone) is read by nobody: it is drawn by
   * nobody either
   */
  private writeState(group: RowGroup, row: number): void {
    const before = group.state[row];
    if (group.delta && !this.readInPart(group, row)) {
      group.state[row] = STATE_ELSEWHERE;
      group.gpuState[row] = this.stateByte(STATE_ELSEWHERE);
      if (((before ^ STATE_ELSEWHERE) & this.orderStates) !== 0) group.orderVersion++;
      return;
    }
    const state = this.rowStateOf(group, row);
    group.state[row] = state;
    group.gpuState[row] = this.stateByte(state);
    // Whether the row is read there, deleted or listed: what the order of its table is made of
    if (((before ^ state) & this.orderStates) !== 0) group.orderVersion++;
    noteRowState(group, row);
  }

  /** Whether a row of a part of a delta is read there: its handle is placed there */
  private readInPart(group: RowGroup, row: number): boolean {
    const ids = this.places.ids;
    const handle = group.data.rows[row];
    return (
      ids.deltaTable(handle) >= 0 &&
      ids.deltaPart(handle) === group.handle &&
      ids.deltaSlot(handle) === row
    );
  }

  /**
   * Makes the copies of the state of the rows of a group made now, before anything reads it: the
   * version of its copies stays the one it was made with
   */
  fillGroup(group: RowGroup): void {
    for (let r = 0; r < group.data.length; r++) this.writeState(group, r);
  }

  /** Makes the copies of the state of every row of a group again: its copies change once */
  private refreshGroup(group: RowGroup): void {
    for (let r = 0; r < group.data.length; r++) this.writeState(group, r);
    group.stateVersion++;
  }

  /** Makes the copy of the state of one row of a group again: the copies of its group change */
  private refreshRow(group: RowGroup, row: number): void {
    this.writeState(group, row);
    group.stateVersion++;
  }

  /**
   * Makes the copies of the state of the rows of a group that are members of groups again: its
   * copies change once when it holds such a row. The order of the group changes when it holds a
   * member of a group listed or left out now (`relisted`): an item that is a group is listed by
   * the bits of the group, which the copies of its members may hold from their own sources already
   */
  private refreshMembers(
    group: RowGroup,
    members: ReadonlySet<GroupRef>,
    relisted: ReadonlySet<GroupRef>,
  ): void {
    let changed = false;
    let moved = false;
    for (let r = 0; r < group.data.length; r++) {
      const named = group.data.groups[r];
      if (!members.has(named)) continue;
      this.writeState(group, r);
      changed = true;
      if (relisted.has(named)) moved = true;
    }
    if (changed) group.stateVersion++;
    if (moved) this.relist(group);
  }

  /** The order of a group changes: it holds a member of a group listed or left out now */
  private relist(group: RowGroup): void {
    group.orderVersion++;
  }

  /**
   * The groups of an operation listed or left out now: the bits they give their members changed
   * under `unlistedMask`, from the bits they gave before the first change of the operation
   */
  private relistedOf(groups: readonly GroupRef[], before: readonly number[]): Set<GroupRef> {
    const out = new Set<GroupRef>();
    if (this.unlisted === 0) return out;
    const first = new Map<GroupRef, number>();
    for (let i = 0; i < groups.length; i++) {
      if (!first.has(groups[i])) first.set(groups[i], before[i]);
    }
    for (const [group, states] of first) {
      if (((states ^ this.groups.memberStatesOf(group)) & this.unlisted) !== 0) out.add(group);
    }
    return out;
  }

  /**
   * Makes the copies of the state of the rows that changed in an operation again, from what the
   * record holds: the row groups taken in and the parts put in the deltas are filled (nobody read
   * them yet), the row groups of next versions swapped in made again, and the copies of a row read
   * elsewhere since, whose bits were set, whose values the state is made of were written in place,
   * or the members of a group that gives them other bits, made again where they are: in its row
   * group, in its part of a delta, in the new rows read before their groups are taken in, and where
   * a version keeps a copy of it waiting; a copy a row left is read elsewhere. Nothing is gathered
   * but the groups made whole, once one is, and the groups that give other bits; a list nothing was
   * added to is passed by one comparison
   *
   * @returns The rows of the deltas read to find the members of the groups
   */
  derive(record: TableRecord): number {
    recordWork.statesDerived++;
    const places = this.places;
    const ids = places.ids;
    /** The groups whose every row is made here (one of their rows is not made again): none yet */
    let made: Set<RowGroup> | null = null;
    // Each list taken once, before it is gone through: one not added to is passed by one comparison
    const groupsIn = record.groupsIn;
    for (let i = 0; i < groupsIn.length; i++) {
      const group = groupsIn[i];
      if (made?.has(group) || !this.inTable(group)) continue;
      this.fillGroup(group);
      made ??= new Set();
      made.add(group);
    }
    const replaced = record.replaced;
    for (let i = 0; i < replaced.length; i++) {
      const after = replaced[i].after;
      for (let g = 0; g < after.length; g++) {
        const group = after[g];
        if (made?.has(group) || !this.inTable(group)) continue;
        this.refreshGroup(group);
        made ??= new Set();
        made.add(group);
      }
    }
    const partsIn = record.partsIn;
    const partsInTables = record.partsInTables;
    for (let i = 0; i < partsIn.length; i++) {
      const part = partsIn[i];
      if (made?.has(part.group) || partsInTables[i].delta.part(part.group.handle) !== part) {
        continue;
      }
      this.fillGroup(part.group);
      made ??= new Set();
      made.add(part.group);
    }
    const main = record.mainMoves;
    for (let i = 0; i < main.length; i += 3) {
      const handle = main[i];
      this.refreshCopies(handle, made);
      // The copy where it was read: read by nobody now
      const before = places.rowGroup(main[i + 1])?.group;
      const row = main[i + 2];
      if (
        before &&
        !made?.has(before) &&
        before.data.rows[row] === handle &&
        ids.mainGroup(handle) !== before.handle
      ) {
        this.refreshRow(before, row);
      }
    }
    const delta = record.deltaMoves;
    for (let i = 0; i < delta.length; i += 4) {
      const handle = delta[i];
      this.refreshCopies(handle, made);
      if (delta[i + 1] < 0) continue;
      const table = places.tableAt(delta[i + 1]) as RowTable | undefined;
      const before = table?.delta.part(delta[i + 2])?.group;
      const slot = delta[i + 3];
      if (before && !made?.has(before) && before.data.rows[slot] === handle) {
        this.refreshRow(before, slot);
      }
    }
    const stateBits = record.stateBits;
    for (let i = 0; i < stateBits.length; i++) this.refreshCopies(stateBits[i], made);
    const what = record.writtenWhat;
    if (what.length > 0) {
      const writtenGroups = record.writtenGroups;
      const writtenRows = record.writtenRows;
      for (let i = 0; i < what.length; i++) {
        const group = writtenGroups[i];
        if ((what[i] & WROTE_STATE) !== 0 && !made?.has(group)) {
          this.refreshRow(group, writtenRows[i]);
        }
      }
    }
    const groupStates = record.groupStates;
    if (groupStates.length === 0) return 0;
    return this.refreshGroupMembers(
      new Set(groupStates),
      this.relistedOf(groupStates, record.groupStatesBefore),
      made,
    );
  }

  /** Whether a row group is in its table (not replaced or taken out since) */
  private inTable(group: RowGroup): boolean {
    return this.places.rowGroup(group.handle)?.group === group;
  }

  /**
   * Makes the copies of the state of the row of a handle again where they are read (its row
   * group, its part of a delta, the new rows built to be read) and where a version keeps one
   * waiting, the groups made whole left out
   */
  private refreshCopies(handle: RowRef, made: ReadonlySet<RowGroup> | null): void {
    const places = this.places;
    const ids = places.ids;
    const main = places.rowGroup(ids.mainGroup(handle))?.group;
    if (main && !made?.has(main)) this.refreshRow(main, ids.mainRow(handle));
    const serial = ids.deltaTable(handle);
    if (serial >= 0) {
      const part = (places.tableAt(serial) as RowTable | undefined)?.delta.part(
        ids.deltaPart(handle),
      );
      if (part && !made?.has(part.group)) this.refreshRow(part.group, ids.deltaSlot(handle));
    }
    const reading = this.hooks.newCopyOf(handle);
    const row = reading?.rows.get(handle);
    if (reading && row !== undefined) this.refreshRow(reading.group, row);
    const waiting = this.hooks.waitingCopyOf(handle);
    if (
      waiting &&
      !made?.has(waiting.group) &&
      places.rowGroup(waiting.group.handle)?.group === waiting.group
    ) {
      this.refreshRow(waiting.group, waiting.row);
    }
  }

  /**
   * Makes the copies of the state of the members of groups again: in the row groups around them
   * (by their keys), in the parts of the deltas and in the new rows read before their groups are
   * taken in, of the tables whose rows name them
   *
   * @returns The rows of the deltas read
   */
  private refreshGroupMembers(
    shown: ReadonlySet<GroupRef>,
    relisted: ReadonlySet<GroupRef>,
    made: ReadonlySet<RowGroup> | null,
  ): number {
    const ids = this.places.ids;
    const shownIn = new Map<RowTable, Set<GroupRef>>();
    for (const named of shown) {
      for (const table of this.tablesNaming(named)) {
        let set = shownIn.get(table);
        if (!set) {
          set = new Set();
          shownIn.set(table, set);
        }
        set.add(named);
      }
    }
    let read = 0;
    for (const [table, names] of shownIn) {
      for (const g of rowGroupsHolding(table, names, table.groupKeys)) {
        const group = table.groupAt(g);
        if (!made?.has(group)) this.refreshMembers(group, names, relisted);
      }
      for (const named of names) {
        for (const handle of table.delta.membersOf(named) ?? NO_HANDLES) {
          read++;
          const part = table.delta.part(ids.deltaPart(handle));
          if (!part || made?.has(part.group)) continue;
          this.refreshRow(part.group, ids.deltaSlot(handle));
          if (relisted.has(named)) this.relist(part.group);
        }
      }
      for (const group of this.hooks.newCopiesNaming(table, names)) {
        this.refreshMembers(group, names, relisted);
      }
    }
    return read;
  }

  /** The tables that hold rows that name a group: its own, and the ones that keep its key */
  private tablesNaming(group: GroupRef): RowTable[] {
    const out: RowTable[] = [];
    const own = this.places.rowTable(this.groups.tableOf(group) ?? '');
    if (own) out.push(own);
    for (const keys of this.groups.keepersOf(group)) {
      const table = this.places.rowTable(keys.tableId);
      if (table) out.push(table);
    }
    return out;
  }
}

/**
 * Adds the bits a value declared gives to the values of a column (`undefined`, no value, gives
 * them to the rows that hold none)
 *
 * @throws `KasaneError` with the code `invalidInput` for a value the canonical form does not hold
 */
function addValueStates(whole: WholeStates, column: string, value: unknown, states: number): void {
  if (value === undefined) {
    whole.noValue |= states;
    return;
  }
  let bytes: Uint8Array;
  try {
    bytes = encodeCanonicalValue(value);
  } catch (error) {
    throw new KasaneError(
      'invalidInput',
      `Tables: a value of the states of "${column}" cannot be held: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const byHash = whole.byHash as Map<number, Array<{ bytes: Uint8Array; states: number }>>;
  const hash = hashByteRun(bytes, 0, bytes.length);
  let bucket = byHash.get(hash);
  if (!bucket) {
    bucket = [];
    byHash.set(hash, bucket);
  }
  const same = bucket.find((entry) => sameBytes(entry.bytes, bytes, 0, bytes.length));
  if (same) same.states |= states;
  else bucket.push({ bytes, states });
}

/**
 * The bits each value of a column of a page gives a row, by its number (0: no value): worked out
 * once for the column, and kept on it
 */
function statesOfValues(whole: WholeStates, column: PageValues): Uint16Array {
  return derivedOfColumn(column, whole, () => valueStatesOf(whole, column));
}

/** The bits each value of a column of a page gives a row, by its number */
function valueStatesOf(whole: WholeStates, column: PageValues): Uint16Array {
  const { bytes, offsets } = column.values;
  const out = new Uint16Array(offsets.length);
  out[0] = whole.noValue;
  for (let number = 1; number < offsets.length; number++) {
    const start = offsets[number - 1];
    const end = offsets[number];
    for (const entry of whole.byHash.get(hashByteRun(bytes, start, end)) ?? []) {
      if (sameBytes(entry.bytes, bytes, start, end)) out[number] = entry.states;
    }
  }
  return out;
}

/** Whether some bytes are the bytes `[start, end)` of an array */
function sameBytes(bytes: Uint8Array, of: Uint8Array, start: number, end: number): boolean {
  if (bytes.length !== end - start) return false;
  for (let k = 0; k < bytes.length; k++) if (bytes[k] !== of[start + k]) return false;
  return true;
}
