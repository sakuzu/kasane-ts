// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The work of taking in the new rows of one write, whatever the order they are written in
 *
 * - The rows read to take the rows of each row group taken in out of the new rows written
 *   (`creationWork.rowsRead`) grow as the rows written, not as their square: by the rows written,
 *   about the same for ten times the rows (less than twice). For the rows written in the reverse
 *   order of their keys and in an order made from a seed, and for each way the work is done: all
 *   at once (`addQueuedPages`), at once when a new row is written before it is taken in, and a
 *   step at a time (`rebuild`, `advanceQueuedBlocks`)
 * - For each of these, once the work is done, the tables read the same as tables of the rows
 *   written in the order of their keys in one write: the order of the rows, the values of every
 *   field and the number of rows
 * - The work is counted in rows, not in time
 */

import { describe, expect, it } from 'vitest';
import { seededRandom } from '../test-support/kasane-model/index.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TableWorkBudget } from './types.js';
import { creationWork } from './work-counts.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
});

const TABLE = '0000000000000-1';

/** The fields read to compare tables */
const FIELDS: readonly RowField[] = ['parent', 'key', 'geometry', 'properties:name', 'deleted'];

/** The time a test of many rows may take */
const LONG = 300_000;

/** Work with no limit: every step a call may do */
const UNBOUNDED: TableWorkBudget = {
  canStep: () => true,
  step: (work) => work(Number.POSITIVE_INFINITY),
};

/** A point */
function point(x: number) {
  return { name: 'Point', depth: 0 as const, points: [x * 1e-4, x * 0.5e-4] };
}

/** A column of ids, as `allocateRowRefs` takes it */
function byteColumnOf(ids: readonly string[]) {
  const encoder = new TextEncoder();
  const parts = ids.map((id) => encoder.encode(id));
  const offsets = new Int32Array(parts.length + 1);
  for (let i = 0; i < parts.length; i++) offsets[i + 1] = offsets[i] + parts[i].length;
  const bytes = new Uint8Array(offsets[parts.length]);
  parts.forEach((part, i) => {
    bytes.set(part, offsets[i]);
  });
  return { offsets, bytes };
}

/** The orders the rows are written in: the numbers of the rows, row `i` of key `i` */
const ORDERS: ReadonlyArray<{ readonly name: string; readonly of: (count: number) => number[] }> = [
  { name: 'in the order of their keys', of: (count) => Array.from({ length: count }, (_, i) => i) },
  {
    name: 'in the reverse order of their keys',
    of: (count) => Array.from({ length: count }, (_, i) => count - 1 - i),
  },
  {
    name: 'in an order made from a seed',
    of: (count) => {
      const random = seededRandom(7);
      const order = Array.from({ length: count }, (_, i) => i);
      for (let i = count - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      return order;
    },
  },
];

/** Tables of one table */
function tablesOf() {
  const made = createTables({ columns: COLUMNS });
  const { tables, writer } = made;
  const pages = listPages(tables);

  /** Writes new rows in one write, in the order given (row `i`: id `n<i>`, key `i`) */
  const create = (order: readonly number[]): void => {
    const refs = writer.allocateRowRefs(byteColumnOf(order.map((i) => `n${i}`)));
    writer.writeRows({
      rows: refs,
      fields: new Map<RowField, unknown[]>([
        ['parent', order.map(() => TABLE)],
        ['key', order.map((i) => `M${String(i).padStart(7, '0')}`)],
        ['geometry', order.map((i) => point(i))],
        ['properties:name', order.map((i) => `n${i}`)],
      ]),
    });
  };

  /** Runs the work a step at a time (`rebuild`, then `advanceQueuedBlocks`) until none is left */
  const runToEnd = (): void => {
    for (let i = 0; i < 64 && pages.hasPendingWork; i++) {
      pages.rebuild(UNBOUNDED);
      pages.advanceQueuedBlocks(UNBOUNDED);
    }
    expect(pages.hasPendingWork).toBe(false);
  };

  /** The ids of the rows in their order, the values of every field by id, and the rows */
  const read = () => {
    const view = tables.get(TABLE);
    const refs = view?.listRowRefs(0, view.rowCountWithDeleted) ?? new Int32Array(0);
    const order = Array.from(refs, (ref) => tables.getRowId(ref) as string);
    const values = tables.readValues(refs, FIELDS);
    return {
      order,
      rowCount: view?.rowCount,
      rowCountWithDeleted: view?.rowCountWithDeleted,
      fields: FIELDS.filter((field) => field !== 'deleted').map((field) =>
        values.fields.get(field),
      ),
      deleted: values.deleted,
    };
  };

  return { tables, writer, pages, create, runToEnd, read };
}

/** The ways the work of taking in the new rows is done, after they are written */
const WAYS: ReadonlyArray<{
  readonly name: string;
  readonly run: (tested: ReturnType<typeof tablesOf>) => void;
}> = [
  {
    name: 'all at once',
    run: (tested) => {
      tested.pages.addQueuedPages();
      tested.runToEnd();
    },
  },
  {
    name: 'at once when a new row is written before it is taken in',
    run: (tested) => {
      const { tables, writer } = tested;
      // The value it holds written again
      const ref = tables.getRowRef('n1') as number;
      writer.writeRows({
        rows: Int32Array.of(ref),
        fields: new Map<RowField, unknown[]>([['properties:name', ['n1']]]),
      });
      tested.runToEnd();
    },
  },
  {
    name: 'a step at a time',
    run: (tested) => tested.runToEnd(),
  },
];

/** The rows read to take the rows in, by the rows written */
function rowsReadBy(count: number, order: readonly number[], way: (typeof WAYS)[number]): number {
  const tested = tablesOf();
  tested.create(order);
  creationWork.rowsRead = 0;
  way.run(tested);
  expect(tested.tables.get(TABLE)?.rowCount).toBe(count);
  expect(creationWork.rowsRead).toBeGreaterThanOrEqual(count);
  return creationWork.rowsRead / count;
}

describe('the work of taking in the new rows of one write', () => {
  for (const way of WAYS) {
    for (const written of ORDERS.slice(1)) {
      it(
        `reads as many rows by the rows written for ten times the rows, ${written.name}, ${way.name}`,
        () => {
          const few = rowsReadBy(20_000, written.of(20_000), way);
          const many = rowsReadBy(200_000, written.of(200_000), way);
          expect(many / few).toBeLessThan(2);
        },
        LONG,
      );
    }
  }
});

describe('the new rows of one write once they are taken in', () => {
  const count = 20_000;
  /** Tables of the rows written in the order of their keys in one write */
  const expected = (() => {
    const tested = tablesOf();
    tested.create(ORDERS[0].of(count));
    tested.pages.addQueuedPages();
    tested.runToEnd();
    return tested.read();
  })();

  it('are read from the tables written in the order of their keys', () => {
    expect(expected.rowCount).toBe(count);
    expect(expected.order).toEqual(Array.from({ length: count }, (_, i) => `n${i}`));
  });

  for (const way of WAYS) {
    for (const written of ORDERS.slice(1)) {
      it(`read the same as the rows written in the order of their keys, ${written.name}, ${way.name}`, () => {
        const tested = tablesOf();
        tested.create(written.of(count));
        way.run(tested);
        expect(tested.read()).toEqual(expected);
      });
    }
  }
});
