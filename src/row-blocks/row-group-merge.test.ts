// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Where a merge cuts its rows into pages (`PageMerge.ends`)
 *
 * - Given the ends, the pages end there, in the order the rows are merged in
 * - Ends that are not an `Int32Array`, hold 0, do not increase, or whose last is not the number of
 *   rows are refused as `invalidInput`
 * - Without them, the rows are cut where `pageCuts` cuts them, the end of the rows being the end
 *   of the table and a deleted row not live: rows given in any order and from any page
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { describe, expect, it } from 'vitest';
import { hashUtf8 } from '../hashes.js';
import type { TableColumns } from '../tables/row-values.js';
import { seeded } from '../test-support/pending-versions/harness.js';
import { pageCuts } from './page-cuts.js';
import { createPageBuilder, type RowInput } from './row-group-builder.js';
import { mergePages, vertexCountOf } from './row-group-merge.js';
import type { Page, PageData } from './row-group-types.js';

const COLUMNS: TableColumns = Object.freeze({ geometry: 'shape', type: 'value' });

/** Targets without bound: one page */
const ONE = Number.MAX_SAFE_INTEGER;

/** A row of a path of a number of points, deleted or not */
function rowOf(i: number, points: number, deleted = false): RowInput {
  return {
    id: `r${i}`,
    key: `K${String(i).padStart(6, '0')}`,
    values: {
      type: 'path',
      geometry: {
        name: 'LineString',
        depth: 1,
        points: Array.from({ length: points }, (_, k) => [i + k, k]),
      },
    },
    deleted,
  };
}

/** One page of rows */
function pageOf(rows: readonly RowInput[]): Page {
  const builder = createPageBuilder({ columns: COLUMNS, targetRows: ONE, targetVertices: ONE });
  for (const row of rows) builder.addRow(row);
  const pages = builder.finish();
  expect(pages).toHaveLength(1);
  return pages[0];
}

/** The ids of the rows of a page, in its order */
function idsOf(page: Page): string[] {
  const decoder = new TextDecoder();
  return Array.from({ length: page.length }, (_, r) =>
    decoder.decode(page.ids.bytes.subarray(page.ids.offsets[r], page.ids.offsets[r + 1])),
  );
}

/** Every row of pages, as the merge takes them */
function rowsOf(pages: readonly Page[]): Int32Array {
  const pairs: number[] = [];
  pages.forEach((page, s) => {
    for (let r = 0; r < page.length; r++) pairs.push(s, r);
  });
  return Int32Array.from(pairs);
}

