// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The checks of what the tables derive of their rows (`TablesStore`): each makes what it compares
 * with of the rows themselves (where each row is read, its values, the sets of its state, the
 * groups), without a cache or a copy of the tables, and throws when the tables hold another
 *
 * - The copies of the state of the rows: the copy of a row where its handle places it (in a row
 *   group of a table), in a part of a delta, in the new rows read before their groups are taken
 *   in, and the copy a version keeps waiting, are what the state of the row is made of
 *   (`rowStateOf`), with the byte the drawing side reads made of it; any other copy in a row group
 *   or a part of a delta is read elsewhere (`STATE_ELSEWHERE`)
 * - What a table reads of the order of its rows and its items (its numbers, its rows, its items
 *   and the members of its groups read in windows, its whole order and its items) is the order
 *   and the items made of every one of its rows (`order-reference.ts`, from the copies of the
 *   states checked before), and what it reads of its order listed (its number of items, its items
 *   and the members of its groups read in windows) is those items and members with what holds a
 *   bit of `unlistedMask` left out
 * - A search of the index of the boxes finds the rows read and not deleted whose boxes meet the
 *   box searched, in the order of the table
 * - The revision of the tables changes with the order of a table, the copies of the state of the
 *   rows read and their boxes (`takeRevisionView`, `checkRevision`)
 * - A group deleted, and the key a table keeps of a group, are kept only while a row names the
 *   group or a token keeps it
 * - Once nothing waits (no version, no new rows to take in, no row of a delta to take, no group
 *   due, no table to count or group to cut again), the rows of the row groups and of the parts of
 *   the deltas are the users of the styles the tables keep, no reference waits to be freed, and
 *   the row groups of each table are its live rows cut at once by `pageCuts`, none below half of a
 *   target but the only one of a table (`checkSettled`)
 */

