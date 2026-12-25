// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The reads of the rows (`TableReads`): the values of the fields of rows, the rows of ids, the keys
 * the rows hold, the scans of the rows of tables a batch at a time, and the views of the tables
 * handed out. A row is read where it is: in its group, in the delta of its table, or from its input
 * while it is a new row read from its creation
 */

import { utf8String, VALUE_ABSENT, type ValueStringCache } from '@sakuzu/tabane/columns';
import { KasaneError } from '../kasane-error.js';
import { FreshPageValues } from '../row-blocks/page-values.js';
import type { RowInput } from '../row-blocks/row-group-builder.js';
import { ROW_FLAG_DELETED } from '../row-blocks/row-group-types.js';
import { addKeysOfInput } from './creation.js';
import type { GroupReads, GroupTable } from './group-table.js';
import type { KeptDeletions } from './kept-deletions.js';
import type { NewRows } from './new-rows.js';
import { KEYED_COLUMN, type RowGroup } from './row-group.js';
import {
  type RowFieldRead,
  rowFieldReadOf,
  rowFieldValue,
  rowHoldsKey,
  rowShapeAt,
  rowShapeReader,
} from './row-group-read.js';
import type { IdReads, RowPlaces } from './row-places.js';
import { STATE_ELSEWHERE } from './row-state.js';
import type { RowTable, TableOrder } from './row-table.js';
import {
  DELETED_FIELD,
  type ReadValuesOptions,
  type RowField,
  type RowValues,
} from './row-values.js';
import { ShapeColumnsRead } from './shape-columns-read.js';
import { NO_KEYS } from './shared-values.js';
import type { StyleTable } from './style-table.js';
import type { TableDefinition } from './table-definition.js';
import type { TableRowBoxes } from './table-row-boxes.js';
import type { TableView } from './table-view.js';
import type { RowCursor, RowRef, TableScanOptions } from './types.js';
import { isWellFormedString } from './value-checks.js';

/**
 * What reading a row needs besides the row: the values the tables keep, the groups and the strings
 * read
 */
export interface RowReadContext<V = unknown> {
  /** The values of the column the tables keep */
  readonly styles: StyleTable<V>;
  /** The groups of the tables */
  readonly groups: GroupTable;
  /** The strings kept */
  readonly strings: ValueStringCache;
}

/** The number of handles a scan reads at a time when not told */
const SCAN_BATCH = 1024;

/**
 * The reads of the rows of the tables
 *
 * @typeParam V - The values of the `whole` column the tables keep
 */
export class TableReads<V = unknown> {
  readonly readContext: RowReadContext<V>;
  /** The views of the tables handed out (`tableView`), until the rows are taken out */
  private readonly tableViews = new Map<string, TableView>();
  private readonly ids: IdReads;
  private readonly groups: GroupReads;

  /**
   * @param groups The groups, handed to the user of the tables with what reading a row needs
   *   (`readContext`), and read here
   * @param makeView Makes the view of a table handed out
   */
  constructor(
    private readonly definition: TableDefinition,
    groups: GroupTable,
    private readonly styles: StyleTable<V>,
    strings: ValueStringCache,
    private readonly places: RowPlaces,
    private readonly kept: KeptDeletions,
    private readonly rowBoxes: TableRowBoxes,
    private readonly newRows: NewRows,
    private readonly makeView: (table: RowTable) => TableView,
  ) {
    this.ids = places.ids;
    this.groups = groups;
    this.readContext = { styles, groups, strings };
  }

  /** The views handed out go (the rows are all taken out) */
  clear(): void {
    this.tableViews.clear();
  }

