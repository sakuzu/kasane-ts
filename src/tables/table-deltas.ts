// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The deltas of the tables (`TableDeltas`): the copies of the rows of each table changed since
 * their row groups were built, in parts in the order of the keys. A row comes into the delta of
 * its table as a part of its own; the rows leaving it are marked gone in their parts; the parts
 * mostly gone are made again of their other rows, and two parts next to each other are joined.
 */

import type { BBox } from '../bbox-type.js';
import { rebuildReads } from '../row-blocks/page-values.js';
import { pageRowBox } from '../row-blocks/row-bounds.js';
import type { RowInput } from '../row-blocks/row-group-builder.js';
import { mergePageData, vertexCountOf } from '../row-blocks/row-group-merge.js';
import type { PageData } from '../row-blocks/row-group-types.js';
import { compareRowKeys, type RowKeySource } from '../row-blocks/row-keys.js';
import type { DeltaInput } from './creation.js';
import type { DeltaPart } from './delta.js';
import type { KeptDeletions } from './kept-deletions.js';
import { createRowGroup, type RowGroup } from './row-group.js';
import { type IdReads, type RowPlaces, UNBOUNDED } from './row-places.js';
import type { RowTable } from './row-table.js';
import { NO_HANDLES } from './shared-values.js';
import type { StyleTable } from './style-table.js';
import { inputOfRow, numberStyles, type TableDefinition } from './table-definition.js';
import type { TableRecord } from './table-record.js';
import type { DeltaRowsChange, RowGroupHandle, RowRef } from './types.js';
import { writtenInPlace } from './versions.js';
import type { WriteMarks } from './write-marks.js';

/**
 * What the deltas of every table hold, and the work done on them so far (`Pages.deltaStats`)
 */
export interface DeltaStats {
  /** The rows the deltas hold */
  readonly rows: number;
  /** The parts the deltas hold */
  readonly parts: number;
  /** The rows written into parts so far: the rows that came in, and the rows joined or made again */
  readonly rowsBuilt: number;
  /** The rows of the deltas the writes read so far */
  readonly rowsRead: number;
}

/** What the deltas ask of the next versions of the row groups */
export interface DeltaHooks {
  /**
   * Whether a next version of the groups of a table is pending: it may hold the rows of the delta
   * whose ids are forgotten, which stay until it is not
   */
  readonly versionPending: (table: RowTable) => boolean;
  /** Whether a side listens to the changes of the deltas (`Pages.onDeltaChanged`) */
  readonly listened: () => boolean;
}

/** What a change of the delta of a table did to its parts, as it is told */
interface DeltaWork {
  /** The parts that came in */
  readonly added: RowGroupHandle[];
  /** The parts taken out */
  readonly removed: RowGroupHandle[];
  /** The parts some rows of which were marked gone */
  readonly marked: Set<RowGroupHandle>;
  /** The extent of the rows whose drawing changed */
  bounds: BBox | null;
}

/** The rows of a part of a delta that are not gone */
function rowsOfPart(part: DeltaPart): number {
  return part.group.data.length - part.goneCount;
}

/** The box of a row leaving a delta */
const LEAVING_BOX = new Float64Array(4);

