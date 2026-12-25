# Performance

[日本語](performance.ja.md)

These figures say what to expect of the common operations. They are not promises: they change with
the machine, the values of your rows and the version of the package. Measure your own rows before you
decide by them.

## What was measured

One table in one thread, with `@sakuzu/kasane` 1.0.0 on Node 24.24 and an Apple M3 Max. A row is a
rectangle of 5 points, a text (one of 8) and an object of two keys. Each figure is the median of 5
rounds, after one round that is not counted.

## The time of an operation

In a table of 10,000 rows:

- Build the pages with `createPageBuilder`: 25 ms. A Worker can do this
- Take the pages into the table with `addPages`: 9 ms
- Write the same rows with `writeRows` instead: 25 ms, and 29 ms to rebuild the pages
- Find the rows of a box that a tenth of the rows meet: 9 ms the first time, 0.2 ms after that
- Read 3 fields of 1,000 rows: 0.9 ms
- Write one value of 1,000 rows: 1.4 ms
- Move 1,000 rows, that is, write their shapes: 2.9 ms
- Rebuild the pages after these writes: 1.2 ms

In a table of 1,000 rows, where the last three write every row of the table:

- Build the pages: 3.4 ms, and 1.4 ms to take them into the table
- Find the rows of a box: 1.3 ms the first time, 0.1 ms after that
- Write one value of every row: 1.4 ms
- Move every row: 3.1 ms
- Rebuild the pages after these writes: 8.8 ms

`rebuildPages` takes a budget in milliseconds, so that a program with a screen can spread the work
over its frames.

## The memory of a row

A row of this table takes about 270 bytes at 10,000 rows, and 340 bytes at 1,000. This counts the
heap of JavaScript and the typed arrays, just after the pages were taken in.

## Measure it yourself

In a clone of this repository:

```sh
npm ci
npm run build
node --expose-gc scripts/bench.mjs
```

It measures tables of 1,000 and 10,000 rows. Name other counts after the script, such as
`scripts/bench.mjs 50000`.
