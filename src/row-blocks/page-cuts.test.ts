// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Where the rows are cut into pages (`pageCuts`), and the coordinates a row is counted as
 * (`vertexCountOf`)
 *
 * - A page is cut after a candidate once it is half of a target, never before; before a row that
 *   would take it past a limit (1.25 times the target rows, the target coordinates) once it is
 *   half of a target; and a page smaller than that takes a row past a limit
 * - At the end of the table, or before a cut, the rows after the last cut are the last page,
 *   whatever their size: it joins no page and is not cut again. The end of the table moves no cut:
 *   the rows cut to any length, the end of the table after them, are cut before their last cut as
 *   all the rows are. A page past a limit is a page below half of a target that took a row past
 *   half of the target coordinates, the last page as any other
 * - Before rows not given, the rows after the last cut decided are in no page
 * - Rows none of which is live are one page; a row that is not live is in the page of the live
 *   row before it, and the pages are those of the live rows alone. No row is no page, and targets
 *   without bound one page
 * - A heavier row is a candidate more often; rows put before the rows leave the cuts after some
 *   cut as they were
 * - A row is counted as the same coordinates before it is built and in the page built
 * - The ready cuts (`readyCuts`): the cuts before rows not given, less the one at the end of the
 *   rows; they stay when rows are added after the rows, the table ending or not. Rows of the row
 *   limit and one from a cut hold one (`readyCutRows`). Rows cut after a head are cut as the head
 *   and the rows together (`cutsAfterHead`)
 * - The ends of the cuts tell a cut after a candidate (the end of the rows too, its last row a
 *   candidate) from one by a limit, with the live rows and coordinates of the page that ends at
 *   each (`pageCutEnds`); a page that does not end after a candidate is cut before a row past a
 *   limit once it is half of a target (`cutsBefore`)
 * - The values of the rule given with the rows: the rates before and after the share they switch
 *   at, and the hashes mixed or not; given for a call alone
 * - The hashes are mixed as the finalizer of MurmurHash3
 */

import { describe, expect, it } from 'vitest';
import { hashByteRun } from '../hashes.js';
import type { TableColumns } from '../tables/row-values.js';
import { seeded } from '../test-support/pending-versions/harness.js';
import {
  cutsAfterHead,
  cutsBefore,
  mixHash,
  PAGE_CUT_RATE_AFTER,
  PAGE_CUT_RATE_BEFORE,
  PAGE_CUT_RULE,
  PAGE_CUT_SWITCH,
  PAGE_MAX_ROW_SHARE,
  PAGE_MAX_VERTEX_SHARE,
  PAGE_MIN_SHARE,
  type PageCutEnd,
  type PageCutRows,
  type PageCutRule,
  pageCutEnds,
  pageCuts,
  readyCutRows,
  readyCuts,
} from './page-cuts.js';
import { createPageDataBuilder, type RowInput } from './row-group-builder.js';
import { vertexCountOf } from './row-group-merge.js';

/** The targets of the pages of the scenes: 10 rows, 100 coordinates */
const ROWS = 10;
const VERTICES = 100;

/** The hash whose mix (`mixHash`) is the one given: the finalizer of MurmurHash3 undone */
function unmixed(mixed: number): number {
  let h = mixed >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7ed1_b41d);
  h ^= (h >>> 13) ^ (h >>> 26);
  h = Math.imul(h, 0xa5cb_9243);
  h ^= h >>> 16;
  return h >>> 0;
}

/** A hash that makes no row a candidate (of a weight times the rate below 1) */
const NO = unmixed(0xffff_ffff);
/** A hash that makes every row a candidate */
const YES = unmixed(0);

/** The first hash that is so */
function firstHash(is: (hash: number) => boolean): number {
  for (let h = 0; h < 2 ** 32; h += 7919) if (is(h)) return h;
  throw new Error('no hash');
}

/** A hash whose mix is at a share of 2^32 */
function hashAt(share: number): number {
  return unmixed(Math.floor(share * 2 ** 32));
}

/** The hash whose mix is the first at a share of 2^32 or past it */
function firstAt(share: number): number {
  return unmixed(Math.ceil(share * 2 ** 32));
}

/** The hash whose mix is the last below a share of 2^32 */
function lastBelow(share: number): number {
  return unmixed(Math.ceil(share * 2 ** 32) - 1);
}

/** Rows of the scenes: each of 1 coordinate and no candidate, but for those given */
function rowsOf(
  length: number,
  given: {
    readonly hashes?: Readonly<Record<number, number>>;
    readonly vertices?: Readonly<Record<number, number>>;
    readonly dead?: readonly number[];
  } = {},
): PageCutRows {
  const vertices = new Int32Array(length).fill(1);
  const hashes = new Uint32Array(length).fill(NO);
  for (const [at, hash] of Object.entries(given.hashes ?? {})) hashes[Number(at)] = hash;
  for (const [at, count] of Object.entries(given.vertices ?? {})) vertices[Number(at)] = count;
  let live: Uint8Array | null = null;
  if (given.dead) {
    live = new Uint8Array(length).fill(1);
    for (const at of given.dead) live[at] = 0;
  }
  return { length, vertices, hashes, live };
}

function cuts(rows: PageCutRows, end: PageCutEnd): number[] {
  return [...pageCuts(rows, ROWS, VERTICES, end)];
}

describe('the values of the cuts', () => {
  it('are those of the design', () => {
    expect(PAGE_MIN_SHARE).toBe(0.5);
    expect(PAGE_MAX_ROW_SHARE).toBe(1.25);
    expect(PAGE_MAX_VERTEX_SHARE).toBe(1);
    expect(PAGE_CUT_RATE_BEFORE).toBe(0.75);
    expect(PAGE_CUT_SWITCH).toBe(0.85);
    expect(PAGE_CUT_RATE_AFTER).toBe(6);
  });
});

