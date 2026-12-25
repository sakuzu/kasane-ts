// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The index of the boxes of the rows of the tables (`TableRowBoxes`): every row of the tables in
 * one spatial index by the box it covers as it is drawn, the box of its positions or the box the
 * user of the tables gives for it (`TablesOptions.rowBBoxes`), and the searches of the rows of
 * a table whose boxes meet boxes, in the order of the table. The rows whose boxes may have changed
 * are marked here, and their boxes made again when the index is next read
 */

import { pageRowBox } from '../row-blocks/row-bounds.js';
import { ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import { RowBoxIndex, type RowBoxIndexOptions, type RowBoxSource } from './row-box-index.js';
import type { RowGroup } from './row-group.js';
import { groupRowRead, rowShapeReader } from './row-group-read.js';
import type { RowPlace, RowPlaces } from './row-places.js';
import type { RowTable } from './row-table.js';
import type { StyleTable } from './style-table.js';
import type { TableDefinition } from './table-definition.js';
import { type TableRecord, WROTE_BOX } from './table-record.js';
import type { RowRef } from './types.js';
import { recordWork } from './work-counts.js';

/** What the index reads of the user of the tables: the boxes it gives the rows */
export interface GivenBoxes {
  /**
   * The box the user of the tables gives a row that is not deleted, written to `out`: true when
   * it gives one, false when it gives one that is not finite (no box), null for a row that takes
   * the box of its positions
   *
   * @param inBuild Whether the box is read for a build of every box
   */
  givenRowBox(place: RowPlace, out: Float64Array, inBuild: boolean): boolean | null;
  /** Whether the user of the tables gives the box of a row: a write of any value of it marks it */
  hasGivenBox(group: RowGroup, row: number): boolean;
}

/**
 * The box the user of the tables gives a row (`TablesOptions.rowBBoxes`), written to
 * `out`, as `GivenBoxes.givenRowBox` answers: `hasBBox` and `writeBBox` are asked each time, their
 * answers not kept. A row without a shape has no box, and they are not asked
 */
export function givenBoxOf(
  definition: TableDefinition,
  place: RowPlace,
  out: Float64Array,
  styles: StyleTable,
): boolean | null {
  const boxes = definition.givenBoxes;
  if (!boxes) return null;
  const { group, row } = place;
  // A row without a shape has no box, whatever its values
  if (rowShapeReader(group, row) === undefined) return false;
  // The value of the column is read first: a row that gives no box is read no further
  if (!boxes.hasBBox(definition.boxValueOf(group, row, styles))) return null;
  if (!boxes.writeBBox(groupRowRead(group, row, definition.fieldReadOf, styles), out)) return false;
  return isFiniteBox(out);
}

/**
 * Whether the user of the tables gives the box of a row (`TablesOptions.rowBBoxes`):
 * never for a row without a shape, which has no box
 */
export function givesBoxOf(
  definition: TableDefinition,
  group: RowGroup,
  row: number,
  styles: StyleTable,
): boolean {
  const boxes = definition.givenBoxes;
  if (!boxes || rowShapeReader(group, row) === undefined) return false;
  return boxes.hasBBox(definition.boxValueOf(group, row, styles));
}

/** Whether the four numbers of a box are finite (a box given that is not is no box) */
function isFiniteBox(box: Float64Array): boolean {
  return (
    Number.isFinite(box[0]) &&
    Number.isFinite(box[1]) &&
    Number.isFinite(box[2]) &&
    Number.isFinite(box[3])
  );
}

/** The rows of the tables and their boxes, as the index reads them */
class TableBoxSource implements RowBoxSource {
  constructor(
    private readonly places: RowPlaces,
    private readonly given: GivenBoxes,
  ) {}

  /**
   * The box of a row as it is drawn now, and the number of its table (null for no row): the box
   * the user of the tables gives for it, or the box of its positions
   */
  boxOf(handle: RowRef, out: Float64Array, inBuild: boolean): number | null {
    const place = this.places.placeOf(handle);
    if (!place) return null;
    const { table, group, row } = place;
    if ((group.data.flags[row] & ROW_FLAG_DELETED) !== 0) return null;
    const given = this.given.givenRowBox(place, out, inBuild);
    if (given !== null) return given ? table.serial : null;
    return table.rowBox(group, row, out) ? table.serial : null;
  }

  rowLists(): readonly Int32Array[] {
    return this.places.allTables.map((table) => table.rowOrder().handles);
  }

  countRows(): number {
    let count = 0;
    for (const table of this.places.allTables) count += table.groupRowCount + table.delta.length;
    return count;
  }
}

/** The index of the boxes of the rows of the tables, and the searches of the rows in it */
export class TableRowBoxes extends RowBoxIndex {
  constructor(
    private readonly places: RowPlaces,
    private readonly given: GivenBoxes,
    options: RowBoxIndexOptions,
  ) {
    super(new TableBoxSource(places, given), options);
  }

  /**
   * The box of a row as the ranges read it, written to `out`: the box the user of the tables
   * gives, or the box of its points (false for a row without one)
   */
  rowBoxAt(place: RowPlace, out: Float64Array): boolean {
    const given = this.given.givenRowBox(place, out, false);
    if (given !== null) return given;
    return pageRowBox(place.group.data, place.row, out);
  }

  /**
   * The rows of a table whose boxes meet one of the boxes (`[minX, minY, maxX, maxY]` one after
   * another), each once, in the order of the table
   *
   * @param visit Receives each row, in order, with the group it is read from
   */
  searchTable(
    table: RowTable,
    boxes: readonly number[],
    visit: (group: RowGroup, row: number) => void,
  ): void {
    table.visitInOrder(this.rowsInBoxes(table, boxes), visit);
  }

  /**
   * The rows of a table whose boxes meet one of the boxes, each once, by the group they are read
   * from
   */
  private rowsInBoxes(table: RowTable, boxes: readonly number[]): Map<RowGroup, number[]> {
    const found = new Map<RowGroup, number[]>();
    // A row found in a box before is not taken again (one box needs no check)
    const seen = boxes.length > 4 ? new Set<RowRef>() : null;
    // The rows found come by neighbourhoods, often many of one group after another: the group of
    // the last row and its list are kept
    let lastGroup: RowGroup | null = null;
    let lastRows: number[] = [];
    for (let at = 0; at + 3 < boxes.length; at += 4) {
      const handles = this.search(
        table.serial,
        boxes[at],
        boxes[at + 1],
        boxes[at + 2],
        boxes[at + 3],
      );
      for (const handle of handles) {
        if (seen) {
          if (seen.has(handle)) continue;
          seen.add(handle);
        }
        const place = this.places.placeOf(handle);
        if (!place || place.table !== table) continue;
        if (place.group !== lastGroup) {
          lastGroup = place.group;
          let rows = found.get(place.group);
          if (!rows) {
            rows = [];
            found.set(place.group, rows);
          }
          lastRows = rows;
        }
        lastRows.push(place.row);
      }
    }
    return found;
  }

  /** The rows in the index, and the bytes it holds about, once it is built */
  sizeBuilt(): { readonly rows: number; readonly bytes: number } {
    this.search(-1, 0, 0, 0, 0);
    return { rows: this.size, bytes: this.bytes };
  }

  /**
   * Whether the user of the tables gives the box of a row (`TablesOptions.rowBBoxes`): a write of
   * any value of it may give it another box
   */
  givesBox(group: RowGroup, row: number): boolean {
    return this.given.hasGivenBox(group, row);
  }

  /**
   * Marks the rows whose boxes may have changed in an operation, from what the record holds: the
   * rows of the row groups taken in and of the pages taken into the deltas, the rows written values
   * their boxes are made of, the rows whose geometry was written in place; every row once the boxes
   * given are to be read again or the rows were all taken out. A list nothing was added to is
   * passed by one comparison
   */
  derive(record: TableRecord): void {
    recordWork.boxesDerived++;
    if (record.whole.length > 0) {
      this.markAll();
      return;
    }
    // Each list taken once, before it is gone through: one not added to is passed by one comparison
    const groupsIn = record.groupsIn;
    for (let i = 0; i < groupsIn.length; i++) this.mark(groupsIn[i].data.rows);
    const pagesIn = record.pagesIn;
    for (let i = 0; i < pagesIn.length; i++) this.mark(pagesIn[i]);
    const boxValues = record.boxValues;
    if (boxValues.length > 0) this.mark(boxValues);
    const what = record.writtenWhat;
    if (what.length > 0) {
      const writtenGroups = record.writtenGroups;
      const writtenRows = record.writtenRows;
      for (let i = 0; i < what.length; i++) {
        if ((what[i] & WROTE_BOX) === 0) continue;
        this.markOne(writtenGroups[i].data.rows[writtenRows[i]]);
      }
    }
  }
}
