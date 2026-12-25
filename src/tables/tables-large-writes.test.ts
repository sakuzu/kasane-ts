// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Many new rows written at once
 *
 * - A write of more new rows than a call may take as its arguments is read whole at every step of
 *   the work after it (`rebuild`, `advanceQueuedBlocks`), and the work ends: the rows built into
 *   row groups of their own, the same with rows whose ids are forgotten among them, and the rows
 *   that go to the delta
 * - The rows read to take the rows of each row group taken in out of the new rows written grow as
 *   the rows written, not as their square: by the rows written, about the same for ten times the
 *   rows (less than twice). The work is counted in rows, not in time
 * - A throw while a row group of new rows is taken in leaves every row read by its id, and the
 *   table holds as many rows as were written
 * - Rows the tables build into one row group (`RowPlaces.buildRows`: the rows of a creation read
 *   before it is built, the rows coming into the delta) are one group past the rows and the
 *   coordinates of a page
 */

import { describe, expect, it } from 'vitest';
import { PAGE_MAX_ROW_SHARE, PAGE_MAX_VERTEX_SHARE } from '../row-blocks/page-cuts.js';
import {
  createPageBuilder,
  DEFAULT_TARGET_ROWS,
  DEFAULT_TARGET_VERTICES,
  type RowInput,
} from '../row-blocks/row-group-builder.js';
import type { RowPlaces } from './row-places.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import type { TableWorkBudget } from './types.js';
import { creationWork } from './work-counts.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
});

const TABLE = '0000000000000-1';

/** More rows than a call may take as its arguments */
const MANY = 300_000;

/** The time a test of many rows may take */
const LONG = 300_000;

/** Work with no limit: every step a call may do */
const UNBOUNDED: TableWorkBudget = {
  canStep: () => true,
  step: (work) => work(Number.POSITIVE_INFINITY),
};

/** A point */
function point(x: number) {
  return { name: 'Point', depth: 0 as const, points: [x * 1e-4, x * 0.5e-4] };
}

/** A column of ids, as `allocateRowRefs` takes it */
function byteColumnOf(ids: readonly string[]) {
  const encoder = new TextEncoder();
  const parts = ids.map((id) => encoder.encode(id));
  const offsets = new Int32Array(parts.length + 1);
  for (let i = 0; i < parts.length; i++) offsets[i + 1] = offsets[i] + parts[i].length;
  const bytes = new Uint8Array(offsets[parts.length]);
  parts.forEach((part, i) => {
    bytes.set(part, offsets[i]);
  });
  return { offsets, bytes };
}

/** A new row written */
interface NewRow {
  readonly id: string;
  readonly key: string;
  readonly deleted?: boolean;
}

/** Tables of one table, with a page of rows of keys `A` and `Z` when asked */
function tablesOf(withPage: boolean) {
  const { tables, writer } = createTables({ columns: COLUMNS });
  const pages = listPages(tables);
  if (withPage) {
    const builder = createPageBuilder({ columns: COLUMNS });
    builder.addRow({
      id: 'pa',
      key: 'A',
      values: { geometry: point(0), properties: { name: 'pa' } },
    });
    builder.addRow({
      id: 'pz',
      key: 'Z',
      values: { geometry: point(1), properties: { name: 'pz' } },
    });
    writer.addPages(TABLE, builder.finish());
    pages.addQueuedPages();
  }

  /** Writes new rows in one write */
  const create = (rows: readonly NewRow[]): Int32Array => {
    const refs = writer.allocateRowRefs(byteColumnOf(rows.map((row) => row.id)));
    writer.writeRows({
      rows: refs,
      fields: new Map<RowField, unknown[]>([
        ['parent', rows.map(() => TABLE)],
        ['key', rows.map((row) => row.key)],
        ['geometry', rows.map((_, i) => point(i))],
        ['properties:name', rows.map((row) => row.id)],
      ]),
      deleted: Uint8Array.from(rows, (row) => (row.deleted ? 1 : 0)),
    });
    return refs;
  };

  /**
   * The table holds `count` rows, and the rows of the ids named are read by their ids with what
   * was written
   */
  const expectRead = (count: number, ids: readonly string[]): void => {
    expect(tables.get(TABLE)?.rowCount).toBe(count);
    for (const id of ids) {
      const ref = tables.getRowRef(id);
      expect(ref, id).toBeGreaterThanOrEqual(0);
      const read = tables.readValues(Int32Array.of(ref as number), ['properties:name', 'deleted']);
      expect(read.fields.get('properties:name'), id).toEqual([id]);
      expect(read.deleted, id).toEqual(Uint8Array.of(0));
    }
  };

  /**
   * Runs the work a step at a time (`rebuild`, then `advanceQueuedBlocks`) until none is left,
   * checking the rows after each step
   */
  const runToEnd = (check: () => void): void => {
    for (let i = 0; i < 64 && pages.hasPendingWork; i++) {
      expect(() => pages.rebuild(UNBOUNDED)).not.toThrow();
      check();
      expect(() => pages.advanceQueuedBlocks(UNBOUNDED)).not.toThrow();
      check();
    }
    expect(pages.hasPendingWork).toBe(false);
  };

  return { tables, writer, pages, create, expectRead, runToEnd };
}