describe('pageCutEnds', () => {
  const kindsOf = (rows: PageCutRows, end: PageCutEnd) => {
    const kinds = pageCutEnds(rows, ROWS, VERTICES, end);
    return { ends: [...kinds.ends], limits: [...kinds.limits] };
  };
  const endsOf = (rows: PageCutRows, end: PageCutEnd) => {
    const kinds = pageCutEnds(rows, ROWS, VERTICES, end);
    return {
      ends: [...kinds.ends],
      candidates: [...kinds.candidates],
      rows: [...kinds.rows],
      vertices: [...kinds.vertices],
    };
  };

  it('tells the cuts after a candidate from those by a limit, and the end of the rows from both', () => {
    expect(kindsOf(rowsOf(10, { hashes: { 5: YES } }), 'tableEnd')).toEqual({
      ends: [6, 10],
      limits: [0, 0],
    });
    expect(kindsOf(rowsOf(14), 'tableEnd')).toEqual({ ends: [12, 14], limits: [1, 0] });
    expect(kindsOf(rowsOf(14), 'unknown')).toEqual({ ends: [12], limits: [1] });
    expect(kindsOf(rowsOf(8), 'unknown')).toEqual({ ends: [], limits: [] });
  });

  it('keeps every cut and its kind at the end of the table, a small last page after it', () => {
    // The page after 6 is 4 rows, below half of a target: it stays, and the cut at 6 too
    expect(kindsOf(rowsOf(10, { hashes: { 5: YES } }), 'tableEnd')).toEqual({
      ends: [6, 10],
      limits: [0, 0],
    });
    expect(kindsOf(rowsOf(10, { hashes: { 5: YES } }), 'unknown')).toEqual({
      ends: [6],
      limits: [0],
    });
    // 10 rows and 4: the cut after the candidate at 9 stays where it is
    expect(kindsOf(rowsOf(14, { hashes: { 9: YES } }), 'tableEnd')).toEqual({
      ends: [10, 14],
      limits: [0, 0],
    });
    // A cut by the row limit and a last page of 1 row
    expect(kindsOf(rowsOf(13), 'tableEnd')).toEqual({ ends: [12, 13], limits: [1, 0] });
  });

  it('tells the ends after a candidate, the end of the table among them, with the page that ends at each', () => {
    // A cut after a candidate, a cut by the row limit, and the end of the table after a page of 5
    // rows whose last row is a candidate: the end of the table is after a candidate too
    expect(
      endsOf(rowsOf(23, { hashes: { 5: YES, 22: YES }, vertices: { 0: 7 } }), 'tableEnd'),
    ).toEqual({
      ends: [6, 18, 23],
      candidates: [1, 0, 1],
      rows: [6, 12, 5],
      vertices: [12, 12, 5],
    });
    // The end of the table after a page whose last row is not a candidate, and after one below half
    // of a target whose last row is
    expect(endsOf(rowsOf(16, { hashes: { 5: YES } }), 'tableEnd')).toEqual({
      ends: [6, 16],
      candidates: [1, 0],
      rows: [6, 10],
      vertices: [6, 10],
    });
    expect(endsOf(rowsOf(9, { hashes: { 5: YES, 8: YES } }), 'tableEnd')).toEqual({
      ends: [6, 9],
      candidates: [1, 0],
      rows: [6, 3],
      vertices: [6, 3],
    });
    // Before rows not given, the end of the rows is an end only after a candidate
    expect(endsOf(rowsOf(9, { hashes: { 5: YES, 8: YES } }), 'unknown')).toEqual({
      ends: [6],
      candidates: [1],
      rows: [6],
      vertices: [6],
    });
    expect(endsOf(rowsOf(12, { hashes: { 5: YES, 11: YES } }), 'unknown')).toEqual({
      ends: [6, 12],
      candidates: [1, 1],
      rows: [6, 6],
      vertices: [6, 6],
    });
    // The live rows alone are counted; rows none of which is live are one page of none
    // (the row 7, not live, is in the page of the row 6 before it)
    expect(endsOf(rowsOf(9, { hashes: { 6: YES }, dead: [1, 2, 7] }), 'tableEnd')).toEqual({
      ends: [8, 9],
      candidates: [1, 0],
      rows: [5, 1],
      vertices: [5, 1],
    });
    expect(endsOf(rowsOf(3, { dead: [0, 1, 2] }), 'tableEnd')).toEqual({
      ends: [3],
      candidates: [0],
      rows: [0],
      vertices: [0],
    });
  });

  it('cuts as pageCuts does, each end a candidate or a limit but the end of the rows, the pages their rows (300 seeds)', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const random = seeded(seed);
      const length = random(120);
      const vertices = new Int32Array(length);
      const hashes = new Uint32Array(length);
      const live = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        vertices[i] = random(4) === 0 ? 1 + random(60) : 1;
        hashes[i] = random(2 ** 32);
        live[i] = random(8) === 0 ? 0 : 1;
      }
      const rows = { length, vertices, hashes, live };
      for (const end of ['unknown', 'tableEnd'] as const) {
        const kinds = pageCutEnds(rows, 16, 160, end);
        const at = `seed ${seed} ${end}`;
        expect([...kinds.ends], at).toEqual([...pageCuts(rows, 16, 160, end)]);
        const n = kinds.ends.length;
        expect([kinds.limits.length, kinds.candidates.length, kinds.rows.length], at).toEqual([
          n,
          n,
          n,
        ]);
        expect(kinds.vertices.length, at).toBe(n);
        let from = 0;
        for (let k = 0; k < n; k++) {
          const to = kinds.ends[k];
          let liveRows = 0;
          let sum = 0;
          for (let i = from; i < to; i++) {
            if (!live[i]) continue;
            liveRows++;
            sum += vertices[i];
          }
          expect([kinds.rows[k], kinds.vertices[k]], `${at} end ${k}`).toEqual([liveRows, sum]);
          if (to < length) {
            // A cut before rows that follow: after a candidate or by a limit, not both
            expect(kinds.candidates[k] + kinds.limits[k], `${at} end ${k}`).toBe(1);
          } else {
            expect(kinds.limits[k], `${at} end ${k}`).toBe(0);
          }
          from = to;
        }
      }
    }
  });

  it('tells an end after a candidate at the end of the rows as rows added after it are cut there (1,000 seeds)', () => {
    for (let seed = 1; seed <= 1_000; seed++) {
      const random = seeded(seed + 77);
      const length = 1 + random(80);
      const vertices = new Int32Array(length + 1);
      const hashes = new Uint32Array(length + 1);
      for (let i = 0; i <= length; i++) {
        vertices[i] = random(4) === 0 ? 1 + random(60) : 1;
        hashes[i] = random(2 ** 32);
      }
      const rows = { length, vertices, hashes, live: null };
      const kinds = pageCutEnds(rows, 16, 160, 'tableEnd');
      const last = kinds.ends.length - 1;
      // The rows with one more row after them, cut before rows not given: cut at the end of the
      // rows exactly when it is after a candidate, or past a limit
      const more = [...pageCuts({ ...rows, length: length + 1 }, 16, 160, 'unknown')];
      const cut = more.includes(length);
      const past =
        kinds.candidates[last] === 0 &&
        cutsBefore(kinds.rows[last], kinds.vertices[last], vertices[length], 16, 160);
      expect(cut, `seed ${seed}`).toBe(kinds.candidates[last] === 1 || past);
    }
  });
});

describe('cutsBefore', () => {
  it('cuts a page at least half of a target before a row past a limit, as pageCuts does', () => {
    // 10 rows are half of 20 and within 25 with a row more
    expect(cutsBefore(10, 10, 1, 20, 100)).toBe(false);
    // 25 rows are at the row limit: a row more is past it
    expect(cutsBefore(25, 25, 1, 20, 100)).toBe(true);
    // 60 coordinates and 41 are past 100; 40 are not
    expect(cutsBefore(3, 60, 41, 20, 100)).toBe(true);
    expect(cutsBefore(3, 60, 40, 20, 100)).toBe(false);
    // Below half of a target, a page takes a row past a limit
    expect(cutsBefore(3, 49, 95, 20, 100)).toBe(false);
  });
});

