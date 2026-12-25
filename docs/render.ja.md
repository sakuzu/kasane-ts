# 行を描く

[English](render.md)

`@sakuzu/kasane/render` は、描く側のための入口です。`@sakuzu/kasane` が表に出さない物、つまり、
ページ、ページの列そのもの、何が変わったかを示す印を読めます。この文書では、その使い方を説明します。
コードは上から順につながり、Node 22 以降で動く 1 つのプログラムになります。ここでは文字列の並びに
描きます。実際には、GPU のバッファーを埋めたり、canvas に描いたりしてください。

この入口は実験的な物で、マイナーバージョンで変わる事があります。使う時は、パッケージの版を 1 つの
マイナーバージョンに固定してください (`~1.0.0`)。

この入口が要るのは、毎フレーム、たくさんの行を描く時です。数百行を描くだけなら、
`tables.get(id).listVisibleRowRefs(bbox)` と `tables.readValues` で足ります。この 2 つは、次の
メジャーバージョンまで変わりません。

## 表を作る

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

## 書き込みに印を付ける

書き込みの印は、増えていく番号です。フレームの書き込みの前に決めると、Kasane が、書いた行とその
ページに印を付けます。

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

## 表の作業をフレームごとに進める

ページは、フレームごとに少しずつ作り直します。どこまで進めるかは、予算で決めます。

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

/** 1 フレーム分の作業。続きのフレームが要る時に true を返す */
function advance(): boolean {
  const budget = budgetOf(4);
  pages.rebuild(budget);
  pages.swap();
  if (pages.hasQueuedBlocks) pages.advanceQueuedBlocks(budget);
  return pages.hasPendingWork;
}
```

新しい行が少しなら、すぐに delta に入り、そこから描けます。たくさんなら、ページが取り込まれたフレーム
から描けます。書いてから数フレーム後です。`tables` では、どちらもすぐに読めます。作業が溜まり始めた事は
`pages.onPendingWork(listener)` で分かるので、そこでフレームを頼んでください。

## ページを描く

1 つのページは `RowGroup` です。列 (`data`)、行の状態 (`state`)、最後に書かれた時の印 (`mark`) を
持ちます。ページから作った物は、`RowGroup` そのもので引けるように取っておきます。作った時の番号も一緒に
取っておき、番号が変わったら作り直します。

```ts
interface Made {
  mark: number;
  stateVersion: number;
  drawn: string[];
}
const made = new WeakMap<RowGroup, Made>();
let remade = 0;

// ここから描かない行。隠した行、消した行、別の所から読む行
const SKIP = HIDDEN | STATE_DELETED | STATE_DELTA | STATE_WAIT;

function drawnOf(group: RowGroup, skip: number, gone?: Uint8Array): string[] {
  const old = made.get(group);
  // delta の部分から抜けた行には印が付かないので、毎回作り直す
  if (!gone && old?.mark === group.mark && old.stateVersion === group.stateVersion) {
    return old.drawn;
  }
  remade++;
  const drawn: string[] = [];
  for (let row = 0; row < group.data.length; row++) {
    if (group.state[row] & skip || gone?.[row]) continue;
    const at = geometryAt(group, row); // 点の場所。その場で書いた物も含む
    if (!at) continue; // 形が無い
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
  // ページを作った後に変わった行。ページと同じ読み方ができる部分に分かれている
  for (const part of table.delta.parts) {
    out.push(...drawnOf(part.group, HIDDEN | STATE_DELETED, part.gone));
  }
  return out;
}
```

`geometryAt` は、行の形を読む reader と、その中の場所を返します。点は `reader.coords` にあり、1 つの点は
`reader.stride` 個の数です。行の点は、`reader.vertexStart(at)` から `reader.vertexStart(at + 1)` の
手前までです。

フレームでは、作業を進めてから描きます。

```ts
while (advance()); // 実際には、呼び出しの間に次のフレームを待つ
console.log(draw().length); // 10000
console.log(remade === pages.rowTable('dots')?.groupCount); // true

// 点を 1 つ動かす。作り直すのは、そのページだけ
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

// ページが持っていない色。行は delta に入り、その後、作り直したページに入る
write(() =>
  writer.writeRows(
    createRowValues({ rows: rows.subarray(0, 1), fields: new Map([['color', ['green']]]) }),
  ),
);
console.log(draw().length); // 10000。うち 1 つは delta から
while (advance());
console.log(draw().length); // 10000
```

作り直したページは、別の `RowGroup` です。`WeakMap` を使えば、前のページから作った物は自然に無くなり
ます。`handle` だけでページを見分けないでください。1 つのページと入れ替わるページは、前のページの `handle`
を引き継ぎます。`mark` と `stateVersion` も同じ事があります。GPU のバッファーのように自分で手放す物は、
`RowGroup` で引く `Map` に持ち、描くたびに、その後で見直してください。

```ts
const buffers = new Map<RowGroup, { release(): void }>(); // ページと delta の部分の物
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

ここでは、delta の部分をページの上に描いています。行が重ならない時や、重なりの順が見えない時は、これで
足ります。delta の行を並び順どおりの場所に描くには、`rowTable.partPlaces(part)` を使ってください。
ページのどの行の間に入るかが分かります。

## ほかの物

- `pageValue(column, row)` は、ページの `value` の列を読みます。オブジェクトは、違う値ごとに 1 度だけ
  作り、共有します。書き換えはできません
- `pages.searchRowBoxes` は、範囲が重なる行を、読むページと一緒に探します。クリックした行を調べる時に
  使えます
- `pages.walkItems(tableId)` は、表の項目を並び順にたどります
- `pages.onRowsWritten`、`onDeltaChanged`、`onTouched` は、書かれた物を知らせます。ページ全体を
  作り直さずに、バッファーの一部だけを直せます
- `pages.attachReceiver` を使うと、GPU に送り終わるまで、作り直したページへの入れ替えを待たせられます

全部の一覧は [API のリファレンス](https://sakuzu.github.io/kasane-ts/modules/render.html) (英語) に
あります。
