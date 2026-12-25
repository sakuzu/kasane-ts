// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The dimensions of the rows (`TablesOptions.rowDimensions`), read from a value of each row
 *
 * - The dimensions are asked for once per value, not per row, and once for the rows without one
 * - What is not so is refused: a column that is not a `value` column, what is not dimensions, a
 *   shape of other dimensions than its row, a row that has a shape given other dimensions without
 *   it, a page whose points are not those of its rows. What `getDimensions` throws comes out as it is
 * - A row of fewer dimensions than its page is written in place, NaN at the others; one of a
 *   dimension its page does not hold goes to the delta
 * - A page whose last row of a dimension is written other dimensions, deleted, or let go of by a
 *   token, is made again without it; a row a token keeps holds it
 * - A row written a dimension its page loses while its next version is made, and written again, is
 *   read with every value written
 * - A table emptied keeps no dimensions
 */

import type { CoordinateDimensions } from '@sakuzu/tabane';
import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { describe, expect, it } from 'vitest';
import { dimensionsOfBits, pageDimensionBits } from '../row-blocks/row-dimensions.js';
import { createPageBuilder } from '../row-blocks/row-group-builder.js';
import { mergePageData, mergePages, type PageDataMerge } from '../row-blocks/row-group-merge.js';
import type { Page, PageData } from '../row-blocks/row-group-types.js';
import { checkSettled } from '../test-support/derived-checks.js';
import { shapeValuesOf } from '../test-support/kasane-model/subject.js';
import type { RowTable } from './row-table.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import { type TablesWorker, versionWork } from './versions.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
});
const TABLE = 't';

/** The dimensions a value names, with a count of the times each value is asked about */
function countedRead() {
  const asked = new Map<string, number>();
  const read = (value: unknown): CoordinateDimensions => {
    const name = JSON.stringify(value) ?? 'none';
    asked.set(name, (asked.get(name) ?? 0) + 1);
    return ((value as { dims?: CoordinateDimensions } | undefined)?.dims ??
      'xy') as CoordinateDimensions;
  };
  return { asked, read };
}

const point = (...values: number[]) => ({ name: 'Point', depth: 0 as const, points: values });

function tablesOf(
  column: 'type' | 'look' = 'look',
  read: (value: unknown) => CoordinateDimensions = countedRead().read,
  worker?: TablesWorker,
) {
  const { tables, writer } = createTables({
    columns: COLUMNS,
    rowDimensions: { column, getDimensions: read },
    ...(worker && { worker }),
  });
  const store = listPages(tables) as TablesStore;
  const settle = () => {
    store.addQueuedPages();
    store.flushVersions();
  };
  /** Rows of the dimensions given, each a point, taken into pages */
  const create = (dims: readonly CoordinateDimensions[], table = TABLE): Int32Array => {
    const rows = writer.allocateRowRefs(byteColumnFromStrings(dims.map((_, i) => `${table}${i}`)));
    writer.writeRows({
      rows,
      fields: new Map<RowField, unknown[]>([
        ['parent', dims.map(() => table)],
        ['key', dims.map((_, i) => `V${String(i).padStart(4, '0')}`)],
        ['geometry', dims.map((d, i) => point(...[i, i, i, i].slice(0, d.length)))],
        [column, dims.map((d) => ({ dims: d }))],
      ]),
    });
    settle();
    return rows;
  };
  const write = (row: number, values: Record<string, unknown>) =>
    writer.writeRows({
      rows: Int32Array.of(row),
      fields: new Map(Object.entries(values).map(([f, v]) => [f as RowField, [v]])),
    });
  const read1 = (row: number, field: string) =>
    tables.readValues(Int32Array.of(row), [field as RowField]).fields.get(field as RowField)?.[0];
  /** The dimensions of the points of the pages of a table */
  const pages = (table = TABLE) => {
    const held = store.rowTable(table);
    return Array.from({ length: held?.groupCount ?? 0 }, (_, g) =>
      dimensionsOfBits(pageDimensionBits((held as NonNullable<typeof held>).groupAt(g).data)),
    );
  };
  const inDelta = (row: number) => store.placeOf(row)?.group.delta;
  return { tables, writer, store, settle, create, write, read: read1, pages, inDelta };
}