/** The key of new row `i` (in the order of the rows) */
const newKey = (i: number) => `M${String(i).padStart(7, '0')}`;

/** The ids of the first, the middle and the last of `count` rows */
const endsOf = (count: number) => [`n0`, `n${count >> 1}`, `n${count - 1}`];

describe('many new rows written at once', () => {
  it(
    'built into row groups of their own, are read at every step, and the work ends',
    () => {
      const tested = tablesOf(false);
      const rows = Array.from({ length: MANY }, (_, i) => ({ id: `n${i}`, key: newKey(i) }));
      expect(() => tested.create(rows)).not.toThrow();
      const check = () => tested.expectRead(MANY, endsOf(MANY));
      check();
      tested.runToEnd(check);
      check();
    },
    LONG,
  );

  it(
    'built into row groups of their own with rows whose ids are forgotten among them, are read at every step, and the work ends',
    () => {
      const tested = tablesOf(false);
      // Rows written deleted, first in the order of the keys, their ids forgotten
      const gone = Array.from({ length: 8 }, (_, i) => ({
        id: `g${i}`,
        key: `G${i}`,
        deleted: true,
      }));
      const rows = Array.from({ length: MANY }, (_, i) => ({ id: `n${i}`, key: newKey(i) }));
      const refs = tested.create([...gone, ...rows]);
      tested.writer.forgetIds(refs.subarray(0, gone.length));
      for (const row of gone) expect(tested.writer.getRowRefWithDeleted(row.id)).toBeUndefined();
      const check = () => tested.expectRead(MANY, endsOf(MANY));
      check();
      tested.runToEnd(check);
      check();
    },
    LONG,
  );

  it(
    'that go to the delta, are read at every step, and the work ends',
    () => {
      const tested = tablesOf(true);
      // Keys among the keys of the rows of the page: no row group of their own
      const rows = Array.from({ length: MANY }, (_, i) => ({ id: `n${i}`, key: newKey(i) }));
      expect(() => tested.create(rows)).not.toThrow();
      expect(listPages(tested.tables).deltaRowCount()).toBe(MANY);
      const check = () => tested.expectRead(MANY + 2, [...endsOf(MANY), 'pa', 'pz']);
      check();
      tested.runToEnd(check);
      check();
    },
    LONG,
  );
});

