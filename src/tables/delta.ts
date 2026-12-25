// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows of a table changed since their row groups were built (`DeltaRows`)
 *
 * A row whose change cannot be written into its group in place (it moves in the order or to
 * another table, its shape no longer fits its place in the GPU chunk, it is new) is held here
 * until the next version of the group its key falls in takes it. While a row is in the delta, its
 * copy in its group is hidden and not read: the delta copy is the row.
 *
 * The delta is a list of parts (`DeltaPart`), each a row group of its own whose rows are in the
 * order of the table; a row is in one part at most. A write that puts rows in the delta makes a
 * new part of them alone, and leaves the parts before as they are; the newest part is joined to the
 * one before it while it holds half as many rows as that one or more, so a row is copied as many
 * times as the rows of the delta take to halve, at most. A row that leaves the delta (moved
 * again, taken by the next version of its group, come again, its id forgotten) is marked gone in
 * its part (`DeltaPart.gone`): nobody reads, draws or counts it. A part whose rows are mostly gone
 * is made again of the others. The rows of the parts are written in place as the rows of a group
 * are otherwise. A row gone names its group as long as its part is there: the rows of a part are
 * compared by the keys of the groups they name, the rows gone too (`DeltaRows.names`).
 *
 * Every row of the delta has the write mark it was last written in, as the rows of a group do
 * (`write-marks.ts`), so the next version of a group, which takes the rows of the delta written up
 * to the mark of when it starts, leaves the rows written after it in the delta. A row the user of
 * the tables holds is kept while it is held: no version takes it. Every row also has a copy number
 * for the drawings that number the copies of the rows (a draped drawing keeps one element per
 * copy): it is given when the row comes into the delta and kept until it leaves, whatever parts it
 * is joined into.
 */

import type { RowGroup } from './row-group.js';
import type { DeltaPlaces } from './row-table.js';
import type { GroupRef, RowGroupHandle, RowRef } from './types.js';

/**
 * A part of the delta of a table: rows in the order of the table, as one row group with a handle of
 * its own
 */
export interface DeltaPart {
  /** The rows (`RowGroup.delta` is true) */
  readonly group: RowGroup;
  /**
   * 1 for a row that is not there any more (it left the delta, or is read in another part): read,
   * drawn and counted by nobody
   */
  readonly gone: Uint8Array;
  /** The number of the rows gone */
  goneCount: number;
  /** The positions of the geometries of the rows that are not gone */
  positions: number;
  /** The places of the rows among the rows of the groups, and what they were found with */
  places: DeltaPlaces | null;
  /** What the places were found with */
  placesKey: string;
}

/**
 * Whether a part holds a row that can go to the next version of its group: one not gone
 *
 * @internal
 */
export function holdsFoldable(part: DeltaPart): boolean {
  return part.group.data.length > part.goneCount;
}

/**
 * The rows of a table changed since their groups were built
 */
export class DeltaRows {
  /** The parts, the oldest first */
  private readonly list: DeltaPart[] = [];
  /** The parts by the handles of their groups */
  private readonly byHandle = new Map<RowGroupHandle, DeltaPart>();
  /** The rows that are not gone */
  private live = 0;
  /** The positions of the rows that are not gone */
  private livePositions = 0;
  /** The copy number of each handle */
  private readonly copies = new Map<RowRef, number>();
  private readonly freeCopies: number[] = [];
  private nextCopy = 0;
  private revisionCount = 0;
  /** The rows that are not gone of each group of rows they name */
  private readonly members = new Map<GroupRef, Set<RowRef>>();
  /** The number of the rows of the parts that name each group, the rows gone counted */
  private readonly named = new Map<GroupRef, number>();
  /**
   * The rows that are not gone whose ids are forgotten: they leave the delta once no group holds
   * them (`TableDeltas`)
   */
  readonly forgotten = new Set<RowRef>();
  /** The revision of the keys of the groups the rows of the parts are in the order of */
  keysRevision = -1;

  /** The parts, the oldest first */
  get parts(): readonly DeltaPart[] {
    return this.list;
  }

  /** The part of the handle of its group (undefined for a handle of none) */
  part(handle: RowGroupHandle): DeltaPart | undefined {
    return this.byHandle.get(handle);
  }

