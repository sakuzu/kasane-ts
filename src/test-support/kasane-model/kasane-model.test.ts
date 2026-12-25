// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/// <reference types="node" />

/**
 * The tables compared with their reference model, after every step
 *
 * Every sequence runs in three uses of the tables, which differ by where the dimensions of the
 * rows come from: every row on a plane, the dimensions read from the type of a row (values each
 * page keeps), and read from its look (values the tables keep), so that rows of every dimensions
 * are in one table. The same words answer in each.
 *
 * The sequences written by hand come first, each for what a write must keep; then sequences
 * made from fixed seeds. With `KASANE_MODEL_REPORT` set, a seed that fails is printed, made
 * short. The sequences of the seeds run again with the shapes written and read as columns,
 * read after every step the same as with a shape per row. The rows are cut into small pages
 * (`SMALL_PAGES`), so that tens of rows make many.
 */

import type { CoordinateDimensions } from '@sakuzu/tabane';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pageWork } from '../../tables/page-fills.js';
import { SMALL_PAGES } from '../pending-versions/harness.js';
import {
  dimensionsOfRow,
  firstDifference,
  type ModelNewRow,
  type ModelOperation,
  type ModelRowValues,
  type ModelShape,
  type ModelSubject,
  type ModelUse,
  randomModelSteps,
  runModelOperations,
  runModelSteps,
  shrinkModelSteps,
  tablesSubject,
} from './index.js';

// Every count of the rows around the pages changed is checked against a count of every row
const checkNarrowed = pageWork.checkNarrowed;
beforeAll(() => {
  pageWork.checkNarrowed = true;
});
afterAll(() => {
  pageWork.checkNarrowed = checkNarrowed;
});

const OF_TYPE: Readonly<Record<string, CoordinateDimensions>> = { note: 'xyz', mark: 'xym' };
const OF_TONE: readonly CoordinateDimensions[] = ['xyz', 'xym', 'xyzm'];

const USES: readonly ModelUse[] = [
  { name: 'a plane', dimensions: null, relocating: ['type'] },
  {
    name: 'dimensions read from the type',
    dimensions: {
      column: 'type',
      getDimensions: (type) => (type === undefined ? 'xyzm' : (OF_TYPE[type as string] ?? 'xy')),
    },
    relocating: ['type'],
  },
  {
    name: 'dimensions read from the look',
    dimensions: {
      column: 'look',
      getDimensions: (look) => {
        if (look === undefined) return 'xy';
        if (look === null) return 'xym';
        const { tone } = look as { tone?: number };
        return tone === undefined ? 'xy' : OF_TONE[tone];
      },
    },
    relocating: [],
  },
];

/** The look of the rows written by hand */
const LOOK = { tone: 1 };

/** What a shape of a row of a use is made of: `x` and `y`, with a value of each other dimension */
type At = readonly [x: number, y: number];

/** Makes the shapes of a row */
interface Shapes {
  /** A shape of one point */
  dot(x: number, y: number): ModelShape;
  /** A shape of a list of points */
  path(...points: At[]): ModelShape;
  /** A shape of lists of points */
  area(...lists: At[][]): ModelShape;
}

/** Makes the shapes of a row of a use, by the values the row holds */
function shapesFor(
  use: ModelUse,
  values: Pick<ModelRowValues, 'type' | 'look'> = { type: 'plain', look: LOOK },
): Shapes {
  const dims = dimensionsOfRow(use, values);
  const point = ([x, y]: At): number[] => [x, y, x + y, x - y].slice(0, dims.length);
  return {
    dot: (x: number, y: number): ModelShape => ({
      dims,
      name: 'dot',
      depth: 0,
      points: point([x, y]),
    }),
    path: (...points: At[]): ModelShape => ({
      dims,
      name: 'path',
      depth: 1,
      points: points.map(point),
    }),
    area: (...lists: At[][]): ModelShape => ({
      dims,
      name: 'area',
      depth: 2,
      points: lists.map((list) => list.map(point)),
    }),
  };
}