describe('pageCuts', () => {
  it('cuts after a candidate', () => {
    expect(cuts(rowsOf(10, { hashes: { 5: YES } }), 'tableEnd')).toEqual([6, 10]);
    expect(cuts(rowsOf(20, { hashes: { 5: YES, 12: YES } }), 'tableEnd')).toEqual([6, 13, 20]);
  });

  it('does not cut after a candidate before the page is half of a target', () => {
    // 3 and 4 rows are below half of 10; 5 rows are half
    expect(cuts(rowsOf(8, { hashes: { 2: YES, 3: YES } }), 'tableEnd')).toEqual([8]);
    expect(cuts(rowsOf(8, { hashes: { 2: YES, 3: YES, 4: YES } }), 'tableEnd')).toEqual([5, 8]);
    // Half of the target coordinates is half of a target as well
    expect(
      cuts(rowsOf(8, { hashes: { 1: YES, 2: YES }, vertices: { 0: 40, 1: 10 } }), 'tableEnd'),
    ).toEqual([2, 8]);
  });

  it('cuts before a row past the limit of the rows and of the coordinates', () => {
    // 12 rows are within 12.5, 13 past it
    expect(cuts(rowsOf(14), 'tableEnd')).toEqual([12, 14]);
    // 3 rows of 30 coordinates are within 100, 4 past it
    const thirty = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [i, 30]));
    expect(cuts(rowsOf(7, { vertices: thirty }), 'tableEnd')).toEqual([3, 6, 7]);
    // A page of exactly the limit of the coordinates is not past it
    expect(cuts(rowsOf(3, { vertices: { 0: 50, 1: 50, 2: 1 } }), 'tableEnd')).toEqual([2, 3]);
  });

  it('takes a row past a limit into a page below half of a target', () => {
    // 10 coordinates and 95 are past 100, the page of 10 below half: one page
    expect(cuts(rowsOf(3, { vertices: { 0: 10, 1: 95, 2: 10 } }), 'tableEnd')).toEqual([2, 3]);
    // A page of 60 coordinates is half of the target: cut before the row of 95
    expect(cuts(rowsOf(3, { vertices: { 0: 60, 1: 95, 2: 10 } }), 'tableEnd')).toEqual([1, 2, 3]);
  });

  it('makes the rows after the last cut the last page of the table, whatever their size', () => {
    // 6 rows and a last page of 4: two pages, the last below half of a target
    const four = rowsOf(10, { hashes: { 5: YES } });
    expect(cuts(four, 'tableEnd')).toEqual([6, 10]);
    expect(cuts(four, 'unknown')).toEqual([6]);
    // 10 rows and 4: the 4 stay a page of their own, the two not cut again in two
    expect(cuts(rowsOf(14, { hashes: { 9: YES } }), 'tableEnd')).toEqual([10, 14]);
    // The pages before the last are left as they are
    expect(cuts(rowsOf(20, { hashes: { 5: YES, 15: YES } }), 'tableEnd')).toEqual([6, 16, 20]);
    // By the coordinates: 5 rows of 20 (100), and a last page of 10
    const twenty = { 0: 20, 1: 20, 2: 20, 3: 20, 4: 20, 5: 20, 6: 10 };
    expect(cuts(rowsOf(7, { vertices: twenty }), 'tableEnd')).toEqual([5, 7]);
    // A last page of half a target is a page as well
    expect(cuts(rowsOf(11, { hashes: { 5: YES } }), 'tableEnd')).toEqual([6, 11]);
  });

  it('keeps a last page below half of a target after a page cut by the coordinate limit', () => {
    // 104 coordinates: the first 96 are within the limit, the last row of 8 is the last page
    const rows = rowsOf(6, { vertices: { 0: 25, 1: 25, 2: 6, 3: 20, 4: 20, 5: 8 } });
    expect(cuts(rows, 'tableEnd')).toEqual([5, 6]);
    expect(cuts(rows, 'unknown')).toEqual([5]);
    // Of 128 target coordinates: 64, 32 and 32 are the limit, the last 32 a page of its own
    const tie = rowsOf(4, { vertices: { 0: 64, 1: 32, 2: 32, 3: 32 } });
    expect([...pageCuts(tie, ROWS, 128, 'tableEnd')]).toEqual([3, 4]);
  });

  it('keeps a last page of one row after a page cut by the row limit', () => {
    // 13 rows of 145 coordinates, the 12 before the last cut by the row limit: the last row of 45
    // coordinates is the last page
    const rows = rowsOf(13, {
      vertices: {
        0: 6,
        1: 6,
        2: 6,
        3: 6,
        4: 6,
        5: 6,
        6: 6,
        7: 10,
        8: 12,
        9: 12,
        10: 12,
        11: 12,
        12: 45,
      },
    });
    expect(cuts(rows, 'tableEnd')).toEqual([12, 13]);
    // A row of 80 and 15 of 1: 12 rows by the row limit, and a last page of 4
    const eighty = rowsOf(16, { vertices: { 0: 80 } });
    expect(cuts(eighty, 'tableEnd')).toEqual([12, 16]);
    // 40 rows of 1 and a row of 40, of a target of 32 rows: 40 rows by the row limit, the row of
    // 40 a page of its own
    const forty = rowsOf(41, { vertices: { 40: 40 } });
    expect([...pageCuts(forty, 32, 100, 'tableEnd')]).toEqual([40, 41]);
  });

  it('keeps a last page that holds a heavy row as it is, past no limit', () => {
    // 5 rows of 1 (half of the target rows) and a row of 60 are within the limit; the row of 45
    // after them is past it, and the last page
    const rows = rowsOf(7, { vertices: { 5: 60, 6: 45 } });
    expect(cuts(rows, 'tableEnd')).toEqual([6, 7]);
  });

  it('leaves a page past a limit only where it is below half of a target and took a heavy row, the last page as any other (3,000 seeds)', () => {
    let took = 0;
    let tookLast = 0;
    for (let seed = 1; seed <= 3000; seed++) {
      const random = seeded(seed);
      // Runs of rows of 1 coordinate and of heavier rows; in half of the tables, a row past half of
      // the target coordinates at times
      const heavy = seed % 2 === 0;
      const length = 20 + random(400);
      const vertices = new Int32Array(length);
      const hashes = new Uint32Array(length);
      for (let i = 0; i < length; ) {
        const run = Math.min(length - i, 1 + random(24));
        const points = random(2) === 0;
        for (let j = 0; j < run; j++, i++) {
          vertices[i] = points ? 1 : heavy && random(20) === 0 ? 81 + random(160) : 2 + random(79);
          hashes[i] = random(2 ** 32);
        }
      }
      const ends = [...pageCuts({ length, vertices, hashes, live: null }, 16, 160, 'tableEnd')];
      const past = pastPages(vertices, ends, 16, 160, `seed ${seed}`);
      took += past.took;
      tookLast += past.last;
      // Without a heavy row, no page is past a limit
      if (!heavy) expect(past.took, `seed ${seed}`).toBe(0);
    }
    expect(took).toBeGreaterThan(0);
    expect(tookLast).toBeGreaterThan(0);
  });

  it('leaves the last page below half of a target as it is, past no limit, where no cut leaves neither small', () => {
    // 45, 10 and 49: a head of 45 is small, of 55 the limit is past with the row of 49, which is
    // the last page, below half of a target
    const rows = rowsOf(3, { vertices: { 0: 45, 1: 10, 2: 49 } });
    expect(cuts(rows, 'tableEnd')).toEqual([2, 3]);
    // Of many tables without a heavy row, no page is past a limit, and the last page is below half
    // of a target in some
    let small = 0;
    for (let seed = 1; seed <= 2000; seed++) {
      const random = seeded(seed);
      const length = 30 + random(300);
      const vertices = new Int32Array(length);
      const hashes = new Uint32Array(length);
      for (let i = 0; i < length; i++) {
        vertices[i] = random(4) === 0 ? 1 + random(5) : 10 + random(30);
        hashes[i] = random(2 ** 32);
      }
      const ends = pageCuts({ length, vertices, hashes, live: null }, 16, 160, 'tableEnd');
      let start = 0;
      for (let p = 0; p < ends.length; p++) {
        let sum = 0;
        for (let i = start; i < ends[p]; i++) sum += vertices[i];
        const rowCount = ends[p] - start;
        expect(rowCount, `seed ${seed}`).toBeLessThanOrEqual(16 * 1.25);
        expect(sum, `seed ${seed}`).toBeLessThanOrEqual(160);
        if (p === ends.length - 1 && p > 0 && rowCount < 8 && sum < 80) small++;
        start = ends[p];
      }
    }
    expect(small).toBeGreaterThan(0);
  });

  it('keeps the last page as it is after a heavy row', () => {
    // A row of 150 coordinates (a candidate), and 2 rows: the 2 rows are the last page
    const rows = rowsOf(3, { vertices: { 0: 150 } });
    expect(cuts(rows, 'tableEnd')).toEqual([1, 3]);
    expect(cuts(rows, 'unknown')).toEqual([1]);
  });

  it('closes the last page at the end of the rows at the end of the table, and leaves out the rows not decided before rows not given', () => {
    const rows = rowsOf(14, { hashes: { 5: YES } });
    expect(cuts(rowsOf(10, { hashes: { 5: YES } }), 'tableEnd')).toEqual([6, 10]);
    expect(cuts(rowsOf(2), 'tableEnd')).toEqual([2]);
    // The rows after the cut after 6 are in no page: the next rows decide where they are cut
    expect(cuts(rows, 'unknown')).toEqual([6]);
    expect(cuts(rowsOf(4), 'unknown')).toEqual([]);
    // A cut after a candidate is decided by the candidate alone
    expect(cuts(rowsOf(6, { hashes: { 5: YES } }), 'unknown')).toEqual([6]);
    // A cut before a row past a limit is decided by that row
    expect(cuts(rowsOf(12), 'unknown')).toEqual([]);
    expect(cuts(rowsOf(13), 'unknown')).toEqual([12]);
  });

  it('makes rows none of which is live one page', () => {
    const rows = rowsOf(30, { hashes: { 7: YES }, dead: Array.from({ length: 30 }, (_, i) => i) });
    for (const end of ['tableEnd', 'unknown'] as const) expect(cuts(rows, end)).toEqual([30]);
  });

  it('puts a row that is not live in the page of the live row before it, and cuts the live rows as if they were alone', () => {
    // Rows not live at the head, between pages, after a candidate and at the end
    const rows = rowsOf(30, {
      hashes: { 7: YES, 8: YES, 20: YES },
      vertices: { 3: 500 },
      dead: [0, 1, 3, 8, 9, 21, 22, 29],
    });
    // The head is in the first page, the rows after the candidates 7 and 20 in their pages
    expect(cuts(rows, 'tableEnd')).toEqual([10, 23, 30]);
    for (let seed = 1; seed <= 200; seed++) {
      const random = seeded(seed);
      const length = 20 + random(200);
      const all = randomRows(random, length, 0.3);
      for (const end of ['tableEnd', 'unknown'] as const) {
        const ends = [...pageCuts(all, ROWS, VERTICES, end)];
        const alone = liveRowsOf(all);
        const aloneEnds = [...pageCuts(alone.rows, ROWS, VERTICES, end)];
        const live = all.live as Uint8Array;
        // Every page but the last starts with a live row
        for (const at of ends) if (at < length) expect(live[at], `seed ${seed} ${end}`).toBe(1);
        // The first live row of each page of all the rows is that of the page of the live rows
        const firstLive = ends.slice(0, -1).map((at) => alone.liveBefore[at]);
        expect(firstLive, `seed ${seed} ${end}`).toEqual(aloneEnds.slice(0, -1));
        const last = ends[ends.length - 1];
        if (last !== undefined && alone.rows.length > 0) {
          // The last end is the same row as the last end alone, past the rows not live after it
          // when it is the end of the rows
          const aloneLast = aloneEnds[aloneEnds.length - 1];
          if (last === length) expect(aloneLast).toBe(alone.rows.length);
          else expect(alone.liveBefore[last]).toBe(aloneLast);
        } else if (alone.rows.length > 0) {
          expect(aloneEnds).toEqual([]);
        }
      }
    }
  });

  it('makes no page of no row, and one page of rows cut with targets without bound', () => {
    expect(cuts(rowsOf(0), 'tableEnd')).toEqual([]);
    expect(cuts(rowsOf(0), 'unknown')).toEqual([]);
    const random = seeded(7);
    const rows = randomRows(random, 10_000, 0.1);
    const bound = Number.MAX_SAFE_INTEGER;
    expect([...pageCuts(rows, bound, bound, 'tableEnd')]).toEqual([10_000]);
    // A row of every hash is no cut below half of the targets
    const every = { ...rows, hashes: new Uint32Array(10_000) };
    expect([...pageCuts(every, bound, bound, 'tableEnd')]).toEqual([10_000]);
  });

  it('makes a heavier row a candidate more often', () => {
    // Below 0.85 of a target, a mixed hash at 0.2 of 2^32 is below 0.75 times the weight 0.3 of a
    // row of 30 coordinates (30 / 100), above 0.75 times the weight 0.1 of a row of 1 (1 / 10)
    const hashes = { 5: hashAt(0.2) };
    expect(cuts(rowsOf(10, { hashes }), 'tableEnd')).toEqual([10]);
    expect(cuts(rowsOf(10, { hashes, vertices: { 5: 30 } }), 'tableEnd')).toEqual([6, 10]);
    // The first hash at the weight of the row times the rate is no candidate, the one before it is
    expect(cuts(rowsOf(10, { hashes: { 5: firstAt(0.1 * 0.75) } }), 'tableEnd')).toEqual([10]);
    expect(cuts(rowsOf(10, { hashes: { 5: lastBelow(0.1 * 0.75) } }), 'tableEnd')).toEqual([6, 10]);
    const heavy = { 5: 30 };
    expect(
      cuts(rowsOf(10, { hashes: { 5: firstAt(0.3 * 0.75) }, vertices: heavy }), 'tableEnd'),
    ).toEqual([10]);
    expect(
      cuts(rowsOf(10, { hashes: { 5: lastBelow(0.3 * 0.75) }, vertices: heavy }), 'tableEnd'),
    ).toEqual([6, 10]);
  });

  it('makes a row a candidate at 6 times its weight once the page with it is 0.85 of a target', () => {
    // 8 rows are below 8.5, 9 rows past it: a mixed hash at 0.5 is below 6 times the weight 0.1
    const at = hashAt(0.5);
    expect(cuts(rowsOf(12, { hashes: { 7: at } }), 'tableEnd')).toEqual([12]);
    expect(cuts(rowsOf(12, { hashes: { 8: at } }), 'tableEnd')).toEqual([9, 12]);
    expect(cuts(rowsOf(12, { hashes: { 8: firstAt(0.1 * 6) } }), 'tableEnd')).toEqual([12]);
    expect(cuts(rowsOf(12, { hashes: { 8: lastBelow(0.1 * 6) } }), 'tableEnd')).toEqual([9, 12]);
    // Or 85 coordinates: the sixth row of 2 coordinates takes a page from 83 to 85, of 1 to 84
    const vertices = { 0: 40, 1: 40, 5: 2 };
    expect(cuts(rowsOf(12, { hashes: { 5: at }, vertices }), 'tableEnd')).toEqual([6, 12]);
    expect(
      cuts(rowsOf(12, { hashes: { 5: at }, vertices: { ...vertices, 5: 1 } }), 'tableEnd'),
    ).toEqual([12]);
  });

  it('leaves the cuts after some cut as they were when rows are put before the rows (1,000 seeds)', () => {
    let synced = 0;
    for (let seed = 1; seed <= 1000; seed++) {
      const random = seeded(seed);
      const rows = randomRows(random, 400 + random(400), 0);
      const put = randomRows(random, 1 + random(60), 0);
      const before = [...pageCuts(rows, 16, 160, 'tableEnd')];
      const after = [...pageCuts(joined(put, rows), 16, 160, 'tableEnd')]
        .map((at) => at - put.length)
        .filter((at) => at > 0);
      // The first cut both make, and every cut after it the same
      const common = before.findIndex((at) => after.includes(at));
      expect(common, `seed ${seed}`).toBeGreaterThanOrEqual(0);
      const from = after.indexOf(before[common]);
      expect(after.slice(from), `seed ${seed}`).toEqual(before.slice(common));
      // Away from the end of the table
      if (common < before.length - 2) synced++;
    }
    expect(synced).toBe(1000);
  });
});

