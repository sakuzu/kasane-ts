// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Where the count of the live rows of a table that changed begins and where it may stop
 * (`PageFills`): the groups changed since the table was last counted (`TableChanges`), the marks of
 * the bounds of the row groups a count leaves (`PageBounds`), and the rules that read them
 * (`startOf`, `mayStopAt`)
 *
 * A count reads the rows around the groups changed alone, and marks the groups as a count of every
 * row of the table would. Two things of the cuts (`pageCuts`) allow it. A cut after a candidate
 * follows from the rows before it, back to the cut before it; a cut by a limit, from them and the
 * row after it. And the end of the table moves no cut. So a count may begin at the end of a group
 * when no row before it changed since it was counted, and that end was a cut after a candidate, or
 * the page that ended there is at least half of a target and the live row after it now takes it
 * past a limit: it is a cut, and the cuts before it are the same. And a count that passed every
 * group changed may stop at the head of a group that was a cut, when that group did not change and
 * is one page, and the rows counted, with the first live row of that group, cut there still: the
 * cuts after it are the same, the end of the table too.
 *
 * The places changed far apart in a table are counted each in its turn, as one count of runs of
 * groups: a count stops once it passed the places changed it came to, and when a place changed is
 * left after it, it begins again at the end of a group before that place, found as at the head of
 * the count, not before the group it stopped at. The groups between are not read, and their bounds
 * stay: their rows did not change, and the head the count stopped at is a cut in both counts. When
 * no group from there ends at such a cut, the count does not stop: that place is counted with the
 * ones before it.
 *
 * Each count keeps, for each group it counted, the bounds of the group (`PageBounds`): whether its
 * head is a cut, and whether its end is a cut after a candidate or else the page that ends there.
 * The head of the first group of a count from the head of the table is kept as the head of the
 * table; the head of the first group of a count that read no live row up to the end of the table
 * as no cut (it is the end of the live rows of the table then). A group counted whose head is at
 * the head of the group the count stops at (it holds no live row) is kept with that head, a cut. A
 * group no count read holds no bounds: one whose record was not told to the counts is counted as a
 * group changed (a guard: a count goes on in an operation of its own, once the record of every
 * operation before it is told, `TablesStore.rebuild`)
 */

import { cutsBefore, type PageCutEnds, pageLarge } from '../row-blocks/page-cuts.js';
import type { RowGroup } from './row-group.js';
import type { RowTable } from './row-table.js';

/**
 * The head of a group, as a count saw it: the head of the table (the first group of a count from
 * it), a cut of the rows of its table, or no cut
 */
export type PageHead = 'table' | 'cut' | 'none';

/**
 * The bounds of a group, as the last count that read it left them (`PageFills`): its head, and its
 * end. The end is a cut after a candidate (`candidate`), or else the page that ends there: the live
 * rows and their coordinates from the cut before it (a cut by a limit, the end of the table, or no
 * cut)
 */
export interface PageBounds {
  readonly head: PageHead;
  readonly candidate: boolean;
  /** The live rows of the page that ends at the end of the group (0 when `candidate`) */
  readonly rows: number;
  /** Their coordinates (0 when `candidate`) */
  readonly vertices: number;
}

/** The bounds at the head of the table: no live row before it */
export const TABLE_HEAD: PageBounds = { head: 'table', candidate: false, rows: 0, vertices: 0 };

/** Whether bounds held are those given */
export function sameBounds(held: PageBounds | undefined, want: PageBounds): boolean {
  return (
    held !== undefined &&
    held.head === want.head &&
    held.candidate === want.candidate &&
    held.rows === want.rows &&
    held.vertices === want.vertices
  );
}

