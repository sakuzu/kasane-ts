// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows of new rows built to be read, taken as their row group
 *
 * - New rows read before their groups are built, one page cut as the builder cuts them, are not
 *   built again: the rows built to be read are their group, the same as the group built of them
 *   (with deleted rows, after the rows of the delta at the
 *   head of the table, and with a Worker of the host, which is then not given them, but is given
 *   the others in the same frame). New rows cut out of the rows gathered are one page each, the
 *   last as it is at the end of the table: each is taken, and nothing is cut again
 * - They are built when a row left them since they were read, when rows came into them (pages cut
 *   out of them then, or none), and when they are cut into more than one page (after the rows of
 *   the delta at the head of the table, or in the order of their keys once the order of the groups
 *   changed, as the builder cuts them). The pages are counted by the builder that builds them, as
 *   it counts the coordinates of each row,
 *   after the head and at the targets of a page of then: they are built when either changed
 * - The numbers of the styles of their rows are counted once while they wait to be taken in (the
 *   rows built to be read dropped meanwhile, or the rows built again as a row of them is forgotten,
 *   or every row taken out of the tables), when they go to the delta, and after a throw while they
 *   are taken in (the rows built to be read count them again, and are still read); once the work is
 *   done they are the rows of the groups and the deltas
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { afterEach, describe, expect, it } from 'vitest';
import { hashUtf8 } from '../hashes.js';
import { cutsAfterHead, mixHash, PAGE_CUT_RATE_AFTER, pageCuts } from '../row-blocks/page-cuts.js';
import type { PageData } from '../row-blocks/row-group-types.js';
import { checkSettled, livePagesOf } from '../test-support/derived-checks.js';
import {
  harnessShapes,
  type NewRow,
  newModel,
  SMALL_PAGES,
  steps,
  type Tested,
  tablesOf,
  withPageWork,
} from '../test-support/pending-versions/harness.js';
import type { Creation, CreationReading } from './creation.js';
import { pageWork } from './page-fills.js';
import type { RowGroup } from './row-group.js';
import type { RowTable } from './row-table.js';
import type { StyleTable } from './style-table.js';
import { numberStyles, type TableDefinition } from './table-definition.js';
import { creationWork } from './work-counts.js';

/** What the tests read of the tables that the tables do not show */
interface Inside {
  definition: TableDefinition;
  styles: StyleTable;
  places: {
    allTables: readonly RowTable[];
    allocate(ids: PageData['ids'], hashes?: Uint32Array): Int32Array;
  };
  newRows: {
    creations: readonly Creation[];
    adoptions: ReadonlyArray<{ data: PageData; creation: Creation; held?: boolean }>;
    buildCreation(creation: Creation): PageData[];
    dropReadings(): void;
  };
}
const insideOf = (tested: Tested): Inside => tested.store as unknown as Inside;

