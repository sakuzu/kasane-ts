// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The work of the writes of one row at a time into the delta of a table
 *
 * - A write of one row reads and writes as many rows of the delta, whatever the rows the delta
 *   holds: the rows written into its parts (`deltaStats().rowsBuilt`) and the rows of it read
 *   (`rowsRead`), each by the rows written, are about the same for ten times the rows (less than
 *   twice)
 * - For each way of putting rows into the delta one at a time: new rows after every row, after a
 *   page and among its rows, read once written; the rows of a page moved, the rows of the delta
 *   moved again, a value a page does not hold, deleted rows made again, a group made for each row,
 *   and the rows put in the delta for the side that draws
 * - The work is counted in rows, not in time
 */

import { describe, expect, it } from 'vitest';
import { createPageBuilder } from '../row-blocks/row-group-builder.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});

const TABLE = '0000000000000-1';

/** The rows of the page the rows are written next to */
const PAGE_ROWS = 4_096;

/** The time a test of ten thousand writes may take (the writes of one row each are many) */
const LONG = 120_000;

/** A point */
function point(x: number) {
  return { name: 'Point', depth: 0 as const, points: [x, x * 0.5] };
}

/** The key of row `i` of the page */
const pageKey = (i: number) => `K${String(i).padStart(6, '0')}`;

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

/** Tables with a page of rows (none when `pageRows` is 0) */
function tablesOf(pageRows: number) {
  const made = createTables({ columns: COLUMNS });
  const { tables, writer } = made;
  const store = listPages(tables) as TablesStore;
  if (pageRows > 0) {
    const builder = createPageBuilder({ columns: COLUMNS });
    for (let i = 0; i < pageRows; i++) {
      builder.addRow({
        id: `p${i}`,
        key: pageKey(i),
        values: { geometry: point(i), type: 'a', properties: { n: i } },
      });
    }
    writer.addPages(TABLE, builder.finish());
    store.addQueuedPages();
  }
  // The references of the rows of the page, read before any is deleted
  const pageRefs = Array.from({ length: pageRows }, (_, i) => tables.getRowRef(`p${i}`) as number);
  const pageRef = (i: number) => pageRefs[i];

  /** Creates one row by writing it whole */
  const create = (id: string, key: string, parent = TABLE): number => {
    const refs = writer.allocateRowRefs(byteColumnOf([id]));
    writer.writeRows({
      rows: refs,
      fields: new Map<RowField, unknown[]>([
        ['type', ['a']],
        ['parent', [parent]],
        ['geometry', [point(refs[0])]],
        ['key', [key]],
        ['properties:n', [refs[0]]],
      ]),
    });
    return refs[0];
  };

  /** Writes values of rows */
  const write = (
    rows: Int32Array,
    fields: ReadonlyArray<[RowField, unknown[]]>,
    deleted?: Uint8Array,
  ) => writer.writeRows({ rows, fields: new Map(fields), ...(deleted && { deleted }) });

  return { tables, writer, store, pageRef, create, write };
}

type Tested = ReturnType<typeof tablesOf>;

/** The rows written into the parts of the delta and read by the writes, by the rows written */
interface Work {
  readonly built: number;
  readonly read: number;
}

/**
 * Sets up tables, then counts the work of `count` writes of one row each
 *
 * @param pageRows The rows of the page the tables start with
 * @param setUp What is done before the writes counted (its work is not counted)
 * @param step The write of row `i`
 */
function workOf(
  count: number,
  pageRows: number,
  setUp: (tested: Tested, count: number) => void,
  step: (tested: Tested, i: number) => void,
): Work {
  const tested = tablesOf(pageRows);
  setUp(tested, count);
  const before = tested.store.deltaStats();
  for (let i = 0; i < count; i++) step(tested, i);
  const after = tested.store.deltaStats();
  return {
    built: (after.rowsBuilt - before.rowsBuilt) / count,
    read: (after.rowsRead - before.rowsRead) / count,
  };
}

/** The share of the work of a row for ten times the rows (1 when neither reads or writes any) */
function growth(small: number, large: number): number {
  if (small === 0) return large === 0 ? 1 : Number.POSITIVE_INFINITY;
  return large / small;
}