/**
 * The bounds a count leaves to the first `count` pages it counted (`PageBounds`), by the places of
 * their heads and ends among the rows counted. A head at a cut is a cut, at the end of the rows
 * only when `endCut` (the head of the page a count stopped at); a head anywhere else no cut. An end
 * at a cut after a candidate is one (at the end of the rows too, its last row a candidate); any
 * other end holds the page that ends there, from the cut before it. A head and an end at the head
 * of the rows are those of `first`
 *
 * @param groupEnds The live rows counted at the end of each page
 * @param cuts The cuts of the rows counted, the end of the rows an end (`'tableEnd'`)
 * @param vertices The coordinates of each live row counted
 * @param first The bounds at the head of the rows: the head of the first page, and the end of the
 *   page before it
 * @param endCut Whether the end of the rows is a cut (the head of a page a count stopped at)
 */
export function boundsOf(
  groupEnds: readonly number[],
  count: number,
  cuts: PageCutEnds,
  vertices: readonly number[],
  first: PageBounds,
  endCut: boolean,
): PageBounds[] {
  const { ends } = cuts;
  const index = new Map<number, number>();
  for (let k = 0; k < ends.length; k++) index.set(ends[k], k);
  const last = ends.length - 1;
  const headAt = (at: number): PageBounds['head'] => {
    if (at === 0) return first.head;
    const k = index.get(at);
    return k !== undefined && (k < last || endCut) ? 'cut' : 'none';
  };
  // The coordinates from the cut before a place to it, summed as the places go on
  let next = 0;
  let from = 0;
  let to = 0;
  let sum = 0;
  const out: PageBounds[] = [];
  for (let g = 0; g < count; g++) {
    const head = headAt(g === 0 ? 0 : groupEnds[g - 1]);
    const end = groupEnds[g];
    const k = index.get(end);
    if (end === 0) {
      out.push({ ...first, head });
    } else if (k !== undefined) {
      out.push(
        cuts.candidates[k] === 1
          ? { head, candidate: true, rows: 0, vertices: 0 }
          : { head, candidate: false, rows: cuts.rows[k], vertices: cuts.vertices[k] },
      );
    } else {
      while (next < ends.length && ends[next] < end) next++;
      const cut = next > 0 ? ends[next - 1] : 0;
      if (cut !== from) {
        from = cut;
        to = cut;
        sum = 0;
      }
      for (; to < end; to++) sum += vertices[to];
      out.push({ head, candidate: false, rows: end - from, vertices: sum });
    }
  }
  return out;
}

/**
 * Why every row of a table is counted: groups replaced by none (`replacedNone`), every row taken
 * out (`cleared`), the groups counted moved while they were counted (`movedDuringCount`)
 *
 * @internal
 */
export type WholeReason = 'replacedNone' | 'cleared' | 'movedDuringCount';

/** Every reason a table is counted whole, in the order of the stats */
export const WHOLE_REASONS: readonly WholeReason[] = [
  'replacedNone',
  'cleared',
  'movedDuringCount',
];

/** What changed of a table since it was last counted */
export interface TableChanges {
  /**
   * The groups changed (taken in, made or replaced by a version, rows in or out of them, a row of
   * them deleted or counted as other coordinates), each with the group before it in the table when
   * it changed (null: it was the first); a group a version replaced, with the group before its run
   * of groups replaced. A group gone from the table before it is counted is read where the group
   * before it is
   */
  readonly groups: Map<RowGroup, RowGroup | null>;
  /** Why every row of the table is counted (null: around the groups changed) */
  whole: WholeReason | null;
}

/**
 * A place changed of a table: a group changed in it (`first` and `last` its place), or the rows of
 * a group gone, after the end of a group (`first` the place after that group, `last` its place)
 */
export interface ChangedPlace {
  /** The place before which a count of it may begin (0: the head of the table) */
  readonly first: number;
  /** The place after which a count of it may stop (-1: before the first group of the table) */
  readonly last: number;
}

/** The groups changed of a table, at their places now */
export interface ChangedPlaces {
  /** The groups changed in the table, the groups without bounds with them */
  readonly changed: ReadonlySet<RowGroup>;
  /**
   * The places changed, in the order of the table (of `first`, then of `last`): a count reads
   * those it comes to before it stops, and begins again before the next one (`startOf`)
   */
  readonly order: readonly ChangedPlace[];
}