const refused = expect.objectContaining({ code: 'invalidInput' });

describe('what gives the dimensions of the rows', () => {
  for (const column of ['type', 'look'] as const) {
    it(`is asked once per value of ${column}, and once for the rows without one`, () => {
      const { asked, read } = countedRead();
      const made = tablesOf(column, read);
      const dims = Array.from({ length: 200 }, (_, i) => (['xyz', 'xym'] as const)[i % 2]);
      const rows = made.create(dims);
      const [none] = made.writer.allocateRowRefs(byteColumnFromStrings(['none']));
      made.write(none, { parent: TABLE, key: 'W', geometry: point(1, 2) });
      for (const row of rows.subarray(0, 20)) made.write(row, { 'properties:n': 1 });
      made.write(rows[0], { geometry: point(7, 7, 7) });
      made.writer.writeRows({
        rows: rows.subarray(1, 9),
        fields: new Map(),
        deleted: new Uint8Array(8).fill(1),
      });
      made.settle();
      made.tables.readValues(rows, ['geometry'], { shapes: 'columns' });
      expect([...asked].sort()).toEqual([
        ['none', 1],
        ['{"dims":"xym"}', 1],
        ['{"dims":"xyz"}', 1],
      ]);
    });
  }

  it('is refused when its column is not a value column, or it is not a function', () => {
    for (const column of ['geometry', 'properties', 'nothing']) {
      expect(() =>
        createTables({ columns: COLUMNS, rowDimensions: { column, getDimensions: () => 'xy' } }),
      ).toThrow(refused);
    }
    expect(() =>
      createTables({ columns: COLUMNS, rowDimensions: { column: 'type' } as never }),
    ).toThrow(refused);
  });

  it('refuses a write it gives no dimensions for, and lets out what it throws, writing nothing', () => {
    const error = new Error('of the user');
    const made = tablesOf('look', (look) => {
      const dims = (look as { dims?: string } | undefined)?.dims;
      if (dims === 'throws') throw error;
      return (dims ?? 'xy') as CoordinateDimensions;
    });
    const [row] = made.create(['xy']);
    expect(() => made.write(row, { look: { dims: 'xyw' } })).toThrow(refused);
    expect(() => made.write(row, { look: { dims: 'throws' } })).toThrow(error);
    expect(made.read(row, 'look')).toEqual({ dims: 'xy' });
  });
});