/** A new row */
function row(
  id: string,
  parent: string,
  key: string,
  shape: ModelShape,
  type = 'plain',
): ModelNewRow {
  return {
    id,
    parent,
    key,
    values: { type, shape, look: LOOK, attrs: { n: 1 }, hidden: false, pinned: false },
  };
}

function create(...rows: ModelNewRow[]): ModelOperation {
  return { kind: 'createRows', rows };
}

/** The sequences written by hand, each with what it keeps */
const SEQUENCES: ReadonlyArray<{
  readonly name: string;
  readonly operations: (use: ModelUse, shapes: Shapes) => readonly ModelOperation[];
}> = [
  {
    name: 'places the items of a table by their keys, then their ids',
    operations: (_, shapes) => [
      create(
        row('r1', 't0', 'b', shapes.dot(1, 1)),
        row('r0', 't0', 'b', shapes.dot(0, 0)),
        row('r2', 't0', 'a', shapes.path([0, 0], [1, 2])),
      ),
      { kind: 'writeRow', id: 'r2', key: 'c', values: {} },
    ],
  },
  {
    name: 'puts the members of a group at the key of the group, in the order of their keys',
    operations: (_, shapes) => [
      {
        kind: 'createGroup',
        id: 'g0',
        handle: 1000,
        table: 't0',
        key: 'b',
        flags: { hidden: false, pinned: true },
      },
      create(
        row('r0', 't0', 'a', shapes.dot(0, 0)),
        row('r1', 'g0', 'b', shapes.dot(1, 0)),
        row('r2', 'g0', 'a', shapes.dot(2, 0)),
        row('r3', 't0', 'c', shapes.dot(3, 0)),
      ),
      // A new key of the group takes its members with it
      { kind: 'writeGroup', id: 'g0', handle: 1000, key: 'd' },
      // A row given the group for its parent joins its members
      { kind: 'writeRow', id: 'r3', parent: 'g0', values: {} },
      // The group given another table takes its members there
      { kind: 'writeGroup', id: 'g0', handle: 1000, table: 't1' },
    ],
  },
  {
    name: 'keeps the rows a token keeps until it is let go of, and forgets them then',
    operations: (use, shapes) => [
      create(
        row('r0', 't0', 'a', shapes.dot(0, 0)),
        row(
          'r1',
          't0',
          'b',
          shapes.area([
            [0, 0],
            [1, 0],
            [1, 1],
          ]),
        ),
      ),
      { kind: 'deleteRows', ids: ['r0', 'r1'], token: 0 },
      // Written not deleted, they come back as they were
      { kind: 'restoreRows', ids: ['r0', 'r1'] },
      { kind: 'deleteRows', ids: ['r1'], token: 1 },
      // Let go of, the token tells the rows it kept; forgotten, their ids are new again
      { kind: 'release', token: 1 },
      { kind: 'release', token: 0 },
      { kind: 'forget', ids: ['r1'] },
      create(row('r1', 't1', 'a', shapesFor(use, { type: 'note', look: LOOK }).dot(5, 5), 'note')),
    ],
  },
  {
    name: 'makes a row deleted that nothing keeps again from what it is written with',
    operations: (use, shapes) => [
      create(row('r0', 't0', 'a', shapes.dot(0, 0))),
      { kind: 'writeRow', id: 'r0', values: { hidden: true, attrs: { w: 'x' } } },
      { kind: 'deleteRows', ids: ['r0'], token: null },
      {
        kind: 'createRows',
        rows: [
          {
            id: 'r0',
            parent: 't2',
            key: 'b',
            values: { type: 'mark', shape: shapesFor(use, { type: 'mark' }).path([2, 2], [3, 3]) },
          },
        ],
      },
    ],
  },
  {
    name: 'writes a shape of another form and the values of every column in place',
    operations: (use, shapes) => [
      create(row('r0', 't0', 'a', shapes.path([0, 0], [1, 1]))),
      // The same form: written in place
      {
        kind: 'writeRow',
        id: 'r0',
        values: { shape: shapes.path([2, 0], [3, 1]) },
      },
      // Another depth
      {
        kind: 'writeRow',
        id: 'r0',
        values: {
          shape: shapes.area(
            [
              [0, 0],
              [4, 0],
              [4, 4],
            ],
            [[1, 1]],
          ),
        },
      },
      {
        kind: 'writeRow',
        id: 'r0',
        values: {
          look: { tone: 2, line: 'thin' },
          ...(use.dimensions?.column === 'look' && {
            shape: shapesFor(use, { type: 'plain', look: { tone: 2 } }).dot(1, 2),
          }),
        },
      },
      { kind: 'writeRow', id: 'r0', values: { attrs: { n: undefined, s: 'v' } } },
      {
        kind: 'writeRow',
        id: 'r0',
        values: {
          type: 'mark',
          pinned: true,
          ...(use.dimensions?.column === 'type' && {
            shape: shapesFor(use, { type: 'mark', look: { tone: 2 } }).path([1, 2], [3, 4]),
          }),
        },
      },
    ],
  },
  {
    name: 'takes in a block of rows built among the rows written',
    operations: (_, shapes) => [
      {
        kind: 'createGroup',
        id: 'g1',
        handle: 1001,
        table: 't0',
        key: 'b',
        flags: { hidden: true, pinned: false },
      },
      create(row('r0', 't0', 'a', shapes.dot(0, 0))),
      {
        kind: 'addBlock',
        table: 't0',
        rows: [
          row('r5', 't0', 'ab', shapes.dot(5, 0)),
          row('r6', 'g1', 'a', shapes.dot(6, 0)),
          row('r7', 't0', 'c', shapes.path([7, 0], [7, 1])),
        ],
      },
      { kind: 'deleteRows', ids: ['r5'], token: 0 },
    ],
  },
  {
    name: 'holds rows of every dimensions together, moved, written other dimensions and brought back',
    operations: (use, shapes) => {
      const other = [
        { type: 'note', look: { tone: 0 } },
        { type: 'mark', look: { tone: 2 } },
        { look: null },
      ].map((values, i) => ({
        id: `r${i + 1}`,
        parent: 't0',
        key: `b${i}`,
        values: { ...values, shape: shapesFor(use, values).path([i, 0], [i, 1]) },
      }));
      const flat = { type: 'plain', look: LOOK, shape: shapes.dot(9, 9) };
      return [
        create(row('r0', 't0', 'a', shapes.dot(0, 0)), ...other),
        // Rows of any dimensions go to any table
        { kind: 'writeRow', id: 'r2', parent: 't1', values: {} },
        { kind: 'writeRow', id: 'r0', parent: 't1', values: {} },
        // Kept deleted, and brought back as they were
        { kind: 'deleteRows', ids: ['r1', 'r2', 'r3'], token: 0 },
        { kind: 'restoreRows', ids: ['r1', 'r2'] },
        { kind: 'release', token: 0 },
        // The last rows of a dimension written others
        { kind: 'writeRow', id: 'r1', values: flat },
        { kind: 'writeRow', id: 'r2', values: flat },
        // A row without a shape is written any dimensions
        { kind: 'writeRow', id: 'r1', values: { shape: null } },
        { kind: 'writeRow', id: 'r1', values: { type: 'note', look: { tone: 0 } } },
      ];
    },
  },
  {
    name: 'keeps a group a token keeps, and brings it back as it was',
    operations: () => [
      {
        kind: 'createGroup',
        id: 'g2',
        handle: 1002,
        table: 't0',
        key: 'a',
        flags: { hidden: true, pinned: true },
      },
      { kind: 'deleteGroup', id: 'g2', handle: 1002, token: 0 },
      { kind: 'restoreGroup', id: 'g2', handle: 1002 },
      { kind: 'deleteGroup', id: 'g2', handle: 1002, token: null },
    ],
  },
];