  /**
   * The values the fields given have now, for the rows given (see `Tables.readValues`): the place
   * (`parent`, `key`), a `shape` column as its name, depth and points (or, read as columns, into
   * `RowValues.shapes`), a `value` column as its value, a `struct` column as an object of its keys
   * and a key of it as its value, a `flag` column as a boolean, and the deletion (`deleted`) into
   * `RowValues.deleted`
   *
   * Only the fields named are read: how each is read is worked out once, before the rows, and no
   * other value of a row is made
   */
  readValues(
    rows: Int32Array,
    read: readonly RowField[],
    options: ReadValuesOptions = {},
  ): RowValues {
    this.definition.fields.checkRead(read);
    const n = rows.length;
    const shapeName = this.definition.inputColumns.shape;
    const asColumns = options.shapes === 'columns';
    const fields = new Map<RowField, unknown[]>();
    let deleted: Uint8Array | undefined;
    let shapes: ShapeColumnsRead | null = null;
    for (const field of read) {
      if (field === DELETED_FIELD) deleted ??= new Uint8Array(n);
      else if (asColumns && field === shapeName) shapes ??= new ShapeColumnsRead(n);
      else fields.set(field, new Array(n).fill(undefined));
    }
    // How each field is read, worked out once for the rows
    const lists: unknown[][] = [];
    const reads: Array<RowFieldRead | 'parent' | 'key'> = [];
    for (const [field, list] of fields) {
      lists.push(list);
      reads.push(
        field === 'parent' || field === 'key'
          ? field
          : rowFieldReadOf(this.definition.inputColumns, field),
      );
    }
    const kept = this.styles as StyleTable;
    const { dimensions } = this.definition;
    // The values of the columns each page keeps are made afresh for this read, and kept by nobody
    const fresh = new FreshPageValues(options.objects ?? 'own');
    // Only the places and the deletions read: a new row is read from its input
    const placesOnly = shapes === null && reads.every((how) => how === 'parent' || how === 'key');
    for (let i = 0; i < n; i++) {
      const creation = placesOnly ? this.newRows.newRowOf(rows[i]) : undefined;
      if (creation) {
        const input = creation.inputOf(rows[i]) as RowInput;
        if (deleted) deleted[i] = input.deleted === true ? 1 : 0;
        for (let f = 0; f < reads.length; f++) {
          if (reads[f] === 'key') {
            lists[f][i] = input.key;
          } else {
            const parent = input.group ?? -1;
            lists[f][i] = parent >= 0 ? this.groups.idOf(parent) : creation.table.tableId;
          }
        }
        continue;
      }
      if (!this.places.findPlace(rows[i])) {
        if (deleted) deleted[i] = 1;
        continue;
      }
      const table = this.places.foundTable as RowTable;
      const group = this.places.foundGroup as RowGroup;
      const row = this.places.foundRow;
      const data = group.data;
      if (deleted) deleted[i] = (data.flags[row] & ROW_FLAG_DELETED) !== 0 ? 1 : 0;
      if (shapes) {
        const reader = rowShapeReader(group, row);
        if (reader) {
          const bits = dimensions ? dimensions.ofRow(data, row, kept) : 0;
          shapes.add(i, reader, rowShapeAt(group, row), bits);
        }
      }
      for (let f = 0; f < reads.length; f++) {
        const how = reads[f];
        if (how === 'parent') {
          const parent = data.groups[row];
          lists[f][i] = parent >= 0 ? this.groups.idOf(parent) : table.tableId;
        } else if (how === 'key') {
          lists[f][i] = utf8String(data.keys, row);
        } else {
          lists[f][i] = rowFieldValue(how, kept, fresh, group, row);
        }
      }
    }
    return {
      rows: Int32Array.from(rows),
      fields,
      ...(shapes && { shapes: new Map([[shapeName as string, shapes.finish()]]) }),
      ...(deleted && { deleted }),
    };
  }

  /**
   * The handle of the row of an id (undefined for an id of no row, or of a row deleted, and for a
   * string with a lone surrogate, which is the id of no row)
   */
  handleOf(id: string): RowRef | undefined {
    if (!isWellFormedString(id)) return undefined;
    const handle = this.ids.handleOf(id);
    if (handle < 0) return undefined;
    // A new row is read from its input
    const creation = this.newRows.newRowOf(handle);
    if (creation) return creation.inputOf(handle)?.deleted === true ? undefined : handle;
    const place = this.places.placeOf(handle);
    if (!place) return undefined;
    return (place.group.data.flags[place.row] & ROW_FLAG_DELETED) !== 0 ? undefined : handle;
  }

  /** The row of an id, and whether it is deleted (see `TablesWriter.getRowRefWithDeleted`) */
  lookup(id: string): { row: RowRef; deleted: boolean } | undefined {
    // A string with a lone surrogate is the id of no row
    if (!isWellFormedString(id)) return undefined;
    const handle = this.ids.handleOf(id);
    if (handle < 0) return undefined;
    const place = this.places.placeOf(handle);
    return {
      row: handle,
      deleted: !place || (place.group.data.flags[place.row] & ROW_FLAG_DELETED) !== 0,
    };
  }