describe('a row written its dimensions', () => {
  it('is refused points of others, and others without its shape when it has one', () => {
    const made = tablesOf();
    const [row] = made.create(['xyz']);
    for (const values of [
      { geometry: point(1, 2) },
      { geometry: point(1, 2, 3, 4) },
      { look: { dims: 'xy' } },
      { look: { dims: 'xym' } },
      { look: undefined },
      { look: { dims: 'xy' }, geometry: point(1, 2, 3) },
    ]) {
      expect(() => made.write(row, values)).toThrow(refused);
    }
    expect(made.read(row, 'geometry')).toEqual(point(0, 0, 0));
    expect(made.read(row, 'look')).toEqual({ dims: 'xyz' });
    // Another value of the same dimensions, and others with its shape
    made.write(row, { look: { dims: 'xyz', tone: 1 } });
    expect(made.read(row, 'geometry')).toEqual(point(0, 0, 0));
    made.write(row, { look: { dims: 'xym' }, geometry: point(1, 2, 3) });
    expect(made.read(row, 'geometry')).toEqual(point(1, 2, 3));
    // Its shape taken off, it is given any
    made.write(row, { geometry: null });
    made.write(row, { look: { dims: 'xyzm' } });
    expect(() => made.write(row, { geometry: point(1, 2, 3) })).toThrow(refused);
    made.write(row, { geometry: point(1, 2, 3, 4) });
    expect(made.read(row, 'geometry')).toEqual(point(1, 2, 3, 4));
  });

  it('is written in place where its page holds them, and in the delta where it does not', () => {
    const made = tablesOf();
    const [flat, solid] = made.create(['xy', 'xyz']);
    expect(made.pages()).toEqual(['xyz']);
    // Of the page: over the points there, whose z is NaN
    made.write(flat, { geometry: point(5, 6) });
    expect(made.inDelta(flat)).toBe(false);
    expect(made.read(flat, 'geometry')).toEqual(point(5, 6));
    made.write(flat, { look: { dims: 'xyz' }, geometry: point(5, 6, 7) });
    expect(made.inDelta(flat)).toBe(false);
    expect(made.read(flat, 'geometry')).toEqual(point(5, 6, 7));
    // A z is written over by none
    made.write(flat, { look: { dims: 'xy' }, geometry: point(5, 6) });
    expect(made.read(flat, 'geometry')).toEqual(point(5, 6));
    expect(made.inDelta(flat)).toBe(false);
    // An m the page does not hold
    made.write(solid, { look: { dims: 'xym' }, geometry: point(1, 1, 9) });
    expect(made.inDelta(solid)).toBe(true);
    made.settle();
    expect(made.pages()).toEqual(['xym']);
    expect(made.read(solid, 'geometry')).toEqual(point(1, 1, 9));
    expect(made.read(flat, 'geometry')).toEqual(point(5, 6));
  });

  it('stays in place without a shape, written none again, whatever its dimensions', () => {
    const made = tablesOf();
    const [row] = made.create(['xy', 'xy']);
    made.write(row, { geometry: null });
    made.settle();
    made.write(row, { look: { dims: 'xyz' } });
    made.write(row, { geometry: null, 'properties:n': 1 });
    made.write(row, { geometry: undefined });
    const none = shapeValuesOf([null], 'xy', 'xy');
    made.writer.writeRows({
      rows: Int32Array.of(row),
      fields: new Map(),
      shapes: new Map([['geometry', none]]),
    });
    expect(made.inDelta(row)).toBe(false);
    expect(made.read(row, 'properties:n')).toBe(1);
  });

  it('is written another number of points in place, and back, in a page of more dimensions', () => {
    const made = tablesOf();
    const [flat] = made.create(['xy', 'xyzm']);
    const line = {
      name: 'LineString',
      depth: 1 as const,
      points: [
        [1, 2],
        [3, 4],
      ],
    };
    made.write(flat, { geometry: line });
    expect(made.inDelta(flat)).toBe(false);
    expect(made.read(flat, 'geometry')).toEqual(line);
    made.write(flat, { geometry: point(5, 6) });
    expect(made.inDelta(flat)).toBe(false);
    expect(made.read(flat, 'geometry')).toEqual(point(5, 6));
    made.write(flat, { look: { dims: 'xym' }, geometry: point(5, 6, 7) });
    made.settle();
    expect(made.read(flat, 'geometry')).toEqual(point(5, 6, 7));
  });

  it('is of the dimensions of its value when thousands of values were met', () => {
    const made = tablesOf('look', (look) => ((look as { n: number }).n % 2 ? 'xyz' : 'xy'));
    const count = 5_000;
    const rows = made.writer.allocateRowRefs(
      byteColumnFromStrings(Array.from({ length: count }, (_, n) => `n${n}`)),
    );
    const of = <T>(each: (n: number) => T): T[] => Array.from({ length: count }, (_, n) => each(n));
    made.writer.writeRows({
      rows,
      fields: new Map<RowField, unknown[]>([
        ['parent', of(() => TABLE)],
        ['key', of((n) => `k${n}`)],
        ['look', of((n) => ({ n }))],
        ['geometry', of((n) => (n % 2 ? point(n, n, n) : point(n, n)))],
      ]),
    });
    made.settle();
    for (const n of [0, 1, 4_998, 4_999]) {
      expect(made.read(rows[n], 'geometry')).toEqual(n % 2 ? point(n, n, n) : point(n, n));
    }
  });

  it('moves to a table of rows of other dimensions', () => {
    const made = tablesOf();
    const [solid] = made.create(['xyzm'], 'a');
    const [flat] = made.create(['xy'], 'b');
    made.write(solid, { parent: 'b' });
    made.settle();
    expect(made.pages('b')).toEqual(['xyzm']);
    expect(made.read(solid, 'geometry')).toEqual(point(0, 0, 0, 0));
    expect(made.read(flat, 'geometry')).toEqual(point(0, 0));
  });
});