/**
 * The groups changed of a table at their places now: the groups changed still in the table, the
 * groups no count read (their record not told to the counts), and for a group gone, the end
 * of the group before it when it changed (of the one before that when it is gone too, and
 * changed). That group is not changed: its rows are as they were, and so is the bound of its end,
 * where a count may begin. A group gone whose groups before it lead to no group of the table nor
 * to a group changed (one gone and not told) is read at the head of the table: the count begins
 * there
 *
 * @returns null when no group changed
 */
export function placesOfChanges(
  table: RowTable,
  changes: TableChanges,
  bounds: WeakMap<RowGroup, PageBounds>,
): ChangedPlaces | null {
  const changed = new Set<RowGroup>();
  const order: ChangedPlace[] = [];
  const count = table.groupCount;
  for (let g = 0; g < count; g++) {
    const group = table.groupAt(g);
    if (bounds.has(group) && !changes.groups.has(group)) continue;
    changed.add(group);
    order.push({ first: g, last: g });
  }
  let gone = false;
  for (const [group, before] of changes.groups) {
    if (table.group(group.handle) === group) continue;
    let place: RowGroup | null = before;
    const seen = new Set<RowGroup>();
    while (place && table.group(place.handle) !== place) {
      if (!changes.groups.has(place) || seen.has(place)) {
        place = null;
        break;
      }
      seen.add(place);
      place = changes.groups.get(place) ?? null;
    }
    // The rows of the group gone, after the end of the group at a place (-1: the head of the table)
    const at = place === null ? -1 : table.orderOf(place.handle);
    order.push({ first: at + 1, last: at });
    gone = true;
  }
  if (order.length === 0) return null;
  if (gone) order.sort((a, b) => a.first - b.first || a.last - b.last);
  return { changed, order };
}

/**
 * The place of the group whose head a count begins at: the end of a group before a place changed
 * (`ChangedPlace.first`: a group changed, or the group after the end of the group the rows of a
 * group gone were after, that group looked at too), from the last to the group at `floor`, the
 * first not marked (`RowGroup.unsettled`) whose end was a cut after a candidate, or the page that
 * ended there is at least half of a target and the first live row after it (in the table now, read
 * only for such a page) takes it past a limit. -1 when none is: a count from `floor` 0 begins at
 * the head of the table; a count that stopped at the head of the group at `floor` does not stop
 * there, the next place changed as near as the ones it read
 *
 * @param from The place before which the count may begin (`ChangedPlace.first`)
 * @param floor The place of the first group whose end is looked at (0: of every group before)
 * @param firstLiveAfter The coordinates of the first live row after the group at a place
 *   (-1 when there is none)
 */
export function startOf(
  table: RowTable,
  from: number,
  floor: number,
  bounds: WeakMap<RowGroup, PageBounds>,
  firstLiveAfter: (place: number) => number,
  targetRows: number,
  targetVertices: number,
): number {
  for (let g = Math.min(from, table.groupCount) - 1; g >= floor; g--) {
    const group = table.groupAt(g);
    const held = bounds.get(group);
    if (held === undefined || group.unsettled) continue;
    if (held.candidate) return g + 1;
    // A page under half of a target ends at no cut by a limit: the row after it is not read
    if (!pageLarge(held.rows, held.vertices, targetRows, targetVertices)) continue;
    const next = firstLiveAfter(g);
    if (next >= 0 && cutsBefore(held.rows, held.vertices, next, targetRows, targetVertices)) {
      return g + 1;
    }
  }
  return -1;
}

/**
 * Whether a count that passed the places changed it read may stop at the head of a group, once it
 * is seen that the rows counted, with the first live row of the group, cut there: the group did not
 * change, is one page (not marked), and its head was a cut
 */
export function mayStopAt(
  group: RowGroup,
  bounds: WeakMap<RowGroup, PageBounds>,
  changed: ReadonlySet<RowGroup>,
): boolean {
  if (changed.has(group) || group.unsettled) return false;
  return bounds.get(group)?.head === 'cut';
}
