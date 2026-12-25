// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The boxes of the rows whose box comes from more than their points (`TablesOptions.rowBBoxes`,
 * `TablesWriter.refreshBBoxes`)
 *
 * - In every place a row may be in (a page taken in, built as a Worker builds it; the delta; a new
 *   row of a creation not in a page yet; a page a Worker built of new rows; a page made again of
 *   the delta), the ranges (`listVisibleRowRefs`, the `bbox` of a scan, `getRowBBox`) read the box a
 *   row of a type that gives its box is given, not the box of its points. A row whose box is not
 *   given has no box, and meets no range. A row of another type keeps the box of its points
 * - A write of an attribute or of the shape of a row of a type that gives its box makes its box
 *   again
 * - `refreshBBoxes` makes the boxes again with what `hasBBox` and `writeBBox` answer then: a row of a
 *   type that no longer gives its box has the box of its points again
 * - Without `rowBBoxes`, every row has the box of its points
 * - What `hasBBox` and `writeBBox` throw goes out as it is, and the ranges read right once they no
 *   longer throw
 * - Taking a page in reads nothing of its rows when no type gives its box, and `refreshBBoxes`
 *   asks for the boxes of the rows of the types that give one only
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { describe, expect, it, vi } from 'vitest';
import type { RowBBoxes } from '../row-blocks/row-boxes.js';
import { createPageBuilder } from '../row-blocks/row-group-builder.js';
import type { RowRead } from '../row-blocks/row-read-type.js';
import { CREATE_GROUP_MIN_ROWS } from './new-rows.js';
import { groupRowRead } from './row-group-read.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import type { TablesWorker } from './versions.js';

// What reads a row for the box it is given is counted
vi.mock('./row-group-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./row-group-read.js')>();
  return { ...actual, groupRowRead: vi.fn(actual.groupRowRead) };
});

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
});

const TABLE = '0000000000000-1';

/** The box that holds every box of the rows */
const EVERYWHERE = [-1e9, -1e9, 1e9, 1e9] as const;

/** A point */
function point(x: number, y = 0) {
  return { name: 'Point', depth: 0 as const, points: [x, y] };
}

/**
 * The boxes the tests give: a row of a type of `giving` covers the square of `size` (an
 * attribute, 10 when it has none) whose corner is `offset` away from its point, and has no box
 * when it holds the attribute `none`. The calls are counted, and either may be made to throw
 */
class TestBoxes implements RowBBoxes {
  readonly column = 'type';
  giving = new Set(['image']);
  offset = 1000;
  gave = 0;
  boxed = 0;
  throwing: { readonly in: 'hasBBox' | 'writeBBox'; readonly error: Error } | null = null;

  hasBBox(type: unknown): boolean {
    this.gave++;
    if (this.throwing?.in === 'hasBBox') throw this.throwing.error;
    return this.giving.has(type as string);
  }

  writeBBox(row: RowRead, out: Float64Array): boolean {
    this.boxed++;
    if (this.throwing?.in === 'writeBBox') throw this.throwing.error;
    if (row.getValue('properties:none') === true) return false;
    const shape = row.getShape();
    if (!shape) return false;
    const { form, formRow } = shape;
    const x = form.points[formRow * 2] + this.offset;
    const y = form.points[formRow * 2 + 1] + this.offset;
    const size = (row.getValue('properties:size') as number | undefined) ?? 10;
    out[0] = x;
    out[1] = y;
    out[2] = x + size;
    out[3] = y + size;
    return true;
  }
}

/**
 * The rows of a test, by their number: the type and attributes of row `i`. Of every four rows,
 * one gives its box, one is plain, one gives no box (`none`), one is of a type that gives its box
 * once it is told to (`icon`)
 */
function rowOf(i: number): { type: string; properties: Record<string, unknown> } {
  switch (i % 4) {
    case 0:
      return { type: 'image', properties: { n: i } };
    case 1:
      return { type: 'plain', properties: { n: i } };
    case 2:
      return { type: 'image', properties: { n: i, none: true } };
    default:
      return { type: 'icon', properties: { n: i } };
  }
}

/** The point of row `i` */
const xOf = (i: number) => i * 10;

