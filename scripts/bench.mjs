// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Measures the package built, for the figures of docs/performance.md: the time of the common
 * operations on one table, and the memory the table holds. A row is a rectangle of 5 points with a
 * kind (one of 8) and an object of two keys. Each figure is the median of the rounds, after one
 * round that is not counted.
 *
 * Usage: npm run build && node --expose-gc scripts/bench.mjs [rows...]   (1000 10000 when absent)
 */

import { cpus } from 'node:os';
import { createPageBuilder, createRowValues, createTables } from '@sakuzu/kasane';
import { byteColumnFromStrings } from '@sakuzu/tabane/columns';

const ROUNDS = 5;
const SAMPLE = 1000;
const columns = { outline: 'shape', kind: 'value', data: 'struct' };
const { gc } = globalThis;
if (!gc) throw new Error('run it with node --expose-gc');

const args = process.argv.slice(2).map(Number);
if (args.some((n) => !Number.isInteger(n) || n < SAMPLE))
  throw new Error(`the rows are counts of ${SAMPLE} or more`);
const counts = args.length > 0 ? args : [1000, 10_000];

const keyOf = (i) => String(i).padStart(8, '0');
/** The rectangles stand in a square grid, 10 apart */
const outlineOf = (i, side) => {
  const x = (i % side) * 10;
  const y = Math.floor(i / side) * 10;
  return {
    name: 'polygon',
    depth: 2,
    points: [
      [
        [x, y],
        [x + 8, y],
        [x + 8, y + 5],
        [x, y + 5],
        [x, y],
      ],
    ],
  };
};
const kindOf = (i) => `kind-${i % 8}`;
const dataOf = (i) => ({ height: (i % 40) / 10, label: `item ${i}` });

/** The bytes in use after a collection: the heap and the buffers outside it */
function bytesInUse() {
  gc();
  gc();
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return heapUsed + arrayBuffers;
}

/** One round: the milliseconds of each operation, and the bytes a row takes in a table */
function round(count) {
  const times = {};
  const timed = (name, run) => {
    const start = performance.now();
    const result = run();
    times[name] = performance.now() - start;
    return result;
  };
  const side = Math.ceil(Math.sqrt(count));
  const index = Array.from({ length: count }, (_, i) => i);

  const before = bytesInUse();
  const pages = timed('build the pages (a Worker can do this)', () => {
    const builder = createPageBuilder({ columns });
    for (const i of index) {
      builder.addRow({
        id: `item-${i}`,
        key: keyOf(i),
        values: { outline: outlineOf(i, side), kind: kindOf(i), data: dataOf(i) },
      });
    }
    return builder.finish();
  });
  const { tables, writer } = createTables({ columns });
  timed('add the pages', () => writer.addPages('t', pages));
  pages.length = 0;
  const bytesPerRow = (bytesInUse() - before) / count;

  const table = tables.get('t');
  const all = table.listRowRefs(0, count);
  const step = Math.floor(count / SAMPLE);
  const some = Int32Array.from({ length: SAMPLE }, (_, i) => all[i * step]);
  // A box that a tenth of the rows meet
  const edge = side * 10 * Math.sqrt(0.1);
  for (const name of [
    'find the rows of a box (a tenth of them), the first time',
    'find them again',
  ])
    timed(name, () => table.listVisibleRowRefs([0, 0, edge, edge]));
  timed(`read 3 fields of ${SAMPLE} rows`, () =>
    tables.readValues(some, ['outline', 'kind', 'data:height']),
  );
  timed(`write 1 value of ${SAMPLE} rows`, () =>
    writer.writeRows(
      createRowValues({ rows: some, fields: new Map([['data:height', index.slice(0, SAMPLE)]]) }),
    ),
  );
  timed(`move ${SAMPLE} rows`, () =>
    writer.writeRows(
      createRowValues({
        rows: some,
        fields: new Map([
          ['outline', Array.from({ length: SAMPLE }, (_, i) => outlineOf(i * step + 1, side))],
        ]),
      }),
    ),
  );
  timed('rebuild the pages after these writes', () => writer.rebuildPages());

  const written = createTables({ columns });
  timed('write every row by writeRows instead', () =>
    written.writer.writeRows(
      createRowValues({
        rows: written.writer.allocateRowRefs(byteColumnFromStrings(index.map((i) => `item-${i}`))),
        fields: new Map([
          ['parent', index.map(() => 't')],
          ['key', index.map(keyOf)],
          ['outline', index.map((i) => outlineOf(i, side))],
          ['kind', index.map(kindOf)],
          ['data:height', index.map((i) => dataOf(i).height)],
          ['data:label', index.map((i) => dataOf(i).label)],
        ]),
      }),
    ),
  );
  timed('and rebuild the pages', () => written.writer.rebuildPages());
  return { times, bytesPerRow };
}

const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

console.log(`Node ${process.version}, ${cpus()[0]?.model}`);
for (const count of counts) {
  round(count);
  const rounds = Array.from({ length: ROUNDS }, () => round(count));
  console.log(`\n${count} rows`);
  console.log(`  bytes per row: ${Math.round(median(rounds.map((r) => r.bytesPerRow)))}`);
  for (const name of Object.keys(rounds[0].times))
    console.log(`  ${name}: ${median(rounds.map((r) => r.times[name])).toFixed(1)} ms`);
}
