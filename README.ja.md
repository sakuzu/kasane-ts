# kasane-ts

[English](README.md)

[Kasane](https://github.com/sakuzu/kasane/blob/main/README.ja.md) の TypeScript の実装です。行を列の表と
してメモリーに持ちます。端末の上で何万もの行を表示し、探し、編集するプログラムに向いています。Kasane が
何をする物か、どんな時にほかの物が向くかは、上のリンク先にあります。

[`@sakuzu/tabane`](https://github.com/sakuzu/tabane-ts) と
[`rbush`](https://github.com/mourner/rbush) を使います。

## 入れ方

```sh
npm install @sakuzu/kasane @sakuzu/tabane
```

Node 22 以降と、Web のページとその Worker で動きます。ES2020 の ES module です。型も入っています。

## 最初のプログラム

```ts
import { createRowValues, createTables, type RowField } from '@sakuzu/kasane';
import { byteColumnFromStrings } from '@sakuzu/tabane/columns';

// 列に名前を付ける。全部の表に 1 度だけ
const { tables, writer } = createTables({
  columns: { outline: 'shape', kind: 'value', data: 'struct' },
});

// 表 'floor-1' に 2 行を書く。parent は表、key は並び順、残りは値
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
      ['data:height', [2.4, undefined]], // struct の列の項目。undefined は値が無い事を示す
    ]),
  }),
);
writer.rebuildPages(); // 新しい行をページに入れる。画面のあるプログラムでは budgetMs を渡す

// 範囲で行を探し、値を読む
const found = tables.get('floor-1')?.listVisibleRowRefs([0, 0, 5, 5]) ?? new Int32Array(0);
console.log(found.length); // 1
const read = tables.readValues(found, ['kind', 'data:height']);
console.log(read.fields.get('kind')); // ['brick']

// 1 行の値を 1 つ変え、何が変わったかを受け取る
const change = writer.writeRows(
  createRowValues({ rows: found, fields: new Map([['data:height', [3]]]) }),
);
console.log(change.rows.tables.get('floor-1')?.fields); // Set { 'data:height' }
```

## 文書

- [kasane-ts の使い方](docs/usage.ja.md): 行を書き、読み、並べ、グループにし、消します。Worker での
  ページの作り方もあります
- [行を描く](docs/render.ja.md): ページをそのまま読み、変わった物だけを描き直します
- [性能の目安](docs/performance.ja.md): かかる時間とメモリーの目安と、測り方です
- [API のリファレンス](https://sakuzu.github.io/kasane-ts/) (英語)
- [Kasane のガイド](https://github.com/sakuzu/kasane/blob/main/GUIDE.ja.md) と
  [仕様](https://github.com/sakuzu/kasane/blob/main/SPEC.md) (仕様は英語)

## 2 つの入口

- `@sakuzu/kasane` には、表とその値と、Worker でページを作るための物があります
- `@sakuzu/kasane/render` には、描く側に要る物、つまり、ページとその列と印があります。実験的な物で、
  マイナーバージョンで変わる事があります

## 限界

- `shape` の列と `struct` の列は 1 つずつ、`flag` の列は 7 つまでです。`value` の列の数に決まりは
  ありませんが、`dictionary: 'tables'` を付けられるのは 1 つまでです
- 自分で意味を決める状態のビットは、1 行に 13 個までです (行、グループ、`valueStates` のビットの合計)
- 点の入れ子は 0 から 3 段で、1 つの点は 2 から 4 個の数です。値の中のオブジェクトと配列の入れ子は、
  32 段までです
- 形を列で読み書きする時、1 回で扱える形の種類 (名前と深さの組) は 32,767 までです
- グループは入れ子にできません。グループは表の中に、行は表かグループの中にあります
- 全部をメモリーに持ちます。保存も送信もしません

## エラー

Kasane が断る時は、`KasaneError` を投げます。`code` は、`invalidInput`、`notFound`、`alreadyExists`、
`invalidState`、`unsupportedFormat` のどれかです。例外を投げた書き込みは、何も変えていません。

## 版

パッケージは semantic versioning に従い、変更は [CHANGELOG.md](CHANGELOG.md) (英語) に書きます。この約束は
`@sakuzu/kasane` についての物です。`@sakuzu/kasane/render` を使う時は、1 つのマイナーバージョンに固定して
ください (`~1.0.0`)。ページを作る時と合わせる時は、Worker の中でも外でも、取り込む表と同じ版を使って
ください。

## 開発

```sh
npm install
npm run typecheck
npm run lint
npm test
npm run build
npm run check:documents
```

試験では、ランダムな書き込みを行い、別に書いた Kasane のモデル (`src/test-support/kasane-model/`) と表を
比べます。

問題の報告の仕方は、[CONTRIBUTING.md](CONTRIBUTING.md) と [SECURITY.md](SECURITY.md) (英語) に
あります。

Copyright 2026 SAKAIDA Atsushi. Apache License 2.0 で公開しています ([LICENSE](LICENSE))。