describe('a page none of whose rows has a dimension it holds', () => {
  it('is made again without it once its last row of it is written others', () => {
    const made = tablesOf();
    const [, solid, other] = made.create(['xy', 'xyz', 'xyz']);
    made.write(solid, { look: { dims: 'xy' }, geometry: point(1, 1) });
    // Another row has a z: nothing is made again
    const { swapped } = made.store.versionStats();
    made.settle();
    expect(made.store.versionStats().swapped).toBe(swapped);
    expect(made.pages()).toEqual(['xyz']);
    made.write(other, { look: { dims: 'xy' }, geometry: point(2, 2) });
    expect(made.store.hasPendingWork).toBe(true);
    made.settle();
    expect(made.pages()).toEqual(['xy']);
  });

  it('is made again without it once its last row of it is deleted, and not while a token keeps it', () => {
    const made = tablesOf();
    const rows = made.create(['xy', 'xy', 'xy', 'xy', 'xy', 'xy', 'xy', 'xy', 'xym', 'xyz']);
    const remove = (row: number, token?: number) =>
      made.writer.writeRows(
        { rows: Int32Array.of(row), fields: new Map(), deleted: Uint8Array.of(1) },
        token === undefined ? {} : { restoreToken: token },
      );
    remove(rows[8]);
    made.settle();
    expect(made.pages()).toEqual(['xyz']);
    const token = made.writer.createRestoreToken();
    remove(rows[9], token);
    made.settle();
    expect(made.pages()).toEqual(['xyz']);
    made.writer.release(token);
    made.settle();
    expect(made.pages()).toEqual(['xy']);
  });

  it('is not made again for a row its token keeps, deleted by the write that lowers another', () => {
    const made = tablesOf();
    const [, kept, lowered] = made.create(['xy', 'xyz', 'xyz']);
    const { swapped } = made.store.versionStats();
    made.writer.writeRows(
      {
        rows: Int32Array.of(kept, lowered),
        fields: new Map<RowField, unknown[]>([
          ['look', [undefined, { dims: 'xy' }]],
          ['geometry', [undefined, point(1, 1)]],
        ]),
        selected: new Map<RowField, Uint8Array>([
          ['look', Uint8Array.of(0, 1)],
          ['geometry', Uint8Array.of(0, 1)],
        ]),
        deleted: Uint8Array.of(1, 0),
      },
      { restoreToken: made.writer.createRestoreToken() },
    );
    made.settle();
    expect(made.pages()).toEqual(['xyz']);
    expect(made.store.versionStats().swapped).toBe(swapped);
  });

  /**
   * Rows moved from the page of a table `t` to that of a table `u` of `xy` rows, whose next version
   * is in while that of `t` is made in the Worker: the copies of the rows wait in the page of `u`
   *
   * @param moved The number of the rows moved, the first of the dimensions `first`, the others `xy`
   * @param grouped Whether the rows of `u` are the members of a group `g`
   */
  async function whileCopiesWait(
    moved: number,
    work: (
      made: ReturnType<typeof tablesOf>,
      rows: Int32Array,
      answer: () => Promise<void>,
    ) => Promise<void>,
    first: CoordinateDimensions = 'xyz',
    grouped = false,
  ): Promise<void> {
    const inlineRows = versionWork.inlineRows;
    try {
      const answers: Array<() => void> = [];
      const made = tablesOf('look', undefined, {
        merge: (merge) =>
          new Promise((resolve) => {
            const page = mergePageData(merge as unknown as PageDataMerge);
            answers.push(() => resolve(page));
          }),
        build: () => Promise.reject(new Error('no build in a Worker here')),
      });
      const others = 10 * moved + 40;
      const from = made.create([first, ...Array.from({ length: others }, () => 'xy' as const)]);
      const inU = made.create(['xy', 'xy', 'xy'], 'u');
      made.create(['xy'], 'v');
      if (grouped) {
        writeKeyOfG(made, 'G');
        for (const row of inU) made.write(row, { parent: 'g' });
        made.settle();
      }
      // The next version of the large page only is made in the Worker
      versionWork.inlineRows = moved + 10;
      const rows = from.slice(0, moved);
      made.writer.writeRows({
        rows,
        fields: new Map<RowField, unknown[]>([
          ['parent', Array.from(rows, () => (grouped ? 'g' : 'u'))],
        ]),
      });
      for (const row of from.subarray(moved, 9 * moved + 30)) made.write(row, { key: 'W' });
      made.store.flushVersions();
      expect(answers).toHaveLength(1);
      expect(made.pages('u')).toEqual([first]);
      expect(made.store.placeOf(rows[0])?.group.delta).toBe(true);
      await work(made, rows, async () => {
        for (const answer of answers.splice(0)) answer();
        for (let k = 0; k < 4; k++) await Promise.resolve();
        versionWork.inlineRows = inlineRows;
        made.store.swap();
        made.settle();
        expect(made.store.hasPendingWork).toBe(false);
        checkSettled(made.store);
      });
    } finally {
      versionWork.inlineRows = inlineRows;
    }
  }

  /** Writes the key of the group `g` of `u` (made when it is not there) */
  const writeKeyOfG = (made: ReturnType<typeof tablesOf>, key: string) =>
    made.writer.writeGroups({
      groups: Int32Array.of(1),
      fields: new Map([
        ['id', ['g']],
        ['key', [key]],
        ['parent', ['u']],
      ]),
    });

  const removeRows = (made: ReturnType<typeof tablesOf>, rows: Int32Array, token?: number) =>
    made.writer.writeRows(
      { rows, fields: new Map(), deleted: new Uint8Array(rows.length).fill(1) },
      token === undefined ? {} : { restoreToken: token },
    );

  it('is made again without it once the copy of a row waiting there is read by nobody', () =>
    whileCopiesWait(1, async (made, rows, answer) => {
      // Its copy waits in a page of `u`; it goes to `v`
      made.write(rows[0], { parent: 'v' });
      made.settle();
      await answer();
      expect(made.pages('v')).toEqual(['xyz']);
      expect(made.pages('u')).toEqual(['xy']);
      expect(made.pages('t')).toEqual(['xy']);
    }));

  // One row, for the dimension it holds; 100, for the count of the rows deleted
  for (const moved of [1, 100]) {
    it(`is not made again and again while ${moved} deleted wait there`, () =>
      whileCopiesWait(moved, async (made, rows, answer) => {
        const { swapped } = made.store.versionStats();
        removeRows(made, rows);
        made.store.flushVersions();
        // The version that takes the deletion, and no other until the one of `t` is in
        expect(made.store.versionStats().swapped - swapped).toBeLessThanOrEqual(1);
        await answer();
        expect(made.pages('u')).toEqual(['xy']);
      }));
  }

  for (const when of ['before', 'after'] as const) {
    it(`is made again without it when a row deleted waits there, let go of ${when} it is read`, () =>
      whileCopiesWait(1, async (made, rows, answer) => {
        const token = made.writer.createRestoreToken();
        removeRows(made, rows, token);
        made.store.flushVersions();
        if (when === 'before') made.writer.release(token);
        await answer();
        if (when === 'after') {
          expect(made.pages('u')).toEqual(['xyz']);
          made.writer.release(token);
          made.settle();
        }
        expect(made.pages('u')).toEqual(['xy']);
        checkSettled(made.store);
      }));
  }

  /** The rows the first page of `u` holds, read or not */
  const heldInU = (made: ReturnType<typeof tablesOf>) =>
    made.store.rowTable('u')?.groupAt(0).data.length;

  it('is made again without the copies waiting there once nobody reads many of them', () =>
    whileCopiesWait(
      100,
      async (made, rows, answer) => {
        expect(heldInU(made)).toBe(103);
        made.writer.writeRows({
          rows,
          fields: new Map<RowField, unknown[]>([['parent', Array.from(rows, () => 'v')]]),
        });
        expect(made.store.hasPendingWork).toBe(true);
        await answer();
        expect(heldInU(made)).toBe(3);
        expect(made.read(rows[99], 'geometry')).toEqual(point(99, 99));
      },
      'xy',
    ));

  it('is made again without the copies nobody reads though its groups are reordered meanwhile', () =>
    whileCopiesWait(
      100,
      async (made, rows, answer) => {
        expect(heldInU(made)).toBe(103);
        made.writer.writeRows({
          rows,
          fields: new Map<RowField, unknown[]>([['parent', Array.from(rows, () => 'v')]]),
        });
        writeKeyOfG(made, 'H');
        await answer();
        expect(heldInU(made)).toBe(3);
      },
      'xy',
      true,
    ));

  it('frees a row deleted and forgotten while it waits there, once it is read there', () =>
    whileCopiesWait(
      2,
      async (made, rows, answer) => {
        removeRows(made, rows.slice(1));
        made.store.flushVersions();
        made.writer.forgetIds(rows.slice(1));
        await answer();
        const { kept } = made.store as unknown as { kept: { forgotten: ReadonlySet<number> } };
        expect(kept.forgotten.size).toBe(0);
        expect(heldInU(made)).toBe(4);
      },
      'xy',
    ));

  it('takes the writes made while it is made again, of the dimension it loses too', async () => {
    const inlineRows = versionWork.inlineRows;
    try {
      const answers: Array<() => void> = [];
      const made = tablesOf('look', undefined, {
        merge: (merge) =>
          new Promise((resolve) => {
            const page = mergePageData(merge as unknown as PageDataMerge);
            answers.push(() => resolve(page));
          }),
        build: () => Promise.reject(new Error('no build in a Worker here')),
      });
      const [flat, solid] = made.create(['xy', 'xyz']);
      // The next version of any page is made in the Worker
      versionWork.inlineRows = 0;
      made.write(solid, { look: { dims: 'xy' }, geometry: point(3, 3) });
      made.store.flushVersions();
      expect(answers).toHaveLength(1);
      // The page there holds a z still: written in place, and then again, of another column
      made.write(solid, { look: { dims: 'xyz' }, geometry: point(4, 4, 4) });
      made.write(solid, { 'properties:n': 5 });
      made.write(solid, { geometry: point(6, 6, 6) });
      made.write(flat, { geometry: point(8, 8) });
      expect(made.inDelta(solid)).toBe(false);
      for (const answer of answers.splice(0)) answer();
      for (let k = 0; k < 4; k++) await Promise.resolve();
      made.store.swap();
      expect(made.pages()).toEqual(['xy']);
      expect(made.inDelta(solid)).toBe(true);
      expect(made.read(solid, 'geometry')).toEqual(point(6, 6, 6));
      expect(made.read(solid, 'properties:n')).toBe(5);
      expect(made.read(flat, 'geometry')).toEqual(point(8, 8));
      versionWork.inlineRows = inlineRows;
      made.settle();
      expect(made.pages()).toEqual(['xyz']);
    } finally {
      versionWork.inlineRows = inlineRows;
    }
  });

  it('is not left by a table emptied', () => {
    const made = tablesOf();
    made.create(['xyzm', 'xyzm']);
    made.store.clear();
    made.create(['xy', 'xy'], 'u');
    made.create(['xy', 'xy']);
    expect(made.pages()).toEqual(['xy']);
  });
});

