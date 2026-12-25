// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rebuild of the pages from the main entry alone (`TablesWriter.rebuildPages`)
 *
 * - Without a budget, it does all the work left in one call, and says that none is left
 * - With one, it does at least a step per call and says whether work is left: called until none is,
 *   it leaves the pages of a call without a budget
 * - The rows read the same before and after, a row deleted that a token keeps included
 * - While a Worker works, it says that work is left without waiting for it, whatever the budget
 * - It refuses a budget that is not a number of 0 or more, and a call from within a write
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { describe, expect, it } from 'vitest';
import {
  createPageBuilder,
  createRowValues,
  createTables,
  mergePages,
  type Page,
  type RowField,
  type Tables,
  type TablesWorker,
  type TablesWriter,
} from '../index.js';
import { listPages } from '../render.js';
import type { TablesStore } from './tables-store.js';

const COLUMNS = { geometry: 'shape', n: 'value' } as const;
const FIELDS: readonly RowField[] = ['parent', 'key', 'geometry', 'n', 'deleted'];

/** Writes `count` new rows of a table, whose keys fall among those of the writes before */
function create(writer: TablesWriter, name: string, count: number): Int32Array {
  const ids = Array.from({ length: count }, (_, i) => `${name}-${i}`);
  const rows = writer.allocateRowRefs(byteColumnFromStrings(ids));
  writer.writeRows(
    createRowValues({
      rows,
      fields: new Map<RowField, unknown[]>([
        ['parent', ids.map(() => 't')],
        ['key', ids.map((id, i) => `K${String(i).padStart(6, '0')}${id}`)],
        ['geometry', ids.map((_, i) => ({ name: 'Point', depth: 0, points: [i, 0] }))],
        ['n', ids.map((_, i) => i)],
      ]),
    }),
  );
  return rows;
}

/** Tables written in ten writes, with rows moved, and deleted with and without a token */
function written(worker?: TablesWorker): { tables: Tables; writer: TablesWriter; all: Int32Array } {
  const { tables, writer } = createTables({ columns: COLUMNS, worker });
  const all: number[] = [];
  for (let w = 0; w < 10; w++) all.push(...create(writer, `w${w}`, 1000));
  const some = (from: number) => Int32Array.from({ length: 50 }, (_, i) => all[from + i * 7]);
  const moved = some(3);
  writer.writeRows(
    createRowValues({
      rows: moved,
      fields: new Map([['key', Array.from(moved, (_, i) => `L${i}`)]]),
    }),
  );
  const gone = { fields: new Map(), deleted: new Uint8Array(50).fill(1) };
  writer.writeRows(createRowValues({ rows: some(2000), ...gone }));
  writer.writeRows(createRowValues({ rows: some(4000), ...gone }), {
    restoreToken: writer.createRestoreToken(),
  });
  return { tables, writer, all: Int32Array.from(all) };
}

const pending = (tables: Tables) => listPages(tables).hasPendingWork;

/** The ids of the live rows of each page */
function pagesOf(tables: Tables): (string | undefined)[][] {
  const table = (listPages(tables) as TablesStore).rowTable('t');
  return Array.from({ length: table?.groupCount ?? 0 }, (_, g) =>
    Array.from(table?.groupAt(g).data.rows ?? [], (row) => tables.getRowId(row)).filter(
      (id) => id !== undefined,
    ),
  );
}

describe('the rebuild of the pages from the main entry', () => {
  it('does all the work left in one call without a budget', () => {
    const { tables, writer, all } = written();
    const before = tables.readValues(all, FIELDS);
    const listed = () => {
      const view = tables.get('t');
      const rows = view?.listRowRefs(0, view.rowCountWithDeleted) ?? new Int32Array(0);
      const { deleted } = tables.readValues(rows, ['deleted']);
      return Array.from(rows).filter((_, i) => !deleted?.[i]);
    };
    const order = listed();
    expect(pending(tables)).toBe(true);
    expect(writer.rebuildPages()).toBe(false);
    expect(pending(tables)).toBe(false);
    expect(listed()).toEqual(order);
    expect(tables.get('t')?.rowCount).toBe(9900);
    const after = tables.readValues(all, FIELDS);
    const live = (_: unknown, i: number) => !before.deleted?.[i];
    expect(after.deleted).toEqual(before.deleted);
    for (const [field, values] of before.fields) {
      expect(after.fields.get(field)?.filter(live)).toEqual(values.filter(live));
    }
    expect(writer.rebuildPages()).toBe(false);
  });

  it('leaves the same pages when it is called with a budget until no work is left', () => {
    const whole = written();
    whole.writer.rebuildPages();
    const parts = written();
    let calls = 1;
    while (parts.writer.rebuildPages({ budgetMs: 0 })) {
      calls++;
      if (calls > 5000) throw new Error('the work does not end');
    }
    expect(calls).toBeGreaterThan(3);
    expect(pending(parts.tables)).toBe(false);
    expect(pagesOf(parts.tables)).toEqual(pagesOf(whole.tables));
    const once = written();
    expect(once.writer.rebuildPages({ budgetMs: 60_000 })).toBe(false);
    expect(pagesOf(once.tables)).toEqual(pagesOf(whole.tables));
  });

  it('puts back a deleted row a token keeps after the pages are rebuilt', () => {
    const { tables, writer } = createTables({ columns: COLUMNS });
    const rows = create(writer, 'a', 100);
    writer.rebuildPages();
    const row = rows.subarray(5, 6);
    const fields = new Map();
    writer.writeRows(createRowValues({ rows: row, fields, deleted: Uint8Array.of(1) }), {
      restoreToken: writer.createRestoreToken(),
    });
    writer.rebuildPages();
    expect(tables.getRowRef('a-5')).toBeUndefined();
    writer.writeRows(createRowValues({ rows: row, fields, deleted: Uint8Array.of(0) }));
    expect(tables.readValues(row, ['n']).fields.get('n')).toEqual([5]);
  });

  it('does not wait for a Worker, and ends once it answered', async () => {
    let handed = 0;
    const later = async (pages: () => Page[]) => {
      handed++;
      await new Promise((resolve) => setTimeout(resolve, 1));
      return pages();
    };
    const { tables, writer } = written({
      merge: (merge) => later(() => mergePages(merge)),
      build: (rows, options) =>
        later(() => {
          const builder = createPageBuilder({ ...options, columns: COLUMNS });
          for (const row of rows) builder.addRow(row);
          return builder.finish();
        }),
    });
    let calls = 0;
    while (writer.rebuildPages({ budgetMs: 1000 })) {
      if (++calls > 1000) throw new Error('the work does not end');
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(handed).toBeGreaterThan(0);
    const whole = written();
    whole.writer.rebuildPages();
    expect(pagesOf(tables)).toEqual(pagesOf(whole.tables));
  });

  it('refuses a budget that is not one, and a call from within a write', () => {
    const { writer } = createTables({ columns: COLUMNS });
    for (const budgetMs of [-1, Number.NaN, '8' as unknown as number]) {
      expect(() => writer.rebuildPages({ budgetMs })).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
    }
    let thrown: unknown;
    const inside = createTables({
      columns: COLUMNS,
      rowDimensions: {
        column: 'n',
        getDimensions: () => {
          try {
            inside.writer.rebuildPages();
          } catch (error) {
            thrown = error;
          }
          return 'xy';
        },
      },
    });
    create(inside.writer, 'a', 1);
    expect(thrown).toMatchObject({ code: 'invalidState' });
  });
});
