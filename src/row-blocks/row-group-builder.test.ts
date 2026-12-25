// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A row the builder of the pages refuses (`PageBuilder.add`)
 *
 * - A string with a lone surrogate (the id, the key, a key of the `struct` column, a string in a
 *   value), a value nested deeper than 32 levels and a function are refused as `invalidInput`
 *   when the row is added, not when the pages are built
 * - The builder stays as it was: the rows added before and after build the pages they build
 *   without it
 * - The pages end where `pageCuts` cuts the rows in the order of the table (the end of the rows
 *   being the end of the table, a deleted row not live), whatever order they are added in
 * - Rows added in runs of the order of the table, the pages given after each run (`finishReady`)
 *   and the rest built at the end (`finish`), are the pages of the rows built at once, every column
 *   alike, each typed array holding its whole buffer; the builder holds the rows added and not
 *   given (`listHeldRowIds`). Rows that come before the pages given are given in a later page, none lost
 *   and none twice, and an id given is refused when it is added again
 * - A value `0` and a value `-0` are two values, whatever order they are added in, at once or in
 *   runs: the pages are the same and keep `-0`
 * - The rows of a table cut after a head of live rows (`createTablePageBuilder`), added in runs and
 *   given as they come, are the pages of the rows built at once after the same head
 */

import { createHash } from 'node:crypto';
import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { describe, expect, it } from 'vitest';
import { hashUtf8 } from '../hashes.js';
import type { TableColumns } from '../tables/row-values.js';
import { seeded } from '../test-support/pending-versions/harness.js';
import { type PageCutHead, pageCuts } from './page-cuts.js';
import { pageValue } from './page-values.js';
import {
  createPageBuilder,
  createPageDataBuilder,
  createTablePageBuilder,
  type GroupEntry,
  groupKeySource,
  type RowInput,
} from './row-group-builder.js';
import type { PageData, PageValues } from './row-group-types.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  fid: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});

/** The ids and the keys of no group */
const NO_GROUPS = { ids: byteColumnFromStrings([]), keys: byteColumnFromStrings([]) };

/** A row of the builder */
function rowOf(i: number): RowInput {
  return {
    id: `r${i}`,
    key: `K${i}`,
    values: {
      geometry: { name: 'Point', depth: 0, points: [i, i] },
      fid: `f${i}`,
      look: { color: 'red', width: i },
      properties: { name: `n${i}`, list: [i] },
      pinned: i % 2 === 0,
    },
  };
}

/** A value nested 33 levels deep */
function tooDeep(): unknown {
  let value: unknown = 1;
  for (let i = 0; i < 33; i++) value = [value];
  return value;
}

const KINDS: ReadonlyArray<readonly [string, () => unknown]> = [
  ['a string with a lone surrogate', () => 'x\uDFFF'],
  ['a value nested 33 deep', tooDeep],
  ['a function', () => () => 1],
];

/** The places of a bad value in a row, made of a good row */
const PLACES: ReadonlyArray<{
  readonly name: string;
  readonly make: (row: RowInput, bad: unknown) => RowInput;
  readonly onlyStrings?: boolean;
}> = [
  { name: 'the id', make: (row, bad) => ({ ...row, id: bad as string }), onlyStrings: true },
  { name: 'the key', make: (row, bad) => ({ ...row, key: bad as string }), onlyStrings: true },
  {
    name: 'a key of the struct column',
    make: (row) => ({ ...row, values: { ...row.values, properties: { 'na\uD800me': 1 } } }),
    onlyStrings: true,
  },
  {
    name: 'a value of the struct column',
    make: (row, bad) => ({ ...row, values: { ...row.values, properties: { name: bad } } }),
  },
  {
    name: 'a value in an object of the struct column',
    make: (row, bad) => ({
      ...row,
      values: { ...row.values, properties: { list: [1, { a: bad }] } },
    }),
  },
  {
    name: 'a value column each page keeps',
    make: (row, bad) => ({ ...row, values: { ...row.values, fid: bad } }),
  },
  {
    name: 'the value column the tables keep',
    make: (row, bad) => ({ ...row, values: { ...row.values, look: { color: bad } } }),
  },
];

