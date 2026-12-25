// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The data of the pages the builder builds (`createPageDataBuilder`)
 *
 * - The pages of lines alone, and of every form mixed (points, lines,
 *   polygons with holes, and their multi forms; rows without a shape and deleted rows among them),
 *   of the dimensions `xy` and `xyz` (a point of fewer values given NaN), cut into several pages and into one, are the data
 *   fixed here (a digest of every array and value of them)
 * - The points of every row are read at its place in its form as they were given
 * - Every typed array of them holds its whole buffer (none is a view of a larger one)
 */

import { createHash } from 'node:crypto';
import type { CoordinateDimensions, Point, Shape } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import type { TableColumns } from '../tables/row-values.js';
import { createPageDataBuilder, type RowInput } from './row-group-builder.js';
import type { PageData } from './row-group-types.js';
import { shapeRowOf } from './shape-reader.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});

/**
 * A point of a row: of three values when `three` (one in five of the points without a third, NaN),
 * else of two
 */
function pointOf(i: number, k: number, three: boolean): Point {
  const x = ((i * 37 + k * 11) % 1000) / 10 - 50;
  const y = ((i * 53 + k * 17) % 800) / 10 - 40;
  return three ? [x, y, (i + k) % 5 !== 0 ? (i * k) % 30 : Number.NaN] : [x, y];
}

const listOf = (i: number, from: number, count: number, three: boolean): Point[] =>
  Array.from({ length: count }, (_, k) => pointOf(i, from + k, three));

/** The shape of a row of a form (by its number), or null for a row without one */
function shapeOf(i: number, form: number, three: boolean): Shape | null {
  if (i % 25 === 7) return null;
  const n = 2 + (i % 13);
  switch (form) {
    case 0:
      return { name: 'Point', depth: 0, points: pointOf(i, 0, three) };
    case 1:
      return { name: 'LineString', depth: 1, points: listOf(i, 0, n, three) };
    case 2:
      return {
        name: 'Polygon',
        depth: 2,
        points: Array.from({ length: 1 + (i % 3) }, (_, r) => listOf(i, r * 20, 4 + r, three)),
      };
    case 3:
      return {
        name: 'MultiPolygon',
        depth: 3,
        points: Array.from({ length: 1 + (i % 3) }, (_, p) =>
          Array.from({ length: 1 + ((i + p) % 2) }, (_, r) =>
            listOf(i, p * 40 + r * 9, 4 + r, three),
          ),
        ),
      };
    case 4:
      return { name: 'MultiPoint', depth: 1, points: listOf(i, 3, 1 + (i % 4), three) };
    default:
      return {
        name: 'MultiLineString',
        depth: 2,
        points: Array.from({ length: 1 + (i % 2) }, (_, r) => listOf(i, r * 30, n, three)),
      };
  }
}

/** The rows of a table: of every form mixed, or lines alone, added in another order than theirs */
function rowsOf(mixed: boolean, count: number, dims: CoordinateDimensions): RowInput[] {
  return Array.from({ length: count }, (_, j) => {
    const i = (j * 7919) % count;
    const shape = shapeOf(i, mixed ? i % 6 : 1, dims === 'xyz');
    return {
      id: `${(Math.imul(i + 1, 2654435761) >>> 0).toString(16)}-${i}`,
      key: `k${String(i).padStart(5, '0')}`,
      values: {
        ...(shape ? { geometry: shape } : {}),
        type: i % 4 === 0 ? 'a' : 'b',
        look: { width: i % 5 },
        properties: { n: i },
        pinned: i % 3 === 0,
      },
      ...(i % 17 === 5 ? { deleted: true } : {}),
    };
  });
}