/** Rows of the table `t` of a prefix of keys, of the numbers from a first */
const rowsOf = (prefix: string, count: number, from = 0): NewRow[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${(Math.imul(from + i + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-${prefix}${from + i}`,
    parent: 't',
    key: `${prefix}${String(from + i).padStart(6, '0')}`,
    n: from + i,
  }));

/**
 * Rows of the table `t` none of which is a candidate for a cut at any rate under `SMALL_PAGES` (of
 * 3 coordinates at most): they are cut at the row limit of a page alone
 */
function quietRowsOf(prefix: string, count: number): NewRow[] {
  const out: NewRow[] = [];
  const least = (PAGE_CUT_RATE_AFTER / SMALL_PAGES.targetRows) * 2 ** 32;
  for (let j = 0; out.length < count; j++) {
    const id = `q${j}-${prefix}${out.length}`;
    if (mixHash(hashUtf8(byteColumnFromStrings([id]), 0)) < least) continue;
    const n = out.length;
    out.push({ id, parent: 't', key: `${prefix}${String(n).padStart(6, '0')}`, n });
  }
  return out;
}

/** Reads every row of the table `t`, as a host does once it wrote: the new rows are built to be read */
function readAll(tested: Tested): void {
  const view = tested.tables.get('t');
  view?.listRowRefs(0, view.rowCountWithDeleted);
}

/** Builds the new rows a frame at a time, nothing taken in, until every creation waits to be */
function buildAll(tested: Tested): void {
  const creations = () => insideOf(tested).newRows.creations;
  for (let f = 0; f < 8 && creations().some((c) => c.status !== 'queued'); f++) {
    tested.store.rebuild(steps(64));
  }
  expect(creations().every((c) => c.status === 'queued')).toBe(true);
}

/** Runs frames until no work is left, and checks the table settled */
function settle(tested: Tested): void {
  for (let f = 0; f < 64 && tested.store.hasPendingWork; f++) {
    tested.store.rebuild(steps(64));
    tested.store.swap();
    tested.store.advanceQueuedBlocks(steps(64));
  }
  expect(tested.store.hasPendingWork).toBe(false);
  checkSettled(tested.store);
}

/**
 * The groups a creation is built into on the main thread now, given their handles and the numbers
 * of their styles as a group is when it is taken in
 */
function builtAgain(tested: Tested, creation: Creation): PageData[] {
  const inside = insideOf(tested);
  const built = inside.newRows.buildCreation(creation);
  for (const data of built) {
    numberStyles(inside.definition, inside.styles, data);
    data.rows.set(inside.places.allocate(data.ids, data.idHashes));
  }
  return built;
}

/** Whether the group queued of each creation (by its place among them) is its rows built to be read */
function takenOf(tested: Tested, creations: readonly Creation[]): boolean[] {
  const adoptions = insideOf(tested).newRows.adoptions;
  return creations.map((creation) => {
    const of = adoptions.filter((adoption) => adoption.creation === creation);
    return of.length === 1 && of[0].held === true;
  });
}

/**
 * Throws when the users of a style are not the rows of the row groups and of the parts of the
 * deltas, of the rows of the creations built to be read and not taken as their groups, and of the
 * groups queued taken of them: each counted once
 */
function checkUses(tested: Tested): void {
  const inside = insideOf(tested);
  const uses = new Map<number, number>();
  const count = (data: PageData): void => {
    const kept = inside.definition.keptNumbers(data);
    if (kept) for (const number of kept) uses.set(number, (uses.get(number) ?? 0) + 1);
  };
  for (const table of inside.places.allTables) {
    for (let g = 0; g < table.groupCount; g++) count((table.groupAt(g) as RowGroup).data);
    for (const part of table.delta.parts) count(part.group.data);
  }
  for (const creation of inside.newRows.creations) {
    const reading = creation.reading as CreationReading | null;
    if (reading && !reading.taken) count(reading.group.data);
  }
  for (const adoption of inside.newRows.adoptions) if (adoption.held) count(adoption.data);
  for (let number = 1; number < inside.styles.numberLimit; number++) {
    expect(inside.styles.usesOf(number), `the users of the style ${number}`).toBe(
      uses.get(number) ?? 0,
    );
  }
}

afterEach(() => {
  harnessShapes.counted = false;
});

describe('new rows read before they are built', () => {
  it('are taken as their groups, the same as built again', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      tested.create(rowsOf('a', 200));
      readAll(tested);
      const creations = [...insideOf(tested).newRows.creations];
      expect(creations.length).toBeGreaterThan(4);
      expect(creations.every((c) => c.reading !== null)).toBe(true);
      const again = creations.map((creation) => builtAgain(tested, creation));
      creationWork.readingsTaken = 0;
      buildAll(tested);
      const taken = takenOf(tested, creations);
      // Each one built as one page is taken (the creations cut out are, at their ready cuts)
      expect(taken).toEqual(again.map((built) => built.length === 1));
      expect(taken.filter(Boolean).length).toBeGreaterThan(4);
      expect(creationWork.readingsTaken).toBe(taken.filter(Boolean).length);
      const adoptions = insideOf(tested).newRows.adoptions;
      creations.forEach((creation, i) => {
        if (!taken[i]) return;
        const data = adoptions.find((adoption) => adoption.creation === creation)?.data;
        expect(data).toBe(creation.reading?.group.data);
        expect(data).toEqual(again[i][0]);
      });
      checkUses(tested);
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(200);
    });
  });

  it('are taken as their groups with a Worker of the host, which is not given them', async () => {
    await withPageWork(SMALL_PAGES, async () => {
      const tested = tablesOf(true);
      tested.create(rowsOf('a', 200));
      readAll(tested);
      const creations = insideOf(tested).newRows.creations;
      const cutOut = creations.filter((c) => c.cutOut);
      expect(cutOut.length).toBeGreaterThan(4);
      const again = cutOut.map((creation) => builtAgain(tested, creation));
      expect(again.every((built) => built.length === 1)).toBe(true);
      creationWork.readingsTaken = 0;
      // The creations cut out are built from the next frame: taken, none given to the Worker
      tested.store.rebuild(steps(64));
      expect(cutOut.map((c) => c.status)).toEqual(cutOut.map(() => 'queued'));
      expect(takenOf(tested, cutOut)).toEqual(cutOut.map(() => true));
      expect(creationWork.readingsTaken).toBe(cutOut.length);
      checkUses(tested);
      for (let k = 0; k < 64 && (tested.store.hasPendingWork || tested.queue.length > 0); k++) {
        for (const done of tested.queue.splice(0)) done();
        await new Promise((resolve) => setTimeout(resolve, 0));
        tested.store.rebuild(steps(64));
        tested.store.swap();
        tested.store.advanceQueuedBlocks(steps(64));
      }
      expect(tested.store.hasPendingWork).toBe(false);
      checkSettled(tested.store);
      expect(tested.tables.get('t')?.rowCount).toBe(200);
    });
  });

  it('are taken as their groups with a Worker of the host, the others given to it in the same frame', async () => {
    await withPageWork(SMALL_PAGES, async () => {
      const tested = tablesOf(true);
      tested.create(rowsOf('a', 200));
      readAll(tested);
      // New rows of another table, not read: built in the Worker
      tested.create(rowsOf('b', 200).map((row) => ({ ...row, id: `u${row.id}`, parent: 'u' })));
      const creations = insideOf(tested).newRows.creations;
      const read = creations.filter((c) => c.cutOut && c.table.tableId === 't');
      const other = creations.filter((c) => c.cutOut && c.table.tableId === 'u');
      expect(read.length).toBeGreaterThan(4);
      expect(other.length).toBeGreaterThan(4);
      // No step of the budget left: the rows read are taken and the others given all the same
      tested.store.rebuild(steps(0));
      expect(takenOf(tested, read)).toEqual(read.map(() => true));
      expect(other.map((c) => c.status)).toEqual(other.map(() => 'building'));
      checkUses(tested);
    });
  });

  for (const [name, at] of [
    ['first', (_size: number) => 0],
    ['last', (size: number) => size - 1],
  ] as const) {
    it(`are built when a row left them since they were read (their ${name} row)`, async () => {
      await withPageWork(SMALL_PAGES, () => {
        const tested = tablesOf();
        tested.create(rowsOf('a', 200));
        readAll(tested);
        const creations = [...insideOf(tested).newRows.creations];
        const left = creations[1];
        expect(left.cutOut).toBe(true);
        // A value written of a row of it: the row goes to the delta
        const row = left.rows[at(left.size)];
        tested.writer.writeRows({
          rows: tested.refsOf([row.input.id]),
          fields: new Map([['properties:n', [-1]]]),
        });
        expect(left.size).toBe((left.reading?.group.data.length ?? 0) - 1);
        creationWork.readingsTaken = 0;
        buildAll(tested);
        const taken = takenOf(tested, creations);
        expect(taken[1]).toBe(false);
        expect(taken[0]).toBe(true);
        expect(taken[2]).toBe(true);
        checkUses(tested);
        settle(tested);
        expect(tested.tables.get('t')?.rowCount).toBe(200);
        const read = tested.tables.readValues(tested.refsOf([row.input.id]), ['properties:n']);
        expect(read.fields.get('properties:n')).toEqual([-1]);
      });
    });
  }

  it('are built when rows came into them since they were read, pages cut out of them', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      const rows = rowsOf('a', 140);
      tested.create(rows.slice(0, 70));
      readAll(tested);
      const read = [...insideOf(tested).newRows.creations];
      const gathering = read.find((c) => !c.cutOut);
      expect(gathering?.reading).not.toBeNull();
      // Rows that continue it come into it: what was built to read it is dropped
      tested.create(rows.slice(70));
      expect(gathering?.status).toBe('gathering');
      expect(gathering?.reading).toBeNull();
      const creations = [...insideOf(tested).newRows.creations];
      creationWork.readingsTaken = 0;
      buildAll(tested);
      // The ones cut out of the first write alone are taken: the rows of the second are not read
      const taken = creations.map((c) => c !== gathering && read.includes(c));
      expect(taken.filter(Boolean).length).toBeGreaterThan(0);
      expect(taken.length - taken.filter(Boolean).length).toBeGreaterThan(1);
      expect(takenOf(tested, creations)).toEqual(taken);
      expect(creationWork.readingsTaken).toBe(taken.filter(Boolean).length);
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(140);
    });
  });

  it('are built when a row came into them since they were read, no page cut out of them', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      // Cut at the row limit (20) alone: three pages cut out, and 16 rows left, then 17, gathered
      // with no ready cut (one page once they end the table)
      const rows = quietRowsOf('a', 77);
      tested.create(rows.slice(0, 76));
      readAll(tested);
      const gathering = insideOf(tested).newRows.creations.find((c) => !c.cutOut);
      expect(gathering?.size).toBe(16);
      expect(gathering?.reading).not.toBeNull();
      tested.create(rows.slice(76));
      expect(gathering?.size).toBe(17);
      expect(gathering?.reading).toBeNull();
      const creations = [...insideOf(tested).newRows.creations];
      expect(creations.length).toBe(4);
      creationWork.readingsTaken = 0;
      buildAll(tested);
      expect(takenOf(tested, creations)).toEqual(creations.map((c) => c !== gathering));
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(77);
    });
  });

  it('are built when they are cut into two pages after the rows of the delta before them', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      // 7 rows in the delta, then 64 new rows, 20 of them live: the first 13 a page with the 7 (cut
      // out at their ready cut), the rest one. Read once pages are of 12 rows (15 at most): the 13
      // are two pages after the 7, one alone
      const rows = quietRowsOf('a', 71);
      tested.create(rows.slice(0, 7));
      tested.create(rows.slice(7).map((row, i) => (i < 20 ? row : { ...row, deleted: true })));
      const creations = [...insideOf(tested).newRows.creations];
      const [creation] = creations;
      expect(creation.head?.vertices.length).toBe(7);
      expect(creation.size).toBe(13);
      pageWork.targetRows = 12;
      insideOf(tested).newRows.dropReadings();
      readAll(tested);
      expect(creation.reading?.pages).toBe(2);
      expect(builtAgain(tested, creation).length).toBe(2);
      const head = creation.head;
      creation.head = null;
      expect(builtAgain(tested, creation).length).toBe(1);
      creation.head = head;
      buildAll(tested);
      expect(takenOf(tested, creations.slice(0, 2))).toEqual([false, true]);
      checkUses(tested);
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(27);
      // Built after the head: the pages are cut again from the rows of the delta, none of the ends
      // built those of the table cut at once
      const { ends } = livePagesOf(tested.store, tested.store.rowTable('t') as never);
      expect([...ends]).not.toContain(15);
      const stats = tested.store.pageFillStats();
      expect(stats.recuts).toBe(1);
      expect(stats.recutRows).toBe(27);
    });
  });

  it('are taken as their group after the rows of the delta before them, deleted rows among them', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      // 7 rows in the delta, then 64 new rows, 10 of them live, built at once with the 7 as their
      // head: one page after the head
      const rows = quietRowsOf('a', 71);
      tested.create(rows.slice(0, 7));
      tested.create(rows.slice(7).map((row, i) => (i % 6 === 0 ? row : { ...row, deleted: true })));
      readAll(tested);
      const [creation] = insideOf(tested).newRows.creations;
      expect(creation.head?.vertices.length).toBe(7);
      const again = builtAgain(tested, creation);
      expect(again.length).toBe(1);
      creationWork.readingsTaken = 0;
      buildAll(tested);
      expect(takenOf(tested, [creation])).toEqual([true]);
      const [adoption] = insideOf(tested).newRows.adoptions;
      expect(adoption.data).toBe(creation.reading?.group.data);
      expect(adoption.data).toEqual(again[0]);
      checkUses(tested);
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(7 + 11);
      // Cut again once, with the rows of the delta, as when they are built
      expect(tested.store.pageFillStats().recuts).toBe(1);
    });
  });

  it('are taken as their groups with deleted rows among them, the same as built again', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      tested.create(
        rowsOf('a', 200).map((row, i) => (i % 3 === 1 ? { ...row, deleted: true } : row)),
      );
      readAll(tested);
      const creations = [...insideOf(tested).newRows.creations];
      const again = creations.map((creation) => builtAgain(tested, creation));
      buildAll(tested);
      const taken = takenOf(tested, creations);
      expect(taken).toEqual(again.map((built) => built.length === 1));
      expect(taken.filter(Boolean).length).toBeGreaterThan(2);
      const adoptions = insideOf(tested).newRows.adoptions;
      creations.forEach((creation, i) => {
        if (!taken[i]) return;
        const data = adoptions.find((adoption) => adoption.creation === creation)?.data;
        expect(data?.flags.some((flag) => flag !== 0)).toBe(true);
        expect(data).toEqual(again[i][0]);
      });
      checkUses(tested);
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(200 - 67);
    });
  });

  it('are cut in the order of their keys, not in the order their rows came in', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      tested.group('g1', 'k1', 't');
      tested.group('g2', 'k2', 't');
      // The new rows of the two groups, then the first group put after the second: the rows of a
      // creation that holds rows of both are in another order now
      tested.create(
        Array.from({ length: 70 }, (_, i) => ({
          id: `s0-${i}`,
          parent: i < 51 ? 'g1' : 'g2',
          key: `r${String(i).padStart(4, '0')}`,
          n: i,
        })),
      );
      tested.writeGroup('g1', 'key', 'k3');
      readAll(tested);
      const creations = [...insideOf(tested).newRows.creations];
      const again = creations.map((creation) => builtAgain(tested, creation));
      // One of them is one page in the order its rows came in, and two in the order of their keys
      const inOrderCame = creations.map((creation) => {
        const rows = creation.rows;
        const cut = {
          length: rows.length,
          vertices: rows.map((row) => row.vertices),
          hashes: rows.map((row) => row.hash),
          live: null,
        };
        return cutsAfterHead(cut, creation.head, (of) =>
          pageCuts(of, SMALL_PAGES.targetRows, SMALL_PAGES.targetVertices, 'tableEnd'),
        ).length;
      });
      const moved = again.findIndex((built, i) => built.length === 2 && inOrderCame[i] === 1);
      expect(moved).toBeGreaterThanOrEqual(0);
      buildAll(tested);
      expect(takenOf(tested, creations)).toEqual(again.map((built) => built.length === 1));
      checkUses(tested);
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(70);
    });
  });

  it('go to the delta with the numbers of their styles when they cannot be taken in', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      tested.create(rowsOf('a', 200));
      readAll(tested);
      buildAll(tested);
      const [first] = insideOf(tested).newRows.creations;
      expect(takenOf(tested, [first])).toEqual([true]);
      const firstRows = tested.refsOf(first.rows.map((row) => row.input.id));
      // A row group given among its rows: it overlaps them
      const between = rowsOf('a', 1, 2)[0];
      tested.pages('t', [{ ...between, id: 'between', key: `${between.key}x` }], newModel());
      tested.store.advanceQueuedBlocks(steps(1));
      for (const ref of firstRows) {
        expect(tested.store.ids.deltaTable(ref)).toBeGreaterThanOrEqual(0);
      }
      checkUses(tested);
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(201);
    });
  });

  it('are built to be read again after a throw while they are taken in, holding the numbers of their styles', async () => {
    for (const dropped of [false, true]) {
      await withPageWork(SMALL_PAGES, () => {
        const tested = tablesOf();
        const rows = rowsOf('a', 200);
        tested.create(rows);
        readAll(tested);
        buildAll(tested);
        const [first] = insideOf(tested).newRows.creations;
        expect(takenOf(tested, [first])).toEqual([true]);
        const reading = first.reading as CreationReading;
        const ids = first.rows.map((row) => row.input.id);
        const readN = () => tested.tables.readValues(tested.refsOf(ids), ['properties:n']);
        // As when the order of the groups changed meanwhile: the rows are built to be read again
        if (dropped) {
          insideOf(tested).newRows.dropReadings();
          readN();
          expect(first.reading).not.toBeNull();
        }
        creationWork.beforeTakingOut = () => {
          creationWork.beforeTakingOut = null;
          throw new Error('a throw while a group is taken in');
        };
        try {
          expect(() => tested.store.advanceQueuedBlocks(steps(1))).toThrow(
            'a throw while a group is taken in',
          );
        } finally {
          creationWork.beforeTakingOut = null;
        }
        // Counted for the rows built to be read alone, as if they were not taken
        if (!dropped) expect(first.reading).toBe(reading);
        expect(first.reading?.taken, `${dropped}`).toBe(false);
        checkUses(tested);
        // Still read
        expect(readN().fields.get('properties:n')).toEqual(
          ids.map((id) => Number(id.split('-a')[1])),
        );
        // And let go of with the others
        tested.writer.clear();
        const styles = insideOf(tested).styles;
        for (let number = 1; number < styles.numberLimit; number++) {
          expect(styles.usesOf(number), `${dropped}`).toBe(0);
        }
      });
    }
  });

  it('are taken as their groups when they are cut out alone, one page each, the last as it is at the end of the table', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      // Cut at the row limit (20) alone: three pages of 20 cut out at their ready cuts, and 4 rows
      // left, the last page of the table as they are once they end it
      tested.create(quietRowsOf('a', 64));
      readAll(tested);
      const creations = [...insideOf(tested).newRows.creations];
      expect(creations.map((c) => c.size)).toEqual([20, 20, 20, 4]);
      expect(creations.map((c) => c.reading?.pages)).toEqual([1, 1, 1, 1]);
      expect(creations.map((c) => builtAgain(tested, c).length)).toEqual([1, 1, 1, 1]);
      creationWork.readingsTaken = 0;
      buildAll(tested);
      expect(takenOf(tested, creations)).toEqual([true, true, true, true]);
      checkUses(tested);
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(64);
      // The end of the table moved no cut: nothing is cut again
      const { ends } = livePagesOf(tested.store, tested.store.rowTable('t') as never);
      expect([...ends]).toEqual([20, 40, 60, 64]);
      expect(tested.store.pageFillStats().recuts).toBe(0);
    });
  });

  it('are built when the head they were counted after changed since they were read', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      // The scene of two pages after the rows of the delta before them (pages of 12 rows), read with
      // no head: one page
      const rows = quietRowsOf('a', 71);
      tested.create(rows.slice(0, 7));
      tested.create(rows.slice(7).map((row, i) => (i < 20 ? row : { ...row, deleted: true })));
      const [creation] = insideOf(tested).newRows.creations;
      const head = creation.head;
      expect(head?.vertices.length).toBe(7);
      creation.head = null;
      pageWork.targetRows = 12;
      insideOf(tested).newRows.dropReadings();
      readAll(tested);
      expect(creation.reading?.pages).toBe(1);
      creation.head = head;
      expect(builtAgain(tested, creation).length).toBe(2);
      buildAll(tested);
      expect(takenOf(tested, [creation])).toEqual([false]);
      checkUses(tested);
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(27);
    });
  });

  it('are built when the targets of a page changed since they were read', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      // Four creations of 20, 20, 20 and 4 rows (one page each), then pages of half the rows: more
      // pages each of the three, and the last one page still, built all the same
      tested.create(quietRowsOf('a', 64));
      readAll(tested);
      const creations = [...insideOf(tested).newRows.creations];
      expect(creations.map((c) => c.reading?.pages)).toEqual([1, 1, 1, 1]);
      pageWork.targetRows = SMALL_PAGES.targetRows / 2;
      const again = creations.map((creation) => builtAgain(tested, creation));
      expect(again.slice(0, 3).every((built) => built.length > 1)).toBe(true);
      expect(again[3].length).toBe(1);
      buildAll(tested);
      expect(takenOf(tested, creations)).toEqual([false, false, false, false]);
      checkUses(tested);
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(64);
    });
  });

  // The pages are counted by the builder that builds them, by the coordinates of the rows. The rows
  // are gathered and cut out at pages of 160 coordinates, and read at pages of 144: some of the
  // creations are two pages then, which counted by their rows alone would be one
  for (const count of [80, 120]) {
    it(`are taken as their groups when the builder counts them as one page (${count})`, async () => {
      await withPageWork(SMALL_PAGES, () => {
        const tested = tablesOf();
        harnessShapes.counted = true;
        tested.create(rowsOf('a', count));
        pageWork.targetVertices = (SMALL_PAGES.targetVertices * 9) / 10;
        insideOf(tested).newRows.dropReadings();
        readAll(tested);
        const creations = [...insideOf(tested).newRows.creations];
        expect(creations.every((c) => c.reading !== null)).toBe(true);
        const again = creations.map((creation) => builtAgain(tested, creation));
        // One of them is two pages as the builder counts its points, one counted as a coordinate
        // each
        const two = again.findIndex((built, i) => {
          const rows = creations[i].rows;
          const asPoints = {
            length: rows.length,
            vertices: rows.map(() => 1),
            hashes: rows.map((row) => row.hash),
            live: null,
          };
          const cuts = pageCuts(asPoints, pageWork.targetRows, pageWork.targetVertices, 'tableEnd');
          return built.length === 2 && cuts.length === 1;
        });
        expect(two).toBeGreaterThanOrEqual(0);
        expect(creations[two].reading?.pages).toBe(2);
        buildAll(tested);
        const taken = takenOf(tested, creations);
        expect(taken).toEqual(again.map((built) => built.length === 1));
        expect(taken.filter(Boolean).length).toBeGreaterThan(2);
        const adoptions = insideOf(tested).newRows.adoptions;
        creations.forEach((creation, i) => {
          if (!taken[i]) return;
          const data = adoptions.find((adoption) => adoption.creation === creation)?.data;
          expect(data).toEqual(again[i][0]);
        });
        checkUses(tested);
        settle(tested);
        expect(tested.tables.get('t')?.rowCount).toBe(count);
      });
    });
  }
});

describe('the styles of new rows taken as their groups', () => {
  it('are counted once while they wait, what was built to read them dropped', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      tested.create(rowsOf('a', 200));
      readAll(tested);
      buildAll(tested);
      expect(insideOf(tested).newRows.adoptions.some((adoption) => adoption.held)).toBe(true);
      checkUses(tested);
      // As when the order of the groups changes
      insideOf(tested).newRows.dropReadings();
      checkUses(tested);
      // Read again: built again to be read, and counted for that
      readAll(tested);
      checkUses(tested);
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(200);
    });
  });

  it('are counted once when they are built again, a row of them forgotten', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      const rows = rowsOf('a', 200);
      tested.create(rows);
      readAll(tested);
      buildAll(tested);
      const [first] = insideOf(tested).newRows.creations;
      expect(takenOf(tested, [first])).toEqual([true]);
      const [forgotten] = tested.refsOf([first.rows[2].input.id]);
      tested.writer.writeRows({
        rows: Int32Array.of(forgotten),
        fields: new Map(),
        deleted: Uint8Array.of(1),
      });
      tested.writer.forgetIds(Int32Array.of(forgotten));
      checkUses(tested);
      settle(tested);
      expect(tested.tables.get('t')?.rowCount).toBe(199);
    });
  });

  it('are let go of when every row is taken out of the tables', async () => {
    await withPageWork(SMALL_PAGES, () => {
      const tested = tablesOf();
      tested.create(rowsOf('a', 200));
      readAll(tested);
      buildAll(tested);
      expect(insideOf(tested).newRows.adoptions.some((adoption) => adoption.held)).toBe(true);
      tested.writer.clear();
      const styles = insideOf(tested).styles;
      for (let number = 1; number < styles.numberLimit; number++) {
        expect(styles.usesOf(number)).toBe(0);
      }
    });
  });
});