/** The tables of a test, and what reads and writes them */
function tablesOf(boxes: RowBBoxes | undefined, worker?: TablesWorker) {
  const made = createTables({ columns: COLUMNS, rowBBoxes: boxes, worker });
  const { tables, writer } = made;
  const store = listPages(tables) as TablesStore;

  /** The references of rows by their ids */
  const refsOf = (ids: readonly string[]) => writer.allocateRowRefs(byteColumnFromStrings(ids));

  /** Adds a page of rows `0` to `n - 1`, built as a Worker builds it */
  const addPage = (n: number, row = rowOf): Int32Array => {
    const builder = createPageBuilder({ columns: COLUMNS });
    for (let i = 0; i < n; i++) {
      const { type, properties } = row(i);
      builder.addRow({
        id: `r${i}`,
        key: `K${String(i).padStart(6, '0')}`,
        values: { geometry: point(xOf(i)), type, properties },
      });
    }
    writer.addPages(TABLE, builder.finish());
    store.addQueuedPages();
    return refsOf(Array.from({ length: n }, (_, i) => `r${i}`));
  };

  /** Writes rows `0` to `n - 1` whole, as new rows */
  const create = (n: number): Int32Array => {
    const ids = Array.from({ length: n }, (_, i) => `r${i}`);
    const refs = refsOf(ids);
    const fields = new Map<RowField, unknown[]>([
      ['parent', ids.map(() => TABLE)],
      ['key', ids.map((_, i) => `K${String(i).padStart(6, '0')}`)],
      ['geometry', ids.map((_, i) => point(xOf(i)))],
      ['type', ids.map((_, i) => rowOf(i).type)],
      ['properties:n', ids.map((_, i) => i)],
      ['properties:none', ids.map((_, i) => rowOf(i).properties.none)],
    ]);
    writer.writeRows({ rows: refs, fields, deleted: new Uint8Array(n) });
    return refs;
  };

  /** Writes fields of rows */
  const write = (refs: Int32Array, entries: ReadonlyArray<readonly [RowField, unknown[]]>) => {
    writer.writeRows({ rows: refs, fields: new Map(entries) });
  };

  /** Runs the work of the tables to its end */
  const finish = (): void => {
    for (let i = 0; i < 32 && (i === 0 || store.hasPendingWork); i++) {
      store.addQueuedPages();
      store.flushVersions();
    }
    expect(store.hasPendingWork).toBe(false);
  };

  const view = () => {
    const out = tables.get(TABLE);
    if (!out) throw new Error('no table');
    return out;
  };

  /** The numbers of the rows the visible rows of a box are */
  const visible = (bbox: readonly number[]): number[] =>
    numbersOf(view().listVisibleRowRefs([bbox[0], bbox[1], bbox[2], bbox[3]]));

  /** The numbers of the rows a scan of a box reads, in the order of the table or in any */
  const scanned = (bbox: readonly number[], order: 'table' | 'any' = 'table'): number[] => {
    const out: number[] = [];
    const box = [bbox[0], bbox[1], bbox[2], bbox[3]] as [number, number, number, number];
    for (const batch of tables.scan({ tableIds: [TABLE], bbox: box, order })) {
      out.push(...numbersOf(batch));
    }
    return out.sort((a, b) => a - b);
  };

  /** The numbers of rows, from their ids (`r<number>`), in their order */
  const numbersOf = (refs: Int32Array): number[] =>
    Array.from(refs, (ref) => Number((tables.getRowId(ref) as string).slice(1))).sort(
      (a, b) => a - b,
    );

  return { tables, writer, store, refsOf, addPage, create, write, finish, view, visible, scanned };
}

type Tested = ReturnType<typeof tablesOf>;

/** The numbers below `n` that pass a test */
function numbers(n: number, keep: (i: number) => boolean): number[] {
  return Array.from({ length: n }, (_, i) => i).filter(keep);
}

/** The box that holds the points of rows `0` to `n - 1`, and none of their boxes given */
function pointsBox(n: number): readonly number[] {
  return [-1, -1, xOf(n), 1];
}

/** The box that holds every box given, at an offset of `offset`, and none of the points */
function givenBox(offset: number): readonly number[] {
  return [offset - 1, offset - 1, 1e8, 1e8];
}

/**
 * The ranges read the boxes of rows `0` to `n - 1`: the box given for the rows of the types of
 * `giving`, at an offset of `offset` (none for a row whose box is not given), the box of the
 * points for the others
 */