describe('pages given to the tables', () => {
  const builderOf = (read: (value: unknown) => CoordinateDimensions) =>
    createPageBuilder({ columns: COLUMNS, rowDimensions: { column: 'look', getDimensions: read } });
  const { read } = countedRead();

  it('are taken in as built with the same dimensions, and refused as built with others', () => {
    const row = (id: string, dims: CoordinateDimensions, ...values: number[]) => ({
      id,
      key: id,
      values: { geometry: point(...values), look: { dims } },
    });
    const made = tablesOf();
    const good = builderOf(read);
    good.addRow(row('a', 'xy', 1, 2));
    good.addRow(row('b', 'xyz', 1, 2, 3));
    expect(() => good.addRow(row('c', 'xy', 1, 2, 3))).toThrow(refused);
    made.writer.addPages(TABLE, good.finish());
    made.settle();
    expect(made.pages()).toEqual(['xyz']);
    // Every row told to be `xyz`: a point of a row of the tables' `xy` holds a z
    const bad = builderOf(() => 'xyz');
    bad.addRow(row('d', 'xy', 1, 2, 3));
    expect(() => made.writer.addPages(TABLE, bad.finish())).toThrow(refused);
    expect(made.writer.getRowRefWithDeleted('d')).toBeUndefined();
  });

  it('are merged in the dimensions of the rows taken, and in those of their pages when not told', () => {
    const builder = builderOf(read);
    for (const [i, dims] of (['xy', 'xyz', 'xym'] as const).entries()) {
      builder.addRow({
        id: `m${i}`,
        key: `m${i}`,
        values: { geometry: point(...[1, 2, 3].slice(0, dims.length)), look: { dims } },
      });
    }
    // The styles of a page a builder gives are not numbered until the tables take it in
    const made = tablesOf();
    made.writer.addPages(TABLE, builder.finish());
    made.settle();
    const source = (made.store.rowTable(TABLE) as RowTable).groupAt(0).data;
    const merge = (rows: number[], rowDimensions?: Uint8Array) =>
      mergePages({
        columns: COLUMNS,
        sources: [source as unknown as Page],
        sourceRows: Int32Array.from(rows.flatMap((r) => [0, r])),
        ...(rowDimensions && { rowDimensionMasks: rowDimensions }),
      }).map((page) => dimensionsOfBits(pageDimensionBits(page as PageData)));
    expect(dimensionsOfBits(pageDimensionBits(source))).toBe('xyzm');
    expect(merge([0], Uint8Array.of(0))).toEqual(['xy']);
    expect(merge([0, 1], Uint8Array.of(0, 1))).toEqual(['xyz']);
    expect(merge([0, 2], Uint8Array.of(0, 2))).toEqual(['xym']);
    expect(merge([0])).toEqual(['xyzm']);
    expect(() => merge([0, 1], Uint8Array.of(0))).toThrow(refused);
    expect(() => merge([0], Uint8Array.of(4))).toThrow(refused);
  });

  it('refuses a page of points of more than x and y where no dimensions are declared', () => {
    const { writer } = createTables({ columns: COLUMNS });
    const builder = builderOf(() => 'xyz');
    builder.addRow({ id: 'a', key: 'a', values: { geometry: point(1, 2, Number.NaN), look: {} } });
    expect(() => writer.addPages(TABLE, builder.finish())).toThrow(refused);
  });

  it('tells what gives the boxes the dimensions of the points it reads', () => {
    const seen = new Set<string>();
    const { tables, writer } = createTables({
      columns: COLUMNS,
      rowDimensions: { column: 'look', getDimensions: read },
      rowBBoxes: {
        column: 'look',
        hasBBox: () => true,
        writeBBox: (row, out) => {
          const shape = row.getShape();
          if (!shape) return false;
          const { dimensions, form, formRow } = shape;
          const stride = dimensions.length;
          const at = formRow * stride;
          seen.add(`${dimensions} ${form.points.subarray(at, at + stride).join()}`);
          out.set([1, 2, 1, 2]);
          return true;
        },
      },
    });
    const builder = createPageBuilder({
      columns: COLUMNS,
      rowDimensions: { column: 'look', getDimensions: read },
    });
    builder.addRow({
      id: 'a',
      key: 'a',
      values: { geometry: point(1, 2, 7), look: { dims: 'xym' } },
    });
    builder.addRow({
      id: 'b',
      key: 'b',
      values: { geometry: point(1, 2, 3), look: { dims: 'xyz' } },
    });
    writer.addPages(TABLE, builder.finish());
    expect(tables.get(TABLE)?.listVisibleRowRefs([0, 0, 9, 9]).length).toBe(2);
    expect([...seen].sort()).toEqual(['xyzm 1,2,3,NaN', 'xyzm 1,2,NaN,7']);
  });
});
