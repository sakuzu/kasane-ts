// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Where the rows of a table are cut into pages (`pageCuts`)
 *
 * The cuts are made of the live rows of the table alone: their order, the hash of each id and the
 * coordinates of each row. The rows are cut from the head of the table, in its order. A row is a
 * candidate for a cut when the hash of its id, mixed (`mixHash`) and read as a share of 2^32, is
 * below its weight times the rate of the cuts, the weight of a row being the larger of 1 / the
 * target rows and its coordinates / the target coordinates. The rate is `PAGE_CUT_RATE_BEFORE`
 * while the page with the row holds less than `PAGE_CUT_SWITCH` of the target rows and of the
 * target coordinates, and `PAGE_CUT_RATE_AFTER` once it holds that share of either: a target's
 * worth of weight holds that many candidates on the average. Few candidates before a page is near
 * its target and many after it leave few pages without a candidate between half of a target and a
 * limit, so few cuts are made by a limit (the normalized chunking of FastCDC is the same idea): a
 * cut by a limit falls where the cut before it falls, and moves with it when a row is put in or
 * taken out before it. A page is cut after a candidate once it is at least `PAGE_MIN_SHARE` of the targets,
 * and before a row that would take it past a limit (`PAGE_MAX_ROW_SHARE` of the target rows,
 * `PAGE_MAX_VERTEX_SHARE` of the target coordinates) once it is that large; a page smaller than
 * that takes the next row even past a limit. At the end of the table, the rows after the last cut
 * are the last page, whatever their size: it joins no page before it, and is not cut again. So a
 * page past a limit is a page below `PAGE_MIN_SHARE` of the targets that took a row past it, which
 * happens only with a row of more than half of the target coordinates; and the last page of a
 * table may be below `PAGE_MIN_SHARE` of the targets, the only page that may be.
 *
 * So every cut follows from the rows before it, back to the cut before it, and a cut by a limit
 * from the row after it as well: rows added after them, or the table ending there, move none. A
 * row put in or taken out changes the pages near it only: once a cut after a candidate falls where
 * it fell before, every cut after it is where it was. The size of a page is the larger of its rows over the target rows and its coordinates over
 * the target coordinates; the weights only choose the candidates.
 *
 * The hashes are those of the ids as the pages hold them (`Page.idHashes`, FNV-1a), mixed here
 * alone: ids that differ in their last character only, as ids numbered one after another do, have
 * hashes that differ in their top bits by a little, so compared as they are, neighbouring rows are
 * candidates together or not together, and the candidates come in clusters.
 *
 * A row that is not live (deleted, or the copy of a row moved elsewhere) weighs nothing, is no
 * candidate, and is in the page of the live row before it (the first page when it is at the
 * head): seen by their live rows alone, the pages are those of the live rows cut alone. Rows none
 * of which is live are one page.
 *
 * A pure module: it runs in a Worker as well. It holds no value a test or a host sets: the
 * targets are given, and a test or a measurement that compares other values of the rule gives
 * them with the rows (`PageCutRule`).
 */

/** The share of the targets a page is at least, but for the last page of a table */
export const PAGE_MIN_SHARE = 0.5;

/**
 * The share of the target rows a page holds at most (but for a page that holds a row of more than
 * half of the target coordinates: see `pageCuts`)
 */
export const PAGE_MAX_ROW_SHARE = 1.25;

/**
 * The share of the target coordinates a page holds at most (but for a page that holds a row of
 * more than half of the target coordinates: see `pageCuts`). The target coordinates are those a
 * user draws at once, so a page is not more than that
 */
export const PAGE_MAX_VERTEX_SHARE = 1;

/**
 * The candidates for a cut in a target's worth of weight, on the average, while the page with the
 * row is below `PAGE_CUT_SWITCH`
 */
export const PAGE_CUT_RATE_BEFORE = 0.75;

/**
 * The share of the target rows or of the target coordinates past which the rate of the candidates
 * is `PAGE_CUT_RATE_AFTER`. Below the target: the coordinates are limited to the target itself
 * (`PAGE_MAX_VERTEX_SHARE`), so a page cut by its coordinates has no room after it
 */
export const PAGE_CUT_SWITCH = 0.85;

/**
 * The candidates for a cut in a target's worth of weight, on the average, once the page with the
 * row is `PAGE_CUT_SWITCH` or past it. Higher, fewer cuts are made by a limit, but rows put in
 * among the rows make more pages again: two runs of cuts whose heads differ are cut at different
 * candidates of this rate and meet again at those of the rate before only
 */