describe('the work of taking in many new rows written at once', () => {
  /** The rows read to take the rows of the groups out of their creation, by the rows written */
  const rowsReadBy = (count: number): number => {
    const tested = tablesOf(false);
    tested.create(Array.from({ length: count }, (_, i) => ({ id: `n${i}`, key: newKey(i) })));
    creationWork.rowsRead = 0;
    tested.runToEnd(() => {});
    tested.expectRead(count, endsOf(count));
    expect(creationWork.rowsRead).toBeGreaterThanOrEqual(count);
    return creationWork.rowsRead / count;
  };

  it(
    'reads as many rows by the rows written for ten times the rows',
    () => {
      const few = rowsReadBy(20_000);
      const many = rowsReadBy(200_000);
      expect(many / few).toBeLessThan(2);
    },
    LONG,
  );

  it('leaves every row read after a throw while a group is taken in', () => {
    const count = 20_000;
    const tested = tablesOf(false);
    const ids = Array.from({ length: count }, (_, i) => `n${i}`);
    tested.create(ids.map((id, i) => ({ id, key: newKey(i) })));
    /** Every row is read by its id with what was written, and the table holds them all */
    const expectAll = () => {
      tested.expectRead(count, endsOf(count));
      const refs = Int32Array.from(ids, (id) => tested.tables.getRowRef(id) as number);
      expect(refs.every((ref) => ref >= 0)).toBe(true);
      const read = tested.tables.readValues(refs, ['properties:name', 'deleted']);
      expect(read.fields.get('properties:name')).toEqual(ids);
      expect(read.deleted?.every((flag) => flag === 0)).toBe(true);
    };
    tested.pages.rebuild(UNBOUNDED);
    expect(tested.pages.hasQueuedBlocks).toBe(true);
    let thrown = 0;
    creationWork.beforeTakingOut = () => {
      creationWork.beforeTakingOut = null;
      thrown++;
      throw new Error('a throw while a group is taken in');
    };
    try {
      expect(() => tested.pages.advanceQueuedBlocks(UNBOUNDED)).toThrow(
        'a throw while a group is taken in',
      );
    } finally {
      creationWork.beforeTakingOut = null;
    }
    expect(thrown).toBe(1);
    expectAll();
    // The other groups taken in after it
    for (let i = 0; i < 8; i++) {
      tested.pages.advanceQueuedBlocks(UNBOUNDED);
      tested.pages.rebuild(UNBOUNDED);
      expectAll();
    }
  });
});

describe('the rows the tables build into one row group', () => {
  it('are one group past the rows and the coordinates of a page', () => {
    const { tables, writer } = createTables({ columns: COLUMNS });
    const store = listPages(tables) as TablesStore;
    // A row, so the table is there
    writer.writeRows({
      rows: writer.allocateRowRefs(byteColumnOf(['first'])),
      fields: new Map<RowField, unknown[]>([
        ['parent', [TABLE]],
        ['key', ['A']],
        ['geometry', [point(0)]],
      ]),
    });
    const table = store.rowTable(TABLE);
    if (!table) throw new Error('no table');
    const places = (store as unknown as { places: RowPlaces }).places;
    // More rows than a page holds
    const rows = Math.ceil(DEFAULT_TARGET_ROWS * PAGE_MAX_ROW_SHARE) + 1000;
    const points: RowInput[] = Array.from({ length: rows }, (_, i) => ({
      id: `p${i}`,
      key: `B${String(i).padStart(6, '0')}`,
      values: { geometry: point(i) },
    }));
    const byRows = places.buildRows(table, points);
    expect(byRows?.length).toBe(rows);
    // More coordinates than a page holds: paths of 100 points
    const paths = Math.ceil((DEFAULT_TARGET_VERTICES * PAGE_MAX_VERTEX_SHARE) / 100) + 100;
    const long: RowInput[] = Array.from({ length: paths }, (_, i) => ({
      id: `l${i}`,
      key: `C${String(i).padStart(6, '0')}`,
      values: {
        geometry: {
          name: 'LineString',
          depth: 1,
          points: Array.from({ length: 100 }, (_, k) => [i + k * 1e-3, k * 1e-3]),
        },
      },
    }));
    const byVertices = places.buildRows(table, long);
    expect(byVertices?.length).toBe(paths);
    expect(byVertices?.vertexCount).toBe(paths * 100);
  });
});