describe('the end of the table', () => {
  it('moves no cut: the rows cut to any length, the end of the table after them, are cut before their last cut as all the rows are (1,000 seeds)', () => {
    let small = 0;
    for (let seed = 1; seed <= 1000; seed++) {
      const random = seeded(seed);
      const all = randomRows(random, 1 + random(300), random(3) === 0 ? 0.3 : 0);
      const whole = [...pageCuts(all, 16, 160, 'tableEnd')];
      for (let length = 1; length <= all.length; length++) {
        const ends = [...pageCuts(sliced(all, 0, length), 16, 160, 'tableEnd')];
        // The cuts of all the rows within the rows given (a cut by a limit seen with the row after
        // it), and the end of the rows
        expect(ends, `seed ${seed} ${length}`).toEqual([
          ...whole.filter((at) => at < length),
          length,
        ]);
      }
      // The last page of all the rows is left as it is, below half of a target or not
      if (whole.length > 1) {
        const head = whole[whole.length - 2];
        let rows = 0;
        let vertices = 0;
        for (let i = head; i < all.length; i++) {
          if (!all.live[i]) continue;
          rows++;
          vertices += all.vertices[i];
        }
        if (rows < 8 && vertices < 80) small++;
      }
    }
    expect(small).toBeGreaterThan(50);
  });
});