function expectBoxes(tested: Tested, n: number, giving: ReadonlySet<string>, offset = 1000): void {
  const gives = (i: number) => giving.has(rowOf(i).type);
  const hasBox = (i: number) => !gives(i) || rowOf(i).properties.none !== true;
  const atPoints = numbers(n, (i) => !gives(i));
  const atGiven = numbers(n, (i) => gives(i) && hasBox(i));
  const anywhere = numbers(n, hasBox);
  for (const read of [
    tested.visible,
    (bbox: readonly number[]) => tested.scanned(bbox),
    (bbox: readonly number[]) => tested.scanned(bbox, 'any'),
  ]) {
    expect(read(pointsBox(n))).toEqual(atPoints);
    expect(read(givenBox(offset))).toEqual(atGiven);
    expect(read(EVERYWHERE)).toEqual(anywhere);
  }
  const refs = tested.refsOf(Array.from({ length: n }, (_, i) => `r${i}`));
  for (let i = 0; i < n; i++) {
    const x = xOf(i);
    const expected = !hasBox(i)
      ? null
      : gives(i)
        ? [x + offset, offset, x + offset + 10, offset + 10]
        : [x, 0, x, 0];
    expect(tested.view().getRowBBox(refs[i])).toEqual(expected);
  }
}

/** The rows a place holds, and how they are put there */
interface Place {
  readonly name: string;
  /** The number of rows */
  readonly rows: number;
  /** Puts rows `0` to `rows - 1` there, and checks that they are there */
  put(boxes: RowBBoxes | undefined): Promise<Tested>;
}

/** A budget that does every step it is given */
const budget = { canStep: () => true, step: <T>(work: (deadline: number) => T) => work(0) };

const CREATED = CREATE_GROUP_MIN_ROWS + 6;

