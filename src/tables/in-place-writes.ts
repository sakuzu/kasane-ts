// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The writes of the values of one row (`InPlaceWrites`): a row written in place in its group, and
 * the values of a row with a patch written over them, as the builder takes them (the row goes to
 * the delta with them). What writes rows of a patch and what puts the values written in place
 * again into the next version of a group both write a row here; nothing is kept here
 */

import type { CoordinateDimensions, Shape } from '@sakuzu/tabane';
import { type FreshPageValues, pageNumberOf } from '../row-blocks/page-values.js';
import type { RowInput } from '../row-blocks/row-group-builder.js';
import { type PageValues, ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import { groupRowVertices } from './page-fills.js';
import type { IdReads, RowPlace } from './row-places.js';
import { type RowField, writesTo } from './row-values.js';
import {
  type GeometryWrite,
  writeRowGeometry,
  writeRowGeometryFrom,
  writeRowValue,
} from './row-write.js';
import { NO_KEYS } from './shared-values.js';
import type { StateCopies } from './state-copies.js';
import type { StyleTable } from './style-table.js';
import { inputOfRow, type PatchColumns, type TableDefinition } from './table-definition.js';
import {
  type TableRecord,
  WROTE_BOX,
  WROTE_COUNT,
  WROTE_DELETED,
  WROTE_STATE,
} from './table-record.js';
import {
  type InPlaceRowWrite,
  ROW_WRITE_GEOMETRY,
  ROW_WRITE_STATE,
  ROW_WRITE_STYLE,
  ROW_WRITE_VALUES,
  type RowRef,
} from './types.js';

/** A write in place that leaves the shape of the row (shared, never changed) */
const SAME_SHAPE: GeometryWrite = Object.freeze({ sameShape: true, from: 0, to: 0 });

/** The writes of the values of one row */
export class InPlaceWrites {
  constructor(
    private readonly definition: TableDefinition,
    private readonly styles: StyleTable,
    private readonly ids: IdReads,
    private readonly states: StateCopies,
    private readonly record: TableRecord,
  ) {}

  /**
   * The values of a row with a patch written over them, as the builder takes them (the values its
   * page keeps made for the rows built again together, `reads`). A field given is written, to a
   * row it selects when it is selected: a value, or none (`undefined`, and `null` in a `shape` or a
   * `flag` column, take the value off; `null` is a value of a `value` column)
   *
   * @param madeAgain Whether the row is a deleted row made again as a new row (written without
   *   its deletion): it starts from nothing
   * @param shape The shape given as columns, made the shape of the row (null takes it off;
   *   undefined when the shape is not given as columns, or not written to the row)
   * @param selected The rows each field selected is written to (`RowValues.selected`)
   */
  patchedInput(
    handle: RowRef,
    place: RowPlace | undefined,
    i: number,
    fields: ReadonlyMap<RowField, readonly unknown[]>,
    deleted: Uint8Array | undefined,
    groupHandles: number[] | undefined,
    reads: FreshPageValues,
    madeAgain = false,
    shape?: Shape | null,
    newInput?: RowInput,
    selected?: ReadonlyMap<RowField, Uint8Array>,
  ): RowInput {
    // A row made again starts from nothing, as a new one does; a new row read from its creation
    // starts from its input
    const base: RowInput = madeAgain
      ? { id: this.ids.idOf(handle) ?? '', key: '', values: {} }
      : place
        ? inputOfRow(this.definition, this.styles, place.group, place.row, reads)
        : (newInput ?? { id: this.ids.idOf(handle) ?? '', key: '', values: {} });
    const keyed = this.definition.inputColumns.keyed;
    const values: Record<string, unknown> = { ...base.values };
    if (keyed !== null) {
      values[keyed] = { ...((base.values[keyed] as Record<string, unknown> | undefined) ?? {}) };
    }
    const out: { -readonly [K in keyof RowInput]: RowInput[K] } = { ...base, values };
    for (const [field, list] of fields) {
      if (selected !== undefined && !writesTo(selected.get(field), i)) continue;
      const value = list[i];
      switch (field) {
        case 'key':
          out.key = value as string;
          break;
        case 'parent':
          out.group = (groupHandles as number[])[i];
          break;
        default: {
          if (this.definition.keyedStart !== null && field.startsWith(this.definition.keyedStart)) {
            const key = field.slice(this.definition.keyedStart.length);
            const keys = values[keyed as string] as Record<string, unknown>;
            // `undefined` takes the key off; `null` is the value of the key
            if (value === undefined) delete keys[key];
            else keys[key] = value;
          } else if (this.definition.flagBits.has(field)) {
            values[field] = value === true;
          } else if (value === undefined || value === null) {
            // No value of a `shape` column; no value of a `value` column for `undefined` only
            if (value === undefined || field === this.definition.inputColumns.shape) {
              delete values[field];
            } else values[field] = value;
          } else values[field] = value;
        }
      }
    }
    // The shape given as columns, made the shape of the row (or taken off)
    const shapeName = this.definition.inputColumns.shape as string;
    if (shape === null) delete values[shapeName];
    else if (shape !== undefined) values[shapeName] = shape;
    // A row deleted written not deleted comes back, at the place written with it as at its own
    // (as a write in place does)
    if (deleted?.[i]) out.deleted = true;
    else if (madeAgain || deleted) out.deleted = false;
    return out;
  }

  /**
   * Writes the values of a row in place
   *
   * @param dimensions The dimensions of the row once written (read when its shape is written)
   * @returns What was written, as the drawing is told (null when nothing changed)
   */
  write(
    place: RowPlace,
    i: number,
    fields: ReadonlyMap<RowField, readonly unknown[]>,
    deleted: Uint8Array | undefined,
    styleNumbers: number[] | undefined,
    dimensions: CoordinateDimensions,
    columns: PatchColumns = this.definition.patchColumns(fields),
  ): InPlaceRowWrite | null {
    const { table, group, row } = place;
    const data = group.data;
    let what = 0;
    let shape: GeometryWrite = SAME_SHAPE;
    let keys: string[] | null = null;
    // A shape given to a row without one, or taken off a row with one, is not written in place
    // (`TableDefinition.changesShape`): a shape taken off here is of a row that has none. A row
    // the shape is not written to (not selected) keeps its own
    const shapeWritten = writesTo(columns.shapeSelection, i);
    const geometry = shapeWritten ? columns.geometry?.[i] : undefined;
    // The coordinates of the row, which the rows are cut into pages by, before a shape is written
    // (read as the counts of the pages read them): a write that changes their number is told to the
    // counts (`WROTE_COUNT`), one that keeps it is not
    let countBefore = -1;
    if (
      (geometry !== undefined && geometry !== null) ||
      (shapeWritten && columns.shapes && columns.shapes.formIndex[i] >= 0)
    ) {
      countBefore = groupRowVertices(group, row);
    }
    if (geometry !== undefined && geometry !== null) {
      const { writeContext } = this.definition;
      shape = writeRowGeometry(table, group, row, geometry as Shape, writeContext, dimensions);
      what |= ROW_WRITE_GEOMETRY;
    } else if (shapeWritten && columns.shapes && columns.shapes.formIndex[i] >= 0) {
      shape = writeRowGeometryFrom(
        table,
        group,
        row,
        columns.shapes,
        i,
        this.definition.writeContext,
        dimensions,
      );
      what |= ROW_WRITE_GEOMETRY;
    }
    // A value of the column the tables keep is written in place to any page (every page holds
    // the numbers of the column); 0 is no value
    const kept = styleNumbers ? this.definition.keptNumbers(data) : null;
    if (styleNumbers && kept && writesTo(columns.keptSelection, i)) {
      const next = styleNumbers[i];
      const old = kept[row];
      if (next !== old) {
        this.styles.retain(next);
        this.styles.release(old);
        kept[row] = next;
        what |= ROW_WRITE_STYLE;
      }
    }
    /** Whether the place of the row in the items is written (deleted, or written not deleted) */
    let deletion = false;
    // A value of a whole column a page keeps is written as its number in the page, found by its
    // canonical bytes (a value the page does not hold puts the row in the delta: `placeChanged`,
    // `fitsInPlace`); `undefined` takes the value off (0), in a page with the column or without
    for (const [whole, values, selection] of columns.wholes) {
      if (!writesTo(selection, i)) continue;
      const value = values[i];
      const column = data.wholes[whole] as PageValues | null;
      if (!column) continue;
      const number = value === undefined ? 0 : pageNumberOf(column, columns.bytes.bytesOf(value));
      if ((number === 0 && value !== undefined) || column.indexes[row] === number) continue;
      column.indexes[row] = number;
      // A value that gives the row bits of its state is a write of its state
      what |= this.states.givesStates(whole)
        ? ROW_WRITE_VALUES | ROW_WRITE_STATE
        : ROW_WRITE_VALUES;
    }
    let flags = data.flags[row];
    // A flag is raised by `true` only: any other value given lowers it (`undefined` and `null` are
    // no flag)
    for (const [bit, values, selection] of columns.flags) {
      if (!writesTo(selection, i)) continue;
      flags = values[i] === true ? flags | bit : flags & ~bit;
    }
    if (deleted && deleted[i] !== 0) flags |= ROW_FLAG_DELETED;
    // A row deleted written not deleted comes back at its place, as it was
    else if (deleted) flags &= ~ROW_FLAG_DELETED;
    if (flags !== data.flags[row]) {
      deletion = (flags & ROW_FLAG_DELETED) !== (data.flags[row] & ROW_FLAG_DELETED);
      data.flags[row] = flags;
      what |= ROW_WRITE_STATE;
    }
    for (const [key, values, selection] of columns.properties) {
      if (!writesTo(selection, i) || !writeRowValue(group, row, key, values[i])) continue;
      what |= ROW_WRITE_VALUES;
      keys ??= [];
      keys.push(key);
    }
    // The state the drawing is told of, and the one the copies are made again for, are one
    const geometryWritten = (what & ROW_WRITE_GEOMETRY) !== 0;
    const recounted =
      geometryWritten && (countBefore < 0 || groupRowVertices(group, row) !== countBefore);
    const wrote =
      ((what & ROW_WRITE_STATE) !== 0 ? WROTE_STATE : 0) |
      (deletion ? WROTE_DELETED : 0) |
      (geometryWritten ? WROTE_BOX : 0) |
      (recounted ? WROTE_COUNT : 0);
    if (wrote !== 0) this.record.written(group, row, wrote);
    if (what === 0) return null;
    return {
      group: group.handle,
      row,
      handle: data.rows[row],
      what,
      sameShape: shape.sameShape,
      from: shape.from,
      to: shape.to,
      keys: keys ?? NO_KEYS,
    };
  }
}