  /** The number of rows (the rows gone left out) */
  get length(): number {
    return this.live;
  }

  /** The positions of the geometries of the rows (the rows gone left out) */
  get positions(): number {
    return this.livePositions;
  }

  /** Advances whenever rows come in, leave, or are made again in other parts */
  get revision(): number {
    return this.revisionCount;
  }

  /** Whether a row of the delta can go to the next version of its group */
  hasFoldable(): boolean {
    for (const part of this.list) if (holdsFoldable(part)) return true;
    return false;
  }

  /** The copy number of a handle in the delta (-1 for a handle not in it) */
  copyOf(handle: RowRef): number {
    return this.copies.get(handle) ?? -1;
  }

  /** The number of copy numbers given (the highest one plus one) */
  get copyRange(): number {
    return this.nextCopy;
  }

  /** The rows that are not gone that name a group (undefined for none) */
  membersOf(group: GroupRef): ReadonlySet<RowRef> | undefined {
    return this.members.get(group);
  }

  /** Whether a row of a part names a group, the rows gone counted */
  names(group: GroupRef): boolean {
    return this.named.has(group);
  }

  /**
   * Puts a part in, after the parts before or at a place among them: its rows come in (a row new
   * to the delta gets a copy number, one joined from another part keeps its own)
   *
   * @param at The place among the parts (after every one when omitted)
   */
  add(group: RowGroup, at = this.list.length): DeltaPart {
    const data = group.data;
    for (let r = 0; r < data.length; r++) {
      const handle = data.rows[r];
      if (!this.copies.has(handle))
        this.copies.set(handle, this.freeCopies.pop() ?? this.nextCopy++);
      const named = data.groups[r];
      if (named >= 0) {
        this.named.set(named, (this.named.get(named) ?? 0) + 1);
        let set = this.members.get(named);
        if (!set) {
          set = new Set();
          this.members.set(named, set);
        }
        set.add(handle);
      }
    }
    const part: DeltaPart = {
      group,
      gone: new Uint8Array(data.length),
      goneCount: 0,
      positions: data.vertexCount,
      places: null,
      placesKey: '',
    };
    this.list.splice(at, 0, part);
    this.byHandle.set(group.handle, part);
    this.live += data.length;
    this.livePositions += data.vertexCount;
    this.revisionCount++;
    return part;
  }

  /**
   * Takes a part out (joined into another, made again, or every row of it gone): its rows that are
   * not gone are counted out, and are to be in another part; none of its rows, gone or not, names
   * its group any more
   *
   * @returns The groups no row of the parts names any more (each once)
   */
  remove(part: DeltaPart): GroupRef[] {
    const unnamed: GroupRef[] = [];
    const at = this.list.indexOf(part);
    if (at >= 0) this.list.splice(at, 1);
    this.byHandle.delete(part.group.handle);
    this.live -= part.group.data.length - part.goneCount;
    this.livePositions -= part.positions;
    this.revisionCount++;
    for (const group of part.group.data.groups) {
      if (group < 0) continue;
      const count = (this.named.get(group) as number) - 1;
      if (count > 0) this.named.set(group, count);
      else {
        this.named.delete(group);
        unnamed.push(group);
      }
    }
    return unnamed;
  }

  /**
   * Marks a row of a part gone: it is not a row of the delta any more (its copy number is let go
   * of with `letGo` once it is in no part)
   *
   * @param positions The positions of its geometry
   */
  markGone(part: DeltaPart, row: number, positions: number): void {
    if (part.gone[row] === 1) return;
    part.gone[row] = 1;
    part.goneCount++;
    part.positions -= positions;
    this.live--;
    this.livePositions -= positions;
    this.revisionCount++;
    const data = part.group.data;
    const handle = data.rows[row];
    const named = data.groups[row];
    if (named >= 0) {
      const set = this.members.get(named);
      set?.delete(handle);
      if (set?.size === 0) this.members.delete(named);
    }
    this.forgotten.delete(handle);
  }

  /** Lets go of the copy number of a row in no part any more */
  letGo(handle: RowRef): void {
    const copy = this.copies.get(handle);
    if (copy === undefined) return;
    this.copies.delete(handle);
    this.freeCopies.push(copy);
  }
}