describe('readyCuts', () => {
  const ready = (rows: PageCutRows): number[] => [...readyCuts(rows, ROWS, VERTICES)];

  it('leaves out of the cuts before rows not given the one at the end of the rows alone', () => {
    // After a candidate: the cut after 6 stays whatever the rows after it, 8 or 4
    expect(ready(rowsOf(14, { hashes: { 5: YES } }))).toEqual([6]);
    expect(ready(rowsOf(10, { hashes: { 5: YES } }))).toEqual([6]);
    expect(ready(rowsOf(20, { hashes: { 5: YES, 12: YES } }))).toEqual([6, 13]);
    expect(ready(rowsOf(16, { hashes: { 5: YES, 12: YES } }))).toEqual([6, 13]);
    // A cut at the end of the rows (their last row a candidate) is left out
    expect(cuts(rowsOf(6, { hashes: { 5: YES } }), 'unknown')).toEqual([6]);
    expect(ready(rowsOf(6, { hashes: { 5: YES } }))).toEqual([]);
    expect(ready(rowsOf(14, { hashes: { 5: YES, 13: YES } }))).toEqual([6]);
    // Before a row past the limit: 1 row after the cut after 12, or 5
    expect(ready(rowsOf(13))).toEqual([12]);
    expect(ready(rowsOf(17))).toEqual([12]);
    // Rows of few coordinates after it, or many
    expect(ready(rowsOf(8, { hashes: { 5: YES }, vertices: { 7: 60 } }))).toEqual([6]);
    expect(ready(rowsOf(8, { hashes: { 5: YES }, vertices: { 7: 40 } }))).toEqual([6]);
    // No cut
    expect(ready(rowsOf(9))).toEqual([]);
    expect(ready(rowsOf(0))).toEqual([]);
    // Of random rows, the cuts before rows not given less the end of the rows (1,000 seeds)
    let atEnd = 0;
    for (let seed = 1; seed <= 1000; seed++) {
      const random = seeded(seed);
      const rows = randomRows(random, 1 + random(300), random(3) === 0 ? 0.3 : 0);
      const unknown = [...pageCuts(rows, 16, 160, 'unknown')];
      const made = [...readyCuts(rows, 16, 160)];
      if (unknown[unknown.length - 1] === rows.length) {
        atEnd++;
        expect(made, `seed ${seed}`).toEqual(unknown.slice(0, -1));
      } else {
        expect(made, `seed ${seed}`).toEqual(unknown);
      }
    }
    expect(atEnd).toBeGreaterThan(0);
  });

  it('keeps the last cut whatever the live rows after it', () => {
    // 8 rows after the cut after 6, all live, or 7 of them not live (in the page before the cut,
    // which falls before the live row after them)
    expect(ready(rowsOf(14, { hashes: { 5: YES } }))).toEqual([6]);
    expect(ready(rowsOf(14, { hashes: { 5: YES }, dead: [6, 7, 8, 9, 10, 11, 12] }))).toEqual([13]);
    // A row of 90 coordinates after it, live (a candidate, cut after) or not
    expect(ready(rowsOf(10, { hashes: { 5: YES }, vertices: { 8: 90 } }))).toEqual([6, 9]);
    expect(ready(rowsOf(10, { hashes: { 5: YES }, vertices: { 8: 90 }, dead: [8] }))).toEqual([6]);
    // Rows none of which is live are one page, of no cut ready
    const dead = Array.from({ length: 30 }, (_, i) => i);
    expect(ready(rowsOf(30, { hashes: { 7: YES }, dead }))).toEqual([]);
  });

  it('keeps its cuts when rows are added after the rows, the table ending or not (1,000 seeds)', () => {
    // The last cut before rows not given with less than half of a target after it, which the end
    // of the table moved before
    let small = 0;
    for (let seed = 1; seed <= 1000; seed++) {
      const random = seeded(seed);
      const all = randomRows(random, 40 + random(400), random(3) === 0 ? 0.3 : 0);
      const given = 1 + random(all.length - 1);
      const rows = sliced(all, 0, given);
      const cutsReady = [...readyCuts(rows, 16, 160)];
      // The table ends after the rows given, after rows added, or more rows come
      const ended = [...pageCuts(rows, 16, 160, 'tableEnd')];
      for (const [name, made] of [
        ['ended', ended],
        ['added, ended', [...pageCuts(all, 16, 160, 'tableEnd')]],
        ['added, more to come', [...pageCuts(all, 16, 160, 'unknown')]],
        ['added, ready', [...readyCuts(all, 16, 160)]],
      ] as const) {
        for (const at of cutsReady) expect(made, `seed ${seed} ${name}`).toContain(at);
      }
      // Every cut before rows not given stays when the table ends there
      const unknown = [...pageCuts(rows, 16, 160, 'unknown')];
      for (const at of unknown) expect(ended, `seed ${seed} the end`).toContain(at);
      const last = cutsReady[cutsReady.length - 1];
      if (last !== undefined) {
        let liveAfter = 0;
        for (let i = last; i < given; i++) liveAfter += rows.live[i];
        if (liveAfter < 8) small++;
      }
    }
    expect(small).toBeGreaterThan(50);
  });

  it('holds a cut once the rows are the row limit and one (1,000 seeds)', () => {
    expect(readyCutRows(4096)).toBe(5121);
    expect(readyCutRows(16)).toBe(21);
    expect(readyCutRows(10)).toBe(13);
    // Rows of no candidate: the row limit cuts them after 12 rows, before the row after them
    expect(ready(rowsOf(readyCutRows(ROWS)))).toEqual([12]);
    expect(ready(rowsOf(readyCutRows(ROWS) - 1))).toEqual([]);
    for (let seed = 1; seed <= 1000; seed++) {
      const random = seeded(seed);
      const rows = randomRows(random, readyCutRows(16), 0);
      expect(readyCuts(rows, 16, 160).length, `seed ${seed}`).toBeGreaterThan(0);
    }
  });
});