/** Builds the pages of rows */
function build(
  rows: readonly RowInput[],
  dims: CoordinateDimensions,
  pages: 'several' | 'one',
): PageData[] {
  const builder = createPageDataBuilder({
    columns: COLUMNS,
    rowDimensions: { column: 'type', getDimensions: () => dims },
    targetRows: pages === 'several' ? 64 : Number.MAX_SAFE_INTEGER,
    targetVertices: pages === 'several' ? 600 : Number.MAX_SAFE_INTEGER,
  });
  for (const row of rows) builder.addRow(row);
  return builder.finish();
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
  return hash.digest('hex').slice(0, 16);
}

/**
 * Checks that every typed array of pages holds its whole buffer: none is a view of a larger buffer
 * (which a page would carry, and transfer, whole)
 */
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

/** The values of the points of a shape as the rows of dimensions hold them, in their order */
function valuesOfShape(shape: Shape, dims: CoordinateDimensions): number[] {
  const stride = dims === 'xy' ? 2 : 3;
  const out: number[] = [];
  const add = (point: Point) => {
    for (let k = 0; k < stride; k++) out.push(Number(point[k]));
  };
  const walk = (points: unknown, depth: number): void => {
    if (depth === 0) add(points as Point);
    else for (const item of points as unknown[]) walk(item, depth - 1);
  };
  walk(shape.points, shape.depth as number);
  return out;
}

/** Checks the points and the bbox of every row of pages against the rows they were built of */
function checkRows(
  pages: readonly PageData[],
  rows: readonly RowInput[],
  dims: CoordinateDimensions,
): void {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const stride = dims === 'xy' ? 2 : 3;
  const decoder = new TextDecoder();
  for (const page of pages) {
    const column = page.shapes[0];
    for (let r = 0; r < page.length; r++) {
      const id = decoder.decode(
        page.ids.bytes.subarray(page.ids.offsets[r], page.ids.offsets[r + 1]),
      );
      const shape = byId.get(id)?.values.geometry as Shape | undefined;
      const child = column ? column.types[r] : -1;
      if (!shape) {
        expect(child).toBe(-1);
        continue;
      }
      const form = (column as NonNullable<typeof column>).children[child];
      expect(form.type).toBe(shape.name);
      let first = shapeRowOf(column as NonNullable<typeof column>, r);
      let end = first + 1;
      for (const level of form.offsets ?? []) {
        first = level[first];
        end = level[end];
      }
      const values = Array.from(form.coords.subarray(first * stride, end * stride));
      expect(values).toEqual(valuesOfShape(shape, dims));
    }
    expect(page.vertexCount).toBeGreaterThan(0);
  }
}

describe('the pages built', () => {
  // The digests of the pages built: the data a change to how they are built keeps (where their
  // coordinates are held while they are built, and how many times they are copied)
  const DIGESTS: Record<string, string> = {
    'lines xy several': '8f5d4df60681f6f0',
    'lines xy one': '4a4f86ee79cb2fb9',
    'lines xyz several': '5b10e191155d5c89',
    'lines xyz one': '1b03021166d8a8e5',
    'mixed xy several': '53e653c450b15a82',
    'mixed xy one': '6302171ce69a2d7b',
    'mixed xyz several': 'b01138537cac6439',
    'mixed xyz one': '55091fd636687059',
  };

  for (const mixed of [false, true]) {
    for (const dims of ['xy', 'xyz'] as const) {
      for (const pages of ['several', 'one'] as const) {
        const name = `${mixed ? 'mixed' : 'lines'} ${dims} ${pages}`;
        it(`are the data fixed, ${name}`, () => {
          const rows = rowsOf(mixed, 600, dims);
          const built = build(rows, dims, pages);
          expect(built.length > 1).toBe(pages === 'several');
          checkRows(built, rows, dims);
          checkOwnBuffers(built);
          expect(digestOf(built)).toBe(DIGESTS[name]);
        });
      }
    }
  }
});

describe('the public builder', () => {
  it('holds no count of the pages of the builder of a table', () => {
    const builder = createPageDataBuilder({ columns: COLUMNS });
    expect('pagesCounted' in builder).toBe(false);
  });
});