/**
 * The tables written and read with a shape per row and with the shapes as columns, side by side:
 * what the columns read, which throws when it is not what a shape per row reads
 */
function bothShapesSubject(use: ModelUse): ModelSubject {
  const values = tablesSubject(use);
  const columns = tablesSubject(use, { shapes: 'columns' });
  return {
    apply(operation) {
      values.apply(operation);
      columns.apply(operation);
    },
    settle() {
      values.settle();
      columns.settle();
    },
    read() {
      const read = columns.read();
      const difference = firstDifference(values.read(), read);
      if (difference) throw new Error(`the columns read otherwise: ${difference}`);
      return read;
    },
  };
}

/** The seeds of the sequences made from them, and their length */
const SEEDS = Array.from({ length: 100 }, (_, i) => i + 1);
const SEQUENCE_LENGTH = 150;
/** The time the seeds of one test are given (they run beside the other tests) */
const SEEDS_TIMEOUT = 60_000;

describe('the tables against their reference model', () => {
  // Small pages, so that the rows of a sequence make many (see the harness of the versions)
  const before = { ...pageWork };
  beforeAll(() => {
    Object.assign(pageWork, SMALL_PAGES);
  });
  afterAll(() => {
    Object.assign(pageWork, before);
  });

  for (const use of USES) {
    describe(`in ${use.name}`, () => {
      for (const sequence of SEQUENCES) {
        it(sequence.name, () => {
          const { failure } = runModelOperations(
            use,
            sequence.operations(use, shapesFor(use)),
            tablesSubject,
          );
          expect(failure).toBeNull();
        });
      }

      it(
        'answers as the model in the sequences of the seeds',
        () => {
          const failed: number[] = [];
          for (const seed of SEEDS) {
            const steps = randomModelSteps(seed, SEQUENCE_LENGTH);
            if (runModelSteps(use, steps, tablesSubject) === null) continue;
            failed.push(seed);
            if (process.env.KASANE_MODEL_REPORT) {
              const short = shrinkModelSteps(
                steps,
                (candidate) => runModelSteps(use, candidate, tablesSubject) !== null,
              );
              const failure = runModelSteps(use, short, tablesSubject);
              process.stdout.write(`${use.name} ${seed}: ${JSON.stringify({ failure, short })}\n`);
            }
          }
          expect(failed).toEqual([]);
        },
        SEEDS_TIMEOUT,
      );

      it(
        'reads and writes the shapes as columns as a shape per row, in the sequences of the seeds',
        () => {
          const failed: Array<{ seed: number; reason: string }> = [];
          for (const seed of SEEDS) {
            const failure = runModelSteps(
              use,
              randomModelSteps(seed, SEQUENCE_LENGTH),
              bothShapesSubject,
            );
            if (failure) failed.push({ seed, reason: failure.reason });
          }
          expect(failed).toEqual([]);
        },
        SEEDS_TIMEOUT,
      );
    });
  }

  it('reads what a sequence written by hand leaves', () => {
    const use = USES[0];
    const { failure, last } = runModelOperations(
      use,
      SEQUENCES[1].operations(use, shapesFor(use)),
      tablesSubject,
    );
    expect(failure).toBeNull();
    expect(last.tables.t0).toEqual([{ row: 'r0' }]);
    expect(last.tables.t1).toEqual([{ group: 'g0', members: ['r2', 'r1', 'r3'] }]);
    expect(last.rows.r3).toMatchObject({ table: 't1', group: 'g0' });
  });

  it('tells the rows a token let go of kept', () => {
    const use = USES[1];
    const { failure, last } = runModelOperations(
      use,
      SEQUENCES[2].operations(use, shapesFor(use)),
      tablesSubject,
    );
    expect(failure).toBeNull();
    expect(last.released).toEqual(['r1']);
    expect(last.rows.r1).toMatchObject({ table: 't1', type: 'note' });
  });
});
