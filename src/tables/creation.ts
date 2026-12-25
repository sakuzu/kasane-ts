// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The new rows of a table built into row groups of their own (`Creation`): the rows of a run of
 * keys gathered over the writes that continue it, read from their inputs until their groups are
 * taken in
 */

import type { Shape } from '@sakuzu/tabane';
import { byteColumnFromStrings, utf8String } from '@sakuzu/tabane/columns';
import type { PageCutHead } from '../row-blocks/page-cuts.js';
import type { PageCount, RowInput } from '../row-blocks/row-group-builder.js';
import type { PageData } from '../row-blocks/row-group-types.js';
import type { RowKeySource } from '../row-blocks/row-keys.js';
import { shapePointCount } from '../row-blocks/row-shape.js';
import type { PendingRows, RowTable } from './row-table.js';
import type { TableDefinition } from './table-definition.js';
import type { GroupRef, RowRef } from './types.js';
import { hasOwnKey } from './value-checks.js';
import { creationWork } from './work-counts.js';

/**
 * A row of a patch that comes into the delta of a table
 *
 * @internal
 */
export interface DeltaInput {
  readonly handle: RowRef;
  readonly input: RowInput;
}

/**
 * A new row of a creation, with what its rows are cut by (`pageCuts`), counted once as it comes in
 *
 * @internal
 */
export interface CreationRow extends DeltaInput {
  /** The number of its coordinates, as the builder counts them */
  readonly vertices: number;
  /** The hash of its id, as the builder makes it (`Page.idHashes`) */
  readonly hash: number;
}

/** The rows of a creation built to be read */
export interface CreationReading extends PendingRows {
  /** The row of each row that is not gone, by its handle */
  readonly rows: Map<RowRef, number>;
  /** Made when the first row leaves */
  gone: Uint8Array | null;
  /**
   * The rows of its creation it is built of (`Creation.rows`, the list itself): a row that leaves
   * the creation puts its rows in a new list, and rows that come are added to the list
   */
  readonly built: readonly CreationRow[];
  /**
   * The targets of a page and the head of its creation its rows were counted at as pages, as they
   * were built (the targets and the head of then)
   */
  readonly count: PageCount;
  /**
   * The number of pages its rows are cut into at its count, counted by the builder that built them
   * as the builder of the main thread cuts them (`TablePageBuilder.pagesCounted`)
   */
  readonly pages: number;
  /**
   * Its rows taken as the row group of its creation (`NewRows.readingAsPage`): the numbers of the
   * styles they hold, counted for them when they were built, are the group's then (`Adoption.held`),
   * not let go of when they are dropped
   */
  taken: boolean;
}

/**
 * New rows of a table built into row groups of their own: a run of keys no
 * row of the table is within, at a place between two groups (or before the first, after the
 * last), gathered over the writes that continue it
 */
export class Creation {
  /**
   * Its rows in the order of their keys, with the ones taken out since they were last left (`rows`
   * leaves those out): rows are added to it, and it is made again when rows leave it or are set
   */
  private held: CreationRow[] = [];
  /**
   * The inputs of the rows taken out and still held (none: null): the rows themselves, as their
   * handles may be given to new rows before they leave
   */
  private taken: Set<RowInput> | null = null;
  /** The input of each of its rows not taken out, by its handle (kept as its rows change) */
  private inputs = new Map<RowRef, RowInput>();
  /**
   * The ids of its rows that left it, written or forgotten, since its groups were handed to be
   * built, by their handles (none: null): the groups built hold them, and leave them out when they
   * are taken in
   */
  written: Map<RowRef, string> | null = null;
  /**
   * The live rows of the delta before its first row, when no row group of its table is before it
   * (`PageCutHead`): its rows are cut after them, as the rows of the table are cut from its head.
   * Counted once, when it begins; given to the first creation cut out of it, and dropped once rows
   * are cut out of it (the rest then begins at a ready cut) and once it ends. None: its rows are
   * cut from its first
   */
  head: PageCutHead | null = null;
  /** The frames since a row was added */
  idle = 0;
  /**
   * Cut out of a creation gathering (`NewRows.cutGathered`), or refused by the Worker: it is built
   * from the next frame, and no write continues it
   */
  cutOut = false;
  /** Refused by the Worker of the host: it is built on the main thread (`NewRows.advance`) */
  refused = false;
  /**
   * Gathering rows, being built in a Worker, built and queued to be taken in, or ended (taken
   * in, or put in the delta)
   */
  status: 'gathering' | 'building' | 'queued' | 'done' = 'gathering';
  /** The number of its row groups queued and not taken in yet */
  queued = 0;
  /**
   * Its rows not taken in yet, built to be read (not drawn) until they are: made when first read
   * after they are dropped (`dropReading`). A row that leaves them meanwhile is marked gone
   * (`leaveReading`), and they are not built again for it
   */
  reading: CreationReading | null = null;
  /** The number of its rows, and of the keys of its ends, that name each group */
  private readonly named = new Map<GroupRef, number>();

  /**
   * @param table Its table
   * @param firstKeys The keys of its first row
   * @param lastKeys The keys of its last row
   * @param onUnnamed Told of the groups nothing of it names any more
   */
  constructor(
    readonly table: RowTable,
    private firstKeys: RowKeySource,
    private lastKeys: RowKeySource,
    private readonly onUnnamed: (group: GroupRef) => void,
  ) {
    this.countIn(firstKeys.groups[0]);
    this.countIn(lastKeys.groups[0]);
  }

  /** The keys of its first row: they name the group it was in wherever the row is now */
  get first(): RowKeySource {
    return this.firstKeys;
  }

