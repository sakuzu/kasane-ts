# kasane-ts

[日本語](README.ja.md)

The implementation in TypeScript of [Kasane](https://github.com/sakuzu/kasane), which holds rows as
tables of columns in memory: for programs that show, search and edit many thousands of rows on a
device. What Kasane is, and when to use something else, is said
[there](https://github.com/sakuzu/kasane#readme).

It depends on [`@sakuzu/tabane`](https://github.com/sakuzu/tabane-ts) and
[`rbush`](https://github.com/mourner/rbush).

## Install

```sh
npm install @sakuzu/kasane @sakuzu/tabane
```

It runs in Node 22 or later, and in pages of the web and their Workers, as an ES module of ES2020.
The code needs no build step, and the package has its types.

## A first program

```ts
import { createRowValues, createTables, type RowField } from '@sakuzu/kasane';
import { byteColumnFromStrings } from '@sakuzu/tabane/columns';

// Name the columns once, for every table
const { tables, writer } = createTables({
  columns: { outline: 'shape', kind: 'value', data: 'struct' },
});

// Write two rows of the table 'floor-1': a parent (the table), a key (the order), and values
const rows = writer.allocateRowRefs(byteColumnFromStrings(['wall', 'lamp']));
writer.writeRows(
  createRowValues({
    rows,
    fields: new Map<RowField, unknown[]>([
      ['parent', ['floor-1', 'floor-1']],
      ['key', ['a', 'b']],
      [
        'outline',
        [
          { name: 'line', depth: 1, points: [[0, 0], [4.5, 0]] },
          { name: 'point', depth: 0, points: [9, 1] },
        ],
      ],
      ['kind', ['brick', 'desk']],
      ['data:height', [2.4, undefined]], // a key of a struct column; undefined is no value
    ]),
  }),
);
writer.rebuildPages(); // take the new rows into pages; a program with a screen gives a budgetMs

// Find rows by a box, and read their values
const found = tables.get('floor-1')?.listVisibleRowRefs([0, 0, 5, 5]) ?? new Int32Array(0);
console.log(found.length); // 1
const read = tables.readValues(found, ['kind', 'data:height']);
console.log(read.fields.get('kind')); // ['brick']

// Change one value of one row, and learn what changed
const change = writer.writeRows(
  createRowValues({ rows: found, fields: new Map([['data:height', [3]]]) }),
);
console.log(change.rows.tables.get('floor-1')?.fields); // Set { 'data:height' }
```

## Documents

- [Using kasane-ts](docs/usage.md): write and read rows, order, group and delete them, and build pages
  in a Worker
- [Drawing the rows](docs/render.md): read the pages as they are, and draw again only what changed
- [Performance](docs/performance.md): the time and the memory to expect, and how to measure them
- [The reference of the API](https://sakuzu.github.io/kasane-ts/)
- [A guide to Kasane](https://github.com/sakuzu/kasane/blob/main/GUIDE.md), and its
  [specification](https://github.com/sakuzu/kasane/blob/main/SPEC.md)

## The two entry points

- `@sakuzu/kasane` has the tables, their values, and the building of pages in a Worker
- `@sakuzu/kasane/render` has what a side that draws needs: the pages, their columns and their marks.
  It is experimental, and may change in a minor release

## Limits

- The rows have at most one `shape` column, one `struct` column and 7 `flag` columns, and any
  number of `value` columns, one of them at most with `dictionary: 'tables'`
- A row has up to 13 bits of state of your own (those of rows, of groups and
  of `valueStates` together)
- Points are nested 0 to 3 deep, and have 2 to 4 numbers. Objects and arrays in values nest at most
  32 deep
- The rows of one read or write of shapes as columns have at most 32,767 forms (a name and a depth
  each)
- Groups do not nest: a group is in a table, and a row in a table or in a group
- Everything is in memory. Nothing is saved, and nothing is sent

## Errors

What Kasane refuses, it refuses with a `KasaneError`, whose `code` is `invalidInput`, `notFound`,
`alreadyExists`, `invalidState` or `unsupportedFormat`. A write that throws changed nothing.

## Versions

The package follows semantic versioning, and [CHANGELOG.md](CHANGELOG.md) records the changes. The
promise covers `@sakuzu/kasane`; depend on one minor version (`~1.0.0`) if you use
`@sakuzu/kasane/render`. Build pages and merge them, in a Worker or not, with the same version as the
tables that take them.

## Development

```sh
npm install
npm run typecheck
npm run lint
npm test
npm run build
npm run check:documents
```

The tests compare the tables with a model of Kasane written apart (`src/test-support/kasane-model/`)
over random writes.

To report a problem, see [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

Copyright 2026 SAKAIDA Atsushi. Licensed under the Apache License 2.0 ([LICENSE](LICENSE)).
