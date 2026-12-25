// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The tables as they are handed out (`createTables`): the reading side (`Tables`), given to every
 * reader, and the writing side (`TablesWriter`), kept by the one that writes the rows. The side
 * that draws reads the pages of the tables through `listPages` of `@sakuzu/kasane/render`.
 *
 * Every read through the reading side calls what the user gives as `beforeRead` first: a user that
 * writes over several tasks finishes the write there, so that what is read is what the write
 * leaves.
 */

import type { BBox } from '../bbox-type.js';
import { KasaneError } from '../kasane-error.js';
import type { ReadValuesOptions, RowField, RowValues } from './row-values.js';
import type { ItemRefs, TableListedView, TableView } from './table-view.js';
import { type Pages, type TablesOptions, TablesStore } from './tables-store.js';
import type { TablesWriter } from './tables-writer.js';
import type { GroupRef, RowCursor, RowRef, TableScanOptions } from './types.js';

/**
 * The reading side of the tables: handed out to every reader.
 */
export interface Tables {
  /** The rows of a table (undefined for a table that holds no rows) */
  get(tableId: string): TableView | undefined;
  /** The row of an id (undefined for an unknown or deleted row) */
  getRowRef(id: string): RowRef | undefined;
  /** The id of a row (undefined for an unknown row) */
  getRowId(row: RowRef): string | undefined;
  /**
   * The id of a group, as {@link ItemRefs} and {@link TableView.listGroupMembers} name it
   * (undefined for an unknown group). A group deleted is known while the tables hold a row that
   * names it (a row deleted, or the copy a row moved elsewhere left) and while a token keeps it
   */
  getGroupId(group: GroupRef): string | undefined;
  /**
   * The group of an id (undefined for an unknown group). A group deleted is known while the tables
   * hold a row that names it (a row deleted, or the copy a row moved elsewhere left) and while a
   * token keeps it: a group of its id is written meanwhile by the reference returned here
   */
  getGroupRef(id: string): GroupRef | undefined;
  /**
   * The key of the order of a group: where the group stands among the items of its table, its
   * members following each other at its place. It is the key last written, read at once, and
   * the items of the table ({@link TableView.listItems}) are read in the order of it at once: a new
   * key puts the rows of the members at their new place over the rebuilds of the pages, and the
   * rows ({@link TableView.listRowRefs}) are read and drawn in the order before until then. A group
   * is answered whether its table holds rows or not, and a group deleted while the tables hold a
   * row that names it (a row deleted, or the copy a row moved elsewhere left) and while a token
   * keeps it
   *
   * @returns The key (undefined for an unknown group)
   */
  getGroupKey(group: GroupRef): string | undefined;
  /**
   * Reads the rows of tables, a batch at a time (the deleted rows left out), with `for...of`:
   * each batch is an array of rows (`RowRef`). What is returned is read once: a scan read again
   * is a new call. The rows of a table are the ones it holds when the scan reaches it: a row
   * created or moved while the scan reads is not read, and a row deleted while it reads is not
   * read by a later batch
   */
  scan(options?: TableScanOptions): IterableIterator<Int32Array>;
  /**
   * The values the fields given have now, for the rows given: written back, they put the rows
   * that are there back as they are (a `struct` column read as a whole is not written back). The
   * field `deleted` reads the deletion of the rows into `RowValues.deleted` (a row that is not there counting as deleted). Only the fields named are
   * read
   *
   * A `shape` column is read as a shape per row (`'values'`, the default), or as columns into
   * `RowValues.shapes` (`{ shapes: 'columns' }`): the points and offsets of each form, and the
   * form and the row there of each row (-1 for a row without a shape, or not there), in the
   * dimensions of the rows read together that have a shape (NaN for a dimension a row does not
   * have)
   *
   * @param rows - The rows (`RowRef`)
   * @param fields - The fields read: `parent`, `key`, `deleted`, and the columns declared (a key of
   *   a `struct` column as `<column>:<key>`, or the column as a whole by its name)
   * @param options - How a `shape` column is read (as a shape per row when omitted), and whether the
   *   rows share the objects of the values each page keeps (an object per row when omitted)
   * @throws `KasaneError` with the code `invalidInput` for a name that is not a field of a row
   */
  readValues(rows: Int32Array, fields: readonly RowField[], options?: ReadValuesOptions): RowValues;
  /**
   * The keys the rows given hold in a `struct` column, each once, in no
   * particular order: read their values with `readValues`, as the fields
   * `<column>:<key>`. A row holds a key when it has a value for it. A
   * deleted row the tables still hold is read as `readValues` reads it,
   * with the keys it had; a row that is not there holds none
   *
   * @param column - The `struct` column
   * @param rows - The rows (`RowRef`); every row of every table that is not
   *   deleted when omitted
   * @throws `KasaneError` with the code `invalidInput` when the column is
   *   not a `struct` column
   */
  listKeys(column: string, rows?: Int32Array): string[];
}

const PAGES = new WeakMap<Tables, Pages>();

