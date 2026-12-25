# Using kasane-ts

[日本語](usage.ja.md)

This document shows how to make tables, write and read rows, order and group them, delete them and
put them back, and build pages in a Worker. The pieces of code follow each other and make one
program for Node 22 or later. The [README of Kasane](https://github.com/sakuzu/kasane#readme) says
what tables, pages and the delta are. To draw the rows, see [Drawing the rows](render.md).

## Make the tables

```ts
import { Worker } from 'node:worker_threads';
import {
  createPageBuilder,
  createRowValues,
  createTables,
  ITEM_GROUP,
  KasaneError,
  type Page,
  type RowField,
  type RowValues,
  type TableColumns,
} from '@sakuzu/kasane';
import { byteColumnFromStrings } from '@sakuzu/tabane/columns';

const HIDDEN = 0b1; // a bit of rows
const HIDDEN_GROUP = 0b10; // a bit of groups, above those of rows

const columns = {
  outline: 'shape', // points, with a name and a depth
  locked: 'flag', // set or not
  kind: 'value', // one value per row
  data: 'struct', // an object per row, held as a column per key
} as const satisfies TableColumns;

const { tables, writer } = createTables({
  columns,
  rowStateBitCount: 1, // how many bits of state rows have: the lowest ones
  hiddenMask: HIDDEN | HIDDEN_GROUP, // the bits that leave a row out of the visible rows
  onRelease: (rows) => writer.forgetIds(rows), // see "Delete, and put back"
});
```

`tables` reads and `writer` writes. Hand `tables` out to every part that reads, and keep `writer` in
the one part that writes.

The columns are the same for every table. The rows hold at most one `shape` column, one `struct`
column and seven `flag` columns, and any number of `value` columns.

## Write rows

A row is written by its reference, a number the tables give to an id. `allocateRowRefs` gives the
references of ids, new or known. It takes the ids as one column of bytes, which
`byteColumnFromStrings` makes.

```ts
const refsOf = (ids: string[]) => writer.allocateRowRefs(byteColumnFromStrings(ids));

const count = 10_000;
const ids = Array.from({ length: count }, (_, i) => `wall-${i}`);
const rows = refsOf(ids);
writer.writeRows(
  createRowValues({
    rows,
    fields: new Map<RowField, unknown[]>([
      ['parent', ids.map(() => 'floor-1')], // the table
      ['key', ids.map((_, i) => String(i).padStart(6, '0'))], // the order in it
      ['outline', ids.map((_, i) => ({ name: 'line', depth: 1, points: [[i, 0], [i, 3]] }))],
      ['kind', ids.map((_, i) => (i % 2 ? 'brick' : 'wood'))],
      ['data:height', ids.map(() => 2.4)], // a key of the struct column
    ]),
  }),
);
```

A new row needs its `parent` (the id of its table) and its `key`. The rows of a table are in the
order of their keys, compared byte by byte. To put a row between two others, give it a key between
theirs. When rows are moved by hand, make all the keys with a package such as
[fractional-indexing](https://www.npmjs.com/package/fractional-indexing), the first ones too:

```js
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';

const keys = generateNKeysBetween(null, null, 100); // the keys of 100 new rows
const between = generateKeyBetween(keys[4], keys[5]); // a key between two of them
```

The key a row has is read with `readValues`, as the field `key`. The numbers written here are enough
for rows that stay in their order.

`writeRows` writes only the rows and the fields given, and returns what changed:

```ts
const wall = rows.subarray(7, 8);
const { rows: change } = writer.writeRows(
  createRowValues({ rows: wall, fields: new Map([['data:height', [3]]]) }),
);
console.log(change.tables.get('floor-1')?.updated); // the row
console.log(change.tables.get('floor-1')?.fields); // Set { 'data:height' }
```

`undefined` takes a value off a row. A `flag` is set by `true`, and lowered by `false` or `undefined`.
When one write gives each row other fields, select the rows of a field with `selected`
([RowValues](https://sakuzu.github.io/kasane-ts/interfaces/index.RowValues.html)).

A write that throws changed nothing:

```ts
try {
  writer.writeRows(createRowValues({ rows: wall, fields: new Map([['color', ['red']]]) }));
} catch (error) {
  console.log((error as KasaneError).code); // 'invalidInput': no such column
}
```

## Rebuild the pages

New rows are readable at once, and wait beside the pages. Rebuild the pages after you write, a few
milliseconds at a time:

```ts
let rebuilding = false;
const rebuildSoon = () => {
  if (rebuilding) return;
  rebuilding = true;
  setTimeout(() => {
    rebuilding = false;
    if (writer.rebuildPages({ budgetMs: 8 })) rebuildSoon();
  });
};
rebuildSoon();
```

In a script nobody waits for, `writer.rebuildPages()` does all the work at once. A program that
draws rebuilds the pages in its frames instead ([Drawing the rows](render.md)).

## Read rows

By id, by place in the order, and by a box:

```ts
const floor = tables.get('floor-1');
if (!floor) throw new Error('the table holds no rows');

const row = tables.getRowRef('wall-7'); // undefined for an id not there, or deleted
console.log(row !== undefined && tables.getRowId(row)); // 'wall-7'
console.log(floor.rowCount); // 10000
console.log(floor.listRowRefs(0, 100).length); // the first 100 rows
console.log(floor.listVisibleRowRefs([10, 0, 20, 5]).length); // 11: the walls at x 10 to 20
```

`listRowRefs` counts the places of deleted rows still held, as `rowCountWithDeleted` does. For a list
on a screen, use `listItems`, shown under [Group rows](#group-rows).

The values of rows, of the fields you name:

```ts
const read = tables.readValues(wall, ['outline', 'kind', 'data:height', 'locked']);
console.log(read.fields.get('kind')); // ['brick']
console.log(read.fields.get('data:height')); // [3]
console.log(read.fields.get('locked')); // [false]
```

What is read of rows that are there can be written back as it is. A `struct` column read as a whole
(`data`) is not written back: read and write its keys. A name that is no column is refused.

Every row of the tables, a batch at a time:

```ts
let brick = 0;
for (const batch of tables.scan({ tableIds: ['floor-1'] })) {
  for (const kind of tables.readValues(batch, ['kind']).fields.get('kind') ?? []) {
    if (kind === 'brick') brick++;
  }
}
console.log(brick); // 5000
```

To read many shapes, ask for them as columns. The points come in one `Float64Array` per form (a name
and a depth), without an array per point:

```ts
const { shapes } = tables.readValues(rows, ['outline'], { shapes: 'columns' });
console.log(shapes?.get('outline')?.forms[0]?.points.length); // 40000
```

## Hide rows

A bit of state is set apart from the values. It is not in `readValues`, and is nothing you would
save:

```ts
writer.setRowStates(wall, HIDDEN, HIDDEN); // the bits to set, then what to set them to
console.log(floor.listVisibleRowRefs([7, 0, 7, 5]).length); // 0
writer.setRowStates(wall, HIDDEN, 0);
```

## Group rows

A group is one item of its table, with a key of its own. Its members stand together at its place.
You number the groups yourself: give a new group a reference not used before, counting up from 1.

```ts
const room = 1; // the reference of the group
writer.writeGroups({
  groups: Int32Array.of(room),
  fields: new Map([
    ['id', ['room-1']],
    ['parent', ['floor-1']], // its table
    ['key', ['000003']], // its place there
  ]),
});
// A row joins a group by its parent
writer.writeRows(
  createRowValues({
    rows: rows.subarray(20, 23),
    fields: new Map([['parent', ['room-1', 'room-1', 'room-1']]]),
  }),
);
console.log(floor.itemCount); // 9998: the rows outside the group, and the group
const items = floor.listItems(0, 5);
console.log(Array.from(items.types).indexOf(ITEM_GROUP)); // where the group is among them
console.log(floor.countGroupMembers(room)); // 3

// Hide the group: its members are hidden with it
writer.setGroupStates(Int32Array.of(room), HIDDEN_GROUP, HIDDEN_GROUP);
console.log(floor.listVisibleRowRefs([20, 0, 22, 5]).length); // 0
writer.setGroupStates(Int32Array.of(room), HIDDEN_GROUP, 0);
```

The lowest `rowStateBitCount` bits are for `setRowStates`, and the bits above, 13 in all, for
`setGroupStates` and `valueStates`. To leave rows and groups out of a list that shows items folded
or filtered, name their bits in the option `unlistedMask`, and read `floor.listed`, which has the
reads of `floor` without them.

A group is an item while it has a member: an empty one is not listed. Deleting a group does not
delete its members or move them out: write them too. A deleted group is known until the pages hold no
row that names it and no token keeps it. To write a group of the same id meanwhile, use the reference
`tables.getGroupRef(id)` gives.

## Delete, and put back

Give a write that deletes rows a token to be able to put them back:

```ts
const gone = rows.subarray(100, 200);
const deletion = (value: 0 | 1) =>
  createRowValues({
    rows: gone,
    fields: new Map(),
    deleted: new Uint8Array(gone.length).fill(value),
  });

const token = writer.createRestoreToken();
writer.writeRows(deletion(1), { restoreToken: token });
console.log(floor.rowCount); // 9900

writer.writeRows(deletion(0)); // the undo: the rows are as they were, where they were
console.log(floor.rowCount); // 10000
writer.release(token); // when no undo needs it any more
```

`release` calls `onRelease` with the rows the token kept that are still deleted. Forget their ids there,
as the options above do: an id not forgotten is kept for as long as the tables are.

Nothing keeps a row deleted without a token, and `onRelease` is not called for it. Forget its id
yourself, and the row goes when its page is rebuilt:

```ts
const dropped = writer.writeRows(
  createRowValues({
    rows: rows.subarray(200, 210),
    fields: new Map(),
    deleted: new Uint8Array(10).fill(1),
  }),
);
for (const { deleted } of dropped.rows.tables.values()) writer.forgetIds(deleted);
```

The reference of a forgotten row is given again to a new one, so drop the references you keep of it.

## Undo changes of rows

One function undoes a creation, a change, a move and a deletion of rows alike. It reads the rows
before it writes them. The undo of a creation is a deletion, so every write has the token:

```ts
const undoToken = writer.createRestoreToken();

/** Writes values, and gives what undoes them: to be given to it again */
function writeUndoable(values: RowValues): RowValues {
  const fields = [...values.fields.keys()];
  const before = tables.readValues(values.rows, [...fields, 'deleted']);
  const parents = tables.readValues(values.rows, ['parent']).fields.get('parent') ?? [];
  writer.writeRows(values, { restoreToken: undoToken });
  // A row that was not there has no values to put back: it is only deleted
  const there = Uint8Array.from(parents, (parent) => (parent === undefined ? 0 : 1));
  return { ...before, selected: new Map(fields.map((field) => [field, there])) };
}

const door = refsOf(['door']);
const undoOfDoor = writeUndoable(
  createRowValues({
    rows: door,
    fields: new Map([['parent', ['floor-1']], ['key', ['000007a']], ['kind', ['oak']]]),
  }),
);
const redoOfDoor = writeUndoable(undoOfDoor);
console.log(tables.getRowRef('door')); // undefined
writeUndoable(redoOfDoor);
console.log(tables.readValues(door, ['kind']).fields.get('kind')?.[0]); // 'oak'
```

One token may serve many writes: release it when the whole stack of undos is dropped. To drop the
oldest steps alone, use a token per step, and write the undo and the redo of the step with it too.

What the function does not do:

- It does not read shapes given as columns (`shapes`). Give them in `fields`
- It does not write groups. Undo those apart, and delete a group with a token, so that it is there
  when its rows come back
- To write a deleted row again, give `deleted` of 0. Written without `deleted`, the row is made anew
  of the fields given alone, and what it held before is gone

## Build pages in a Worker

To open many rows without stopping the main thread, build their pages in a Worker, and add them. The
columns are moved, not copied.

The Worker, `worker.ts`:

```ts
// file: worker.ts
import { parentPort } from 'node:worker_threads';
import { createPageBuilder, transferList } from '@sakuzu/kasane';

parentPort?.on('message', ({ columns, count }) => {
  const builder = createPageBuilder({ columns });
  for (let i = 0; i < count; i++) {
    builder.addRow({
      id: `chair-${i}`,
      key: String(i).padStart(6, '0'),
      values: { outline: { name: 'point', depth: 0, points: [i, 1] }, data: { legs: 4 } },
    });
  }
  const pages = builder.finish();
  parentPort?.postMessage(pages, transferList(pages));
});
```

The program:

```ts
const worker = new Worker(new URL('./worker.js', import.meta.url));
const pages = await new Promise<Page[]>((resolve, reject) => {
  worker.once('message', resolve);
  worker.once('error', reject);
  worker.postMessage({ columns, count: 5000 });
});
await worker.terminate();
writer.addPages('floor-2', pages);
console.log(tables.get('floor-2')?.rowCount); // 5000
```

In a page of the web, the Worker is `new Worker(url, { type: 'module' })`, and it receives and sends
with `onmessage` and `postMessage`.

For rows in groups, name each group in the builder (the option `groups`), and write the same groups,
with the same references and keys, by `writeGroups` before `addPages`.

If you declare `rowDimensions` or a `coordinateSystem`, give the same to the builder of the Worker.

The tables can hand their own large rebuilds to a Worker too, by the option `worker`. Most programs
do not need it: a rebuild in slices of a few milliseconds does not stop the main thread
([TablesWorker](https://sakuzu.github.io/kasane-ts/interfaces/index.TablesWorker.html)).

## Points of more dimensions

The points of a row are of x and y, unless you say otherwise: Kasane never guesses it from the
points. Name the `value` column that tells, and give the dimensions of each of its values:

```ts
const drawing = createTables({
  columns: { path: 'shape', axes: 'value' },
  rowDimensions: {
    column: 'axes',
    getDimensions: (axes) => (axes === 'height' ? 'xyz' : 'xy'),
  },
});
const pageBuilder = createPageBuilder({
  columns: { path: 'shape', axes: 'value' },
  rowDimensions: {
    column: 'axes',
    getDimensions: (axes) => (axes === 'height' ? 'xyz' : 'xy'),
  },
});
pageBuilder.addRow({
  id: 'rope',
  key: 'a',
  values: { axes: 'height', path: { name: 'line', depth: 1, points: [[0, 0, 2], [1, 0, 1.5]] } },
});
drawing.writer.addPages('ropes', pageBuilder.finish());
console.log(drawing.tables.get('ropes')?.rowCount); // 1
```

The four are `xy`, `xyz`, `xym` and `xyzm`.