/** The union of two extents (null when both are) */
function unionBounds(a: BBox | null, b: BBox | null): BBox | null {
  if (!a) return b;
  if (!b) return a;
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

/** The deltas of the tables */
export class TableDeltas {
  /** The rows written into the parts of the deltas so far (`stats`) */
  private deltaRowsBuilt = 0;
  /** The rows of the deltas the writes read so far (`stats`) */
  private deltaRowsRead = 0;
  private readonly ids: IdReads;

  constructor(
    private readonly definition: TableDefinition,
    private readonly styles: StyleTable,
    private readonly writeMarks: WriteMarks,
    private readonly places: RowPlaces,
    private readonly record: TableRecord,
    private readonly kept: KeptDeletions,
    private readonly hooks: DeltaHooks,
  ) {
    this.ids = places.ids;
  }

  /**
   * The id of a row of the delta of a table is forgotten: it leaves the delta once no group holds
   * it (`change`)
   */
  forget(table: RowTable, handle: RowRef): void {
    table.delta.forgotten.add(handle);
  }

  /** The writes read rows of the deltas (`DeltaStats.rowsRead`) */
  countRead(rows: number): void {
    this.deltaRowsRead += rows;
  }

  toDelta(handles: readonly RowRef[]): void {
    const inputs = new Map<RowTable, DeltaInput[]>();
    const reads = rebuildReads();
    for (const handle of handles) {
      // A row whose id is forgotten is not built again (a new row may hold its id)
      if (this.ids.deltaTable(handle) >= 0 || this.kept.isForgotten(handle)) continue;
      const placed = this.places.rowGroup(this.ids.mainGroup(handle));
      if (!placed) continue;
      const input = inputOfRow(
        this.definition,
        this.styles,
        placed.group,
        this.ids.mainRow(handle),
        reads,
      );
      let list = inputs.get(placed.table);
      if (!list) {
        list = [];
        inputs.set(placed.table, list);
      }
      list.push({ handle, input });
      // Its group is not where it is read any more
      this.writeMarks.stampGroup(placed.group);
    }
    if (inputs.size === 0) return;
    for (const [table, list] of inputs) this.change(table, NO_HANDLES, list);
  }

  /**
   * Puts the rows of a row group that cannot be taken in as a group into the delta of its table
   * (given to `adopt`, or built of new rows)
   */
  pageToDelta(table: RowTable, data: PageData): void {
    numberStyles(this.definition, this.styles, data);
    data.rows.set(this.places.allocate(data.ids, data.idHashes));
    this.record.pageIn(data.rows);
    const group = createRowGroup(-1, data, this.writeMarks.mark);
    const rows: DeltaInput[] = [];
    const seen = new Set<RowRef>();
    const reads = rebuildReads();
    for (let r = 0; r < data.length; r++) {
      const handle = data.rows[r];
      // A row read from a row group or a delta is not put there again (one read from its
      // creation, which it is about to leave, is), nor an id the group holds twice (its first)
      if (this.ids.mainGroup(handle) >= 0 || this.ids.deltaTable(handle) >= 0) continue;
      if (seen.has(handle)) continue;
      seen.add(handle);
      rows.push({
        handle,
        input: inputOfRow(this.definition, this.styles, group, r, reads),
      });
    }
    this.change(table, NO_HANDLES, rows);
  }

  /**
   * Whether a row of the delta of a table has a key within `[from, to]` of two sources: a part is
   * read only when its first and last keys hold the range, and from the first row not before
   * `from`
   */
  within(
    table: RowTable,
    fromKeys: RowKeySource,
    from: number,
    toKeys: RowKeySource,
    to: number,
  ): boolean {
    const delta = table.delta;
    const groupKeys = table.groupKeys;
    // The parts are in the order of the keys of the groups now (else each row is compared)
    const ordered = delta.keysRevision === groupKeys.keysRevision;
    for (const part of delta.parts) {
      const data = part.group.data;
      const n = data.length;
      if (n === 0) continue;
      let k = 0;
      if (ordered) {
        this.deltaRowsRead += 2;
        if (compareRowKeys(data, n - 1, fromKeys, from, groupKeys) < 0) continue;
        if (compareRowKeys(toKeys, to, data, 0, groupKeys) < 0) continue;
        let hi = n;
        while (k < hi) {
          const mid = (k + hi) >> 1;
          this.deltaRowsRead++;
          if (compareRowKeys(data, mid, fromKeys, from, groupKeys) < 0) k = mid + 1;
          else hi = mid;
        }
      }
      for (; k < n; k++) {
        this.deltaRowsRead++;
        const within = compareRowKeys(data, k, toKeys, to, groupKeys) <= 0;
        if (ordered && !within) break;
        if (part.gone[k] === 1 || !within) continue;
        if (ordered || compareRowKeys(fromKeys, from, data, k, groupKeys) <= 0) return true;
      }
    }
    return false;
  }

  /**
   * Changes the rows of the delta of a table: the rows leaving it are marked gone in their parts,
   * and the rows coming into it (stamped with the write mark of now) make new parts of their own,
   * no row of the parts before copied for them. The parts mostly gone are made again of their other
   * rows, and of two parts next to each other the newer is joined to the older while it holds half
   * as many rows as that one or more (and the two hold as many values as a page keeps), from the
   * parts whose rows changed. A row that comes again leaves
   * its place first. The rows whose ids are forgotten and that no group holds leave too, while no
   * version of the groups of the table is pending
   */
  change(table: RowTable, leaving: ReadonlySet<RowRef>, coming: readonly DeltaInput[]): void {
    this.changeAll([{ table, leaving, coming }]);
  }

  /**
   * Changes the deltas of tables at once (`change`): every row leaving one leaves before any
   * row comes into one, so a row that goes from one delta to another leaves the one it is in
   */
  changeAll(
    changes: ReadonlyArray<{
      readonly table: RowTable;
      readonly leaving: ReadonlySet<RowRef>;
      readonly coming: readonly DeltaInput[];
    }>,
  ): void {
    const works = changes.map(({ table, leaving }) => {
      const work: DeltaWork = { added: [], removed: [], marked: new Set(), bounds: null };
      // The parts in the order of the keys of the groups now
      this.sortDelta(table, work);
      for (const handle of leaving) this.leaveDelta(table, handle, work);
      return work;
    });
    changes.forEach(({ table, leaving, coming }, i) => {
      this.finishDelta(table, leaving, coming, works[i]);
    });
  }

  /** Puts the rows coming into the delta of a table in, the rows leaving it marked gone already */
  private finishDelta(
    table: RowTable,
    leaving: ReadonlySet<RowRef>,
    coming: readonly DeltaInput[],
    work: DeltaWork,
  ): void {
    const delta = table.delta;
    for (const { handle } of coming) this.leaveDelta(table, handle, work);
    // The rows whose ids are forgotten leave once no group holds them (a new row may hold their
    // ids): a version pending may hold them, and then none leaves
    const gone: RowRef[] = [];
    if (delta.forgotten.size > 0 && !this.hooks.versionPending(table)) {
      for (const handle of [...delta.forgotten]) {
        this.deltaRowsRead++;
        if (this.ids.mainGroup(handle) >= 0) continue;
        if (this.leaveDelta(table, handle, work)) gone.push(handle);
      }
    }
    // The parts more than half of whose rows are gone are made again of the others
    for (const part of [...delta.parts]) {
      if (part.goneCount * 2 > part.group.data.length) this.joinParts(table, [part], work);
    }
    // The rows coming in: a part of their own
    if (coming.length > 0) {
      const marks = this.writeMarks;
      const data = this.places.buildRows(
        table,
        coming.map((row) => row.input),
      );
      if (data) {
        const group = createRowGroup(this.places.newGroupHandle(), data, marks.mark, true);
        const numbers = this.definition.keptNumbers(data);
        for (let r = 0; r < data.length; r++) {
          const handle = data.rows[r];
          // A row of a part of a delta: a version started under the mark of now keeps it there
          marks.stamp(group, r);
          if (numbers) this.styles.retain(numbers[r]);
          if (this.kept.isForgotten(handle)) delta.forgotten.add(handle);
        }
        this.putPart(table, group, delta.parts.length, work);
      }
    }
    // Of two parts next to each other, the newer holds fewer than half the rows of the older: the
    // parts whose rows changed in this write are checked with the ones next to them
    this.joinSmallerParts(table, work);
    if (
      leaving.size === 0 &&
      coming.length === 0 &&
      work.added.length === 0 &&
      work.removed.length === 0 &&
      work.marked.size === 0
    ) {
      return;
    }
    this.record.touched(table.tableId, work.bounds);
    // The copy numbers of the rows that left and are in no part now go
    for (const handle of leaving)
      if (this.ids.deltaTable(handle) !== table.serial) delta.letGo(handle);
    for (const handle of gone) delta.letGo(handle);
    if (this.hooks.listened()) {
      // The rows left out leave it too
      const out = gone.length > 0 ? new Set([...leaving, ...gone]) : leaving;
      const change: DeltaRowsChange = {
        leaving: out,
        coming,
        addedParts: work.added.filter((handle) => delta.part(handle) !== undefined),
        removedParts: work.removed.filter((handle) => !work.added.includes(handle)),
        markedParts: [...work.marked].filter((handle) => delta.part(handle) !== undefined),
      };
      this.record.deltaChanged(table.tableId, change);
    }
    // The rows left out are gone: their handles are freed
    for (const handle of gone) this.kept.freeIfGone(handle);
  }

  /**
   * Joins two parts of the delta of a table next to each other while the newer holds half the rows
   * of the older or more, from the parts a write
   * put in or marked rows of: the part joined is checked again with the ones next to it
   */
  private joinSmallerParts(table: RowTable, work: DeltaWork): void {
    const delta = table.delta;
    const changed = [...new Set([...work.added, ...work.marked])];
    while (changed.length > 0) {
      const part = delta.part(changed.pop() as RowGroupHandle);
      if (!part) continue;
      const parts = delta.parts;
      const at = parts.indexOf(part);
      for (const older of [at - 1, at]) {
        if (older < 0 || older + 1 >= parts.length) continue;
        const pair = [parts[older], parts[older + 1]];
        if (rowsOfPart(pair[1]) * 2 < rowsOfPart(pair[0])) continue;
        const made = this.joinParts(table, pair, work);
        if (made) changed.push(made.group.handle);
        break;
      }
    }
  }

  /**
   * Puts the parts of the delta of a table in the order of the keys of the groups, when they
   * changed since the parts were made: each part is made again in that order
   */
  private sortDelta(table: RowTable, work: DeltaWork): void {
    const delta = table.delta;
    const keys = table.groupKeys.keysRevision;
    if (delta.keysRevision === keys) return;
    delta.keysRevision = keys;
    for (const part of [...delta.parts]) this.joinParts(table, [part], work);
  }

  /**
   * Marks the row of a handle gone in its part of the delta of a table: it is not a row of the
   * delta any more, and its copy there is read by nobody
   *
   * @returns Whether the row was in the delta of the table
   */
  private leaveDelta(table: RowTable, handle: RowRef, work: DeltaWork): boolean {
    if (this.ids.deltaTable(handle) !== table.serial) return false;
    const part = table.delta.part(this.ids.deltaPart(handle));
    if (!part) return false;
    const row = this.ids.deltaSlot(handle);
    const group = part.group;
    const data = group.data;
    if (pageRowBox(data, row, LEAVING_BOX)) {
      work.bounds = unionBounds(work.bounds, [
        LEAVING_BOX[0],
        LEAVING_BOX[1],
        LEAVING_BOX[2],
        LEAVING_BOX[3],
      ]);
    }
    const positions = Math.min(part.positions, vertexCountOf(data, row));
    table.delta.markGone(part, row, positions);
    this.places.setDelta(handle, -1, -1, -1);
    this.writeMarks.stampGroup(group);
    work.marked.add(group.handle);
    return true;
  }

  /**
   * Makes one part of the rows of parts of the delta of a table that are not gone, in their order,
   * in the place of the first of them: a row written in place is built again of its values, and the
   * rows keep their write marks and their copy numbers
   *
   * @returns The new part (null when no row of them is left, the parts taken out)
   */
  private joinParts(
    table: RowTable,
    parts: readonly DeltaPart[],
    work: DeltaWork,
  ): DeltaPart | null {
    const delta = table.delta;
    const sources: PageData[] = [];
    const pairs: number[] = [];
    const inputs: RowInput[] = [];
    const marksOf = new Map<RowRef, number>();
    const reads = rebuildReads();
    for (const part of parts) {
      const group = part.group;
      const data = group.data;
      const source = sources.length;
      sources.push(data);
      this.deltaRowsRead += data.length;
      for (let r = 0; r < data.length; r++) {
        if (part.gone[r] === 1) continue;
        const handle = data.rows[r];
        marksOf.set(handle, group.marks[r]);
        // A row whose id is forgotten is not built again (a new row may hold its id): it is
        // taken as it is
        if (writtenInPlace(group, r) && !this.kept.isForgotten(handle)) {
          inputs.push(inputOfRow(this.definition, this.styles, group, r, reads));
        } else pairs.push(source, r);
      }
    }
    const built = inputs.length > 0 ? this.places.buildRows(table, inputs) : null;
    if (built) {
      const source = sources.length;
      sources.push(built);
      for (let r = 0; r < built.length; r++) pairs.push(source, r);
    }
    let made: DeltaPart | null = null;
    const at = delta.parts.indexOf(parts[0]);
    if (pairs.length > 0) {
      const [data] = mergePageData({
        columns: this.definition.columns,
        sources,
        sourceRows: Int32Array.from(pairs),
        groups: table.groupKeys,
        targetRows: UNBOUNDED,
        targetVertices: UNBOUNDED,
        rowDimensionMasks: this.definition.mergeDimensions(this.styles, sources, pairs),
      });
      const mark = this.writeMarks.mark;
      const group = createRowGroup(this.places.newGroupHandle(), data, mark, true);
      const numbers = this.definition.keptNumbers(data);
      for (let r = 0; r < data.length; r++) {
        const handle = data.rows[r];
        this.writeMarks.carry(group, r, marksOf.get(handle) ?? mark);
        if (numbers) this.styles.retain(numbers[r]);
      }
      // The parts it is made of go first (its rows keep their copy numbers)
      this.takeOutParts(table, parts, work);
      made = this.putPart(table, group, at, work);
    } else {
      this.takeOutParts(table, parts, work);
    }
    return made;
  }

  /** Takes parts out of the delta of a table: their rows are in another part, or gone */
  private takeOutParts(table: RowTable, parts: readonly DeltaPart[], work: DeltaWork): void {
    for (const part of parts) {
      const numbers = this.definition.keptNumbers(part.group.data);
      if (numbers) for (let r = 0; r < numbers.length; r++) this.styles.release(numbers[r]);
      table.dropMoved(part.group);
      const unnamed = table.delta.remove(part);
      this.record.partOut(table, part);
      // The groups no row of the parts names any more
      for (const group of unnamed) this.record.groupUnnamed(group, table);
      work.removed.push(part.group.handle);
      work.bounds = unionBounds(work.bounds, part.group.bounds);
    }
  }

  /** Puts a part made of rows of the delta of a table at a place among its parts */
  private putPart(table: RowTable, group: RowGroup, at: number, work: DeltaWork): DeltaPart {
    const part = table.delta.add(group, at);
    const data = group.data;
    for (let r = 0; r < data.length; r++) {
      this.places.setDelta(data.rows[r], table.serial, group.handle, r);
    }
    this.record.partIn(table, part);
    this.deltaRowsBuilt += data.length;
    work.added.push(group.handle);
    work.bounds = unionBounds(work.bounds, group.bounds);
    return part;
  }

  /** What the deltas of every table hold, and the work done on them so far (`Pages.deltaStats`) */
  stats(): DeltaStats {
    return {
      rows: this.places.deltaRowCount(),
      parts: this.places.deltaPartCount(),
      rowsBuilt: this.deltaRowsBuilt,
      rowsRead: this.deltaRowsRead,
    };
  }
}
