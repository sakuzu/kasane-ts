// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The deletions kept and the rows let go of (`KeptDeletions`): the deleted rows and groups a token
 * of this client keeps (`TablesWriteOptions.restoreToken`) until it is let go of
 * (`TablesWriter.release`), so that they can be written back as they were; the deleted rows whose
 * ids are forgotten (`TablesWriter.forgetIds`) until their rows are gone; and the handles of the
 * rows gone while versions were pending, freed once those versions ended. A row group leaves out
 * of its next version only the deleted rows no token keeps
 */

import { ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import type { RowGroup } from './row-group.js';
import type { RowPlaces } from './row-places.js';
import type { RowValues } from './row-values.js';
import type { StateCopies } from './state-copies.js';
import type { TableRecord } from './table-record.js';
import type { GroupRef, RowRef } from './types.js';
import { swapWork } from './work-counts.js';

/** What the deletions kept read of the parts of the tables built on them, and tell them */
export interface KeptHooks {
  /**
   * Whether a row is one of the new rows written and read from them until their groups are taken
   * in (its handle is not freed while it is)
   */
  readonly isNew: (handle: RowRef) => boolean;
  /** The number of the oldest version pending (undefined: none is) */
  readonly oldestVersion: () => number | undefined;
  /** The number of the version started last */
  readonly lastVersion: () => number;
  /** Told the bits of the state of a handle freed, which go with it */
  readonly statesForgotten: (handle: RowRef, bits: number) => void;
}

/** What a write that deletes no row keeps (shared) */
const NOTHING_KEPT: { readonly kept: boolean; readonly groups: ReadonlySet<RowGroup> } =
  Object.freeze({ kept: false, groups: new Set<RowGroup>() });

/** The deleted rows and groups the tokens of this client keep, and the rows let go of */
export class KeptDeletions {
  /**
   * The rows each deletion of this client keeps, by token, in the order the tokens were made (a
   * token that keeps groups only has no row)
   */
  private readonly retained = new Map<number, Set<RowRef>>();
  /** The token that keeps each deleted row kept */
  private readonly retainOf = new Map<RowRef, number>();
  /** The groups each deletion of this client keeps, by token */
  private readonly retainedGroups = new Map<number, Set<GroupRef>>();
  /** The token that keeps each deleted group kept */
  private readonly groupRetainOf = new Map<GroupRef, number>();
  private nextToken = 1;
  /** The deleted rows whose ids are forgotten, freed once their rows are gone */
  private readonly forgotten = new Set<RowRef>();
  /**
   * The handles of the rows gone while versions were pending, with the number of the version
   * started last then: freed once every version until it ended (`freeIfGone`)
   */
  private readonly goneHandles = new Map<RowRef, number>();

  /** @param onRelease `TablesOptions.onRelease` */
  constructor(
    private readonly places: RowPlaces,
    private readonly states: StateCopies,
    private readonly record: TableRecord,
    private readonly hooks: KeptHooks,
    private readonly onRelease: ((rows: Int32Array) => void) | undefined,
  ) {}

  /** A new token */
  createToken(): number {
    return this.nextToken++;
  }

  /** Whether a token keeps a deleted row */
  keeps(handle: RowRef): boolean {
    return this.retainOf.has(handle);
  }

  /** Whether a token keeps a deleted group */
  keepsGroup(group: GroupRef): boolean {
    return this.groupRetainOf.has(group);
  }

  /**
   * Keeps the rows a write deleted with its token, and takes the rows brought back or made again
   * out of the tokens that kept them. A row made again (a deleted row written without its
   * deletion, made a new row) is let go of by its token without being told (`onRelease`): it is a
   * row of the tables again
   *
   * @param madeAgain The deleted rows the write made again as new rows (only a write without
   *   `deleted` makes any)
   * @returns Whether the token keeps a row, and the row groups of the deleted rows it does not
   *   keep (which may be due for their next versions)
   */
  keepDeleted(
    patch: RowValues,
    token: number | undefined,
    madeAgain: readonly RowRef[],
  ): { readonly kept: boolean; readonly groups: ReadonlySet<RowGroup> } {
    for (const handle of madeAgain) this.unkeep(handle);
    const deleted = patch.deleted;
    if (!deleted) return NOTHING_KEPT;
    let kept = false;
    const groups = new Set<RowGroup>();
    for (let i = 0; i < patch.rows.length; i++) {
      const handle = patch.rows[i];
      const place = this.places.placeOf(handle);
      const isDeleted = !!place && (place.group.data.flags[place.row] & ROW_FLAG_DELETED) !== 0;
      if (deleted[i] && isDeleted && token !== undefined) {
        this.unkeep(handle);
        let set = this.retained.get(token);
        if (!set) {
          set = new Set();
          this.retained.set(token, set);
        }
        set.add(handle);
        this.retainOf.set(handle, token);
        kept = true;
        continue;
      }
      if (!isDeleted) this.unkeep(handle);
      else if (place) groups.add(place.group);
    }
    return { kept, groups };
  }

  /** Takes a row out of the token that keeps it */
  private unkeep(handle: RowRef): void {
    const token = this.retainOf.get(handle);
    if (token === undefined) return;
    this.retainOf.delete(handle);
    this.retained.get(token)?.delete(handle);
  }

  /**
   * Lets go of the rows and the groups a token keeps
   *
   * @returns The rows let go of, and their row groups (which may be due for their next versions)
   */
  releaseToken(token: number): {
    readonly rows: readonly RowRef[];
    readonly groups: ReadonlySet<RowGroup>;
  } {
    const rows: RowRef[] = [];
    const groups = new Set<RowGroup>();
    const set = this.retained.get(token);
    if (!set) return { rows, groups };
    this.retained.delete(token);
    this.releaseGroups(token);
    for (const handle of set) {
      if (this.retainOf.get(handle) !== token) continue;
      this.retainOf.delete(handle);
      rows.push(handle);
      const place = this.places.placeOf(handle);
      if (place) groups.add(place.group);
    }
    return { rows, groups };
  }

  /** Tells the user of the tables of the rows a token let go of (`TablesOptions.onRelease`) */
  tellReleased(rows: readonly RowRef[]): void {
    if (rows.length > 0) this.onRelease?.(Int32Array.from(rows));
  }

  /** Keeps a group deleted with a token */
  keepGroup(group: GroupRef, token: number): void {
    this.unkeepGroup(group);
    let set = this.retainedGroups.get(token);
    if (!set) {
      set = new Set();
      this.retainedGroups.set(token, set);
    }
    set.add(group);
    this.groupRetainOf.set(group, token);
    if (!this.retained.has(token)) this.retained.set(token, new Set());
  }

  /** Takes a group out of the token that keeps it */
  unkeepGroup(group: GroupRef): void {
    const token = this.groupRetainOf.get(group);
    if (token === undefined) return;
    this.groupRetainOf.delete(group);
    this.retainedGroups.get(token)?.delete(group);
  }

  /** Lets go of the groups a token keeps: the deleted ones no row names are taken out */
  private releaseGroups(token: number): void {
    const set = this.retainedGroups.get(token);
    if (!set) return;
    this.retainedGroups.delete(token);
    for (const group of set) {
      if (this.groupRetainOf.get(group) !== token) continue;
      this.groupRetainOf.delete(group);
      this.record.groupLetGo(group);
    }
  }

  /** Whether the id of the row of a handle is forgotten (the row is not freed yet) */
  isForgotten(handle: RowRef): boolean {
    return this.forgotten.size > 0 && this.forgotten.has(handle);
  }

  /**
   * The id of the row of a handle is forgotten (its id unlinked already): its handle is freed once
   * the row is gone
   */
  forget(handle: RowRef): void {
    this.forgotten.add(handle);
    this.freeIfGone(handle);
  }

  /**
   * Frees the handle of a row forgotten once it is in no row group and no delta. A version pending
   * may hold a copy of the row: the handle is freed once every version started until now ended
   */
  freeIfGone(handle: RowRef): void {
    if (!this.isGone(handle)) return;
    if (this.hooks.oldestVersion() !== undefined) {
      if (!this.goneHandles.has(handle)) this.goneHandles.set(handle, this.hooks.lastVersion());
      return;
    }
    this.goneHandles.delete(handle);
    this.free(handle);
  }

  /**
   * Frees the handles of the rows gone that no version pending can hold: every version started
   * before each was gone ended (they are in the order of those versions)
   */
  freeGone(): void {
    if (this.goneHandles.size === 0) return;
    const oldest = this.hooks.oldestVersion();
    for (const [handle, last] of this.goneHandles) {
      swapWork.goneLooked++;
      if (oldest !== undefined && oldest <= last) break;
      this.goneHandles.delete(handle);
      // The row may be somewhere again meanwhile
      if (this.isGone(handle)) this.free(handle);
    }
  }

  /** Whether the row of a handle is forgotten, and in no row group, no delta and no creation */
  private isGone(handle: RowRef): boolean {
    const ids = this.places.ids;
    return (
      this.forgotten.has(handle) &&
      ids.mainGroup(handle) < 0 &&
      ids.deltaTable(handle) < 0 &&
      !this.hooks.isNew(handle)
    );
  }

  private free(handle: RowRef): void {
    this.forgotten.delete(handle);
    // The state of the handle goes with it; the user of the tables is told what it held
    const bits = this.states.clear(handle);
    if (bits !== 0) this.hooks.statesForgotten(handle, bits);
    this.places.free(handle);
  }

  /**
   * The rows of the tables are all taken out: the deletions kept go, and the groups deleted they
   * kept are let go of
   */
  clear(): void {
    for (const token of [...this.retainedGroups.keys()]) this.releaseGroups(token);
    this.retained.clear();
    this.retainOf.clear();
  }

  /**
   * The rows of the tables are all taken out, and no version is pending: the ids forgotten are
   * freed now that no row holds them
   */
  freeForgotten(): void {
    for (const handle of [...this.forgotten]) this.freeIfGone(handle);
    this.goneHandles.clear();
  }
}
