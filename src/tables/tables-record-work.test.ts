// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The work done at the end of an operation of the tables on the lists of its record, and the owners
 * of what is derived it calls
 *
 * - An operation that records nothing (the id of a row not deleted forgotten, bits of the state of
 *   a row set to the bits it has) adds to no list, takes none out, empties none and calls no owner
 * - An operation that adds only what the sides that draw the rows are told (an attribute of one row
 *   written in place) calls no owner, takes out and empties no more lists than it added to, and is
 *   told once
 * - An operation that adds what the owners read (one row deleted in place) calls each owner once,
 *   and takes out and empties no more lists than it added to
 */

import { describe, expect, it } from 'vitest';
import { checkStateCopies } from '../test-support/derived-checks.js';
import { type NewRow, newModel, tablesOf } from '../test-support/pending-versions/harness.js';
import type { RowField } from './row-values.js';
import { recordWork } from './work-counts.js';

/** Rows of the table `t`, keys after one another */
const rowsOf = (count: number): NewRow[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `r${i}`,
    parent: 't',
    key: `V${String(i).padStart(3, '0')}`,
    n: i,
  }));

/** The tables, with rows taken in */
function tablesWithRows() {
  const tested = tablesOf();
  tested.pages('t', rowsOf(8), newModel());
  tested.store.addQueuedPages();
  return tested;
}

/** What one operation counts of the record and of the owners of what is derived */
function countsOf(operation: () => void): typeof recordWork {
  const before = { ...recordWork };
  operation();
  return {
    listsAdded: recordWork.listsAdded - before.listsAdded,
    listsTaken: recordWork.listsTaken - before.listsTaken,
    listsEmptied: recordWork.listsEmptied - before.listsEmptied,
    placesDerived: recordWork.placesDerived - before.placesDerived,
    statesDerived: recordWork.statesDerived - before.statesDerived,
    boxesDerived: recordWork.boxesDerived - before.boxesDerived,
    groupsDerived: recordWork.groupsDerived - before.groupsDerived,
  };
}

const NO_OWNER = { placesDerived: 0, statesDerived: 0, boxesDerived: 0, groupsDerived: 0 };

describe('the end of an operation of the tables', () => {
  it('adds, takes out and empties no list and calls no owner for an operation that records nothing', () => {
    const tested = tablesWithRows();
    const [handle] = tested.refsOf(['r2']);
    tested.writer.setRowStates(Int32Array.of(handle), 1, 1);
    const revision = tested.store.revision;
    const nothing = { listsAdded: 0, listsTaken: 0, listsEmptied: 0, ...NO_OWNER };
    // The id of a row that is not deleted is not forgotten
    expect(countsOf(() => tested.writer.forgetIds(Int32Array.of(handle, handle)))).toEqual(nothing);
    // The bits the row has
    expect(countsOf(() => tested.writer.setRowStates(Int32Array.of(handle), 1, 1))).toEqual(
      nothing,
    );
    expect(tested.store.revision).toBe(revision);
    expect(tested.writer.getRowRefWithDeleted('r2')?.row).toBe(handle);
  });

  it('calls no owner for a write of one row in place that adds only what is told', () => {
    const tested = tablesWithRows();
    const [handle] = tested.refsOf(['r3']);
    let told = 0;
    tested.store.onRowsWritten((_, writes) => {
      told += writes.length;
    });
    const counts = countsOf(() =>
      tested.writer.writeRows({
        rows: Int32Array.of(handle),
        fields: new Map<RowField, unknown[]>([['properties:n', [9]]]),
      }),
    );
    expect(counts).toMatchObject(NO_OWNER);
    expect(counts.listsAdded).toBeGreaterThan(0);
    expect(counts.listsTaken).toBeLessThanOrEqual(counts.listsAdded);
    expect(counts.listsEmptied).toBe(counts.listsAdded);
    expect(told).toBe(1);
  });

  it('calls each owner once for a write of one row in place that adds what they read', () => {
    const tested = tablesWithRows();
    const [handle] = tested.refsOf(['r3']);
    let told = 0;
    tested.store.onRowsWritten((_, writes) => {
      told += writes.length;
    });
    const counts = countsOf(() =>
      tested.writer.writeRows({
        rows: Int32Array.of(handle),
        fields: new Map(),
        deleted: Uint8Array.of(1),
      }),
    );
    expect(counts).toMatchObject({
      placesDerived: 1,
      statesDerived: 1,
      boxesDerived: 1,
      groupsDerived: 1,
    });
    expect(counts.listsAdded).toBeGreaterThan(0);
    expect(counts.listsTaken).toBeLessThanOrEqual(counts.listsAdded);
    expect(counts.listsEmptied).toBe(counts.listsAdded);
    expect(told).toBe(1);
    expect(tested.store.findPlace(handle) && tested.store.foundGroup?.delta).toBe(false);
    expect(() => checkStateCopies(tested.store)).not.toThrow();
  });
});