import { utf8String } from '@sakuzu/tabane/columns';
import { PAGE_MIN_SHARE, pageCuts } from '../row-blocks/page-cuts.js';
import {
  dimensionsOfBits,
  hasShapeInPage,
  pageDimensionBits,
} from '../row-blocks/row-dimensions.js';
import { ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import type { Creation, CreationReading } from '../tables/creation.js';
import { pageWork } from '../tables/page-fills.js';
import { geometryAt, type RowGroup } from '../tables/row-group.js';
import type { IdReads, RowPlace } from '../tables/row-places.js';
import { STATE_ELSEWHERE } from '../tables/row-state.js';
import type {
  DeltaPlaces,
  PendingRows,
  RowTable,
  TableItems,
  TableOrder,
} from '../tables/row-table.js';
import type { StyleTable } from '../tables/style-table.js';
import type { TableDefinition } from '../tables/table-definition.js';
import { buildReadExtras, placesOfPart, type ReadExtras } from '../tables/table-order.js';
import type { TableListedView, TableView } from '../tables/table-view.js';
import type { TablesStore } from '../tables/tables-store.js';
import { type GroupRef, ITEM_GROUP, type RowGroupHandle, type RowRef } from '../tables/types.js';
import { itemsOfOrder, orderOfRows } from './order-reference.js';

/** What the checks read of the tables that the tables do not show */
interface Inside {
  definition: TableDefinition;
  styles: StyleTable;
  places: {
    allTables: readonly RowTable[];
    ids: IdReads;
    rowGroup(handle: RowGroupHandle): { table: RowTable; group: RowGroup } | undefined;
  };
  states: { stateByte: (state: number) => number };
  newRows: { creations: readonly Creation[]; adoptions: readonly unknown[] };
  swaps: {
    groupsToSee: ReadonlySet<RowGroup>;
    versions: {
      waiting: ReadonlyMap<RowRef, { group: RowGroup; row: number }>;
      pending: ReadonlyMap<number, unknown>;
      due: ReadonlyMap<RowGroupHandle, number>;
      recutDue: ReadonlyMap<RowGroupHandle, number>;
    };
  };
  pageFills: { hasWork: boolean };
  kept: {
    goneHandles: ReadonlyMap<RowRef, number>;
    keeps(handle: RowRef): boolean;
    keepsGroup(group: GroupRef): boolean;
  };
  orders: { deletedGroups: ReadonlySet<GroupRef> };
  record: { empty: boolean };
}

/** What the checks read of a table that it does not show */
interface TableInside {
  extras: ReadExtras | null;
  extrasAt: { revision: number; delta: number; keys: number; pending: number; versions: number };
  revision: number;
  pendingRevision: number;
  pendingSource: (() => readonly PendingRows[]) | null;
}

const insideOf = (store: TablesStore): Inside => store as unknown as Inside;
const tableInsideOf = (table: RowTable): TableInside => table as unknown as TableInside;

/** What the checks to make are */
export interface DerivedChecks {
  /**
   * Whether the heavy checks are made too (true when omitted): the searches of the boxes of the
   * rows, and the places of the rows of the parts of the deltas the tables keep, made again. Without
   * them, the order is made again of the places of the parts the tables keep (themselves checked by
   * the heavy checks)
   */
  readonly heavy?: boolean;
  /**
   * What is compared of what the tables read of their orders (`every` when omitted): every read
   * (`every`: the rows, the items and the members of every group read in windows from the first to
   * the last, and the whole order and the items), the three numbers and a window of the rows and
   * one of the items about the middle of them (`sampled`, `checkSampled`), or nothing (`none`)
   */
  readonly orders?: 'every' | 'sampled' | 'none';
}

/**
 * Throws when what the tables derive of their rows is not what their rows make: the copies of the
 * state of the rows, the order of the rows of the tables and their items, the searches of the
 * boxes of the rows, and the groups deleted and the keys kept that nothing names
 */
export function checkDerived(store: TablesStore, checks: DerivedChecks = {}): void {
  const heavy = checks.heavy !== false;
  checkStateCopies(store);
  const orders = checks.orders ?? 'every';
  if (orders !== 'none') checkKeptOrders(store, heavy, orders === 'every');
  if (heavy) checkSearches(store);
  checkGroupsNamed(store);
}

/** The new rows read before their groups are taken in, as their creations hold them when built */
function readingsOf(store: TablesStore): CreationReading[] {
  const out: CreationReading[] = [];
  for (const creation of insideOf(store).newRows.creations) {
    if (creation.reading) out.push(creation.reading);
  }
  return out;
}

/**
 * Throws when a copy of the state of a row is not what the state of the row is made of, or when
 * what happened in the last operation is left in its record (not derived)
 */
export function checkStateCopies(store: TablesStore): void {
  const inside = insideOf(store);
  if (!inside.record.empty) throw new Error('RECORD what happened is left in the record');
  const ids = inside.places.ids;
  const stateByte = inside.states.stateByte;
  const check = (what: string, group: RowGroup, row: number, read: boolean): void => {
    const state = group.state[row];
    const handle = group.data.rows[row];
    if (group.gpuState[row] !== stateByte(state)) {
      throw new Error(`COPY the byte of ${handle} in ${what} is not made of its copy`);
    }
    if (!read) {
      if ((state & STATE_ELSEWHERE) === 0) {
        throw new Error(`COPY the copy of ${handle} in ${what} is read by nobody, not elsewhere`);
      }
      return;
    }
    const want = store.rowStateOf(group, row);
    if (state !== want) {
      throw new Error(`COPY the copy of ${handle} in ${what} is ${state}, not ${want}`);
    }
  };
  for (const table of inside.places.allTables) {
    for (let g = 0; g < table.groupCount; g++) {
      const group = table.groupAt(g);
      const data = group.data;
      for (let r = 0; r < data.length; r++) {
        const handle = data.rows[r];
        const placed = ids.mainGroup(handle) === group.handle && ids.mainRow(handle) === r;
        check(`the group ${group.handle} of ${table.tableId}`, group, r, placed);
      }
    }
    for (const part of table.delta.parts) {
      for (let r = 0; r < part.group.data.length; r++) {
        check(`a part of the delta of ${table.tableId}`, part.group, r, part.gone[r] === 0);
      }
    }
  }
  for (const reading of readingsOf(store)) {
    for (const row of reading.rows.values()) check('the new rows read', reading.group, row, true);
  }
  for (const copy of inside.swaps.versions.waiting.values()) {
    if (inside.places.rowGroup(copy.group.handle)?.group !== copy.group) continue;
    check(`a copy waiting in the group ${copy.group.handle}`, copy.group, copy.row, true);
  }
}

/**
 * The rows read outside the groups of a table, made again of its parts and its new rows: the
 * places of the rows of the parts made again too (`fresh`), or the ones the table keeps
 */
function extrasOf(table: RowTable, fresh = true): ReadExtras {
  const inside = tableInsideOf(table);
  return buildReadExtras(table, inside.pendingSource?.() ?? [], (part) =>
    fresh ? placesOfPart(table, part) : table.partPlaces(part),
  );
}

/**
 * The order of the rows of a table made again of its rows, as the tables make it: a row of a group
 * is read there when the copy of its state says so (`STATE_ELSEWHERE`), so the copies are to be
 * checked first (`checkStateCopies`, which compares that bit with where each handle is placed)
 */
function orderOf(table: RowTable, fresh = true): TableOrder {
  return orderOfRows(table, extrasOf(table, fresh));
}

/** Whether two lists hold the same values, one after the other */
function sameList(a: ArrayLike<unknown>, b: ArrayLike<unknown>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Whether two places of rows among the rows of the groups are the same */
function samePlaces(a: DeltaPlaces, b: DeltaPlaces): boolean {
  return sameList(a.groups, b.groups) && sameList(a.cuts, b.cuts);
}

/**
 * Throws when the order of the rows of a table, its items, the rows it reads outside its groups or
 * the places of the rows of a part of its delta, as it keeps them, are not the ones made again; the
 * copies of the states, which the order is made of, are checked first (`checkStateCopies`)
 */
export function checkOrders(store: TablesStore): void {
  checkStateCopies(store);
  checkKeptOrders(store, true, true);
}

/** The sizes of the windows the reads of a table are read in, one after the other */
const WINDOWS = [1, 7, 4_096];

/**
 * What a read of a window of a table gives, read in windows of the sizes of `WINDOWS` one after
 * the other from the first, and once more past the last of `total`: the windows joined, null
 * when a window past the last held anything
 */
function readInWindows<T>(
  total: number,
  read: (start: number, count: number) => T,
  lengthOf: (got: T) => number,
  add: (got: T) => void,
): boolean {
  let start = 0;
  for (let i = 0; start < total; i++) {
    const got = read(start, WINDOWS[i % WINDOWS.length]);
    const length = lengthOf(got);
    if (length === 0) break;
    add(got);
    start += length;
  }
  return lengthOf(read(Math.max(start, total), WINDOWS[1])) === 0;
}

/** The rows of a view of a table read in windows (null when a window past the last held some) */
function rowsInWindows(view: TableView, total: number): number[] | null {
  const out: number[] = [];
  const ended = readInWindows(
    total,
    (start, count) => view.listRowRefs(start, count),
    (got) => got.length,
    (got) => {
      out.push(...got);
    },
  );
  return ended ? out : null;
}

/** The items of a view of a table read in windows (null when a window past the last held some) */
function itemsInWindows(
  view: Pick<TableView, 'listItems'>,
  total: number,
): { types: number[]; refs: number[] } | null {
  const types: number[] = [];
  const refs: number[] = [];
  const ended = readInWindows(
    total,
    (start, count) => view.listItems(start, count),
    (got) => got.types.length,
    (got) => {
      types.push(...got.types);
      refs.push(...got.refs);
    },
  );
  return ended ? { types, refs } : null;
}

/**
 * Throws when the number of the members of a group a view of a table reads, or its members read
 * in windows, are not the members of the group of the items made of its rows: for every group the
 * rows name or the tables hold
 */
function checkMembers(
  store: TablesStore,
  view: Pick<TableView, 'countGroupMembers' | 'listGroupMembers'>,
  made: Pick<TableItems, 'members'>,
  name: string,
): void {
  const groups = new Set<GroupRef>(made.members.keys());
  for (const entry of store.groups.keyList()) groups.add(entry.group);
  for (const group of groups) {
    const want = made.members.get(group) ?? NO_MEMBERS;
    const count = view.countGroupMembers(group);
    const members: number[] = [];
    const ended = readInWindows(
      want.length,
      (start, n) => view.listGroupMembers(group, start, n),
      (got) => got.length,
      (got) => {
        members.push(...got);
      },
    );
    if (count !== want.length || !ended || !sameList(members, want)) {
      throw new Error(
        `ORDER the items of ${name} read hold other members of the group ${group} than its rows`,
      );
    }
  }
}

/** The members of a group no row names */
const NO_MEMBERS = new Int32Array(0);

/**
 * As `checkOrders`, the copies of the states checked before: the places of the rows of the parts
 * made again too (`fresh`), or the ones the table keeps. What a table reads (its numbers, its rows
 * and its items read in windows, the members of every group, its whole order and its items) is
 * compared with the order and the items made of its rows, for every table; and the rows it reads
 * outside its groups, as it keeps them, with the ones made again
 */
function checkKeptOrders(store: TablesStore, fresh: boolean, every: boolean): void {
  for (const table of insideOf(store).places.allTables) {
    const inside = tableInsideOf(table);
    const name = table.tableId;
    if (fresh) checkPartPlaces(table);
    const order = orderOf(table, fresh);
    const made = itemsOfOrder(order);
    const written = itemsWritten(store, table, order, made);
    const view = store.tableView(name) as TableView;
    if (every) checkEveryRead(store, table, view, order, made, written);
    else checkSampled(table, view, order, written, name);
    const at = inside.extrasAt;
    const extras = inside.extras;
    const extrasKept =
      !!extras &&
      at.revision === inside.revision &&
      at.delta === table.delta.revision &&
      at.keys === table.groupKeys.revision &&
      at.pending === inside.pendingRevision &&
      at.versions === extras.sources.reduce((sum, group) => sum + group.orderVersion, 0);
    if (extras && extrasKept) {
      const again = extrasOf(table, fresh);
      if (
        !sameList(extras.groups, again.groups) ||
        !sameList(extras.rows, again.rows) ||
        !samePlaces(extras.places, again.places)
      ) {
        throw new Error(`ORDER the rows ${name} reads outside its groups kept are not its rows`);
      }
    }
  }
}

/**
 * The items of a table in the order written: the ones made of its rows, sorted by the keys last
 * written of the groups, while a key of a group of the table waits for the reorder of its members
 */
function itemsWritten(
  store: TablesStore,
  table: RowTable,
  order: TableOrder,
  made: TableItems,
): TableItems {
  const written = store.writtenOrders;
  if (![...written.keys()].some((group) => store.groups.tableOf(group) === table.tableId)) {
    return made;
  }
  const rowKeys = new Map<number, [string, string]>();
  for (let i = 0; i < order.handles.length; i++) {
    const { data } = order.groups[i];
    const row = order.rows[i];
    rowKeys.set(order.handles[i], [utf8String(data.keys, row), utf8String(data.ids, row)]);
  }
  const items = Array.from(made.kinds, (kind, i) => {
    const handle = made.handles[i];
    const key =
      kind === ITEM_GROUP
        ? [store.getGroupKey(handle) ?? '', store.groups.idOf(handle) ?? '']
        : (rowKeys.get(handle) ?? ['', '']);
    return { kind, handle, key: key.map((text) => Buffer.from(text)) };
  });
  items.sort((a, b) => Buffer.compare(a.key[0], b.key[0]) || Buffer.compare(a.key[1], b.key[1]));
  return {
    ...made,
    kinds: Uint8Array.from(items, (item) => item.kind),
    handles: Int32Array.from(items, (item) => item.handle),
  };
}

/**
 * Throws when what a table reads of its order is not the order and the items made of its rows:
 * every group's members (read before anything else of the table is), the rows and the items read
 * in windows from the first to the last, its numbers, its whole order and its items
 *
 * @param made The items made of its rows, in the order of its rows
 * @param written The same in the order written (`itemsWritten`), which its views read
 */
function checkEveryRead(
  store: TablesStore,
  table: RowTable,
  view: TableView,
  order: TableOrder,
  made: TableItems,
  written: TableItems,
): void {
  const name = table.tableId;
  checkMembers(store, view, made, name);
  const rows = rowsInWindows(view, order.handles.length);
  const whole = table.rowOrder();
  if (
    view.rowCountWithDeleted !== order.handles.length ||
    !rows ||
    !sameList(rows, order.handles) ||
    !sameList(whole.handles, order.handles) ||
    !sameList(whole.groups, order.groups) ||
    !sameList(whole.rows, order.rows)
  ) {
    throw new Error(`ORDER the order of ${name} read is not the order of its rows`);
  }
  const items = itemsInWindows(view, made.kinds.length);
  const all = table.itemsOf();
  const members = [...all.members].every(([group, list]) => {
    const other = made.members.get(group);
    return !!other && sameList(list, other);
  });
  if (
    view.rowCount !== made.rowCount ||
    view.itemCount !== made.kinds.length ||
    !items ||
    !sameList(items.types, written.kinds) ||
    !sameList(items.refs, written.handles) ||
    !sameList(all.kinds, made.kinds) ||
    !sameList(all.handles, made.handles) ||
    all.rowCount !== made.rowCount ||
    all.members.size !== made.members.size ||
    !members
  ) {
    throw new Error(`ORDER the items of ${name} read are not the items of its rows`);
  }
  checkListed(store, table, view.listed, order, written);
}

/**
 * The items and the members of the groups of a table in its order listed, made of its items and
 * the copies of the states of its rows: an item outside a group left out by the state of its row,
 * a group by the bits it gives its members, a member by the state of its row
 */
function listedOf(
  table: RowTable,
  order: TableOrder,
  made: TableItems,
): Pick<TableItems, 'kinds' | 'handles' | 'members'> {
  const mask = table.unlistedMask;
  const states = new Map<number, number>();
  for (let i = 0; i < order.handles.length; i++) {
    states.set(order.handles[i], order.groups[i].state[order.rows[i]]);
  }
  const listed = (handle: number): boolean => ((states.get(handle) ?? 0) & mask) === 0;
  const kinds: number[] = [];
  const handles: number[] = [];
  for (let i = 0; i < made.kinds.length; i++) {
    const handle = made.handles[i];
    const kept =
      made.kinds[i] === ITEM_GROUP ? (table.memberStatesOf(handle) & mask) === 0 : listed(handle);
    if (!kept) continue;
    kinds.push(made.kinds[i]);
    handles.push(handle);
  }
  const members = new Map<number, Int32Array>();
  for (const [group, list] of made.members) members.set(group, list.filter(listed));
  return { kinds: Uint8Array.from(kinds), handles: Int32Array.from(handles), members };
}

/**
 * Throws when what a table reads of its order listed (its number of items, its items read in
 * windows, the members of every group) is not its items and members made of its rows with what
 * holds a bit of `unlistedMask` left out
 */
function checkListed(
  store: TablesStore,
  table: RowTable,
  listed: TableListedView,
  order: TableOrder,
  made: TableItems,
): void {
  const name = table.tableId;
  const want = listedOf(table, order, made);
  checkMembers(store, listed, want, `${name} listed`);
  const items = itemsInWindows(listed, want.kinds.length);
  if (
    listed.itemCount !== want.kinds.length ||
    !items ||
    !sameList(items.types, want.kinds) ||
    !sameList(items.refs, want.handles)
  ) {
    throw new Error(`ORDER the items of ${name} listed read are not the items of its rows`);
  }
}

/** The rows and the items of the windows `checkSampled` reads */
const SAMPLED = 7;

/** The first of the window of `SAMPLED` that `checkSampled` reads of `total` entries */
function sampledStart(total: number): number {
  return Math.max(0, Math.floor(total / 2) - (SAMPLED >> 1));
}

/**
 * Throws when the numbers of a table, or a window of its rows and one of its items about the
 * middle of them, are not the ones of the order and the items made of its rows; and the same of
 * its items listed
 */
function checkSampled(
  table: RowTable,
  view: TableView,
  order: TableOrder,
  made: TableItems,
  name: string,
): void {
  const total = order.handles.length;
  const at = sampledStart(total);
  const rows = view.listRowRefs(at, SAMPLED);
  if (
    view.rowCountWithDeleted !== total ||
    !sameList(rows, order.handles.subarray(at, at + SAMPLED))
  ) {
    throw new Error(`ORDER the order of ${name} read is not the order of its rows`);
  }
  const from = sampledStart(made.kinds.length);
  const items = view.listItems(from, SAMPLED);
  if (
    view.rowCount !== made.rowCount ||
    view.itemCount !== made.kinds.length ||
    !sameList(items.types, made.kinds.subarray(from, from + SAMPLED)) ||
    !sameList(items.refs, made.handles.subarray(from, from + SAMPLED))
  ) {
    throw new Error(`ORDER the items of ${name} read are not the items of its rows`);
  }
  const want = listedOf(table, order, made);
  const start = sampledStart(want.kinds.length);
  const listed = view.listed.listItems(start, SAMPLED);
  if (
    view.listed.itemCount !== want.kinds.length ||
    !sameList(listed.types, want.kinds.subarray(start, start + SAMPLED)) ||
    !sameList(listed.refs, want.handles.subarray(start, start + SAMPLED))
  ) {
    throw new Error(`ORDER the items of ${name} listed read are not the items of its rows`);
  }
}

/** Throws when the places of the rows of a part of the delta of a table kept are not its own */
function checkPartPlaces(table: RowTable): void {
  const key = `${tableInsideOf(table).revision}:${table.groupKeys.keysRevision}`;
  for (const part of table.delta.parts) {
    if (!part.places || part.placesKey !== key) continue;
    if (!samePlaces(part.places, placesOfPart(table, part))) {
      throw new Error(
        `ORDER the places of a part of the delta of ${table.tableId} kept are not its own`,
      );
    }
  }
}

/** The box of a row read and not deleted (null for none), as the index holds it */
function boxOf(store: TablesStore, place: RowPlace): Float64Array | null {
  if ((place.group.data.flags[place.row] & ROW_FLAG_DELETED) !== 0) return null;
  const out = new Float64Array(4);
  return store.rowBoxAt(place, out) ? out : null;
}

/** Whether two boxes meet (their edges included) */
function meets(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  return a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
}

/** The most boxes of rows a table is searched by, besides every box */
const SEARCHES = 6;

/**
 * Throws when a search of the boxes of the rows of a table does not find the rows read and not
 * deleted whose boxes meet the box searched, in the order of the table: searched by every box,
 * and by the boxes of some of its rows
 */
export function checkBoxes(store: TablesStore): void {
  checkStateCopies(store);
  checkSearches(store);
}

/** As `checkBoxes`, the copies of the states checked before */
function checkSearches(store: TablesStore): void {
  for (const table of insideOf(store).places.allTables) {
    const order = orderOf(table);
    const rows: Array<{ handle: RowRef; box: Float64Array }> = [];
    for (let i = 0; i < order.handles.length; i++) {
      const box = boxOf(store, { table, group: order.groups[i], row: order.rows[i] });
      if (box) rows.push({ handle: order.handles[i], box });
    }
    const searches: Array<ArrayLike<number>> = [[-1e300, -1e300, 1e300, 1e300]];
    const step = Math.max(1, Math.floor(rows.length / SEARCHES));
    for (let i = 0; i < rows.length && searches.length <= SEARCHES; i += step) {
      searches.push(rows[i].box);
    }
    for (const search of searches) {
      const want = rows.filter((row) => meets(row.box, search)).map((row) => row.handle);
      const got: RowRef[] = [];
      store.searchRowBoxes(table, search[0], search[1], search[2], search[3], (group, row) => {
        got.push(group.data.rows[row]);
      });
      if (!sameList(got, want)) {
        throw new Error(
          `BOXES a search of ${table.tableId} found ${got.slice(0, 6)}, not ${want.slice(0, 6)}`,
        );
      }
    }
  }
}

/** Whether a row a table holds names a group: a row of its groups, its delta or its creations */
function namesGroup(store: TablesStore, table: RowTable, group: GroupRef): boolean {
  if (table.delta.names(group)) return true;
  for (const creation of insideOf(store).newRows.creations) {
    if (creation.table === table && creation.names(group)) return true;
  }
  for (let g = 0; g < table.groupCount; g++) {
    if (table.groupAt(g).data.groups.includes(group)) return true;
  }
  return false;
}

/**
 * Throws when a group deleted is kept while no row names it, no token keeps it and no table keeps
 * its key, or when a table keeps the key of a group none of its rows names
 */
export function checkGroupsNamed(store: TablesStore): void {
  const inside = insideOf(store);
  for (const group of inside.orders.deletedGroups) {
    if (inside.kept.keepsGroup(group) || store.groups.keepersOf(group).size > 0) continue;
    const table = store.rowTable(store.groups.tableOf(group) ?? '');
    if (table && namesGroup(store, table, group)) continue;
    throw new Error(`GROUPS the group ${group} is kept deleted, and nothing names it`);
  }
  for (const table of inside.places.allTables) {
    const kept = (table.groupKeys as unknown as { kept: ReadonlyMap<GroupRef, unknown> }).kept;
    for (const group of kept.keys()) {
      if (!namesGroup(store, table, group)) {
        throw new Error(`GROUPS ${table.tableId} keeps the key of ${group}, and no row names it`);
      }
    }
  }
}

/** What the revision of the tables changes with, as it is at a time */
export interface RevisionView {
  readonly revision: number;
  /** By table: the rows read in their order, the copies of their states and their boxes */
  readonly tables: ReadonlyMap<string, string>;
}

/** What the revision of the tables changes with, now */
export function takeRevisionView(store: TablesStore): RevisionView {
  const tables = new Map<string, string>();
  for (const table of insideOf(store).places.allTables) {
    const order = orderOf(table);
    const parts: string[] = [];
    for (let i = 0; i < order.handles.length; i++) {
      const group = order.groups[i];
      const row = order.rows[i];
      const box = boxOf(store, { table, group, row });
      parts.push(`${order.handles[i]}:${group.state[row]}:${box ? box.join(',') : '-'}`);
    }
    tables.set(table.tableId, parts.join(' '));
  }
  return { revision: store.revision, tables };
}

/**
 * Throws when the order of a table, the copies of the state of the rows it reads or their boxes
 * changed since a view of them, and the revision did not
 */
export function checkRevision(before: RevisionView, store: TablesStore): void {
  if (store.revision !== before.revision) return;
  checkStateCopies(store);
  const after = takeRevisionView(store);
  for (const tableId of new Set([...before.tables.keys(), ...after.tables.keys()])) {
    if ((before.tables.get(tableId) ?? '') !== (after.tables.get(tableId) ?? '')) {
      throw new Error(`REVISION the rows read of ${tableId} changed, and the revision did not`);
    }
  }
}

/**
 * Throws when nothing waits (no version pending or due, no group to be looked
 * at, no new rows to take in, no row of a delta to take, no table to count or group to cut again)
 * and the users of the styles the tables keep are not the rows of the row groups and of the parts
 * of the deltas, a reference waits to be freed, or the row groups of a table are not its live rows
 * cut at once (`checkPageCuts`). Nothing is checked while something waits: whether work is left once it was done is for the caller to see
 */
export function checkSettled(store: TablesStore): void {
  const inside = insideOf(store);
  const versions = inside.swaps.versions;
  if (versions.pending.size > 0 || versions.due.size > 0 || versions.recutDue.size > 0) return;
  if (inside.swaps.groupsToSee.size > 0) return;
  if (inside.newRows.creations.length > 0 || inside.newRows.adoptions.length > 0) return;
  if (inside.pageFills.hasWork) return;
  if (inside.places.allTables.some((table) => table.delta.hasFoldable())) return;
  if (inside.kept.goneHandles.size > 0) {
    throw new Error(`SETTLED ${inside.kept.goneHandles.size} references wait to be freed`);
  }
  const uses = new Map<number, number>();
  const count = (group: RowGroup): void => {
    const kept = inside.definition.keptNumbers(group.data);
    if (!kept) return;
    for (const number of kept) uses.set(number, (uses.get(number) ?? 0) + 1);
  };
  for (const table of inside.places.allTables) {
    for (let g = 0; g < table.groupCount; g++) count(table.groupAt(g));
    for (const part of table.delta.parts) count(part.group);
  }
  const styles = inside.styles;
  // The numbers run from 1 (0, no value, is used by no row)
  for (let number = 1; number < styles.numberLimit; number++) {
    const want = uses.get(number) ?? 0;
    if (styles.usesOf(number) !== want) {
      throw new Error(
        `SETTLED the style ${number} has ${styles.usesOf(number)} users, not ${want}`,
      );
    }
  }
  checkPageDimensionsLeft(store);
  checkPageCuts(store);
}

/**
 * Throws when a row group holds a dimension of points that none of its rows with a shape has: a
 * page of a table has the dimensions of its rows together, and no other
 */
function checkPageDimensionsLeft(store: TablesStore): void {
  const { definition, places, styles, kept } = insideOf(store);
  for (const table of places.allTables) {
    for (let g = 0; g < table.groupCount; g++) {
      const group = table.groupAt(g);
      const { data } = group;
      let rows = 0;
      for (let r = 0; r < data.length; r++) {
        const handle = data.rows[r];
        // A copy nobody reads, and a deleted row nothing keeps, are left out of the next version
        const read = places.ids.mainGroup(handle) === group.handle;
        const dropped = (data.flags[r] & ROW_FLAG_DELETED) !== 0 && !kept.keeps(handle);
        if (!read || dropped || !hasShapeInPage(data, r)) continue;
        rows |= definition.dimensions?.ofRow(data, r, styles) ?? 0;
      }
      const page = pageDimensionBits(data);
      if (page !== rows) {
        throw new Error(
          `SETTLED the group ${g} of ${table.tableId} has points of ${dimensionsOfBits(page)}, its rows of ${dimensionsOfBits(rows)}`,
        );
      }
    }
  }
}

/**
 * Throws when the row groups of a table are not the pages of its live rows cut at once by
 * `pageCuts` (around the targets of `pageWork`): each group holds the live rows of one page, in
 * their order, and there is a group per page (one for a table without a live row); or when a
 * group of a table of more than one, but the last, is below half of a target (the last page of a
 * table is the rows after its last cut, whatever their size). A row is live when it is not
 * deleted, and is read in its group (not elsewhere, nor from the delta). Its coordinates are read
 * of its geometry where it is read (what was written in place included)
 */
export function checkPageCuts(store: TablesStore): void {
  const { targetRows, targetVertices } = pageWork;
  for (const table of insideOf(store).places.allTables) {
    const count = table.groupCount;
    if (count === 0) continue;
    const { rows, coordinates, ends, cuts } = livePagesOf(store, table);
    for (let g = 0; g < count - 1; g++) {
      if (
        rows[g] < targetRows * PAGE_MIN_SHARE &&
        coordinates[g] < targetVertices * PAGE_MIN_SHARE
      ) {
        throw new Error(
          `CUTS the group ${g} of ${count} of ${table.tableId} holds ${rows[g]} live rows and ${coordinates[g]} coordinates, below half of a target`,
        );
      }
    }
    if (cuts.join() !== ends.join()) {
      throw new Error(
        `CUTS the groups of ${table.tableId} end at the live rows ${ends.join()}, the rows cut at once at ${cuts.join()}`,
      );
    }
  }
}

/**
 * The live rows of each group of a table, counted as `checkPageCuts` counts them: their number
 * and coordinates in each group, the number of live rows at the end of each group, and the ends
 * of the pages of them all cut at once (`[0]` for none)
 */
export function livePagesOf(
  store: TablesStore,
  table: RowTable,
): { rows: number[]; coordinates: number[]; ends: number[]; cuts: number[] } {
  const inside = insideOf(store);
  const ids = inside.places.ids;
  const vertices: number[] = [];
  const hashes: number[] = [];
  const rows: number[] = [];
  const coordinates: number[] = [];
  const ends: number[] = [];
  for (let g = 0; g < table.groupCount; g++) {
    const group = table.groupAt(g);
    const data = group.data;
    let live = 0;
    let sum = 0;
    for (let r = 0; r < data.length; r++) {
      if ((data.flags[r] & ROW_FLAG_DELETED) !== 0) continue;
      const handle = data.rows[r];
      if (ids.mainGroup(handle) !== group.handle || ids.deltaTable(handle) >= 0) continue;
      const at = geometryAt(group, r);
      let counted = 0;
      if (at) {
        counted = at.reader.vertexStart(at.at + 1) - at.reader.vertexStart(at.at);
      }
      vertices.push(counted);
      hashes.push(data.idHashes[r]);
      live++;
      sum += counted;
    }
    rows.push(live);
    coordinates.push(sum);
    ends.push(vertices.length);
  }
  const cut = pageCuts(
    { length: vertices.length, vertices, hashes, live: null },
    pageWork.targetRows,
    pageWork.targetVertices,
    'tableEnd',
  );
  return { rows, coordinates, ends, cuts: cut.length === 0 ? [0] : [...cut] };
}