describe('a row the builder refuses', () => {
  for (const place of PLACES) {
    for (const [kind, make] of KINDS) {
      if (place.onlyStrings && kind !== 'a string with a lone surrogate') continue;
      it(`refuses ${kind} as ${place.name}, and stays as it was`, () => {
        const builder = createPageBuilder({ columns: COLUMNS });
        builder.addRow(rowOf(0));
        builder.addRow(rowOf(1));
        expect(() => builder.addRow(place.make(rowOf(2), make()))).toThrow(
          expect.objectContaining({ code: 'invalidInput' }),
        );
        expect(builder.length).toBe(2);
        // The same id is added after it, good
        builder.addRow(rowOf(2));
        const without = createPageBuilder({ columns: COLUMNS });
        for (let i = 0; i < 3; i++) without.addRow(rowOf(i));
        expect(builder.finish()).toEqual(without.finish());
      });
    }
  }

  it('refuses a value nested too deep when the row is added, not when the pages are built', () => {
    const builder = createPageBuilder({ columns: COLUMNS });
    const row = rowOf(0);
    expect(() =>
      builder.addRow({ ...row, values: { ...row.values, properties: { deep: tooDeep() } } }),
    ).toThrow(expect.objectContaining({ code: 'invalidInput' }));
    expect(builder.finish()).toEqual([]);
  });

  it('takes a value of 32 levels, and the characters of four bytes', () => {
    const builder = createPageBuilder({ columns: COLUMNS });
    let deep: unknown = 1;
    for (let i = 0; i < 31; i++) deep = [deep];
    const row = rowOf(0);
    builder.addRow({
      ...row,
      id: 'r😀',
      values: { ...row.values, properties: { deep, 日本: '😀' } },
    });
    const [page] = builder.finish();
    expect(page.length).toBe(1);
  });
});

describe('the pages of the builder', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    it(`end where pageCuts cuts the rows in the order of the table (seed ${seed})`, () => {
      const random = seeded(seed);
      const count = 1500 + random(1500);
      const vertices = new Int32Array(count);
      const hashes = new Uint32Array(count);
      const live = new Uint8Array(count);
      const rows: RowInput[] = [];
      for (let i = 0; i < count; i++) {
        const id = `p${i}`;
        const kind = random(10);
        // Points, paths of a few points, and now and then a long path
        const points = kind < 3 ? 1 : kind < 9 ? 2 + random(12) : 30 + random(400);
        const geometry =
          points === 1
            ? { name: 'Point', depth: 0, points: [i, 0] }
            : {
                name: 'LineString',
                depth: 1,
                points: Array.from({ length: points }, (_, k) => [i + k, k]),
              };
        const deleted = random(8) === 0;
        rows.push({ id, key: `K${String(i).padStart(6, '0')}`, values: { geometry }, deleted });
        vertices[i] = points;
        hashes[i] = hashUtf8(byteColumnFromStrings([id]), 0);
        live[i] = deleted ? 0 : 1;
      }
      // Added in an order of the seed
      for (let i = rows.length - 1; i > 0; i--) {
        const j = random(i + 1);
        [rows[i], rows[j]] = [rows[j], rows[i]];
      }
      const builder = createPageDataBuilder({
        columns: COLUMNS,
        targetRows: 100,
        targetVertices: 800,
      });
      for (const row of rows) builder.addRow(row);
      const pages = builder.finish();
      const ends = pageCuts({ length: count, vertices, hashes, live }, 100, 800, 'tableEnd');
      expect(ends.length).toBeGreaterThan(5);
      let end = 0;
      expect(
        pages.map((page) => {
          end += page.length;
          return end;
        }),
      ).toEqual([...ends]);
      // Each page holds the hashes of its ids, and the coordinates of its rows
      let at = 0;
      for (const page of pages) {
        let sum = 0;
        for (let r = 0; r < page.length; r++, at++) {
          expect(page.idHashes[r]).toBe(hashes[at]);
          sum += vertices[at];
        }
        expect(page.vertexCount).toBe(sum);
      }
    });
  }
});