  /**
   * The keys the rows hold in the `struct` column (see `Tables.listKeys`): of the rows given (a
   * deleted row the tables still hold with the keys it had), or, when none is given, of every row
   * of every table read where it is (in a page, the delta or a creation), deleted rows left out. A
   * key is looked for in a page until a row there holds it, and no value is read
   */
  listKeys(column: string, rows?: Int32Array): string[] {
    if (column !== this.definition.inputColumns.keyed) {
      throw new KasaneError(
        'invalidInput',
        `Tables: ${JSON.stringify(column)} is not a struct column`,
      );
    }
    const found = new Set<string>();
    if (rows) {
      for (const handle of rows) this.addKeysOfRow(handle, column, found);
      return [...found];
    }
    for (const table of this.places.allTables) {
      for (let g = 0; g < table.groupCount; g++) this.addKeysOfGroup(table.groupAt(g), found);
      for (const part of table.delta.parts) this.addKeysOfGroup(part.group, found, part.gone);
    }
    this.newRows.addKeys(column, found);
    return [...found];
  }

  /**
   * Adds the keys a row holds in the `struct` column: a deleted row the tables still hold gives
   * the keys it had, as `readValues` reads it; a row whose id is forgotten, or that is not there,
   * gives none
   */
  private addKeysOfRow(handle: RowRef, column: string, found: Set<string>): void {
    if (this.kept.isForgotten(handle)) return;
    // A new row read from its creation is read from its input
    const input = this.newRows.newRowInputOf(handle);
    if (input) {
      addKeysOfInput(input, column, found, true);
      return;
    }
    if (!this.places.findPlace(handle)) return;
    const group = this.places.foundGroup as RowGroup;
    const row = this.places.foundRow;
    const keys = group.data.keyed[KEYED_COLUMN]?.keys ?? NO_KEYS;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (!found.has(key) && rowHoldsKey(group, row, key)) found.add(key);
    }
    group.values?.forEach(row, (key, value) => {
      if (value.tag !== VALUE_ABSENT) found.add(key);
    });
  }

  /**
   * Adds the keys the rows of a group read there hold in the `struct` column, deleted rows left
   * out: a key is looked for until a row holds it
   *
   * @param gone For a part of a delta, its rows gone (left out)
   */
  private addKeysOfGroup(group: RowGroup, found: Set<string>, gone?: Uint8Array): void {
    const data = group.data;
    const keyed = data.keyed[KEYED_COLUMN];
    if (keyed) {
      for (let k = 0; k < keyed.keys.length; k++) {
        const key = keyed.keys[k];
        if (found.has(key)) continue;
        const values = keyed.columns[k];
        const entries = values.rows ? values.rows.length : values.length;
        for (let e = 0; e < entries; e++) {
          if (values.tags[e] === VALUE_ABSENT) continue;
          const row = values.rows ? values.rows[e] : e;
          if (!rowHoldsKey(group, row, key) || !this.readsHere(group, row, gone)) continue;
          found.add(key);
          break;
        }
      }
    }
    // The keys written in place (one a page does not hold, or a key of the page its rows lost)
    const written = group.values;
    if (!written) return;
    for (const key of written.keys()) {
      if (found.has(key)) continue;
      const rows = written.rowsOf(key);
      if (!rows) continue;
      for (const row of rows.keys()) {
        if ((rows.get(row) as { tag: number }).tag === VALUE_ABSENT) continue;
        if (!this.readsHere(group, row, gone)) continue;
        found.add(key);
        break;
      }
    }
  }

  /**
   * Whether a row of a group is a row of its table read there and not deleted: a row of a page
   * not read from the delta or from another page, a row of a part of the delta that is not gone
   * (`gone`)
   */
  private readsHere(group: RowGroup, row: number, gone?: Uint8Array): boolean {
    if ((group.data.flags[row] & ROW_FLAG_DELETED) !== 0) return false;
    if (group.delta) return gone?.[row] !== 1;
    return (group.state[row] & STATE_ELSEWHERE) === 0;
  }

  /**
   * Reads the handles of the rows of tables a batch at a time. The rows of a table in its order
   * are read from the order as each batch is asked for (no list of every row is made); the rows a
   * box finds are found when the table is reached. The rows of a table are the ones of its order
   * when the scan reaches it: a row created or moved after is not read; a row of it deleted after
   * is not read by a later batch.
   *
   * @param after A row the scan starts after: the tables before its table are not read, and its
   *   table is read from the row that follows it in the order (in the rows a box finds, from the
   *   one that follows it there; none when the box does not find it). Nothing is read when its
   *   table is not one of the tables read, or when the row is not there. Every row when omitted
   */
  scan(options: TableScanOptions, after?: RowRef): RowCursor {
    const tables = (options.tableIds ?? [...this.places.tableIds])
      .map((id) => this.places.rowTable(id))
      .filter((table): table is RowTable => table !== undefined);
    const batch = Math.max(1, Math.floor(options.batchSize ?? SCAN_BATCH));
    const bbox = options.bbox;
    let tableAt = 0;
    // The row the scan starts after, until its table is reached
    let startAfter: RowRef | undefined;
    if (after !== undefined) {
      const table = this.places.placeOf(after)?.table;
      tableAt = table === undefined ? -1 : tables.indexOf(table);
      if (tableAt < 0) tableAt = tables.length;
      else startAfter = after;
    }
    // The table being read: the rows of its order, or the rows a box found, and where it is read
    let order: TableOrder | null = null;
    let found: number[] | null = null;
    let at = 0;
    return {
      next: (): Int32Array | null => {
        // Made at the size of the rows read, not of the batch asked for (a batch of any size, an
        // infinite one included, makes no array larger than the rows it holds)
        let out = new Int32Array(Math.min(batch, SCAN_BATCH));
        let n = 0;
        const room = (): void => {
          if (n < out.length) return;
          const grown = new Int32Array(Math.min(batch, out.length * 2));
          grown.set(out);
          out = grown;
        };
        while (n < batch && tableAt < tables.length) {
          if (!order && !found) {
            const table = tables[tableAt];
            if (bbox) {
              const list: number[] = [];
              const take = (group: RowGroup, row: number): void => {
                if ((group.data.flags[row] & ROW_FLAG_DELETED) === 0) {
                  list.push(group.data.rows[row]);
                }
              };
              if (options.order === 'any') {
                // The rows found in the index of the boxes, as it gives them
                for (const handle of this.rowBoxes.search(
                  table.serial,
                  bbox[0],
                  bbox[1],
                  bbox[2],
                  bbox[3],
                )) {
                  const place = this.places.placeOf(handle);
                  if (place?.table === table && table.readsRow(place.group, place.row)) {
                    take(place.group, place.row);
                  }
                }
              } else {
                this.rowBoxes.searchTable(table, [bbox[0], bbox[1], bbox[2], bbox[3]], take);
              }
              found = list;
              at = startAfter === undefined ? 0 : list.indexOf(startAfter) + 1;
              // A row the box does not find: nothing after it is read
              if (startAfter !== undefined && at === 0) {
                tableAt = tables.length;
                found = null;
                break;
              }
            } else {
              order = table.rowOrder();
              at = startAfter === undefined ? 0 : order.handles.indexOf(startAfter) + 1;
              if (startAfter !== undefined && at === 0) {
                tableAt = tables.length;
                order = null;
                break;
              }
            }
            startAfter = undefined;
          }
          if (found) {
            while (n < batch && at < found.length) {
              room();
              out[n++] = found[at++];
            }
            if (at >= found.length) {
              tableAt++;
              found = null;
            }
          } else if (order) {
            const { handles, groups, rows } = order;
            while (n < batch && at < handles.length) {
              const data = groups[at].data;
              if ((data.flags[rows[at]] & ROW_FLAG_DELETED) === 0) {
                room();
                out[n++] = handles[at];
              }
              at++;
            }
            if (at >= handles.length) {
              tableAt++;
              order = null;
            }
          }
        }
        if (n === 0) return null;
        return n < out.length ? out.slice(0, n) : out;
      },
    };
  }

  /** The view of the rows of a table (undefined for a table that holds no rows) */
  tableView(tableId: string): TableView | undefined {
    const table = this.places.rowTable(tableId);
    if (!table) return undefined;
    let view = this.tableViews.get(tableId);
    if (!view) {
      view = this.makeView(table);
      this.tableViews.set(tableId, view);
    }
    return view;
  }
}
