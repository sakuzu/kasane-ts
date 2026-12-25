// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The lists of the record of an operation that may change where the rows of a table are cut into
 * pages (`TableRecord.cutLists`): the counts of the pages read every one of them
 * (`PageFills.deriveChanged`), and only them. The targets are made small (`SMALL_PAGES`)
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type NewRow,
  newModel,
  SMALL_PAGES,
  type Tested,
  tablesOf,
} from '../test-support/pending-versions/harness.js';
import { pageWork } from './page-fills.js';
import type { TableRecord } from './table-record.js';

const before = { ...pageWork };
beforeAll(() => {
  Object.assign(pageWork, SMALL_PAGES, { checkNarrowed: true });
});
afterAll(() => {
  Object.assign(pageWork, before);
});

const recordOf = (tested: Tested): TableRecord =>
  (tested.store as unknown as { record: TableRecord }).record;

/** Rows of the table `t` whose keys follow a prefix, of the numbers from a first (ids spread) */
const rowsOf = (prefix: string, count: number, from = 0): NewRow[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${(Math.imul(from + i + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-${prefix}${from + i}`,
    parent: 't',
    key: `${prefix}${String(from + i).padStart(6, '0')}`,
    n: from + i,
  }));

const remove = (tested: Tested, ids: readonly string[]): void => {
  tested.writer.writeRows({
    rows: tested.refsOf(ids),
    fields: new Map(),
    deleted: new Uint8Array(ids.length).fill(1),
  });
};

describe('the lists of a record that may change where the rows are cut', () => {
  it('are the lists of the order of the rows, of the live rows and of their coordinates', () => {
    // The parts of the deltas put in and taken out are not among them: their rows are live in no
    // group (a row of a group read in a part is `deltaMoves`, the version that takes them in is
    // `replaced`)
    const tested = tablesOf(false);
    expect(
      recordOf(tested)
        .cutLists()
        .map((list) => list.name),
    ).toEqual([
      'mainMoves',
      'deltaMoves',
      'groupsIn',
      'replaced',
      'writtenGroups',
      'writtenRows',
      'writtenWhat',
      'whole',
    ]);
  });

  it('are each read by the counts of the pages once something is added to them', () => {
    const tested = tablesOf(false);
    // Pages taken in, cut again by versions (the pages replaced, the rows read in others)
    tested.pages('t', rowsOf('a', 120), newModel());
    tested.store.flushVersions();
    // Rows put into the delta and taken out of it into the pages by a version
    tested.create([
      { id: 'x1', parent: 't', key: 'a000020x', n: 1 },
      { id: 'x2', parent: 't', key: 'a000020y', n: 2 },
    ]);
    tested.store.flushVersions();
    // A row written in place another number of coordinates, and one deleted
    const [line, gone] = rowsOf('a', 2, 41);
    tested.writer.writeRows({
      rows: tested.refsOf([line.id]),
      fields: new Map([
        ['geometry', [{ name: 'LineString', depth: 1, points: [0, 1, 2, 3].map((k) => [k, k]) }]],
      ]),
    });
    remove(tested, [gone.id]);
    tested.store.flushVersions();
    // Every row taken out
    tested.writer.clear();
    tested.store.flushVersions();
    const unread = recordOf(tested)
      .cutLists()
      .filter((list) => list.cutReads === 0)
      .map((list) => list.name);
    expect(unread).toEqual([]);
  });
});