/**
 * Creates the tables, as their reading side and their writing side.
 *
 * @example
 * ```ts
 * const { tables, writer } = createTables({
 *   columns: { geometry: 'shape', fid: 'value', properties: 'struct' },
 * });
 * writer.addPages('0000000000000-1', pages);
 * const view = tables.get('0000000000000-1');
 * ```
 * @throws `KasaneError` with the code `invalidInput` when the columns cannot be held, a column is
 *   not declared with a type of a column, or a column is named by an empty name, a name that holds
 *   a `:`, or a fixed field (`parent`, `key` and `deleted` of a row; `id`, `parent`, `key` and
 *   `deleted` of a group for a group column)
 */
export function createTables(options: TablesOptions): {
  /** The reading side */
  tables: Tables;
  /** The writing side */
  writer: TablesWriter;
} {
  const store = new TablesStore(options);
  const gate = options.beforeRead ?? noRead;
  const gated = new WeakMap<TableView, TableView>();
  const tables: Tables = {
    get: (tableId) => {
      gate();
      const view = store.tableView(tableId);
      if (!view) return undefined;
      let out = gated.get(view);
      if (!out) {
        out = new GatedTableView(view, gate);
        gated.set(view, out);
      }
      return out;
    },
    getRowRef: (id) => {
      gate();
      return store.handleOf(id);
    },
    getRowId: (row) => {
      gate();
      return store.ids.idOf(row);
    },
    getGroupId: (group) => {
      gate();
      return store.groups.idOf(group);
    },
    getGroupRef: (id) => {
      gate();
      const group = store.groups.handleOfId(id);
      return group >= 0 ? group : undefined;
    },
    getGroupKey: (group) => {
      gate();
      return store.getGroupKey(group);
    },
    scan: (options) => {
      gate();
      return batchesOf(store.scan(options ?? {}), gate);
    },
    readValues: (rows, fields, options) => {
      gate();
      return store.readValues(rows, fields, options);
    },
    listKeys: (column, rows) => {
      gate();
      return store.listKeys(column, rows);
    },
  };
  PAGES.set(tables, store);
  return { tables, writer: store };
}

/**
 * What the side that draws reads of tables made by {@link createTables}: their pages without a
 * copy, where a row is read, the groups, the write marks and the rebuilds of the pages
 *
 * @throws `KasaneError` with the code `invalidInput` for tables made elsewhere
 */
export function listPages(tables: Tables): Pages {
  const pages = PAGES.get(tables);
  if (!pages) {
    throw new KasaneError('invalidInput', 'listPages: the tables were not made by createTables');
  }
  return pages;
}

/** What is called before a read when the user gives nothing (`beforeRead`) */
function noRead(): void {}

/** The batches of a scan, each read through the gate (`beforeRead`) */
function* batchesOf(cursor: RowCursor, gate: () => void): Generator<Int32Array, void, undefined> {
  for (;;) {
    gate();
    const batch = cursor.next();
    if (batch === null) return;
    yield batch;
  }
}

/** A view of a table handed out by the reading side: each read calls `beforeRead` first */
class GatedTableView implements TableView {
  readonly listed: TableListedView;

  constructor(
    private readonly view: TableView,
    private readonly gate: () => void,
  ) {
    const listed = view.listed;
    this.listed = {
      get itemCount(): number {
        gate();
        return listed.itemCount;
      },
      listItems(start: number, count: number): ItemRefs {
        gate();
        return listed.listItems(start, count);
      },
      countGroupMembers(group: GroupRef): number {
        gate();
        return listed.countGroupMembers(group);
      },
      listGroupMembers(group: GroupRef, start: number, count: number): Int32Array {
        gate();
        return listed.listGroupMembers(group, start, count);
      },
    };
  }

  get tableId(): string {
    return this.view.tableId;
  }
  get rowCount(): number {
    this.gate();
    return this.view.rowCount;
  }
  get rowCountWithDeleted(): number {
    this.gate();
    return this.view.rowCountWithDeleted;
  }
  get itemCount(): number {
    this.gate();
    return this.view.itemCount;
  }
  listVisibleRowRefs(bbox: Readonly<BBox>): Int32Array {
    this.gate();
    return this.view.listVisibleRowRefs(bbox);
  }
  getRowBBox(row: RowRef): BBox | null {
    this.gate();
    return this.view.getRowBBox(row);
  }
  getVisibleRowsVersion(): number {
    this.gate();
    return this.view.getVisibleRowsVersion();
  }
  listRowRefs(start: number, count: number): Int32Array {
    this.gate();
    return this.view.listRowRefs(start, count);
  }
  listItems(start: number, count: number): ItemRefs {
    this.gate();
    return this.view.listItems(start, count);
  }
  countGroupMembers(group: GroupRef): number {
    this.gate();
    return this.view.countGroupMembers(group);
  }
  listGroupMembers(group: GroupRef, start: number, count: number): Int32Array {
    this.gate();
    return this.view.listGroupMembers(group, start, count);
  }
}