export const PAGE_CUT_RATE_AFTER = 6;

/**
 * The values of the rule the rows are cut by, given in place of those of the tables by the tests
 * and the measurements that compare rules (the tables give none)
 *
 * @internal
 */
export interface PageCutRule {
  /** The candidates in a target's worth of weight while a page is below `switchShare` */
  readonly rateBefore: number;
  /** The candidates in a target's worth of weight once a page is `switchShare` or past it */
  readonly rateAfter: number;
  /**
   * The share of the targets past which a row is a candidate at `rateAfter`: the page with the row
   * holds this share of the target rows, or of the target coordinates
   */
  readonly switchShare: number;
  /** Whether the hashes are mixed (`mixHash`) before they are compared */
  readonly mix: boolean;
}

/**
 * The rule of the tables
 *
 * @internal
 */
export const PAGE_CUT_RULE: PageCutRule = {
  rateBefore: PAGE_CUT_RATE_BEFORE,
  rateAfter: PAGE_CUT_RATE_AFTER,
  switchShare: PAGE_CUT_SWITCH,
  mix: true,
};

/**
 * What follows the last of the rows cut
 *
 * - `'tableEnd'`: the end of the table, or a cut (the head of a page that stays). The rows after
 *   the last cut are the last page, whatever their size
 * - `'unknown'`: rows that are not given. The rows after the last cut the rows given decide are
 *   in no page: the last end returned is that cut
 */
export type PageCutEnd = 'tableEnd' | 'unknown';

/** The rows cut into pages, in the order of the table */
export interface PageCutRows {
  /** The number of rows */
  readonly length: number;
  /** The number of coordinates of each row (0 for a row without a shape) */
  readonly vertices: ArrayLike<number>;
  /** The hash of the id of each row (`Page.idHashes`) */
  readonly hashes: ArrayLike<number>;
  /** Whether each row is live (not 0); null when every row is */
  readonly live: ArrayLike<number> | null;
}

/** 2^32: a hash over it is a share */
const HASH_RANGE = 2 ** 32;

/**
 * Where the rows are cut into pages
 *
 * @param targetRows The target rows of a page (at least 1)
 * @param targetVertices The target coordinates of a page (at least 1)
 * @param rule The values of the rule, for the tests and the measurements alone (`PageCutRule`)
 * @returns The end of each page (the row after its last), increasing; the last is the number of
 *   rows but when `end` is `'unknown'`. None for no row
 */
export function pageCuts(
  rows: PageCutRows,
  targetRows: number,
  targetVertices: number,
  end: PageCutEnd,
  rule: PageCutRule = PAGE_CUT_RULE,
): Int32Array {
  return cutRows(rows, targetRows, targetVertices, end, rule, null);
}

/**
 * The cuts of `pageCuts` with how each was made, and the page that ends at each: what the counts of
 * the pages of the tables keep at the ends of the pages they count, to count from an end and to stop
 * at one. A cut after a candidate follows from the rows before it; a cut by a limit, from them and
 * the row after it; the end of the table moves none
 *
 * @internal
 */
export interface PageCutEnds {
  /** The end of each page, as `pageCuts` returns them */
  readonly ends: Int32Array;
  /**
   * For each end, 1 when the page after it begins at a cut made by a limit; 0 when it begins after
   * a candidate, and for the end of the rows (the last end, but when the rows after it are not
   * known)
   */
  readonly limits: Uint8Array;
  /**
   * For each end, 1 when it follows a candidate: the last live row of the page that ends there is a
   * candidate, and the page is at least `PAGE_MIN_SHARE` of the targets. At the end of the rows
   * too: rows added after them would be cut there
   */
  readonly candidates: Uint8Array;
  /** The live rows of the page that ends at each end */
  readonly rows: Int32Array;
  /** The coordinates of the live rows of the page that ends at each end */
  readonly vertices: Float64Array;
}

/**
 * `pageCuts`, with how each cut was made and the size of each page (`PageCutEnds`)
 *
 * @internal
 */
export function pageCutEnds(
  rows: PageCutRows,
  targetRows: number,
  targetVertices: number,
  end: PageCutEnd,
  rule: PageCutRule = PAGE_CUT_RULE,
): PageCutEnds {
  const kinds: CutKinds = { limits: [], candidates: [], rows: [], vertices: [] };
  const ends = cutRows(rows, targetRows, targetVertices, end, rule, kinds);
  return {
    ends,
    limits: Uint8Array.from(kinds.limits),
    candidates: Uint8Array.from(kinds.candidates),
    rows: Int32Array.from(kinds.rows),
    vertices: Float64Array.from(kinds.vertices),
  };
}