describe('the ends of the pages of a merge', () => {
  it('cut the rows where they say', () => {
    const page = pageOf(Array.from({ length: 20 }, (_, i) => rowOf(i, 3)));
    const pages = mergePages({
      columns: COLUMNS,
      sources: [page],
      sourceRows: rowsOf([page]),
      ends: Int32Array.of(5, 12, 20),
    });
    expect(pages.map((p) => p.length)).toEqual([5, 7, 8]);
    expect(pages.flatMap(idsOf)).toEqual(idsOf(page));
    // One end: one page, however large
    const one = mergePages({
      columns: COLUMNS,
      sources: [page],
      sourceRows: rowsOf([page]),
      targetRows: 2,
      ends: Int32Array.of(20),
    });
    expect(one.map((p) => p.length)).toEqual([20]);
  });

  it('are places among the rows as they are merged: sorted, or as given', () => {
    const rows = Array.from({ length: 12 }, (_, i) => rowOf(i, 2));
    // Two pages of the rows mixed: the merge puts them in the order of the table
    const a = pageOf(rows.filter((_, i) => i % 2 === 0));
    const b = pageOf(rows.filter((_, i) => i % 2 === 1));
    const sorted = mergePages({
      columns: COLUMNS,
      sources: [b, a],
      sourceRows: rowsOf([b, a]),
      ends: Int32Array.of(4, 12),
    });
    expect(sorted.map(idsOf)).toEqual([
      ['r0', 'r1', 'r2', 'r3'],
      ['r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11'],
    ]);
    const given = mergePages({
      columns: COLUMNS,
      sources: [b, a],
      sourceRows: rowsOf([b, a]),
      isSorted: true,
      ends: Int32Array.of(6, 12),
    });
    expect(given.map(idsOf)).toEqual([
      ['r1', 'r3', 'r5', 'r7', 'r9', 'r11'],
      ['r0', 'r2', 'r4', 'r6', 'r8', 'r10'],
    ]);
  });

  const BAD: ReadonlyArray<readonly [string, unknown]> = [
    ['that do not increase', Int32Array.of(5, 5, 20)],
    ['that go back', Int32Array.of(8, 5, 20)],
    ['that hold 0', Int32Array.of(0, 20)],
    ['below 0', Int32Array.of(-1, 20)],
    ['whose last is below the rows', Int32Array.of(5, 19)],
    ['whose last is past the rows', Int32Array.of(5, 21)],
    ['of no end for rows', new Int32Array(0)],
    ['that are not an Int32Array', [5, 20]],
  ];
  for (const [name, ends] of BAD) {
    it(`are refused ${name}`, () => {
      const page = pageOf(Array.from({ length: 20 }, (_, i) => rowOf(i, 3)));
      expect(() =>
        mergePages({
          columns: COLUMNS,
          sources: [page],
          sourceRows: rowsOf([page]),
          ends: ends as Int32Array,
        }),
      ).toThrow(expect.objectContaining({ code: 'invalidInput' }));
    });
  }

  it('are refused for no row unless there is none', () => {
    const page = pageOf([rowOf(0, 2)]);
    expect(
      mergePages({
        columns: COLUMNS,
        sources: [page],
        sourceRows: new Int32Array(0),
        ends: new Int32Array(0),
      }),
    ).toEqual([]);
    expect(() =>
      mergePages({
        columns: COLUMNS,
        sources: [page],
        sourceRows: new Int32Array(0),
        ends: Int32Array.of(1),
      }),
    ).toThrow(expect.objectContaining({ code: 'invalidInput' }));
  });

  for (const seed of [1, 2, 3, 4, 5]) {
    it(`are where pageCuts cuts the rows when they are not given (seed ${seed})`, () => {
      const random = seeded(seed);
      const count = 1500 + random(1500);
      const rows = Array.from({ length: count }, (_, i) =>
        rowOf(i, random(10) === 0 ? 20 + random(300) : 2 + random(10), random(8) === 0),
      );
      // The rows in pages of a seed, given to the merge in an order of a seed
      const pages: Page[] = [];
      for (let from = 0; from < count; ) {
        const to = Math.min(count, from + 1 + random(400));
        pages.push(pageOf(rows.slice(from, to)));
        from = to;
      }
      const pairs: Array<readonly [number, number]> = [];
      pages.forEach((page, s) => {
        for (let r = 0; r < page.length; r++) pairs.push([s, r]);
      });
      for (let i = pairs.length - 1; i > 0; i--) {
        const j = random(i + 1);
        [pairs[i], pairs[j]] = [pairs[j], pairs[i]];
      }
      const merged = mergePages({
        columns: COLUMNS,
        sources: pages,
        sourceRows: Int32Array.from(pairs.flat()),
        targetRows: 100,
        targetVertices: 1000,
      });
      // What the rows are cut of, in the order of the table, made apart from the merge
      const vertices = new Int32Array(count);
      const hashes = new Uint32Array(count);
      const live = new Uint8Array(count);
      let at = 0;
      for (const page of pages) {
        for (let r = 0; r < page.length; r++, at++) {
          vertices[at] = vertexCountOf(page as PageData, r);
          hashes[at] = hashUtf8(byteColumnFromStrings([`r${at}`]), 0);
          live[at] = rows[at].deleted ? 0 : 1;
        }
      }
      const ends = pageCuts({ length: count, vertices, hashes, live }, 100, 1000, 'tableEnd');
      expect(ends.length).toBeGreaterThan(5);
      let end = 0;
      expect(
        merged.map((page) => {
          end += page.length;
          return end;
        }),
      ).toEqual([...ends]);
      expect(merged.flatMap(idsOf)).toEqual(rows.map((row) => row.id));
    });
  }
});
