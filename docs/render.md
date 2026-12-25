# Drawing the rows

[日本語](render.ja.md)

`@sakuzu/kasane/render` gives the side that draws what `@sakuzu/kasane` keeps to itself: the pages,
their columns as they are, and the marks that say what changed. This document shows how to use it.
The pieces of code follow each other and make one program for Node 22 or later; it draws into a list
of strings, where yours fills buffers of a GPU or draws on a canvas.

The entry is experimental: it may change in a minor release. Depend on one minor version of the
package (`~1.0.0`) when you use it.

You need it when you draw many rows in every frame. To draw a few hundred,
`tables.get(id).listVisibleRowRefs(bbox)` and `tables.readValues` are enough, and stay the same
until the next major version.

## Make the tables

```ts
import { createRowValues, createTables, type RowField } from '@sakuzu/kasane';
import {
  geometryAt,
  listPages,
  type RowGroup,
  STATE_DELETED,
  STATE_DELTA,
  STATE_WAIT,
  type TableWorkBudget,
} from '@sakuzu/kasane/render';
import { byteColumnFromStrings } from '@sakuzu/tabane/columns';

const HIDDEN = 0b1;
const { tables, writer } = createTables({
  columns: { place: 'shape', color: 'value' },
  rowStateBitCount: 1,
  hiddenMask: HIDDEN,
});
const pages = listPages(tables);

const ids = Array.from({ length: 10_000 }, (_, i) => `dot-${i}`);
const rows = writer.allocateRowRefs(byteColumnFromStrings(ids));
```

## Give each write a mark

The write mark is a number that goes up. Set it before the writes of a frame, and Kasane stamps it
on the rows written and on their pages:

```ts
let mark = 0;
const write = (work: () => void) => {
  pages.setWriteMark(++mark);
  work();
};

write(() =>
  writer.writeRows(
    createRowValues({
      rows,
      fields: new Map<RowField, unknown[]>([
        ['parent', ids.map(() => 'dots')],
        ['key', ids.map((_, i) => String(i).padStart(6, '0'))],
        ['place', ids.map((_, i) => ({ name: 'dot', depth: 0, points: [i, i / 2] }))],
        ['color', ids.map((_, i) => (i % 2 ? 'red' : 'blue'))],
      ]),
    }),
  ),
);
```

## Do the work of the tables in each frame

The pages are rebuilt a little in each frame. A budget says how much:

```ts
function budgetOf(ms: number): TableWorkBudget {
  const deadline = performance.now() + ms;
  let first = true;
  return {
    canStep: () => first || performance.now() < deadline,
    step: (work) => {
      first = false;
      return work(deadline);
    },
  };
}

/** The work of a frame; true when another frame is needed for it */
function advance(): boolean {
  const budget = budgetOf(4);
  pages.rebuild(budget);
  pages.swap();
  if (pages.hasQueuedBlocks) pages.advanceQueuedBlocks(budget);
  return pages.hasPendingWork;
}
```

A few new rows are in the delta at once, and drawn from there. Many are drawn from the frame their
pages are taken in, a few frames after the write; `tables` reads them all at once. Ask for a frame
when work starts to wait: `pages.onPendingWork(listener)` tells it.

## Draw the pages

A page is a `RowGroup`: its columns (`data`), the state of its rows (`state`), and the mark of the
last write to it (`mark`). Keep what you make of a page by the `RowGroup` itself, with the numbers
it was made at, and make it again when one of them changed:

```ts
interface Made {
  mark: number;
  stateVersion: number;
  drawn: string[];
}
const made = new WeakMap<RowGroup, Made>();
let remade = 0;

// A row not to be drawn from here: hidden, deleted, or read from another place
const SKIP = HIDDEN | STATE_DELETED | STATE_DELTA | STATE_WAIT;

function drawnOf(group: RowGroup, skip: number, gone?: Uint8Array): string[] {
  const old = made.get(group);
  // Which rows of a part of the delta are gone has no mark of its own: it is made again each time
  if (!gone && old?.mark === group.mark && old.stateVersion === group.stateVersion) {
    return old.drawn;
  }
  remade++;
  const drawn: string[] = [];
  for (let row = 0; row < group.data.length; row++) {
    if (group.state[row] & skip || gone?.[row]) continue;
    const at = geometryAt(group, row); // where its points are, what was written in place included
    if (!at) continue; // no shape
    const v = at.reader.vertexStart(at.at) * at.reader.stride;
    drawn.push(`${at.reader.coords[v]},${at.reader.coords[v + 1]}`);
  }
  made.set(group, { mark: group.mark, stateVersion: group.stateVersion, drawn });
  return drawn;
}

function draw(): string[] {
  const table = pages.rowTable('dots');
  if (!table) return [];
  const out: string[] = [];
  for (let i = 0; i < table.groupCount; i++) out.push(...drawnOf(table.groupAt(i), SKIP));
  // The rows changed since their page was built, in parts that are read as pages are
  for (const part of table.delta.parts) {
    out.push(...drawnOf(part.group, HIDDEN | STATE_DELETED, part.gone));
  }
  return out;
}
```

`geometryAt` gives the reader of the form of the row and its place there. The points are in
`reader.coords`, `reader.stride` numbers each, from `reader.vertexStart(at)` to
`reader.vertexStart(at + 1)`.

A frame does the work, then draws:

```ts
while (advance()); // yours waits for the next frame between two calls
console.log(draw().length); // 10000
console.log(remade === pages.rowTable('dots')?.groupCount); // true

// One dot moves: its page alone is made again
remade = 0;
write(() =>
  writer.writeRows(
    createRowValues({
      rows: rows.subarray(0, 1),
      fields: new Map([['place', [{ name: 'dot', depth: 0, points: [5, 5] }]]]),
    }),
  ),
);
console.log(draw()[0]); // '5,5'
console.log(remade); // 1

// A color its page does not hold: the row goes to the delta, then into the page rebuilt
write(() =>
  writer.writeRows(
    createRowValues({ rows: rows.subarray(0, 1), fields: new Map([['color', ['green']]]) }),
  ),
);
console.log(draw().length); // 10000: one of them from the delta
while (advance());
console.log(draw().length); // 10000
```

A page rebuilt is another `RowGroup`, so a `WeakMap` drops what was made of the old one. Do not tell
pages apart by `handle` alone: a page that takes the place of one page takes its handle too, and may
have the same `mark` and `stateVersion`. When you must let go of what you keep (a buffer of a GPU),
keep it in a `Map` by the `RowGroup`, and look through it after each drawing:

```ts
const buffers = new Map<RowGroup, { release(): void }>(); // of pages and of parts of the delta
function releaseGone(): void {
  const drawn = new Set<RowGroup>();
  const table = pages.rowTable('dots');
  for (let i = 0; i < (table?.groupCount ?? 0); i++) if (table) drawn.add(table.groupAt(i));
  for (const part of table?.delta.parts ?? []) drawn.add(part.group);
  for (const [group, buffer] of buffers) {
    if (drawn.has(group)) continue;
    buffer.release();
    buffers.delete(group);
  }
}
releaseGone();
```

The parts of the delta are drawn over the pages here, which is right when the rows do not overlap or
their order does not show. To draw each row of the delta at its place in the order,
`rowTable.partPlaces(part)` gives between which rows of the pages it stands.

## The rest of the entry

- `pageValue(column, row)` reads a `value` column of a page: an object is made once per different
  value, shared and frozen
- `pages.searchRowBoxes` finds the rows whose box meets a box, with the page of each, for a
  hit test
- `pages.walkItems(tableId)` goes over the items of a table in their order
- `pages.onRowsWritten`, `onDeltaChanged` and `onTouched` tell what was written, so that a buffer
  can be patched, and no page is made again
- `pages.attachReceiver` lets a drawing that uploads to a GPU hold back a page rebuilt until its
  buffers are there

The [reference of the API](https://sakuzu.github.io/kasane-ts/modules/render.html) lists all of it.