/**
 * Whether a page of the live rows and coordinates given is at least `PAGE_MIN_SHARE` of the
 * targets, as `pageCuts` reads it: a page that may end at a cut by a limit (one smaller does not,
 * whatever row follows it)
 *
 * @internal
 */
export function pageLarge(
  rows: number,
  vertices: number,
  targetRows: number,
  targetVertices: number,
): boolean {
  return rows >= targetRows * PAGE_MIN_SHARE || vertices >= targetVertices * PAGE_MIN_SHARE;
}

/**
 * Whether a page of the live rows and coordinates given, which does not end after a candidate, is
 * cut before a row of the coordinates given, as `pageCuts` cuts it: it is at least
 * `PAGE_MIN_SHARE` of the targets (`pageLarge`), and the row would take it past a limit (a cut by
 * a limit)
 *
 * @param next The number of coordinates of the row
 * @internal
 */
export function cutsBefore(
  rows: number,
  vertices: number,
  next: number,
  targetRows: number,
  targetVertices: number,
): boolean {
  const past =
    rows + 1 > targetRows * PAGE_MAX_ROW_SHARE ||
    vertices + next > targetVertices * PAGE_MAX_VERTEX_SHARE;
  return pageLarge(rows, vertices, targetRows, targetVertices) && past;
}

/** How the cuts were made and the pages that end at them, as `cutRows` finds them (`PageCutEnds`) */
interface CutKinds {
  readonly limits: number[];
  readonly candidates: number[];
  readonly rows: number[];
  readonly vertices: number[];
}

/** `pageCuts`, with how each cut was made when `kinds` is given */
function cutRows(
  rows: PageCutRows,
  targetRows: number,
  targetVertices: number,
  end: PageCutEnd,
  rule: PageCutRule,
  kinds: CutKinds | null,
): Int32Array {
  const n = rows.length;
  const { vertices, hashes, live } = rows;
  const minRows = targetRows * PAGE_MIN_SHARE;
  const minVertices = targetVertices * PAGE_MIN_SHARE;
  const maxRows = targetRows * PAGE_MAX_ROW_SHARE;
  const maxVertices = targetVertices * PAGE_MAX_VERTEX_SHARE;
  const switchRows = targetRows * rule.switchShare;
  const switchVertices = targetVertices * rule.switchShare;
  // The weight of a row of 1 coordinate, and of a coordinate, as a share of 2^32
  const rowWeight = HASH_RANGE / targetRows;
  const vertexWeight = HASH_RANGE / targetVertices;
  const { rateBefore, rateAfter, mix } = rule;

  const ends: number[] = [];
  // The live rows and their coordinates of the page being filled
  let pageRows = 0;
  let pageVertices = 0;
  // The page ends before the next live row: its last live row is a candidate
  let cutAfter = false;
  let anyLive = false;
  for (let i = 0; i < n; i++) {
    if (live !== null && !live[i]) continue;
    anyLive = true;
    const count = vertices[i];
    if (pageRows > 0) {
      const large = pageRows >= minRows || pageVertices >= minVertices;
      const past = pageRows + 1 > maxRows || pageVertices + count > maxVertices;
      if (cutAfter || (large && past)) {
        ends.push(i);
        if (kinds) keepEnd(kinds, cutAfter ? 0 : 1, cutAfter, pageRows, pageVertices);
        pageRows = 0;
        pageVertices = 0;
      }
    }
    pageRows++;
    pageVertices += count;
    const hash = mix ? mixHash(hashes[i]) : hashes[i];
    const weight = Math.max(rowWeight, count * vertexWeight);
    const rate = pageRows >= switchRows || pageVertices >= switchVertices ? rateAfter : rateBefore;
    const large = pageRows >= minRows || pageVertices >= minVertices;
    cutAfter = large && hash < weight * rate;
  }
  if (n === 0) return new Int32Array(0);
  // Rows none of which is live are one page
  if (!anyLive) {
    if (kinds) keepEnd(kinds, 0, false, 0, 0);
    return Int32Array.of(n);
  }
  // Before rows not given, the rows after the last cut are in no page but when their last row
  // cuts them (a candidate); at the end of the table, they are the last page, whatever their size
  if (cutAfter || end === 'tableEnd') {
    ends.push(n);
    if (kinds) keepEnd(kinds, 0, cutAfter, pageRows, pageVertices);
  }
  return Int32Array.from(ends);
}