describe('cutsAfterHead', () => {
  it('cuts the rows as the head and the rows together, the cuts within the head left out (200 seeds)', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const random = seeded(seed);
      const head = randomRows(random, random(60), 0);
      const rows = randomRows(random, 1 + random(200), random(2) === 0 ? 0.2 : 0);
      for (const end of ['tableEnd', 'unknown'] as const) {
        const cut = (all: PageCutRows): Int32Array => pageCuts(all, 16, 160, end);
        const after = [...cutsAfterHead(rows, head, cut)];
        const together = [...pageCuts(joined(head, rows), 16, 160, end)]
          .map((at) => at - head.length)
          .filter((at) => at > 0);
        expect(after, `seed ${seed} ${end}`).toEqual(together);
      }
    }
    // No head: the rows alone
    const rows = rowsOf(14, { hashes: { 5: YES } });
    expect([
      ...cutsAfterHead(rows, null, (all) => pageCuts(all, ROWS, VERTICES, 'tableEnd')),
    ]).toEqual([6, 14]);
    // A head of 3 rows: the candidate at 5 is the 9th row, and the cut after it is at 6
    const head = { vertices: [1, 1, 1], hashes: [NO, NO, NO] };
    expect([
      ...cutsAfterHead(rows, head, (all) => pageCuts(all, ROWS, VERTICES, 'tableEnd')),
    ]).toEqual([6, 14]);
    // A head of 6 rows with a candidate at its end: that cut is left out
    const cutHead = { vertices: [1, 1, 1, 1, 1, 1], hashes: [NO, NO, NO, NO, NO, YES] };
    expect([
      ...cutsAfterHead(rowsOf(8), cutHead, (all) => pageCuts(all, ROWS, VERTICES, 'tableEnd')),
    ]).toEqual([8]);
  });
});

