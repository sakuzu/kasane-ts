# kasane-ts の使い方

[English](usage.md)

この文書では、表の作り方、行の書き方と読み方、並べ方とグループの作り方、消し方と戻し方、Worker での
ページの作り方を説明します。コードは上から順につながり、Node 22 以降で動く 1 つのプログラムになります。
表、ページ、delta が何かは、[Kasane の README](https://github.com/sakuzu/kasane/blob/main/README.ja.md)
にあります。行を画面に描く方法は、[行を描く](render.ja.md) にあります。

## 表を作る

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

const HIDDEN = 0b1; // 行のビット
const HIDDEN_GROUP = 0b10; // グループのビット。行のビットより上を使う

const columns = {
  outline: 'shape', // 点。名前と深さを持つ
  locked: 'flag', // 立っているか、いないか
  kind: 'value', // 行ごとに 1 つの値
  data: 'struct', // 行ごとに 1 つのオブジェクト。項目ごとの列として持つ
} as const satisfies TableColumns;

const { tables, writer } = createTables({
  columns,
  rowStateBitCount: 1, // 行の状態に使うビットの数。下から数える
  hiddenMask: HIDDEN | HIDDEN_GROUP, // 見える行から外すビット
  onRelease: (rows) => writer.forgetIds(rows), // 「消して戻す」を参照
});
```

`tables` は読む側、`writer` は書く側です。`tables` は、読む所のどこに渡してもかまいません。`writer` は、
書く 1 か所だけが持つようにしてください。

列は、全部の表で同じです。`shape` の列と `struct` の列は 1 つずつ、`flag` の列は 7 つまで持てます。
`value` の列の数に決まりはありません。

## 行を書く

行は参照で名指します。参照は、表が id に付ける番号です。`allocateRowRefs` に id を渡すと、参照が返り
ます。新しい id でも、知っている id でもかまいません。id は、バイト列の 1 つの列として渡します。この列は
`byteColumnFromStrings` で作れます。

```ts
const refsOf = (ids: string[]) => writer.allocateRowRefs(byteColumnFromStrings(ids));

const count = 10_000;
const ids = Array.from({ length: count }, (_, i) => `wall-${i}`);
const rows = refsOf(ids);
writer.writeRows(
  createRowValues({
    rows,
    fields: new Map<RowField, unknown[]>([
      ['parent', ids.map(() => 'floor-1')], // 表
      ['key', ids.map((_, i) => String(i).padStart(6, '0'))], // 表の中の順
      ['outline', ids.map((_, i) => ({ name: 'line', depth: 1, points: [[i, 0], [i, 3]] }))],
      ['kind', ids.map((_, i) => (i % 2 ? 'brick' : 'wood'))],
      ['data:height', ids.map(() => 2.4)], // struct の列の項目
    ]),
  }),
);
```

新しい行には、`parent` (表の id) と `key` が要ります。表の行は、key をバイトごとに比べた順に並びます。
2 つの行の間に行を入れるには、間の key を付けます。人が行を並べ替えるなら、最初の key から全部を、
[fractional-indexing](https://www.npmjs.com/package/fractional-indexing) のようなパッケージで作って
ください。

```js
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';

const keys = generateNKeysBetween(null, null, 100); // 新しい 100 行の key
const between = generateKeyBetween(keys[4], keys[5]); // 2 つの間の key
```

行の今の key は、`readValues` で `key` という欄を読めば分かります。並び順が変わらない行なら、ここで書いた
ような番号で足ります。

`writeRows` は、渡した行の、渡した欄だけを書きます。何が変わったかを返します。

```ts
const wall = rows.subarray(7, 8);
const { rows: change } = writer.writeRows(
  createRowValues({ rows: wall, fields: new Map([['data:height', [3]]]) }),
);
console.log(change.tables.get('floor-1')?.updated); // その行
console.log(change.tables.get('floor-1')?.fields); // Set { 'data:height' }
```

`undefined` を書くと、行から値を外します。`flag` は `true` で立ち、`false` か `undefined` で下ります。
1 回の書き込みで行ごとに違う欄を書く時は、欄ごとに書く行を `selected` で選びます
([RowValues](https://sakuzu.github.io/kasane-ts/interfaces/index.RowValues.html))。

例外を投げた書き込みは、何も変えていません。

```ts
try {
  writer.writeRows(createRowValues({ rows: wall, fields: new Map([['color', ['red']]]) }));
} catch (error) {
  console.log((error as KasaneError).code); // 'invalidInput': その名前の列は無い
}
```

## ページを作り直す

新しい行は、書いてすぐに読めます。ページに入るまでは、ページの横に置かれています。書いた後に、数ミリ秒
ずつページを作り直してください。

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

誰も待っていないスクリプトなら、`writer.rebuildPages()` で全部を一度に済ませられます。画面に描く
プログラムは、代わりに、描くたびに作り直します ([行を描く](render.ja.md))。

## 行を読む

id、並び順の中の場所、範囲で探せます。

```ts
const floor = tables.get('floor-1');
if (!floor) throw new Error('the table holds no rows');

const row = tables.getRowRef('wall-7'); // 無い id と消した行では undefined
console.log(row !== undefined && tables.getRowId(row)); // 'wall-7'
console.log(floor.rowCount); // 10000
console.log(floor.listRowRefs(0, 100).length); // 先頭の 100 行
console.log(floor.listVisibleRowRefs([10, 0, 20, 5]).length); // 11: x が 10 から 20 の壁
```

`listRowRefs` の場所は、まだ持っている消した行も数えます (`rowCountWithDeleted` と同じ数え方です)。画面に
一覧を出すには、[行をグループにする](#行をグループにする) にある `listItems` を使ってください。

行の値は、欄を名指して読みます。

```ts
const read = tables.readValues(wall, ['outline', 'kind', 'data:height', 'locked']);
console.log(read.fields.get('kind')); // ['brick']
console.log(read.fields.get('data:height')); // [3]
console.log(read.fields.get('locked')); // [false]
```

今ある行から読んだ物は、そのまま書き戻せます。`struct` の列を丸ごと (`data`) 読んだ物は、書き戻せま
せん。項目ごとに読み書きしてください。無い列の名前を渡すと、断られます。

表の全部の行は、まとまりごとに読みます。

```ts
let brick = 0;
for (const batch of tables.scan({ tableIds: ['floor-1'] })) {
  for (const kind of tables.readValues(batch, ['kind']).fields.get('kind') ?? []) {
    if (kind === 'brick') brick++;
  }
}
console.log(brick); // 5000
```

たくさんの形を読む時は、列で読んでください。点は、形の種類 (名前と深さの組) ごとに 1 つの
`Float64Array` で渡ります。点ごとの配列は作りません。

```ts
const { shapes } = tables.readValues(rows, ['outline'], { shapes: 'columns' });
console.log(shapes?.get('outline')?.forms[0]?.points.length); // 40000
```

## 行を隠す

状態のビットは、値とは別の物です。`readValues` では読めず、保存する物でもありません。

```ts
writer.setRowStates(wall, HIDDEN, HIDDEN); // 変えるビット、その値の順
console.log(floor.listVisibleRowRefs([7, 0, 7, 5]).length); // 0
writer.setRowStates(wall, HIDDEN, 0);
```

## 行をグループにする

グループは、表の中の 1 つの項目で、自分の key を持ちます。グループの行は、グループの場所にまとまって
並びます。グループの番号は、自分で付けます。新しいグループには、まだ使っていない番号を 1 から順に
付けてください。

```ts
const room = 1; // グループの参照
writer.writeGroups({
  groups: Int32Array.of(room),
  fields: new Map([
    ['id', ['room-1']],
    ['parent', ['floor-1']], // 入る表
    ['key', ['000003']], // 表の中の場所
  ]),
});
// 行は、親をグループにすると、グループに入る
writer.writeRows(
  createRowValues({
    rows: rows.subarray(20, 23),
    fields: new Map([['parent', ['room-1', 'room-1', 'room-1']]]),
  }),
);
console.log(floor.itemCount); // 9998: グループの外の行と、グループ 1 つ
const items = floor.listItems(0, 5);
console.log(Array.from(items.types).indexOf(ITEM_GROUP)); // グループの場所
console.log(floor.countGroupMembers(room)); // 3

// グループを隠す。中の行も一緒に隠れる
writer.setGroupStates(Int32Array.of(room), HIDDEN_GROUP, HIDDEN_GROUP);
console.log(floor.listVisibleRowRefs([20, 0, 22, 5]).length); // 0
writer.setGroupStates(Int32Array.of(room), HIDDEN_GROUP, 0);
```

下から `rowStateBitCount` 個のビットは `setRowStates` で使います。その上のビットは `setGroupStates` と
`valueStates` で使います。全部で 13 個までです。折りたたみや絞り込みのように、一覧から行やグループを
外すには、そのビットを `unlistedMask` という設定に書き、`floor.listed` を読んでください。`floor` と同じ
読み方で、外した物を除いて読めます。

グループは、行が入っている間だけ項目になります。空のグループは一覧に出ません。グループを消しても、中の
行は消えず、外にも出ません。中の行も書いてください。消したグループは、それを名指す行がページから無くなり、
どのトークンも残さなくなるまで残ります。その間に同じ id のグループを書く時は、`tables.getGroupRef(id)` が返す参照を使ってください。

## 消して戻す

消した行を戻せるようにするには、消す書き込みにトークンを渡します。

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

writer.writeRows(deletion(0)); // 取り消し。行は元の場所に、元のとおり戻る
console.log(floor.rowCount); // 10000
writer.release(token); // 取り消しが要らなくなったら
```

`release` は、トークンが残していた行のうち、まだ消えている行を `onRelease` に渡します。上の設定のように、
そこで id を忘れてください。忘れない id は、表がある間ずっと残ります。

トークンを渡さずに消した行は、何にも残されません。`onRelease` にも渡されません。自分で id を忘れて
ください。行は、ページを作り直す時に無くなります。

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

忘れた行の参照は、新しい行に付け直されます。その参照をほかに持っていたら、捨ててください。

## 行の変更を取り消す

次の関数 1 つで、行を作る、変える、動かす、消すのどれも取り消せます。書く前に、行の今の値を読みます。行を作った事の
取り消しは、行を消す事です。そのため、どの書き込みにもトークンを渡します。

```ts
const undoToken = writer.createRestoreToken();

/** 値を書き、それを取り消す値を返す。返した値を、また渡せる */
function writeUndoable(values: RowValues): RowValues {
  const fields = [...values.fields.keys()];
  const before = tables.readValues(values.rows, [...fields, 'deleted']);
  const parents = tables.readValues(values.rows, ['parent']).fields.get('parent') ?? [];
  writer.writeRows(values, { restoreToken: undoToken });
  // 無かった行には、戻す値が無い。消すだけにする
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

1 つのトークンを、いくつもの書き込みに使えます。取り消しの履歴を全部捨てる時に手放してください。古い物
だけを捨てたい時は、1 回の変更ごとにトークンを分け、その変更の取り消しとやり直しにも同じトークンを
渡してください。

この関数がしない事もあります。

- 列で渡した形 (`shapes`) は読みません。形は `fields` で渡してください
- グループは書きません。グループの変更は別に取り消してください。グループを消す時は、トークンを渡して
  ください。行が戻る時に、グループが残っている必要があるからです
- 消した行をもう一度書く時は、`deleted` に 0 を渡してください。`deleted` を渡さずに書くと、渡した欄だけの
  新しい行になり、前の値は無くなります

## Worker でページを作る

メインのスレッドを止めずにたくさんの行を開くには、Worker でページを作って足します。列は、コピーせずに
移します。

Worker の `worker.ts` です。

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

プログラムの側です。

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

Web のページでは、Worker を `new Worker(url, { type: 'module' })` で作り、`onmessage` と
`postMessage` でやり取りします。

グループに入る行があるなら、ビルダーの `groups` という設定にグループを書きます。同じグループを、同じ参照と
key で、`addPages` より先に `writeGroups` で書いてください。

`rowDimensions` か `coordinateSystem` を宣言した時は、Worker のビルダーにも同じ物を渡してください。

表が自分で行う大きな作り直しも、Worker に任せられます。`worker` という設定で渡します。ほとんどの
プログラムには要りません。数ミリ秒ずつの作り直しなら、メインのスレッドは止まりません
([TablesWorker](https://sakuzu.github.io/kasane-ts/interfaces/index.TablesWorker.html))。

## 3 次元以上の点

何も宣言しなければ、行の点は x と y の 2 つの数です。Kasane は、点の数から次元を推測しません。
次元を示す `value` の列を名指し、その値ごとの次元を返してください。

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

次元は、`xy`、`xyz`、`xym`、`xyzm` の 4 つです。