const PLACES: readonly Place[] = [
  {
    name: 'a page taken in, built as a Worker builds it',
    rows: 40,
    put: async (boxes) => {
      const tested = tablesOf(boxes);
      const refs = tested.addPage(40);
      expect(tested.store.ids.mainGroup(refs[0])).toBeGreaterThanOrEqual(0);
      return tested;
    },
  },
  {
    name: 'the delta',
    rows: 8,
    put: async (boxes) => {
      const tested = tablesOf(boxes);
      const refs = tested.create(8);
      expect(tested.store.ids.deltaTable(refs[0])).toBeGreaterThanOrEqual(0);
      return tested;
    },
  },
  {
    name: `a new row of ${CREATE_GROUP_MIN_ROWS} and more not in a page yet`,
    rows: CREATED,
    put: async (boxes) => {
      const tested = tablesOf(boxes);
      const refs = tested.create(CREATED);
      expect(tested.store.hasPendingWork).toBe(true);
      expect(tested.store.ids.mainGroup(refs[0])).toBe(-1);
      expect(tested.store.ids.deltaTable(refs[0])).toBe(-1);
      return tested;
    },
  },
  {
    name: 'a page a Worker built of new rows',
    rows: CREATED,
    put: async (boxes) => {
      const worker: TablesWorker = {
        build: async (rows, options) => {
          // The Worker builds with what can be posted: no box is given there
          const builder = createPageBuilder({
            columns: COLUMNS,
            groups: options.groups,
          });
          for (const row of rows) builder.addRow(row);
          return builder.finish();
        },
        merge: () => Promise.reject(new Error('no merge in a Worker here')),
      };
      const tested = tablesOf(boxes, worker);
      const refs = tested.create(CREATED);
      const { store } = tested;
      for (let i = 0; i < 8 && !store.hasQueuedBlocks; i++) {
        store.rebuild(budget);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(store.hasQueuedBlocks).toBe(true);
      store.addQueuedPages();
      expect(store.ids.mainGroup(refs[0])).toBeGreaterThanOrEqual(0);
      return tested;
    },
  },
  {
    name: 'a page made again of the delta',
    rows: 8,
    put: async (boxes) => {
      const tested = tablesOf(boxes);
      const refs = tested.create(8);
      tested.finish();
      expect(tested.store.ids.mainGroup(refs[0])).toBeGreaterThanOrEqual(0);
      expect(tested.store.ids.deltaTable(refs[0])).toBe(-1);
      return tested;
    },
  },
];

describe.each(PLACES)('the boxes given of the rows of $name', (place) => {
  const n = place.rows;

  it('are what the ranges read: not the box of the points, none for a row given none', async () => {
    const boxes = new TestBoxes();
    const tested = await place.put(boxes);
    expectBoxes(tested, n, boxes.giving);
  });

  it('are made again by a write of an attribute, or of the shape', async () => {
    const boxes = new TestBoxes();
    const tested = await place.put(boxes);
    const [first] = tested.refsOf(['r0']);
    // A row of the type that gives its box, written an attribute its box reads
    tested.write(Int32Array.of(first), [['properties:size', [500]]]);
    expect(tested.view().getRowBBox(first)).toEqual([1000, 1000, 1500, 1500]);
    expect(tested.visible([1400, 1400, 1401, 1401])).toEqual([0]);
    // And written another shape
    tested.write(Int32Array.of(first), [['geometry', [point(5000)]]]);
    expect(tested.view().getRowBBox(first)).toEqual([6000, 1000, 6500, 1500]);
    expect(tested.visible([1400, 1400, 1401, 1401])).toEqual([]);
    expect(tested.visible([6400, 1400, 6401, 1401])).toEqual([0]);
    expect(tested.scanned([6400, 1400, 6401, 1401])).toEqual([0]);
    expect(tested.visible([4999, -1, 5001, 1])).toEqual([]);
    // Told to give no box
    tested.write(Int32Array.of(first), [['properties:none', [true]]]);
    expect(tested.view().getRowBBox(first)).toBeNull();
    expect(tested.visible(EVERYWHERE)).not.toContain(0);
  });

  it('are made again by refreshBBoxes, with what hasBBox and writeBBox answer then', async () => {
    const boxes = new TestBoxes();
    const tested = await place.put(boxes);
    expectBoxes(tested, n, boxes.giving);
    const version = tested.view().getVisibleRowsVersion();
    // What the boxes are worked out from changes
    boxes.offset = 2000;
    tested.writer.refreshBBoxes();
    expect(tested.view().getVisibleRowsVersion()).toBeGreaterThan(version);
    expectBoxes(tested, n, boxes.giving, 2000);
    // The types that give their boxes change: the rows of a type that no longer gives its box
    // have the box of their points again, those of a type that gives it now the box given
    boxes.giving = new Set(['icon']);
    tested.writer.refreshBBoxes();
    expectBoxes(tested, n, boxes.giving, 2000);
    boxes.giving = new Set(['image', 'icon']);
    tested.writer.refreshBBoxes();
    expectBoxes(tested, n, boxes.giving, 2000);
  });

  it('keeps the box of the points of every row when the tables are given no boxes', async () => {
    const none = await place.put(undefined);
    expectBoxes(none, n, new Set());
    // As tables whose boxes give none
    const giving = Object.assign(new TestBoxes(), { giving: new Set<string>() });
    const plain = await place.put(giving);
    expectBoxes(plain, n, new Set());
    for (const bbox of [EVERYWHERE, pointsBox(n), givenBox(1000)]) {
      expect(none.visible(bbox)).toEqual(plain.visible(bbox));
    }
  });
});

describe('the boxes given of the rows', () => {
  it('let what hasBBox and writeBBox throw go out as it is, and read right once they no longer throw', () => {
    const boxes = new TestBoxes();
    const tested = tablesOf(boxes);
    const refs = tested.addPage(40);
    expectBoxes(tested, 40, boxes.giving);
    const caught = (read: () => unknown): unknown => {
      try {
        read();
      } catch (error) {
        return error;
      }
      return null;
    };
    // Every box made again: gives throws
    const fromHasBBox = new Error('hasBBox');
    boxes.throwing = { in: 'hasBBox', error: fromHasBBox };
    tested.writer.refreshBBoxes();
    expect(caught(() => tested.visible(EVERYWHERE))).toBe(fromHasBBox);
    expect(caught(() => tested.scanned(EVERYWHERE))).toBe(fromHasBBox);
    expect(caught(() => tested.view().getRowBBox(refs[0]))).toBe(fromHasBBox);
    boxes.throwing = null;
    expectBoxes(tested, 40, boxes.giving);
    // The box of a row written made again: writeBBox throws, and the row is read again after
    tested.write(refs.subarray(0, 1), [['properties:size', [500]]]);
    const fromWriteBBox = new Error('writeBBox');
    boxes.throwing = { in: 'writeBBox', error: fromWriteBBox };
    expect(caught(() => tested.visible(EVERYWHERE))).toBe(fromWriteBBox);
    expect(caught(() => tested.view().getRowBBox(refs[0]))).toBe(fromWriteBBox);
    boxes.throwing = null;
    expect(tested.visible([1400, 1400, 1401, 1401])).toEqual([0]);
    expect(tested.visible(EVERYWHERE)).toEqual(numbers(40, (i) => i % 4 !== 2));
    // A write of a row asks hasBBox of it: hasBBox throws
    boxes.throwing = { in: 'hasBBox', error: fromHasBBox };
    expect(caught(() => tested.write(refs.subarray(4, 5), [['properties:size', [20]]]))).toBe(
      fromHasBBox,
    );
    boxes.throwing = null;
  });
});

describe('the column that tells which rows give their box', () => {
  const boxesOf = (column: string, giving: unknown, read = 'properties:n'): RowBBoxes => ({
    column,
    hasBBox: (value) => value === giving,
    writeBBox: (row, out) => {
      row.getValue(read);
      out.set([500, 500, 501, 501]);
      return true;
    },
  });

  /** The rows found where the boxes are given, of a table of two rows made with the boxes */
  const found = (columns: TableColumns, boxes: RowBBoxes, a: object, b: object) => {
    const { tables, writer } = createTables({ columns, rowBBoxes: boxes });
    const builder = createPageBuilder({ columns });
    builder.addRow({ id: 'a', key: 'K1', values: { geometry: point(1), ...a } });
    builder.addRow({ id: 'b', key: 'K2', values: { geometry: point(2), ...b } });
    writer.addPages(TABLE, builder.finish());
    const view = tables.get(TABLE);
    const refs = () => view?.listVisibleRowRefs([500, 500, 501, 501]) ?? [];
    return { writer, ids: () => Array.from(refs(), (row) => tables.getRowId(row)) };
  };

  it('has any name, its values of any type, and undefined for a row that holds none', () => {
    const columns = Object.freeze({ geometry: 'shape', kind: 'value', properties: 'struct' });
    expect(found(columns as TableColumns, boxesOf('kind', 7), { kind: 7 }, {}).ids()).toEqual([
      'a',
    ]);
    const none = found(columns as TableColumns, boxesOf('kind', undefined), { kind: 7 }, {});
    expect(none.ids()).toEqual(['b']);
  });

  it('is a column whose values the tables keep as well, a write of it asked again', () => {
    const { writer, ids } = found(
      COLUMNS,
      boxesOf('look', 'wide'),
      { look: 'wide' },
      { look: 'x' },
    );
    expect(ids()).toEqual(['a']);
    writer.writeRows({
      rows: writer.allocateRowRefs(byteColumnFromStrings(['a', 'b'])),
      fields: new Map([['look', ['x', 'wide']]]),
    });
    expect(ids()).toEqual(['b']);
  });

  it('is refused when it is not a value column, and a read of a field that is not a column too', () => {
    for (const column of ['none', 'properties', 'geometry']) {
      expect(() => createTables({ columns: COLUMNS, rowBBoxes: boxesOf(column, 1) })).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
    }
    const { ids } = found(COLUMNS, boxesOf('type', 'x', 'n'), { type: 'x' }, {});
    expect(ids).toThrow(expect.objectContaining({ code: 'invalidInput' }));
  });
});

describe('the work of the boxes given', () => {
  it('reads nothing of the rows of a page taken in when no type gives its box', () => {
    const counts = [1000, 10000].map((n) => {
      const boxes = new TestBoxes();
      boxes.giving = new Set();
      const tested = tablesOf(boxes);
      vi.mocked(groupRowRead).mockClear();
      tested.addPage(n, () => ({ type: 'plain', properties: {} }));
      return {
        gave: boxes.gave,
        boxed: boxes.boxed,
        read: vi.mocked(groupRowRead).mock.calls.length,
      };
    });
    expect(counts[0]).toEqual({ gave: 0, boxed: 0, read: 0 });
    expect(counts[1]).toEqual(counts[0]);
  });

  it('asks for the boxes of the rows of the types that give one only when they are made again', () => {
    const counts = [1000, 10000].map((n) => {
      const boxes = new TestBoxes();
      const tested = tablesOf(boxes);
      // 10 rows of the type that gives its box, the others plain
      const row = (i: number) => ({ type: i < 10 ? 'image' : 'plain', properties: {} });
      tested.addPage(n, row);
      expect(tested.visible(givenBox(1000))).toHaveLength(10);
      boxes.boxed = 0;
      vi.mocked(groupRowRead).mockClear();
      tested.writer.refreshBBoxes();
      expect(tested.visible(givenBox(1000))).toHaveLength(10);
      return { boxed: boxes.boxed, read: vi.mocked(groupRowRead).mock.calls.length };
    });
    expect(counts[0]).toEqual({ boxed: 10, read: 10 });
    expect(counts[1]).toEqual(counts[0]);
  });
});