describe('pageCuts with the values of a rule given', () => {
  /** No candidate at any rate */
  const NONE: PageCutRule = {
    rateBefore: 0,
    rateAfter: 0,
    switchShare: 1,
    mix: true,
  };

  function ruleCuts(rows: PageCutRows, end: PageCutEnd, rule: PageCutRule): number[] {
    return [...pageCuts(rows, ROWS, VERTICES, end, rule)];
  }

  it('cuts as the tables do when given the rule of the tables, and as the tables again after a rule', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const random = seeded(seed);
      const rows = randomRows(random, 50 + random(400), 0.2);
      for (const end of ['tableEnd', 'unknown'] as const) {
        const tables = [...pageCuts(rows, 16, 160, end)];
        expect([...pageCuts(rows, 16, 160, end, PAGE_CUT_RULE)], `seed ${seed}`).toEqual(tables);
        pageCuts(rows, 16, 160, end, { ...NONE, rateBefore: 2, rateAfter: 4, mix: false });
        expect([...pageCuts(rows, 16, 160, end)], `seed ${seed}`).toEqual(tables);
      }
    }
  });

  it('makes a row a candidate at the rate before the switch, and at the rate after it once the page with the row is that share', () => {
    // Rows of 1 coordinate weigh 0.1: a hash at 0.1 is below 0.1 times 2, not below 0.1 times 0.5
    const rule: PageCutRule = { ...NONE, rateBefore: 0.5, rateAfter: 2, switchShare: 0.8 };
    const at = hashAt(0.1);
    // 6 rows are below 8 (0.8 of 10), 8 rows are 0.8
    expect(ruleCuts(rowsOf(12, { hashes: { 5: at } }), 'tableEnd', rule)).toEqual([12]);
    expect(ruleCuts(rowsOf(12, { hashes: { 6: at } }), 'tableEnd', rule)).toEqual([12]);
    expect(ruleCuts(rowsOf(12, { hashes: { 7: at } }), 'tableEnd', rule)).toEqual([8, 12]);
    // By the coordinates: a row of 80 coordinates (0.8 of 100) switches at its own row
    const heavy = rowsOf(12, { hashes: { 1: hashAt(0.9) }, vertices: { 1: 79 } });
    expect(ruleCuts(heavy, 'tableEnd', rule)).toEqual([2, 12]);
    const below = rowsOf(12, { hashes: { 1: hashAt(0.9) }, vertices: { 1: 78 } });
    expect(ruleCuts(below, 'tableEnd', rule)).toEqual([12]);
  });

  it('compares the hashes mixed or as they are', () => {
    // A hash high as it is and low mixed, and one low as it is and high mixed
    const share = (x: number) => Math.floor(x * 2 ** 32);
    const low = firstHash((h) => h >= share(0.95) && mixHash(h) < share(0.01));
    const high = firstHash((h) => h < share(0.01) && mixHash(h) > share(0.95));
    const rule: PageCutRule = { ...NONE, rateBefore: 0.5, rateAfter: 0.5, mix: false };
    const mixed = { ...rule, mix: true };
    expect(ruleCuts(rowsOf(10, { hashes: { 5: low } }), 'tableEnd', rule)).toEqual([10]);
    expect(ruleCuts(rowsOf(10, { hashes: { 5: low } }), 'tableEnd', mixed)).toEqual([6, 10]);
    expect(ruleCuts(rowsOf(10, { hashes: { 5: high } }), 'tableEnd', rule)).toEqual([6, 10]);
    expect(ruleCuts(rowsOf(10, { hashes: { 5: high } }), 'tableEnd', mixed)).toEqual([10]);
  });
});

describe('mixHash', () => {
  it('is the finalizer of MurmurHash3', () => {
    // MurmurHash3 x86 32 of no bytes is the finalizer of its seed: 0x514e28b7 for the seed 1 and
    // 0x81f16f39 for 0xffffffff, as its reference gives
    expect(mixHash(0)).toBe(0);
    expect(mixHash(1)).toBe(0x514e_28b7);
    expect(mixHash(0xffff_ffff)).toBe(0x81f1_6f39);
  });

  it('leaves the candidates of ids numbered one after another as scattered as those of random ids', () => {
    // The hashes of the ids f0 to f99999 and of 100,000 random ids of 16 characters, as the pages
    // hold them; a row a candidate in 200 on the average
    const encoder = new TextEncoder();
    const hashOf = (id: string) => {
      const bytes = encoder.encode(id);
      return hashByteRun(bytes, 0, bytes.length);
    };
    const numbered = Uint32Array.from({ length: 100_000 }, (_, i) => hashOf(`f${i}`));
    const random = seeded(11);
    const letters = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const randomIds = Uint32Array.from({ length: 100_000 }, () =>
      hashOf(Array.from({ length: 16 }, () => letters[random(letters.length)]).join('')),
    );
    const mixedShare = clusteredShare(numbered, mixHash);
    const randomShare = clusteredShare(randomIds, mixHash);
    expect(mixedShare).toBeLessThan(0.4);
    expect(mixedShare).toBeLessThanOrEqual(randomShare * 1.2);
    // As they are, the candidates of the numbered ids come in clusters
    expect(clusteredShare(numbered, (h) => h)).toBeGreaterThan(0.5);
  });
});

describe('the rates of the candidates', () => {
  // Of 100,000 rows, the cuts after a candidate per weight of the rows that could be one, past
  // 0.85 of a target over below it: the rates are 6 and 0.75, 8 times
  const rowsBound = (random: (below: number) => number) => ({
    vertices: Int32Array.from({ length: 100_000 }, () => 1),
    hashes: Uint32Array.from({ length: 100_000 }, () => random(2 ** 32)),
  });
  const vertexBound = (random: (below: number) => number) => ({
    vertices: Int32Array.from({ length: 100_000 }, () => 15 + random(11)),
    hashes: Uint32Array.from({ length: 100_000 }, () => random(2 ** 32)),
  });

  it('are 8 times higher past 0.85 of a target, of rows cut by their rows', () => {
    const rows = rowsBound(seeded(21));
    const ratio = rateRatio({ length: 100_000, ...rows, live: null }, 256, 1_000_000);
    expect(ratio).toBeGreaterThanOrEqual(6);
    expect(ratio).toBeLessThanOrEqual(10);
  });

  it('are 8 times higher past 0.85 of a target, of rows cut by their coordinates', () => {
    const rows = vertexBound(seeded(22));
    const ratio = rateRatio({ length: 100_000, ...rows, live: null }, 1_000_000, 5_120);
    expect(ratio).toBeGreaterThanOrEqual(6);
    expect(ratio).toBeLessThanOrEqual(10);
  });

  it('are as many times higher with smaller targets, as they are shares of the targets', () => {
    const byRows = { length: 100_000, ...rowsBound(seeded(23)), live: null };
    const byVertices = { length: 100_000, ...vertexBound(seeded(24)), live: null };
    for (const ratio of [
      rateRatio(byRows, 64, 1_000_000),
      rateRatio(byVertices, 1_000_000, 1_280),
    ]) {
      expect(ratio).toBeGreaterThanOrEqual(6);
      expect(ratio).toBeLessThanOrEqual(10);
    }
  });
});

describe('vertexCountOf', () => {
  it('counts a row of a page as the coordinates of its shape, as the builder counted it', () => {
    const columns: TableColumns = { geometry: 'shape', type: 'value' };
    const builder = createPageDataBuilder({
      columns,
      targetRows: Number.MAX_SAFE_INTEGER,
      targetVertices: Number.MAX_SAFE_INTEGER,
    });
    const expected = new Map<string, number>();
    for (let i = 0; i < 40; i++) {
      const input = shapedRow(i);
      builder.addRow(input);
      expected.set(input.id, coordinatesOf(input));
    }
    const [page] = builder.finish();
    let sum = 0;
    for (let r = 0; r < page.length; r++) {
      const id = new TextDecoder().decode(
        page.ids.bytes.subarray(page.ids.offsets[r], page.ids.offsets[r + 1]),
      );
      const count = vertexCountOf(page, r);
      expect(count, id).toBe(expected.get(id));
      sum += count;
    }
    expect(page.vertexCount).toBe(sum);
    // A row without a shape, a point, and more
    expect([...expected.values()]).toEqual(expect.arrayContaining([0, 1, 4]));
  });
});