/** Expects the work of a write to be about the same for a thousand rows and ten thousand */
function expectSteady(
  pageRows: (count: number) => number,
  setUp: (tested: Tested, count: number) => void,
  step: (tested: Tested, i: number) => void,
): void {
  const small = workOf(1_000, pageRows(1_000), setUp, step);
  const large = workOf(10_000, pageRows(10_000), setUp, step);
  const message = `1,000: ${JSON.stringify(small)}, 10,000: ${JSON.stringify(large)}`;
  expect(growth(small.built, large.built), message).toBeLessThan(2);
  expect(growth(small.read, large.read), message).toBeLessThan(2);
}

const none = (): void => {};

describe('a write of one row into the delta', () => {
  it(
    'makes new rows after every row of an empty table with the same work',
    () => {
      expectSteady(
        () => 0,
        none,
        ({ create }, i) => {
          create(`n${i}`, `N${String(i).padStart(6, '0')}`);
        },
      );
    },
    LONG,
  );

  it(
    'makes new rows after a page with the same work',
    () => {
      expectSteady(
        () => PAGE_ROWS,
        none,
        ({ create }, i) => {
          create(`n${i}`, `N${String(i).padStart(6, '0')}`);
        },
      );
    },
    LONG,
  );

  it(
    'makes new rows among the rows of a page with the same work',
    () => {
      expectSteady(
        () => PAGE_ROWS,
        none,
        ({ create }, i) => {
          create(`n${i}`, `${pageKey((i * 37) % PAGE_ROWS)}m${String(i).padStart(6, '0')}`);
        },
      );
    },
    LONG,
  );

  it(
    'makes new rows and reads each once made with the same work',
    () => {
      expectSteady(
        () => 0,
        none,
        ({ tables, create }, i) => {
          const ref = create(`n${i}`, `N${String(i).padStart(6, '0')}`);
          const read = tables.readValues(Int32Array.of(ref), ['properties:n']);
          expect(read.fields.get('properties:n')).toEqual([ref]);
        },
      );
    },
    LONG,
  );

  it(
    'moves the rows of a page with the same work',
    () => {
      expectSteady(
        (count) => count,
        none,
        ({ pageRef, write }, i) => {
          write(Int32Array.of(pageRef(i)), [['key', [`${pageKey(i)}x`]]]);
        },
      );
    },
    LONG,
  );

  it(
    'moves the rows of the delta again with the same work',
    () => {
      expectSteady(
        (count) => count,
        ({ pageRef, write }, count) => {
          // Every row of the page moved into the delta at once
          const rows = Int32Array.from({ length: count }, (_, i) => pageRef(i));
          write(rows, [['key', Array.from({ length: count }, (_, i) => `${pageKey(i)}x`)]]);
        },
        ({ pageRef, write }, i) => {
          write(Int32Array.of(pageRef(i)), [['key', [`${pageKey(i)}y`]]]);
        },
      );
    },
    LONG,
  );

  it(
    'writes a value the page does not hold with the same work',
    () => {
      expectSteady(
        (count) => count,
        none,
        ({ pageRef, write }, i) => {
          write(Int32Array.of(pageRef(i)), [['type', ['b']]]);
        },
      );
    },
    LONG,
  );

  it(
    'makes deleted rows again, written without their deletion, with the same work',
    () => {
      expectSteady(
        (count) => count,
        ({ pageRef, write }, count) => {
          const rows = Int32Array.from({ length: count }, (_, i) => pageRef(i));
          write(rows, [], new Uint8Array(count).fill(1));
        },
        ({ pageRef, write }, i) => {
          write(Int32Array.of(pageRef(i)), [
            ['type', ['a']],
            ['parent', [TABLE]],
            ['geometry', [point(i)]],
            ['key', [pageKey(i)]],
          ]);
        },
      );
    },
    LONG,
  );

  it(
    'makes a group for each row made with the same work',
    () => {
      expectSteady(
        () => 0,
        none,
        ({ writer, create }, i) => {
          const id = `g${i}`;
          writer.writeGroups({
            groups: Int32Array.of(i),
            fields: new Map([
              ['id', [id]],
              ['key', [`G${String(i).padStart(6, '0')}`]],
              ['parent', [TABLE]],
            ]),
          });
          create(`n${i}`, 'M', id);
        },
      );
    },
    LONG,
  );

  it(
    'puts the rows of a page into the delta for the side that draws with the same work',
    () => {
      expectSteady(
        (count) => count,
        none,
        ({ store, pageRef }, i) => {
          store.toDelta([pageRef(i)]);
        },
      );
    },
    LONG,
  );
});
