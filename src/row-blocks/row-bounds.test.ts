// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A page of points keeps no boxes of its rows: the box of a row is read from its point, a page
 * with a row that is not a point keeps them, and a page of points keeps them from the first row
 * written in place with a box that is not its point
 */

import { describe, expect, it } from 'vitest';
import type { TableColumns } from '../tables/row-values.js';
import { TablesStore } from '../tables/tables-store.js';
import { pageRowBounds, pageRowBox } from './row-bounds.js';
import { createPageDataBuilder } from './row-group-builder.js';
import { mergePageData } from './row-group-merge.js';
import type { PageData } from './row-group-types.js';

const COLUMNS: TableColumns = Object.freeze({
  shape: 'shape',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  attrs: 'struct',
});

const point = (x: number, y: number) => ({ name: 'Point', depth: 0, points: [x, y] });
const line = (...points: number[]) => ({
  name: 'LineString',
  depth: 1,
  points: Array.from({ length: points.length / 2 }, (_, i) => [points[i * 2], points[i * 2 + 1]]),
});

type Shape = ReturnType<typeof point> | ReturnType<typeof line> | null;

/** The columns of pages merged outside the tables (no column whose values the tables number) */
const PLAIN: TableColumns = Object.freeze({ shape: 'shape', attrs: 'struct' });

function pagesOf(shapes: readonly Shape[], columns: TableColumns = COLUMNS): PageData[] {
  const builder = createPageDataBuilder({ columns });
  shapes.forEach((shape, i) => {
    builder.addRow({
      id: `r${i}`,
      key: `k${String(i).padStart(4, '0')}`,
      values: shape ? { shape, attrs: { n: i } } : { attrs: { n: i } },
    });
  });
  return builder.finish();
}

function boxesOf(data: PageData): number[][] {
  const out: number[][] = [];
  const box = new Float64Array(4);
  for (let row = 0; row < data.length; row++) {
    out.push(pageRowBox(data, row, box) ? [...box] : []);
  }
  return out;
}

/** Tables of one table `t` of the rows of `shapes` */
function tablesOf(shapes: readonly Shape[]): TablesStore {
  const store = new TablesStore({ columns: COLUMNS });
  store.addPages('t', pagesOf(shapes));
  store.addQueuedPages();
  return store;
}

function found(store: TablesStore, box: [number, number, number, number]): string[] {
  const table = store.rowTable('t');
  if (!table) throw new Error('no table');
  const ids: string[] = [];
  store.searchRowBoxes(table, ...box, (group, row) => {
    ids.push(store.ids.idOf(group.data.rows[row]) as string);
  });
  return ids.sort();
}

describe('the boxes of a page of points', () => {
  it('are not kept, and are read from the points', () => {
    const [data] = pagesOf([point(1, 2), null, point(3, 4)]);
    expect(data.rowBounds.length).toBe(0);
    expect(boxesOf(data)).toEqual([[1, 2, 1, 2], [], [3, 4, 3, 4]]);
    expect([...pageRowBounds(data)].slice(0, 4)).toEqual([1, 2, 1, 2]);
  });

  it('are kept for a page with a row that is not a point', () => {
    const [data] = pagesOf([point(1, 2), line(0, 0, 5, 6)]);
    expect(data.rowBounds.length).toBe(8);
    expect(boxesOf(data)).toEqual([
      [1, 2, 1, 2],
      [0, 0, 5, 6],
    ]);
  });

  it('are not kept by a merge of pages of points', () => {
    const [a] = pagesOf([point(1, 2), point(3, 4)], PLAIN);
    const [b] = pagesOf([point(5, 6)], PLAIN);
    const handles = (data: PageData, from: number) => {
      for (let r = 0; r < data.length; r++) data.rows[r] = from + r;
    };
    handles(a, 0);
    handles(b, 2);
    const [merged] = mergePageData({
      columns: PLAIN,
      sources: [a, b],
      sourceRows: Int32Array.of(0, 0, 0, 1, 1, 0),
      isSorted: true,
    });
    expect(merged.rowBounds.length).toBe(0);
    expect(boxesOf(merged)).toEqual([
      [1, 2, 1, 2],
      [3, 4, 3, 4],
      [5, 6, 5, 6],
    ]);
  });

  it('are found by a search, and a point written in place keeps none', () => {
    const store = tablesOf([point(1, 1), point(2, 2), point(3, 3)]);
    const group = store.rowTable('t')?.groupAt(0);
    if (!group) throw new Error('no group');
    expect(group.data.rowBounds.length).toBe(0);
    expect(found(store, [1.5, 1.5, 3, 3])).toEqual(['r1', 'r2']);
    const handle = store.getRowRefWithDeleted('r0')?.row as number;
    store.writeRows({
      rows: Int32Array.of(handle),
      fields: new Map([['shape', [point(9, 9)]]]),
    });
    expect(found(store, [8, 8, 10, 10])).toEqual(['r0']);
    expect(found(store, [0, 0, 1, 1])).toEqual([]);
    expect(group.data.rowBounds.length).toBe(0);
  });

  it('are kept once a row is written in place with a box that is not its point', () => {
    const store = tablesOf([point(1, 1), point(2, 2), point(3, 3)]);
    const group = store.rowTable('t')?.groupAt(0);
    if (!group) throw new Error('no group');
    const handle = store.getRowRefWithDeleted('r1')?.row as number;
    store.writeRows({
      rows: Int32Array.of(handle),
      fields: new Map([['shape', [line(10, 10, 20, 20)]]]),
    });
    expect(found(store, [15, 15, 16, 16])).toEqual(['r1']);
    expect(found(store, [0, 0, 3, 3])).toEqual(['r0', 'r2']);
    const table = store.rowTable('t');
    const box = new Float64Array(4);
    const place = store.placeOf(handle);
    if (!table || !place) throw new Error('no row');
    expect(table.rowBox(place.group, place.row, box)).toBe(true);
    expect([...box]).toEqual([10, 10, 20, 20]);
  });
});