/**
 * Checks each page past a limit of rows (all live) cut at the end of a table: it is a page below
 * half of a target that took a row past half of the target coordinates, the last page of the table
 * as any other. Returns how many there are (`took`), and how many of them are the last (`last`)
 */
function pastPages(
  vertices: Int32Array,
  ends: readonly number[],
  targetRows: number,
  targetVertices: number,
  name: string,
): { took: number; last: number } {
  const seen = { took: 0, last: 0 };
  const small = (r: number, v: number) => r < targetRows / 2 && v < targetVertices / 2;
  const within = (r: number, v: number) => r <= targetRows * 1.25 && v <= targetVertices;
  const sum = (from: number, to: number) => {
    let total = 0;
    for (let i = from; i < to; i++) total += vertices[i];
    return total;
  };
  for (let p = 0; p < ends.length; p++) {
    const start = p === 0 ? 0 : ends[p - 1];
    const end = ends[p];
    const rows = end - start;
    if (within(rows, sum(start, end))) continue;
    expect(small(rows - 1, sum(start, end - 1)), `${name}: the page ${p} before its last row`).toBe(
      true,
    );
    expect(vertices[end - 1], `${name}: the last row of the page ${p}`).toBeGreaterThan(
      targetVertices / 2,
    );
    seen.took++;
    if (p === ends.length - 1) seen.last++;
  }
  return seen;
}

/**
 * The share of the candidates (a mixed hash below 2^32 / 200) that have another candidate within
 * the 50 rows after them
 */
function clusteredShare(hashes: Uint32Array, mix: (hash: number) => number): number {
  const candidates: number[] = [];
  for (let i = 0; i < hashes.length; i++) if (mix(hashes[i]) < 2 ** 32 / 200) candidates.push(i);
  let near = 0;
  for (let k = 0; k + 1 < candidates.length; k++)
    if (candidates[k + 1] - candidates[k] <= 50) near++;
  return near / candidates.length;
}

/**
 * Of the rows of the pages of rows cut at the end of a table (the last two pages left out), the
 * cuts after a candidate per weight of the rows that could be one (a page half of a target with
 * them), past 0.85 of a target over below it. The last row of a page cut by a limit is left out:
 * whether it was a candidate is not seen
 */
function rateRatio(rows: PageCutRows, targetRows: number, targetVertices: number): number {
  const ends = pageCuts(rows, targetRows, targetVertices, 'tableEnd');
  const weights = [0, 0];
  const made = [0, 0];
  let start = 0;
  for (let p = 0; p < ends.length - 2; p++) {
    const end = ends[p];
    let r = 0;
    let v = 0;
    for (let i = start; i < end; i++) {
      r++;
      v += rows.vertices[i];
      if (r < targetRows / 2 && v < targetVertices / 2) continue;
      const last = i === end - 1;
      if (last && (r + 1 > targetRows * 1.25 || v + rows.vertices[end] > targetVertices)) continue;
      const past = r >= targetRows * 0.85 || v >= targetVertices * 0.85 ? 1 : 0;
      weights[past] += Math.max(1 / targetRows, rows.vertices[i] / targetVertices);
      if (last) made[past]++;
    }
    start = end;
  }
  return made[1] / weights[1] / (made[0] / weights[0]);
}

/** Rows of random hashes and coordinates, some heavy, a share of them not live */
function randomRows(random: (below: number) => number, length: number, dead: number) {
  const vertices = new Int32Array(length);
  const hashes = new Uint32Array(length);
  const live = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    const kind = random(100);
    // Most rows light, some heavy, a few past half of the target coordinates
    vertices[i] = kind < 85 ? 1 + random(20) : kind < 97 ? 20 + random(120) : 60 + random(200);
    hashes[i] = random(2 ** 32);
    live[i] = random(1000) < dead * 1000 ? 0 : 1;
  }
  return { length, vertices, hashes, live };
}

/** The live rows of rows alone, and the live rows before each row (by its place) */
function liveRowsOf(rows: ReturnType<typeof randomRows>) {
  const keep: number[] = [];
  const liveBefore = new Int32Array(rows.length + 1);
  for (let i = 0; i < rows.length; i++) {
    liveBefore[i] = keep.length;
    if (rows.live[i]) keep.push(i);
  }
  liveBefore[rows.length] = keep.length;
  return {
    rows: {
      length: keep.length,
      vertices: Int32Array.from(keep, (i) => rows.vertices[i]),
      hashes: Uint32Array.from(keep, (i) => rows.hashes[i]),
      live: null,
    },
    liveBefore,
  };
}

/** The rows `[from, to)` of rows */
function sliced(rows: ReturnType<typeof randomRows>, from: number, to: number) {
  return {
    length: to - from,
    vertices: rows.vertices.subarray(from, to),
    hashes: rows.hashes.subarray(from, to),
    live: rows.live.subarray(from, to),
  };
}

/** Rows put before rows */
function joined(head: ReturnType<typeof randomRows>, rows: ReturnType<typeof randomRows>) {
  const concat = <T extends Int32Array | Uint32Array | Uint8Array>(a: T, b: T): T => {
    const out = new (a.constructor as new (n: number) => T)(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };
  return {
    length: head.length + rows.length,
    vertices: concat(head.vertices, rows.vertices),
    hashes: concat(head.hashes, rows.hashes),
    live: concat(head.live, rows.live),
  };
}

/** A row of a shape of one of the depths, or of none */
function shapedRow(i: number): RowInput {
  const type = i % 3 === 0 ? 'pin' : 'dot';
  const at = i * 10;
  switch (i % 5) {
    case 0:
    case 1:
      return { id: `r${i}`, key: `K${i}`, values: { type, geometry: point(at) } };
    case 2:
      return {
        id: `r${i}`,
        key: `K${i}`,
        values: {
          type,
          geometry: {
            name: 'LineString',
            depth: 1,
            points: Array.from({ length: 2 + (i % 7) }, (_, k) => [at + k, k]),
          },
        },
      };
    case 3:
      return {
        id: `r${i}`,
        key: `K${i}`,
        values: {
          type,
          geometry: {
            name: 'Polygon',
            depth: 2,
            points: [
              [
                [at, 0],
                [at + 4, 0],
                [at + 4, 4],
                [at, 0],
              ],
            ],
          },
        },
      };
    default:
      return { id: `r${i}`, key: `K${i}`, values: { type } };
  }
}

function point(x: number) {
  return { name: 'Point', depth: 0, points: [x, 0] };
}

/** The coordinates of the shape of a row made by `shapedRow` */
function coordinatesOf(row: RowInput): number {
  const shape = row.values.geometry as { depth: number; points: unknown } | undefined;
  if (!shape) return 0;
  const flat = (points: unknown): number =>
    Array.isArray(points) && typeof points[0] === 'number'
      ? 1
      : (points as unknown[]).reduce<number>((n, p) => n + flat(p), 0);
  return flat(shape.points);
}