/** The rows of a table made from a seed, in the order of the table, and the group they name */
function tableRowsOf(random: (below: number) => number): {
  rows: RowInput[];
  groups: GroupEntry[];
} {
  const count = 40 + random(700);
  const pad = (i: number): string => String(i).padStart(5, '0');
  const rowOfSeed = (i: number, key: string, group?: number): RowInput => {
    const kind = random(10);
    // Points, paths of a few points, and now and then a long path
    const points = kind < 4 ? 1 : kind < 9 ? 2 + random(12) : 30 + random(300);
    const geometry =
      kind === 0 && random(3) === 0
        ? undefined
        : points === 1
          ? { name: 'Point', depth: 0, points: [i, 0] }
          : {
              name: 'LineString',
              depth: 1,
              points: Array.from({ length: points }, (_, k) => [i + k, k]),
            };
    return {
      id: `${(Math.imul(i + 1, 2654435761) >>> 0).toString(16)}-${i}`,
      key,
      ...(group === undefined ? {} : { group }),
      values: {
        geometry,
        fid: random(4) === 0 ? undefined : `f${random(50)}`,
        look: random(5) === 0 ? undefined : { color: ['red', 'blue', 'green'][random(3)] },
        properties: random(3) === 0 ? undefined : { n: i % 7 },
        pinned: random(2) === 0,
      },
      ...(random(10) === 0 ? { deleted: true } : {}),
    };
  };
  const rows: RowInput[] = [];
  // In half of the seeds, a group at a place among the rows, its members there in their order
  const groupAt = random(2) === 0 ? random(count) : -1;
  for (let i = 0; i < count; i++) {
    rows.push(rowOfSeed(i, `K${pad(i * 2)}`));
    if (i === groupAt) {
      const members = 1 + random(200);
      for (let m = 0; m < members; m++) rows.push(rowOfSeed(count + m, `M${pad(m)}`, 1));
    }
  }
  const groups = groupAt < 0 ? [] : [{ group: 1, id: 'g', key: `K${pad(groupAt * 2 + 1)}` }];
  return { rows, groups };
}