/** Keeps how an end was made and the page that ends there (`CutKinds`) */
function keepEnd(
  kinds: CutKinds,
  limit: number,
  candidate: boolean,
  rows: number,
  vertices: number,
): void {
  kinds.limits.push(limit);
  kinds.candidates.push(candidate ? 1 : 0);
  kinds.rows.push(rows);
  kinds.vertices.push(vertices);
}

/**
 * Where the rows are cut that stay where they are when more rows are added after them, the rows
 * after the last of them not known (the ready cuts): the cuts `pageCuts` makes with the end
 * `'unknown'`, less the one at the end of the rows given (their last row a candidate). Each cut
 * follows from the rows before it and the row after it, and the end of the table moves none. So as
 * long as the rows added all come after the rows given in the order of the table, every ready cut
 * stays where it is, whether the table ends after them or more come. The cut at the end of the
 * rows stays as well, but is left out so that rows are left after the last ready cut: the rows
 * gathered after it begin at their first row
 *
 * @param targetRows The target rows of a page (at least 1)
 * @param targetVertices The target coordinates of a page (at least 1)
 * @returns The ready cuts (the end of each page decided), increasing, each less than the number of
 *   rows
 * @internal
 */
export function readyCuts(
  rows: PageCutRows,
  targetRows: number,
  targetVertices: number,
): Int32Array {
  const ends = pageCuts(rows, targetRows, targetVertices, 'unknown');
  const last = ends.length - 1;
  return last >= 0 && ends[last] >= rows.length ? ends.subarray(0, last) : ends;
}

/**
 * The live rows from a cut that hold a ready cut (`readyCuts`): the row limit of a page and one.
 * A page of the row limit is cut before the row after it, which follows that cut. New rows
 * gathered hold this many rows at most, and the pages cut again at once (`RECUT_RUN_ROWS`) are at
 * least this many
 *
 * @param targetRows The target rows of a page
 * @internal
 */
export function readyCutRows(targetRows: number): number {
  return Math.floor(targetRows * PAGE_MAX_ROW_SHARE) + 1;
}

/**
 * Live rows before the rows cut, the head of the run of rows that holds them (rows of the table
 * that are not cut with them): they are cut with them, so that the rows given are cut as they are
 * from the head of the run, and are not in a page returned
 *
 * @internal
 */
export interface PageCutHead {
  /** The number of coordinates of each row of the head, in the order of the table */
  readonly vertices: ArrayLike<number>;
  /** The hash of the id of each row of the head (`Page.idHashes`) */
  readonly hashes: ArrayLike<number>;
}

/**
 * The cuts of rows made after a head of live rows (`PageCutHead`): the rows are cut with the head
 * before them, and the cuts are given as places of the rows, the ones within the head or at its
 * end left out
 *
 * @param cut The cuts of the rows with the head before them
 * @internal
 */
export function cutsAfterHead(
  rows: PageCutRows,
  head: PageCutHead | null,
  cut: (rows: PageCutRows) => Int32Array,
): Int32Array {
  const h = head?.vertices.length ?? 0;
  if (!head || h === 0) return cut(rows);
  const n = rows.length;
  const vertices = new Int32Array(h + n);
  const hashes = new Uint32Array(h + n);
  const live = new Uint8Array(h + n);
  for (let i = 0; i < h; i++) {
    vertices[i] = head.vertices[i];
    hashes[i] = head.hashes[i];
    live[i] = 1;
  }
  for (let i = 0; i < n; i++) {
    vertices[h + i] = rows.vertices[i];
    hashes[h + i] = rows.hashes[i];
    live[h + i] = rows.live === null || rows.live[i] ? 1 : 0;
  }
  const ends = cut({ length: h + n, vertices, hashes, live });
  let first = 0;
  while (first < ends.length && ends[first] <= h) first++;
  const out = new Int32Array(ends.length - first);
  for (let k = first; k < ends.length; k++) out[k - first] = ends[k] - h;
  return out;
}

/**
 * The hash of an id mixed (the finalizer of MurmurHash3, fmix32): hashes that differ in a few
 * bits differ in about half of their bits once mixed
 *
 * @internal
 */
export function mixHash(hash: number): number {
  let h = hash >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85eb_ca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2_ae35);
  h ^= h >>> 16;
  return h >>> 0;
}
