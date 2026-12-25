// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The writes of the rows and of the groups (`RowWrites`): the values of rows written in place,
 * or into the delta of their table when they place a row elsewhere (new rows that are a run of
 * their own are taken in as groups of their own); the values of groups, their members following
 * them; the deletions kept and let go of, the ids forgotten, the state of rows set. The side that
 * draws the rows is told the rows written in place
 */

import type { ByteColumn } from '@sakuzu/tabane';
import { encodeCanonicalValue } from '@sakuzu/tabane';
import { utf8String } from '@sakuzu/tabane/columns';
import { KasaneError } from '../kasane-error.js';
import { pageNumberOf, rebuildReads } from '../row-blocks/page-values.js';
import { dimensionsOfBits, pageDimensionBits } from '../row-blocks/row-dimensions.js';
import { type PageValues, ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import type { Creation, DeltaInput } from './creation.js';
import type { GroupOrders } from './group-orders.js';
import type { GroupReads } from './group-table.js';
import type { InPlaceWrites } from './in-place-writes.js';
import type { KeptDeletions } from './kept-deletions.js';
import type { NewRows } from './new-rows.js';
import { overrideBytesOf, type RowGroup } from './row-group.js';
import { rowValue } from './row-group-read.js';
import type { IdReads, RowPlace, RowPlaces } from './row-places.js';
import type { RowTable } from './row-table.js';
import { type RowField, type RowValues, writesTo, writtenRows } from './row-values.js';
import { NO_HANDLES } from './shared-values.js';
import type { TablesSignals } from './signals.js';
import type { StateCopies } from './state-copies.js';
import type { StyleTable } from './style-table.js';
import { draftOf, finishChanges, NO_ROWS, type TableChangeDraft } from './table-changes.js';
import { type PatchColumns, shapeOfColumns, type TableDefinition } from './table-definition.js';
import type { TableDeltas } from './table-deltas.js';
import type { TableRecord } from './table-record.js';
import type { TableRowBoxes } from './table-row-boxes.js';
import type { TableGroupPatch, TablesWrite, TablesWriteOptions } from './tables-writer.js';
import { type InPlaceRowWrite, ROW_WRITE_GEOMETRY, type RowRef } from './types.js';
import { checkIdBytes, type ValueChecks } from './value-checks.js';
import { OVERRIDE_BYTES_LIMIT } from './value-overrides.js';
import type { VersionSwaps } from './version-swaps.js';
import {
  type CheckedRows,
  checkPatchShape,
  checkRowValues,
  madeAgain,
  type RowCheckReads,
} from './write-checks.js';
import type { WriteMarks } from './write-marks.js';

/**
 * The fields that place a row: its parent (a table or a group) and the key of its order there (the
 * fields the user of the tables declares, `orderFields`, place it again too)
 */
const PLACE_FIELDS: ReadonlySet<string> = new Set(['parent', 'key']);

/** No row made again (shared) */
const NONE_MADE_AGAIN: readonly RowRef[] = Object.freeze([]);

/** The writes of the rows and of the groups */
export class RowWrites {
  private readonly ids: IdReads;
  /** What the checks of the values of rows written read of the tables */
  private readonly rowReads: RowCheckReads;
  /**
   * The write each reference was last seen in by `checkNoRowTwice` (by the reference; grown to the
   * references given), and the number of that write
   */
  private seenIn = new Uint32Array(0);
  private seenWrite = 0;

  constructor(
    private readonly definition: TableDefinition,
    groups: GroupReads,
    private readonly styles: StyleTable,
    private readonly writeMarks: WriteMarks,
    private readonly places: RowPlaces,
    private readonly record: TableRecord,
    private readonly states: StateCopies,
    private readonly kept: KeptDeletions,
    private readonly rowBoxes: TableRowBoxes,
    private readonly newRows: NewRows,
    private readonly deltas: TableDeltas,
    private readonly orders: GroupOrders,
    private readonly swaps: VersionSwaps,
    private readonly inPlace: InPlaceWrites,
    private readonly signals: TablesSignals,
  ) {
    this.ids = places.ids;
    this.rowReads = {
      ids: this.ids,
      groups,
      styles,
    };
  }

  /** Writes values of rows (see `TablesWriter.writeRows`) */
  writeRows(patch: RowValues, options: TablesWriteOptions): TablesWrite {
    const drafts = new Map<string, TableChangeDraft>();
    const remade = this.applyPatch(patch, drafts);
    const kept = this.keepDeleted(patch, options.restoreToken, remade);
    return { rows: { tables: finishChanges(drafts) }, kept, emptied: false };
  }

  /** Gives references to ids (see `TablesWriter.allocateRowRefs`) */
  allocateRowRefs(ids: ByteColumn, hashes?: Uint32Array): Int32Array {
    // Every id is checked before any is given a reference
    checkIdBytes(ids);
    return this.places.allocate(ids, hashes);
  }

  /**
   * Keeps the rows a write deleted with its token, and takes the rows brought back or made again
   * out of the tokens that kept them; the row groups with many deleted rows nothing keeps are due
   * for their next versions
   *
   * @param remade The deleted rows the write made again as new rows (`applyPatch`)
   * @returns Whether the token keeps a row
   */
  private keepDeleted(
    patch: RowValues,
    token: number | undefined,
    remade: readonly RowRef[],
  ): boolean {
    const { kept, groups } = this.kept.keepDeleted(patch, token, remade);
    for (const group of groups) this.swaps.checkDeleted(group);
    return kept;
  }

  /** Lets go of the rows and the groups a token keeps (see `TablesWriter.release`) */
  release(token: number): void {
    const released = this.signals.run(() => {
      const { rows, groups } = this.kept.releaseToken(token);
      for (const group of groups) this.swaps.checkDeleted(group);
      return rows;
    });
    this.kept.tellReleased(released);
  }

  /** Forgets the ids of deleted rows (see `TablesWriter.forgetIds`) */
  forgetIds(handles: Int32Array): void {
    const groups = new Set<RowGroup>();
    let left = false;
    for (const handle of handles) {
      if (!this.ids.isLinked(handle) || this.kept.keeps(handle)) continue;
      // A new row is read from its input (its creation is not built for it), and leaves its
      // creation at once, as a row written does (by its id, before it is forgotten)
      const creation = this.newRows.newRowOf(handle);
      if (creation) {
        if (creation.inputOf(handle)?.deleted !== true) continue;
        this.newRows.takeWrittenOut(creation, handle);
        this.places.unlink(handle);
        this.kept.forget(handle);
        left = true;
        continue;
      }
      const place = this.places.placeOf(handle);
      if (place && (place.group.data.flags[place.row] & ROW_FLAG_DELETED) === 0) continue;
      this.places.unlink(handle);
      if (place) groups.add(place.group);
      // A row of the delta leaves it once no group holds it (`TableDeltas.change`)
      if (place?.group.delta) this.deltas.forget(place.table, handle);
      this.kept.forget(handle);
    }
    for (const group of groups) {
      if (group.delta) continue;
      this.swaps.markDue(group.handle);
    }
    if (left || groups.size > 0) this.signals.workWaits();
  }

  /** Sets bits of the state of rows (see `TablesWriter.setRowStates`) */
  setRowStates(handles: Int32Array, mask: number, bits: number): void {
    this.states.set(handles, mask, bits);
  }

  /**
   * Checks the values of a patch before anything is written: one value per row in every field,
   * the geometries, the groups, the keys, and what a new row cannot be without
   *
   * @returns The handle of the group of each row, when the patch writes them
   */
  private checkRows(patch: RowValues): CheckedRows<RowPlace, Creation> {
    const handles = patch.rows;
    checkPatchShape(this.definition, patch);
    this.checkNoRowTwice(handles);
    // Where each row is read: a new row read from its creation is read from its input (its
    // creation is not built for it)
    const places: Array<RowPlace | undefined> = new Array(handles.length).fill(undefined);
    let news: Array<Creation | undefined> | undefined;
    for (let i = 0; i < handles.length; i++) {
      const creation = this.newRows.newRowOf(handles[i]);
      if (creation) {
        if (!news) news = new Array(handles.length);
        news[i] = creation;
        continue;
      }
      // A row that is not new is read in a row group or a delta, or is no row
      places[i] = this.places.placedOf(handles[i]);
    }
    return checkRowValues(this.definition, patch, places, news, this.rowReads);
  }

  /**
   * Checks that a patch names no row twice: a row is given its fields at once. Each reference is
   * marked with the number of the write in an array kept for it, so nothing is made per write
   * (references not given are left to the checks of the rows)
   *
   * @throws `KasaneError` with the code `invalidInput` for a row named twice
   */
  private checkNoRowTwice(handles: Int32Array): void {
    if (handles.length < 2) return;
    const size = this.ids.size;
    if (this.seenIn.length < size) {
      const grown = new Uint32Array(Math.max(size, this.seenIn.length * 2));
      grown.set(this.seenIn);
      this.seenIn = grown;
    }
    if (this.seenWrite === 0xffffffff) {
      this.seenIn.fill(0);
      this.seenWrite = 0;
    }
    const write = ++this.seenWrite;
    const seen = this.seenIn;
    for (let i = 0; i < handles.length; i++) {
      const handle = handles[i];
      if (handle < 0 || handle >= size) continue;
      if (seen[handle] === write) {
        throw new KasaneError('invalidInput', `Tables: the row ${handle} is given twice`);
      }
      seen[handle] = write;
    }
  }

  /**
   * Adds to the record the rows a patch writes values their boxes are made of: every row of a
   * patch that writes what a box is made of (the geometry, the column `RowBBoxes.column` names, the
   * table, the group or whether it is deleted). Of a patch of the attributes and the style, only
   * the new rows and the rows whose box is not their bbox (the box the user of the tables gives
   * reads their values). A row the patch writes nothing to is not added
   *
   * @param places Where each row is read (undefined for a new row, or no row)
   * @param news The rows read from the new rows not taken in yet (undefined for none)
   * @param written The rows the patch writes something to (undefined for every row)
   */
  private recordBoxes(
    patch: RowValues,
    places: ReadonlyArray<RowPlace | undefined>,
    news: ReadonlyArray<unknown> | undefined,
    written: Uint8Array | undefined,
  ): void {
    const { rows: handles, fields, shapes, deleted } = patch;
    const boxValues =
      deleted !== undefined ||
      this.definition.boxFields.some((field) => fields.has(field) || !!shapes?.has(field));
    if (boxValues && written === undefined) {
      this.record.boxesWritten(handles);
      return;
    }
    for (let i = 0; i < handles.length; i++) {
      if (written !== undefined && written[i] === 0) continue;
      if (boxValues) {
        this.record.boxWritten(handles[i]);
        continue;
      }
      const place = places[i];
      // A new row (one read from its creation goes to the delta, its box made there)
      if (!place || news?.[i] || this.rowBoxes.givesBox(place.group, place.row)) {
        this.record.boxWritten(handles[i]);
      }
    }
  }

  /**
   * Writes values of rows: every value is checked before anything is changed (a write refused
   * changes nothing); then the rows are written in place, and the rows placed elsewhere and the
   * new ones are put in the delta of their table, and the drawing is told
   *
   * @returns The deleted rows made again as new rows (written without their deletion)
   */
  private applyPatch(patch: RowValues, changes: Map<string, TableChangeDraft>): readonly RowRef[] {
    const { rows: handles, fields, deleted, selected } = patch;
    const n = handles.length;
    const checked = this.checkRows(patch);
    const { places, news } = checked;
    // The rows the patch writes something to: a row it writes nothing to (every field it gives is
    // selected, and not for the row) is left as it is, and is not told
    const writtenTo = writtenRows(patch);
    this.recordBoxes(patch, places, news, writtenTo);
    const groupHandles = checked.groupHandles;
    const tableIds = checked.tableIds;
    const shapes = this.definition.shapesOf(patch);
    // The dimensions of each row once written (read where its shape is written)
    const bitsOfRow = checked.dimensions;
    /** The row groups a row of which was written fewer dimensions */
    const lowered = new Set<RowGroup>();
    // The values are found in the pages by the canonical bytes the checks made of them
    const columns = this.definition.patchColumns(fields, shapes, checked.values, selected);
    // The fields selected, each with its selection: they are told for a table once written to a
    // row of it (the others once for every table written)
    const selectedFields =
      selected === undefined || selected.size === 0 ? undefined : [...selected];
    // Whether a field written can move a row to another place, or to the delta (else no row is
    // looked at for it): a field that places a row, a value a page may not hold, and a shape a row
    // may not have (any value of the column the tables keep fits any page)
    const relocating = this.definition.relocating;
    const blockWholes = this.definition.blockWholes;
    const shapeName = this.definition.inputColumns.shape;
    const mayPlace =
      shapes !== undefined ||
      [...fields.keys()].some(
        (field) =>
          PLACE_FIELDS.has(field) ||
          blockWholes.has(field) ||
          relocating.has(field) ||
          field === shapeName,
      );
    /** The writes in place of the table of the row before */
    let lastWritesTable: string | undefined;
    let lastWrites: InPlaceRowWrite[] | undefined;
    let lastTouched: RowGroup | null = null;
    /** The version of the group of the row before, and whether it is locked */
    let lastGroup: RowGroup | null = null;
    let lastLocked = false;
    // The values are made what the columns hold before anything is written
    const styles =
      this.definition.keptName === null ? undefined : fields.get(this.definition.keptName);
    const styleSelection = columns.keptSelection;
    // A style given to many rows (a change of the style of many rows gives each kind of row the
    // same object) is made canonical once: its bytes were made when it was checked. The patch
    // counts as a user of each until its rows are written: a row that leaves a style as its last
    // user would otherwise take back the number a later row of the patch is given. `undefined` is
    // no value (0)
    const internedStyles = new Map<unknown, number>();
    const styleNumbers = styles?.map((style, i) => {
      // A row the style is not written to (not selected) is left as it is (`InPlaceWrites.write`)
      if (style === undefined || !writesTo(styleSelection, i)) return 0;
      let number = internedStyles.get(style);
      if (number === undefined) {
        number = this.styles.internBytes(checked.values.bytesOf(style));
        this.styles.retain(number);
        internedStyles.set(style, number);
      }
      return number;
    });
    /** The keys a row changes in its style, by the number of its style before and after */
    const styleKeysOf = new Map<number, Map<number, readonly string[]>>();
    const keysAddedTo = new Map<readonly string[], TableChangeDraft>();
    /** The change of the table of the row before (a write of many rows is mostly of one table) */
    let lastTable: string | undefined;
    let lastChange: TableChangeDraft | undefined;

    const marks = this.writeMarks;
    const writes = new Map<string, InPlaceRowWrite[]>();
    const touched = new Set<RowGroup>();
    const moving = new Map<RowTable, DeltaInput[]>();
    const leaving = new Map<RowTable, Set<RowRef>>();
    const fresh = new Map<RowTable, DeltaInput[]>();
    // The values the pages keep of the rows built again, made for this write only
    const reads = rebuildReads();
    /** The deleted rows made again as new rows (none made while there are none) */
    let madeAgainRows: RowRef[] | undefined;

    for (let i = 0; i < n; i++) {
      if (writtenTo !== undefined && writtenTo[i] === 0) continue;
      const handle = handles[i];
      const place = places[i];
      // A new row read from its creation, written before its group is taken in: it leaves its
      // creation, and goes to the delta with the values of its input written over
      const creation = news?.[i];
      const input = creation?.inputOf(handle);
      const wasDeleted = place
        ? (place.group.data.flags[place.row] & ROW_FLAG_DELETED) !== 0
        : input?.deleted === true;
      // A deleted row written without its deletion is made again as a new row, of what it is
      // written (it keeps its reference): it goes to the delta as a new row would
      const revived = madeAgain(patch, place, creation, handle);
      if (revived) {
        madeAgainRows ??= [];
        madeAgainRows.push(handle);
      }
      const bits = bitsOfRow === undefined ? 0 : bitsOfRow[i];
      const placed = place
        ? revived ||
          (mayPlace &&
            this.placeChanged(place, i, fields, columns, groupHandles, tableIds, selected, bits))
        : true;
      const targetTable =
        (tableIds?.[i] as string | undefined) ?? place?.table.tableId ?? creation?.table.tableId;
      let change = lastChange;
      if (!change || targetTable !== lastTable) {
        change = draftOf(changes, targetTable as string);
        for (const field of fields.keys()) {
          if (!selected?.has(field)) change.fields.add(field);
        }
        for (const field of patch.shapes?.keys() ?? []) {
          if (!selected?.has(field)) change.fields.add(field);
        }
        lastTable = targetTable;
        lastChange = change;
      }
      if (selectedFields) {
        for (const [field, selection] of selectedFields) {
          if (selection[i] !== 0) change.fields.add(field);
        }
      }
      const styleWritten = writesTo(styleSelection, i);
      if (styles && styleNumbers && place && styleWritten) {
        const beforeNumber = (this.definition.keptNumbers(place.group.data) as Uint32Array)[
          place.row
        ];
        const afterNumber = styleNumbers[i];
        let byAfter = styleKeysOf.get(beforeNumber);
        if (!byAfter) {
          byAfter = new Map();
          styleKeysOf.set(beforeNumber, byAfter);
        }
        let keys = byAfter.get(afterNumber);
        if (!keys) {
          keys = changedKeys(this.styles.get(beforeNumber), styles[i]);
          byAfter.set(afterNumber, keys);
        }
        // The keys of a pair are added once per change of a table
        if (keysAddedTo.get(keys) !== change) {
          for (const key of keys) change.changedKeys.add(key);
          keysAddedTo.set(keys, change);
        }
      } else if (styles && input && styleWritten) {
        // The style of a new row is read from its input
        const before = input.values[this.definition.keptName as string];
        for (const key of changedKeys(before, styles[i])) change.changedKeys.add(key);
      }
      if ((!place && !input) || revived || (wasDeleted && deleted && !deleted[i])) {
        change.created.push(handle);
      } else if (deleted?.[i] && !wasDeleted) change.deleted.push(handle);
      else change.updated.push(handle);

      if (!placed && place) {
        // Written in place (and written again into the next version of its group when one is
        // being made)
        if (place.group !== lastGroup) {
          lastGroup = place.group;
          lastLocked = !place.group.delta && this.swaps.locked(place.group.handle);
        }
        if (lastLocked) {
          // The fields written to the row (those selected for it), to be written again
          const values = new Map<string, unknown>();
          for (const [field, list] of fields) {
            if (writesTo(selected?.get(field), i)) values.set(field, list[i]);
          }
          // The shape given as columns, as a shape of Tabane (null: the row has none)
          if (shapes && writesTo(columns.shapeSelection, i)) {
            values.set(
              shapeName as string,
              shapes.formIndex[i] >= 0 ? shapeOfColumns(shapes, i, dimensionsOfBits(bits)) : null,
            );
          }
          this.swaps.logWrite(place.group.handle, {
            handle,
            fields: values,
            // Whether the row is deleted once written: what the write gives, or what it was
            deleted: deleted ? deleted[i] !== 0 : wasDeleted,
          });
        }
        const { group } = place;
        if (bitsOfRow !== undefined && !group.delta && !lowered.has(group)) {
          // Read before the value the dimensions are of is written over
          if ((this.dimensionsOf(place) & ~bits) !== 0) lowered.add(group);
        }
        const dims = dimensionsOfBits(bits);
        const write = this.inPlace.write(place, i, fields, deleted, styleNumbers, dims, columns);
        if (!write) continue;
        marks.stamp(place.group, place.row);
        if (write.what & ROW_WRITE_GEOMETRY)
          this.record.touched(place.table.tableId, place.group.bounds);
        if (place.group !== lastTouched) {
          touched.add(place.group);
          lastTouched = place.group;
        }
        let list =
          lastWritesTable === place.table.tableId ? lastWrites : writes.get(place.table.tableId);
        if (!list) {
          list = [];
          writes.set(place.table.tableId, list);
        }
        lastWritesTable = place.table.tableId;
        lastWrites = list;
        list.push(write);
        continue;
      }
      // Placed elsewhere, or new: a copy in the delta of its table (many new rows next to each
      // other are built into groups of their own instead)
      const written = this.inPlace.patchedInput(
        handle,
        place,
        i,
        fields,
        deleted,
        groupHandles,
        reads,
        revived,
        shapes && writesTo(columns.shapeSelection, i)
          ? shapes.formIndex[i] >= 0
            ? shapeOfColumns(shapes, i, dimensionsOfBits(bits))
            : null
          : undefined,
        input,
        selected,
      );
      const table = this.places.tableOf(targetTable as string);
      if (!place && !creation) {
        let list = fresh.get(table);
        if (!list) {
          list = [];
          fresh.set(table, list);
        }
        list.push({ handle, input: written });
        continue;
      }
      let list = moving.get(table);
      if (!list) {
        list = [];
        moving.set(table, list);
      }
      list.push({ handle, input: written });
      if (creation || !place) {
        if (creation) this.newRows.takeWrittenOut(creation, handle);
        continue;
      }
      if (place.group.delta) {
        let set = leaving.get(place.table);
        if (!set) {
          set = new Set();
          leaving.set(place.table, set);
        }
        set.add(handle);
      } else {
        // Its group is not where it is read any more
        marks.stampGroup(place.group);
      }
    }

    // A style interned for a row that kept its own is not held by any row, and goes here
    for (const style of internedStyles.values()) this.styles.release(style);
    for (const group of touched) {
      if (group.delta) continue;
      if (overrideBytesOf(group) > OVERRIDE_BYTES_LIMIT) {
        this.swaps.overridden(group.handle);
      }
      this.swaps.checkMoved(group);
    }
    for (const group of lowered) this.swaps.lookAtDimensions(group);
    // The new rows: a run of their own built into groups, or into the delta
    for (const [table, list] of fresh) {
      if (this.newRows.tryCreate(table, list)) continue;
      let into = moving.get(table);
      if (!into) {
        into = [];
        moving.set(table, into);
      }
      // A row at a time: the rows may be more than a call may take as its arguments
      for (const row of list) into.push(row);
    }
    // The deltas
    const tables = new Set<RowTable>([...moving.keys(), ...leaving.keys()]);
    this.deltas.changeAll(
      [...tables].map((table) => ({
        table,
        leaving: leaving.get(table) ?? NO_HANDLES,
        coming: moving.get(table) ?? [],
      })),
    );
    for (const [tableId, list] of writes) this.record.rowsWritten(tableId, list);
    return madeAgainRows ?? NONE_MADE_AGAIN;
  }

  /**
   * Writes values of groups (see `TablesWriter.writeGroups`): a new key of
   * the order of a group puts its members in another order (`VersionSwaps.putOrdersIn`), a new
   * parent takes its members to that table with it (they are told as written), a group shown or
   * hidden makes the copies of the state of its members again
   */
  writeGroups(patch: TableGroupPatch, options: TablesWriteOptions): TablesWrite {
    const { following, followed, orders, undone, removed } = this.orders.writeValues(patch);
    // The members go to the table of their group, before the group is put in its new place there
    const drafts = new Map<string, TableChangeDraft>();
    if (following.length > 0) {
      // Each member keeps its deletion (a deleted member written without it would be made again)
      this.applyPatch(
        {
          rows: Int32Array.from(following),
          fields: new Map([['parent', followed]]),
          deleted: this.deletionsOf(following),
        },
        drafts,
      );
    }
    this.swaps.putOrdersIn(orders, undone);
    // The new rows read from their creations are built again with the groups as they are now
    this.newRows.dropReadings();
    const kept = this.orders.deleteGroups(removed, options.restoreToken);
    this.signals.workWaits();
    const rows = drafts.size > 0 ? { tables: finishChanges(drafts) } : NO_ROWS;
    return { rows, kept, emptied: false };
  }

  /** The dimensions of a row of a row group as it is now (`bitsOfDimensions`) */
  private dimensionsOf(place: RowPlace): number {
    const reads = this.definition.dimensions;
    return reads ? reads.ofRow(place.group.data, place.row, this.styles) : 0;
  }

  /** Whether each row is deleted now (1) or not (0), as a write that keeps its deletion gives it */
  private deletionsOf(handles: readonly RowRef[]): Uint8Array {
    const deleted = new Uint8Array(handles.length);
    for (let i = 0; i < handles.length; i++) {
      const handle = handles[i];
      const creation = this.newRows.newRowOf(handle);
      if (creation) {
        if (creation.inputOf(handle)?.deleted === true) deleted[i] = 1;
        continue;
      }
      const place = this.places.placedOf(handle);
      if (place && (place.group.data.flags[place.row] & ROW_FLAG_DELETED) !== 0) deleted[i] = 1;
    }
    return deleted;
  }

  /**
   * Whether a patch places a row elsewhere (another key, group or table, or another value of a
   * field declared to place it again, `orderFields`), or gives it what its page cannot hold in
   * place (a value its page does not hold, a shape given or taken off, or one of a dimension its
   * page does not hold): it then goes to the delta
   * rather than being written in place. A field not written to the row (not selected) is not read
   *
   * @param bits The dimensions of the row once written (`bitsOfDimensions`)
   */
  private placeChanged(
    place: RowPlace,
    i: number,
    fields: ReadonlyMap<RowField, readonly unknown[]>,
    columns: PatchColumns,
    groupHandles: number[] | undefined,
    tableIds: Array<string | undefined> | undefined,
    selected: ReadonlyMap<RowField, Uint8Array> | undefined,
    bits: number,
  ): boolean {
    const data = place.group.data;
    const row = place.row;
    // A shape written of a dimension its page does not hold (a row whose shape is not written
    // keeps its dimensions, which its page holds)
    if (
      bits !== 0 &&
      writesTo(columns.shapeSelection, i) &&
      (columns.shapes
        ? columns.shapes.formIndex[i] >= 0
        : columns.geometry?.[i] !== undefined && columns.geometry[i] !== null) &&
      (bits & ~pageDimensionBits(data)) !== 0
    ) {
      return true;
    }
    if (
      this.definition.changesShape(
        place.group,
        row,
        fields,
        columns.shapes,
        i,
        columns.shapeSelection,
      )
    ) {
      return true;
    }
    for (const [field, values] of fields) {
      if (selected !== undefined && !writesTo(selected.get(field), i)) continue;
      const value = values[i];
      if (PLACE_FIELDS.has(field)) {
        if (field === 'key') {
          if (value !== utf8String(data.keys, row)) return true;
        } else if (
          (groupHandles as number[])[i] !== data.groups[row] ||
          (tableIds as Array<string | undefined>)[i] !== place.table.tableId
        ) {
          return true;
        }
        continue;
      }
      const whole = this.definition.blockWholes.get(field);
      if (whole !== undefined) {
        // A value the page does not hold, or another value of a field that places a row
        // again (values compared by their canonical bytes; `undefined` is no value, 0)
        const column = data.wholes[whole] as PageValues | null;
        let number = 0;
        if (value !== undefined) {
          if (!column) return true;
          number = pageNumberOf(column, columns.bytes.bytesOf(value));
          if (number === 0) return true;
        }
        if (this.definition.relocating.has(field) && (column?.indexes[row] ?? 0) !== number) {
          return true;
        }
        continue;
      }
      if (this.definition.relocating.has(field)) {
        const key = field.slice((this.definition.keyedStart as string).length);
        if (!sameValue(rowValue(place.group, row, key), value, columns.bytes)) return true;
      }
    }
    return false;
  }
}

/** The keys of a value that is not an object, or of no value (none) */
const NO_KEYS_HELD: Readonly<Record<string, unknown>> = Object.freeze({});

/**
 * The keys whose values differ between two values of the column the tables keep (an object each;
 * any other value, `null` and no value among them, has no key)
 */
function changedKeys(a: unknown, b: unknown): string[] {
  const out: string[] = [];
  const left = keysHolder(a);
  const right = keysHolder(b);
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (textOf(left[key]) !== textOf(right[key])) out.push(key);
  }
  return out;
}

/** A value of the column the tables keep as what holds its keys (none for one not an object) */
function keysHolder(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : NO_KEYS_HELD;
}

/**
 * A value as text, to compare two values of the column the tables keep: a value the canonical
 * form holds, a big integer among them (which `JSON.stringify` refuses), never throws
 */
function textOf(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'bigint' ? `${item}n` : item,
  );
}

/**
 * Whether the value of a key of the `struct` column a row holds is the one given: both none, or of
 * the same canonical bytes
 */
function sameValue(held: unknown, given: unknown, bytes: ValueChecks): boolean {
  if (held === undefined || given === undefined) return held === given;
  // A value a row holds is one the canonical form holds; it is read afresh, so not kept
  const left = encodeCanonicalValue(held);
  const right = bytes.bytesOf(given);
  if (left.length !== right.length) return false;
  for (let k = 0; k < left.length; k++) if (left[k] !== right[k]) return false;
  return true;
}