/** The rows in an order of a seed */
function shuffled<T>(list: readonly T[], random: (below: number) => number): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Checks that every typed array of pages holds its whole buffer, none a view of a larger one */
function checkOwnBuffers(pages: readonly PageData[]): void {
  const walk = (value: unknown, path: string): void => {
    if (ArrayBuffer.isView(value)) {
      expect(value.byteOffset, path).toBe(0);
      expect(value.byteLength, path).toBe(value.buffer.byteLength);
    } else if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) walk(value[i], `${path}[${i}]`);
    } else if (value !== null && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`);
    }
  };
  walk(pages, 'pages');
}

/** A digest of every array and value of pages, in their order (the bytes of every number) */
function digestOf(pages: readonly PageData[]): string {
  const hash = createHash('sha256');
  const walk = (value: unknown): void => {
    if (ArrayBuffer.isView(value)) {
      hash.update(`${value.constructor.name}:${value.byteLength}:`);
      hash.update(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    } else if (Array.isArray(value)) {
      hash.update(`[${value.length}`);
      for (const item of value) walk(item);
      hash.update(']');
    } else if (value !== null && typeof value === 'object') {
      const keys = Object.keys(value).sort();
      hash.update(`{${keys.join(',')}`);
      for (const key of keys) walk((value as Record<string, unknown>)[key]);
      hash.update('}');
    } else {
      hash.update(`${typeof value}:${Object.is(value, -0) ? '-0' : String(value)};`);
    }
  };
  walk(pages);
  return hash.digest('hex');
}

const decoder = new TextDecoder();
/** The ids of the rows of pages, in their order */
const idsOfPages = (pages: readonly PageData[]): string[] =>
  pages.flatMap((page) =>
    Array.from({ length: page.length }, (_, r) =>
      decoder.decode(page.ids.bytes.subarray(page.ids.offsets[r], page.ids.offsets[r + 1])),
    ),
  );

describe('the pages given as the rows come', () => {
  it('are the pages of the rows built at once, of rows that come in runs of the order of the table (500 seeds)', () => {
    let given = 0;
    let gaveNone = 0;
    for (let seed = 1; seed <= 500; seed++) {
      const random = seeded(seed * 7919 + 3);
      const { rows, groups } = tableRowsOf(random);
      const targetRows = 8 + random(56);
      const options = {
        columns: COLUMNS,
        groups,
        targetRows,
        targetVertices: targetRows * (4 + random(12)),
      };
      const builder = createPageDataBuilder(options);
      const pages: PageData[] = [];
      // The ids added and not given, and the rows added
      const added = new Set<string>();
      let count = 0;
      for (let from = 0; from < rows.length; ) {
        const run = rows.slice(from, from + 1 + random(targetRows * 3));
        from += run.length;
        for (const row of shuffled(run, random)) {
          builder.addRow(row);
          added.add(row.id);
          count++;
        }
        const ready = builder.finishReady();
        if (ready.length === 0) gaveNone++;
        given += ready.length;
        pages.push(...ready);
        for (const id of idsOfPages(ready)) added.delete(id);
        expect(
          builder.listHeldRowIds().sort(),
          `seed ${seed}: the rows held after row ${from}`,
        ).toEqual([...added].sort());
        expect(builder.length).toBe(count);
      }
      pages.push(...builder.finish());
      expect(builder.listHeldRowIds()).toEqual([]);
      const once = createPageDataBuilder(options);
      for (const row of shuffled(rows, random)) once.addRow(row);
      const built = once.finish();
      expect(pages.length, `seed ${seed}`).toBe(built.length);
      expect(digestOf(pages), `seed ${seed}`).toBe(digestOf(built));
      checkOwnBuffers(pages);
    }
    // Runs that give pages, and runs that give none
    expect(given).toBeGreaterThan(1000);
    expect(gaveNone).toBeGreaterThan(100);
  }, 60_000);

  it('holds every row once, and refuses an id added again, when rows come before the pages given (200 seeds)', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const random = seeded(seed * 104_729 + 11);
      const { rows, groups } = tableRowsOf(random);
      const builder = createPageDataBuilder({ columns: COLUMNS, groups, targetRows: 16 });
      // Rows of the first half held back, added with the runs of the second half
      const isLate = rows.map((_, i) => i < rows.length / 2 && random(8) === 0);
      const late = rows.filter((_, i) => isLate[i]);
      const runs = rows.filter((_, i) => !isLate[i]);
      const pages: PageData[] = [];
      for (let from = 0; from < runs.length; ) {
        const run = runs.slice(from, from + 1 + random(48));
        from += run.length;
        if (from > runs.length / 2) run.push(...late.splice(0, 1 + random(4)));
        for (const row of shuffled(run, random)) builder.addRow(row);
        pages.push(...builder.finishReady());
      }
      for (const row of late) builder.addRow(row);
      // An id given in a page, and an id held, are refused, the builder as it was
      const [first] = idsOfPages(pages);
      const again = rows.find((row) => row.id === first) ?? rows[0];
      expect(() => builder.addRow(again)).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
      const [heldId] = builder.listHeldRowIds();
      const heldRow = rows.find((row) => row.id === heldId);
      if (heldRow) {
        expect(() => builder.addRow(heldRow)).toThrow(
          expect.objectContaining({ code: 'invalidInput' }),
        );
      }
      expect(builder.length).toBe(rows.length);
      pages.push(...builder.finish());
      const ids = idsOfPages(pages);
      expect(ids.length, `seed ${seed}`).toBe(rows.length);
      expect(new Set(ids).size).toBe(rows.length);
      checkOwnBuffers(pages);
    }
  }, 60_000);

  it('gives no page of no rows, nor of rows of no ready cut', () => {
    const builder = createPageBuilder({ columns: COLUMNS, targetRows: 64 });
    expect(builder.finishReady()).toEqual([]);
    for (let i = 0; i < 40; i++) builder.addRow(rowOf(i));
    expect(builder.finishReady()).toEqual([]);
    expect(builder.listHeldRowIds().length).toBe(40);
    const pages = builder.finish();
    expect(pages.reduce((sum, page) => sum + page.length, 0)).toBe(40);
    expect(builder.listHeldRowIds()).toEqual([]);
    expect(builder.length).toBe(40);
  });

  it('keeps 0 and -0 apart, whatever order they are added in, at once or in runs', () => {
    const pad = (i: number): string => String(i).padStart(3, '0');
    // 60 rows in the order of the table, the value of the first half and of the second half
    const rowsOf = (first: number, second: number): RowInput[] =>
      Array.from({ length: 60 }, (_, i) => ({
        id: `z${i}`,
        key: `K${pad(i)}`,
        values: {
          geometry: { name: 'Point', depth: 0, points: [i, 0] },
          fid: i < 30 ? first : second,
        },
      }));
    for (const [first, second] of [
      [0, -0],
      [-0, 0],
    ]) {
      const rows = rowsOf(first, second);
      const options = { columns: COLUMNS, targetRows: 8 };
      const once = (order: readonly RowInput[]): PageData[] => {
        const builder = createPageDataBuilder(options);
        for (const row of order) builder.addRow(row);
        return builder.finish();
      };
      const inOrder = once(rows);
      const reversed = once([...rows].reverse());
      // In runs of 10 rows in the order of the table, the pages given after each run
      const builder = createPageDataBuilder(options);
      const carried: PageData[] = [];
      for (let from = 0; from < rows.length; from += 10) {
        for (const row of rows.slice(from, from + 10)) builder.addRow(row);
        carried.push(...builder.finishReady());
      }
      carried.push(...builder.finish());
      const label = `${Object.is(first, -0) ? '-0' : '0'} first`;
      expect(digestOf(reversed), label).toBe(digestOf(inOrder));
      expect(digestOf(carried), label).toBe(digestOf(inOrder));
      // Each row holds its own value, -0 kept
      for (const pages of [inOrder, reversed, carried]) {
        let at = 0;
        for (const page of pages) {
          for (let r = 0; r < page.length; r++, at++) {
            const value = pageValue(page.wholes[0] as PageValues, r);
            expect(Object.is(value, rows[at].values.fid), `${label}, row ${at}`).toBe(true);
          }
        }
        expect(at).toBe(rows.length);
      }
    }
  });

  it('are the pages of the rows built at once after a head of live rows (200 seeds)', () => {
    let given = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const random = seeded(seed * 6151 + 17);
      const { rows, groups } = tableRowsOf(random);
      const targetRows = 8 + random(56);
      const options = {
        columns: COLUMNS,
        targetRows,
        targetVertices: targetRows * (4 + random(12)),
      };
      // Live rows before the rows, from a cut: up to three targets of rows
      const h = random(targetRows * 3);
      const head: PageCutHead = {
        vertices: Array.from({ length: h }, () => (random(4) === 0 ? 2 + random(40) : 1)),
        hashes: Array.from({ length: h }, (_, i) =>
          hashUtf8(byteColumnFromStrings([`head${seed}-${i}`]), 0),
        ),
      };
      // The groups as a table reads them, none read when there is none
      const groupKeys = groupKeySource(groups) ?? { ...NO_GROUPS, entryOf: () => -1 };
      const builder = createTablePageBuilder(options, groupKeys, head);
      const pages: PageData[] = [];
      for (let from = 0; from < rows.length; ) {
        const run = rows.slice(from, from + 1 + random(targetRows * 3));
        from += run.length;
        for (const row of shuffled(run, random)) builder.addRow(row);
        const ready = builder.finishReady();
        given += ready.length;
        pages.push(...ready);
      }
      pages.push(...builder.finish());
      expect(builder.listHeldRowIds()).toEqual([]);
      const once = createTablePageBuilder(options, groupKeys, head);
      for (const row of shuffled(rows, random)) once.addRow(row);
      const built = once.finish();
      expect(pages.length, `seed ${seed}`).toBe(built.length);
      expect(digestOf(pages), `seed ${seed}`).toBe(digestOf(built));
      checkOwnBuffers(pages);
    }
    expect(given).toBeGreaterThan(500);
  }, 60_000);
});