  set first(keys: RowKeySource) {
    const before = this.firstKeys;
    this.firstKeys = keys;
    this.countIn(keys.groups[0]);
    this.countOut(before.groups[0]);
  }

  /** The keys of its last row: they name the group it was in wherever the row is now */
  get last(): RowKeySource {
    return this.lastKeys;
  }

  set last(keys: RowKeySource) {
    const before = this.lastKeys;
    this.lastKeys = keys;
    this.countIn(keys.groups[0]);
    this.countOut(before.groups[0]);
  }

  /** Whether a row of it, or the key of one of its ends, names a group */
  names(group: GroupRef): boolean {
    return this.named.has(group);
  }

  /** Nothing of it names a group any more: it ends */
  leaveGroups(): void {
    const groups = [...this.named.keys()];
    this.named.clear();
    for (const group of groups) this.onUnnamed(group);
  }

  private countIn(group: GroupRef | undefined): void {
    if (group !== undefined && group >= 0) this.named.set(group, (this.named.get(group) ?? 0) + 1);
  }

  private countOut(group: GroupRef | undefined): void {
    if (group === undefined || group < 0) return;
    const count = (this.named.get(group) ?? 0) - 1;
    if (count > 0) this.named.set(group, count);
    else if (this.named.delete(group)) this.onUnnamed(group);
  }

  /**
   * Its rows not taken in yet, in the order of their keys (the rows of a write that continues it
   * follow its rows). The rows taken out since they were last read leave here, all together: the
   * rows kept are made first and put in at once, so that a throw while they are made leaves every
   * row read
   */
  get rows(): readonly CreationRow[] {
    this.leaveTaken();
    return this.held;
  }

  set rows(rows: CreationRow[]) {
    const inputs = new Map<RowRef, RowInput>();
    creationWork.rowsRead += rows.length;
    for (const row of rows) inputs.set(row.handle, row.input);
    const before = this.inputs;
    this.held = rows;
    this.taken = null;
    this.inputs = inputs;
    for (const input of inputs.values()) this.countIn(input.group);
    for (const input of before.values()) this.countOut(input.group);
  }

  /** The number of its rows not taken in yet, read of none of them */
  get size(): number {
    return this.held.length - (this.taken?.size ?? 0);
  }

  /** Adds a row, after its rows in the order of their keys */
  add(row: CreationRow): void {
    this.held.push(row);
    this.inputs.set(row.handle, row.input);
    this.countIn(row.input.group);
  }

  /** The input of a row of it (undefined for a row it does not hold), read of no other row */
  inputOf(handle: RowRef): RowInput | undefined {
    const input = this.inputs.get(handle);
    if (input) creationWork.rowsRead++;
    return input;
  }

  /**
   * Takes a row out by its handle (a row of a group of its rows taken in, a row written, or a row
   * whose id is forgotten): it leaves the rows when they are next read, or once more than half of
   * the rows held are taken out, so that only the rows taken out are read until then
   */
  takeOut(handle: RowRef): void {
    const input = this.inputs.get(handle);
    if (!input) return;
    this.inputs.delete(handle);
    this.countOut(input.group);
    if (!this.taken) this.taken = new Set();
    this.taken.add(input);
    if (this.taken.size * 2 > this.held.length) this.leaveTaken();
  }

  /** The rows taken out leave the rows held, all together */
  private leaveTaken(): void {
    const taken = this.taken;
    if (!taken) return;
    const held = this.held;
    creationWork.rowsRead += held.length;
    this.held = held.filter((row) => !taken.has(row.input));
    this.taken = null;
  }
}

/** A row group given to `adopt`, or built of new rows, waiting to be taken in */
export interface Adoption {
  readonly table: RowTable;
  readonly data: PageData;
  /** The new rows written the group is built of (put in the delta when it cannot be taken in) */
  readonly creation: Creation;
  /**
   * The rows of its creation built to be read, taken as its group (`CreationReading.taken`): the
   * numbers of the styles it holds are counted for it until it is taken in or dropped
   */
  readonly held?: boolean;
}

/**
 * The number of coordinates of a new row, which the rows are cut into pages by, read of its shape
 * without building it (as the builder counts them)
 */
export function inputVertexCount(definition: TableDefinition, input: RowInput): number {
  const name = definition.inputColumns.shape;
  const shape = name === null ? undefined : (input.values[name] as Shape | undefined);
  return shape ? shapePointCount(shape) : 0;
}

/** The keys of the order of rows given to the builder */
export function keySourceOf(inputs: readonly RowInput[]): RowKeySource {
  return {
    ids: byteColumnFromStrings(inputs.map((input) => input.id)),
    keys: byteColumnFromStrings(inputs.map((input) => input.key)),
    groups: Int32Array.from(inputs, (input) => input.group ?? -1),
  };
}

/** The keys of one row of a source, as a source of one row */
export function oneKey(keys: RowKeySource, row: number): RowKeySource {
  return {
    ids: byteColumnFromStrings([utf8String(keys.ids, row)]),
    keys: byteColumnFromStrings([utf8String(keys.keys, row)]),
    groups: Int32Array.of(keys.groups[row]),
  };
}

/**
 * Adds the keys a new row given as the builder takes it holds in the `struct` column (none for a
 * row deleted, unless `deleted`): the keys of its object whose values are not undefined
 */
export function addKeysOfInput(
  input: RowInput,
  column: string,
  found: Set<string>,
  deleted = false,
): void {
  if (input.deleted === true && !deleted) return;
  const values = input.values[column] as Readonly<Record<string, unknown>> | undefined;
  if (!values) return;
  for (const key in values) {
    if (hasOwnKey(values, key) && values[key] !== undefined) {
      found.add(key);
    }
  }
}
