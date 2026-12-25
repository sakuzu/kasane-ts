// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The values of a `shape` column held as columns (`ShapeValues`): written with `writeRows`, read
 * with `readValues(..., { shapes: 'columns' })`
 *
 * - Shapes of depths 0 to 3 written as columns read back the same, as columns and as a shape per
 *   row
 * - The rows of several forms are read into a form each, in the order of the rows
 * - The dimensions read are those of the rows together (NaN for a value a point does not have);
 *   a point of a value of a dimension its row does not have is refused
 * - A row without a shape and a row that is not there have no form; a deleted row still in its
 *   page is read
 * - A deleted row written not deleted with its shape as columns is created again
 * - A shape of the numbers of its row is written over its points; another shape is written over
 *   the row, and a row placed elsewhere and a new row go to the delta: each reads back as written
 * - What is not so is refused: a field given both ways, offsets, lengths and indexes that do not
 *   hold
 * - `byteLength` is the bytes of the typed arrays
 * - The objects a read as columns makes follow the forms, not the rows, and a read of one shape
 *   makes no row whole
 */

import type { CoordinateDimensions, Shape, ShapeForm } from '@sakuzu/tabane';
import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RowDimensions } from '../row-blocks/row-dimensions.js';
import { createPageBuilder } from '../row-blocks/row-group-builder.js';
import { rowGeometryOfColumn, rowGeometryOfShape } from '../row-blocks/row-shape.js';
import { ShapeFormReader } from '../row-blocks/shape-reader.js';
import { shapesOfValues, shapeValuesOf } from '../test-support/kasane-model/subject.js';
import { rowInputOfGroup } from './row-group-read.js';
import {
  createRowValues,
  createShapeValues,
  type ShapeValues,
  type TableColumns,
} from './row-values.js';
import { createTables, listPages } from './tables.js';

// What makes a row whole, or the shape of one row, is counted
vi.mock('./row-group-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./row-group-read.js')>();
  return { ...actual, rowInputOfGroup: vi.fn(actual.rowInputOfGroup) };
});
vi.mock('../row-blocks/row-shape.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../row-blocks/row-shape.js')>();
  return {
    ...actual,
    rowGeometryOfColumn: vi.fn(actual.rowGeometryOfColumn),
    rowGeometryOfShape: vi.fn(actual.rowGeometryOfShape),
  };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

// A whole column the tables keep (`'tables'`) is declared: tables without one cannot take in pages
const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
});

const TABLE = '0000000000000-1';

/** The shapes of the depths 0 to 3 */
const SHAPES: readonly Shape[] = [
  { name: 'Point', depth: 0, points: [1, 2] },
  {
    name: 'LineString',
    depth: 1,
    points: [
      [0, 0],
      [1, 1],
      [2, 0],
    ],
  },
  {
    name: 'Polygon',
    depth: 2,
    points: [
      [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 0],
      ],
      [
        [1, 1],
        [2, 1],
        [2, 2],
        [1, 1],
      ],
    ],
  },
  {
    name: 'MultiPolygon',
    depth: 3,
    points: [
      [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 0],
        ],
      ],
      [
        [
          [5, 5],
          [6, 5],
          [6, 6],
          [5, 5],
        ],
        [
          [5.2, 5.2],
          [5.5, 5.2],
          [5.5, 5.5],
          [5.2, 5.2],
        ],
      ],
    ],
  },
];

/** A list of points along a row, of `count` points from `x` */
function line(x: number, count: number): Shape {
  return {
    name: 'LineString',
    depth: 1,
    points: Array.from({ length: count }, (_, k) => [x + k, k]),
  };
}

/** The dimensions of a row: those its look names (`xy` for the others) */
const ROW_DIMENSIONS: RowDimensions = {
  column: 'look',
  getDimensions: (look) => (look as { dims?: CoordinateDimensions } | undefined)?.dims ?? 'xy',
};

/** Tables of the columns */
function tablesOf() {
  return createTables({ columns: COLUMNS, rowDimensions: ROW_DIMENSIONS });
}

type Made = ReturnType<typeof tablesOf>;

/** Rows taken into a table from pages: their ids `<prefix>1`, ..., keys in their order */
function addRows(
  made: Made,
  tableId: string,
  shapes: ReadonlyArray<Shape | null>,
  dims: CoordinateDimensions = 'xy',
  prefix = `${tableId}-r`,
): Int32Array {
  const builder = createPageBuilder({ columns: COLUMNS, rowDimensions: ROW_DIMENSIONS });
  shapes.forEach((shape, i) => {
    builder.addRow({
      id: `${prefix}${i + 1}`,
      key: `V${String(i).padStart(6, '0')}`,
      values: {
        ...(shape && { geometry: shape }),
        ...(dims !== 'xy' && { look: { dims } }),
        properties: { n: i },
      },
    });
  });
  made.writer.addPages(tableId, builder.finish());
  listPages(made.tables).addQueuedPages();
  return Int32Array.from(shapes, (_, i) => made.tables.getRowRef(`${prefix}${i + 1}`) as number);
}

/** The shapes read as columns */
function readColumns(made: Made, rows: Int32Array): ShapeValues {
  const read = made.tables.readValues(rows, ['geometry'], { shapes: 'columns' });
  expect(read.fields.has('geometry')).toBe(false);
  return read.shapes?.get('geometry') as ShapeValues;
}

/** The shapes read as a shape per row */
function readShapes(made: Made, rows: Int32Array): unknown[] {
  return [...(made.tables.readValues(rows, ['geometry']).fields.get('geometry') ?? [])];
}

/** The bytes of the typed arrays of values held as columns, counted one by one */
function bytesOf(values: ShapeValues): number {
  let bytes = values.formIndex.byteLength + values.formRow.byteLength;
  for (const form of values.forms) {
    bytes += form.points.byteLength;
    for (const o of form.offsets) bytes += o.byteLength;
  }
  return bytes;
}

describe('shapes written and read as columns', () => {
  it('reads back shapes of depths 0 to 3 as they were written, as columns and as a shape per row', () => {
    const made = tablesOf();
    const ids = SHAPES.map((_, i) => `n${i}`);
    const rows = made.writer.allocateRowRefs(byteColumnFromStrings(ids));
    const written = shapeValuesOf(SHAPES, 'xy', 'xy');
    made.writer.writeRows(
      createRowValues({
        rows,
        fields: new Map([
          ['parent', ids.map(() => TABLE)],
          ['key', ids.map((_, i) => `V${i}`)],
        ]),
        shapes: new Map([['geometry', written]]),
      }),
    );
    const read = readColumns(made, rows);
    expect(read.dimensions).toBe('xy');
    expect(read.forms).toEqual(written.forms);
    expect([...read.formIndex]).toEqual([...written.formIndex]);
    expect([...read.formRow]).toEqual([...written.formRow]);
    expect(shapesOfValues(read)).toEqual(SHAPES);
    expect(readShapes(made, rows)).toEqual(SHAPES);
    // Written back as they are read, the rows read the same
    made.writer.writeRows({ rows, fields: new Map(), shapes: new Map([['geometry', read]]) });
    expect(readShapes(made, rows)).toEqual(SHAPES);
  });

  it('reads the rows of several forms into a form each, in the order of the rows', () => {
    const made = tablesOf();
    const [point, path, polygon] = SHAPES;
    const rows = addRows(made, TABLE, [point, path, point, polygon, path]);
    const read = readColumns(made, rows);
    expect(read.forms.map((form) => [form.name, form.depth, form.rows])).toEqual([
      ['Point', 0, 2],
      ['LineString', 1, 2],
      ['Polygon', 2, 1],
    ]);
    expect([...read.formIndex]).toEqual([0, 1, 0, 2, 1]);
    expect([...read.formRow]).toEqual([0, 0, 1, 0, 1]);
    // Read in another order, the forms and their rows follow it
    const back = readColumns(made, rows.slice().reverse());
    expect(back.forms.map((form) => form.name)).toEqual(['LineString', 'Polygon', 'Point']);
    expect([...back.formIndex]).toEqual([0, 1, 2, 0, 2]);
    expect([...back.formRow]).toEqual([0, 0, 0, 1, 1]);
    expect(shapesOfValues(back)).toEqual([path, polygon, point, path, point]);
  });

  it('reads rows of other dimensions in their dimensions together, NaN for a value a point does not have', () => {
    const made = tablesOf();
    const z = addRows(made, 'tz', [{ name: 'Point', depth: 0, points: [1, 2, 3] }], 'xyz');
    const m = addRows(made, 'tm', [{ name: 'Point', depth: 0, points: [4, 5, 7] }], 'xym');
    const zm = addRows(made, 'tzm', [{ name: 'Point', depth: 0, points: [6, 7, 8, 9] }], 'xyzm');
    const rows = Int32Array.of(z[0], m[0], zm[0]);
    const read = readColumns(made, rows);
    expect(read.dimensions).toBe('xyzm');
    expect(read.forms).toHaveLength(1);
    expect([...read.forms[0].points]).toEqual([1, 2, 3, NaN, 4, 5, NaN, 7, 6, 7, 8, 9]);
    expect(readColumns(made, Int32Array.of(z[0])).dimensions).toBe('xyz');
    expect(readColumns(made, Int32Array.of(m[0])).dimensions).toBe('xym');
  });

  it('writes the points in the dimensions of the row, and refuses a value of a dimension the row does not have', () => {
    const made = tablesOf();
    const z = addRows(made, 'tz', [{ name: 'Point', depth: 0, points: [1, 2, 3] }], 'xyz');
    const zm = addRows(made, 'tzm', [{ name: 'Point', depth: 0, points: [6, 7, 8, 9] }], 'xyzm');
    const point = (...points: number[]): ShapeValues =>
      createShapeValues({
        dimensions: points.length === 2 ? 'xy' : 'xyzm',
        forms: [
          { name: 'Point', depth: 0, rows: 1, offsets: [], points: Float64Array.from(points) },
        ],
        formIndex: Int16Array.of(0),
        formRow: Int32Array.of(0),
      });
    const write = (rows: Int32Array, values: ShapeValues) =>
      made.writer.writeRows({ rows, fields: new Map(), shapes: new Map([['geometry', values]]) });
    expect(() => write(z, point(1, 2, 3, 5))).toThrow(
      expect.objectContaining({ code: 'invalidInput' }),
    );
    expect(readShapes(made, z)).toEqual([{ name: 'Point', depth: 0, points: [1, 2, 3] }]);
    // An `m` of NaN is left out
    write(z, point(1, 2, 4, NaN));
    expect(readShapes(made, z)).toEqual([{ name: 'Point', depth: 0, points: [1, 2, 4] }]);
    // Points of fewer dimensions than the row: NaN at the others
    write(zm, point(6, 7));
    expect([...readColumns(made, zm).forms[0].points]).toEqual([6, 7, NaN, NaN]);
    expect(readShapes(made, zm)).toEqual([{ name: 'Point', depth: 0, points: [6, 7, NaN, NaN] }]);
  });

  it('gives no form to a row without a shape and to a row that is not there, and reads a deleted row still in its page', () => {
    const made = tablesOf();
    const [point, path] = SHAPES;
    const rows = addRows(made, TABLE, [null, point, path]);
    const absent = made.writer.allocateRowRefs(byteColumnFromStrings(['absent']))[0];
    made.writer.writeRows(
      { rows: rows.subarray(2), fields: new Map(), deleted: Uint8Array.of(1) },
      { restoreToken: made.writer.createRestoreToken() },
    );
    const read = made.tables.readValues(
      Int32Array.of(rows[0], absent, rows[1], rows[2]),
      ['geometry', 'deleted'],
      { shapes: 'columns' },
    );
    const shapes = read.shapes?.get('geometry') as ShapeValues;
    expect([...shapes.formIndex]).toEqual([-1, -1, 0, 1]);
    expect([...(read.deleted ?? [])]).toEqual([0, 1, 0, 1]);
    expect(shapesOfValues(shapes)).toEqual([null, null, point, path]);
  });

  it('makes a deleted row written without its deletion again with its shape as columns, as with a shape per row', () => {
    const made = tablesOf();
    const [point, path] = SHAPES;
    const rows = addRows(made, TABLE, [point, path]);
    const row = rows.subarray(1);
    made.writer.writeRows(
      { rows: row, fields: new Map(), deleted: Uint8Array.of(1) },
      { restoreToken: made.writer.createRestoreToken() },
    );
    const moved = line(10, 5);
    const write = made.writer.writeRows({
      rows: row,
      fields: new Map([
        ['parent', [TABLE]],
        ['key', ['V9']],
      ]),
      shapes: new Map([['geometry', shapeValuesOf([moved], 'xy', 'xy')]]),
    });
    expect([...(write.rows.tables.get(TABLE)?.created ?? [])]).toEqual([row[0]]);
    expect(write.rows.tables.get(TABLE)?.fields.has('geometry')).toBe(true);
    // Made again in the delta, as a new row is
    expect(listPages(made.tables).placeOf(row[0])?.group.delta).toBe(true);
    const read = made.tables.readValues(row, ['geometry', 'key', 'deleted']);
    expect(read.fields.get('geometry')).toEqual([moved]);
    expect(read.fields.get('key')).toEqual(['V9']);
    expect([...(read.deleted ?? [])]).toEqual([0]);
  });

  it('writes a shape of the numbers of its row over its points, another shape over the row, and a row placed elsewhere and a new row in the delta', () => {
    const made = tablesOf();
    const rows = addRows(made, TABLE, [line(0, 3), line(10, 3), line(20, 3)]);
    const fresh = made.writer.allocateRowRefs(byteColumnFromStrings(['fresh']));
    const all = Int32Array.of(...rows, fresh[0]);
    const written = [line(1, 3), line(11, 5), line(21, 3), line(31, 2)];
    const writes: Array<{ handle: number; sameShape: boolean }> = [];
    listPages(made.tables).onRowsWritten((_, list) => {
      for (const write of list) writes.push({ handle: write.handle, sameShape: write.sameShape });
    });
    made.writer.writeRows({
      rows: all,
      fields: new Map([
        ['parent', [undefined, undefined, undefined, TABLE]],
        ['key', [undefined, undefined, 'V9', 'V8']],
      ]),
      shapes: new Map([['geometry', shapeValuesOf(written, 'xy', 'xy')]]),
      selected: new Map([
        ['parent', Uint8Array.of(0, 0, 0, 1)],
        ['key', Uint8Array.of(0, 0, 1, 1)],
      ]),
    });
    const pages = listPages(made.tables);
    const place = (row: number) => pages.placeOf(row);
    // The same numbers: over its points (not made the shape of one row)
    expect(place(rows[0])?.group.delta).toBe(false);
    expect(place(rows[0])?.group.geometries?.geometry(place(rows[0])?.row ?? -1)).toBeUndefined();
    // Other numbers: over the row
    expect(place(rows[1])?.group.delta).toBe(false);
    expect(place(rows[1])?.group.geometries?.geometry(place(rows[1])?.row ?? -1)).toBeDefined();
    // Another key, and a new row: the delta
    expect(place(rows[2])?.group.delta).toBe(true);
    expect(place(fresh[0])?.group.delta).toBe(true);
    expect(writes).toEqual([
      { handle: rows[0], sameShape: true },
      { handle: rows[1], sameShape: false },
    ]);
    // Only the rows of another shape, placed elsewhere or new made a shape of one row
    expect(vi.mocked(rowGeometryOfColumn)).toHaveBeenCalledTimes(3);
    expect(readShapes(made, all)).toEqual(written);
    expect(shapesOfValues(readColumns(made, all))).toEqual(written);
  });

  it('refuses a field given both as a value per row and as columns, and a shape column as columns that is not one', () => {
    const made = tablesOf();
    const rows = addRows(made, TABLE, [SHAPES[0]]);
    const shapes = new Map([['geometry', shapeValuesOf([SHAPES[0]], 'xy', 'xy')]]);
    const both = { rows, fields: new Map([['geometry', [SHAPES[0]]]]), shapes };
    expect(() => createRowValues(both)).toThrow(expect.objectContaining({ code: 'invalidInput' }));
    expect(() => made.writer.writeRows(both)).toThrow(
      expect.objectContaining({ code: 'invalidInput' }),
    );
    const other = new Map([['look', shapeValuesOf([SHAPES[0]], 'xy', 'xy')]]);
    expect(() => made.writer.writeRows({ rows, fields: new Map(), shapes: other })).toThrow(
      expect.objectContaining({ code: 'invalidInput' }),
    );
  });

  it('refuses broken offsets, arrays of other lengths, and indexes out of their range', () => {
    const made = tablesOf();
    const rows = addRows(made, TABLE, [line(0, 3), line(5, 3)]);
    const form = (offsets: Int32Array[], points: number, rowCount = 2): ShapeForm => ({
      name: 'LineString',
      depth: 1,
      rows: rowCount,
      offsets,
      points: new Float64Array(points * 2),
    });
    const good = {
      dimensions: 'xy' as const,
      forms: [form([Int32Array.of(0, 3, 6)], 6)],
      formIndex: Int16Array.of(0, 0),
      formRow: Int32Array.of(0, 1),
    };
    expect(() => createShapeValues(good)).not.toThrow();
    const broken = [
      // Offsets that decrease, that do not start at 0, of another length
      { ...good, forms: [form([Int32Array.of(0, 4, 3)], 3)] },
      { ...good, forms: [form([Int32Array.of(1, 3, 6)], 6)] },
      { ...good, forms: [form([Int32Array.of(0, 3)], 3)] },
      // Points of another length than the offsets count, offsets of another depth
      { ...good, forms: [form([Int32Array.of(0, 3, 6)], 5)] },
      { ...good, forms: [form([], 6)] },
      // formIndex and formRow of other lengths
      { ...good, formRow: Int32Array.of(0) },
      // A form, and a row of a form, out of their range
      { ...good, formIndex: Int16Array.of(0, 1) },
      { ...good, formIndex: Int16Array.of(0, -2) },
      { ...good, formRow: Int32Array.of(0, 2) },
      // Dimensions that are not dimensions
      { ...good, dimensions: 'xyw' },
    ];
    for (const values of broken) {
      expect(() => createShapeValues(values as typeof good)).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
      const shapes = new Map([['geometry', { ...values, byteLength: 0 } as ShapeValues]]);
      expect(() => made.writer.writeRows({ rows, fields: new Map(), shapes })).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
    }
    // Values for another number of rows than the rows
    const shapes = new Map([['geometry', createShapeValues(good)]]);
    expect(() => createRowValues({ rows: rows.subarray(1), fields: new Map(), shapes })).toThrow(
      expect.objectContaining({ code: 'invalidInput' }),
    );
    expect(() =>
      made.writer.writeRows({ rows: rows.subarray(1), fields: new Map(), shapes }),
    ).toThrow(expect.objectContaining({ code: 'invalidInput' }));
    // Nothing was written
    expect(readShapes(made, rows)).toEqual([line(0, 3), line(5, 3)]);
  });

  it('counts in byteLength the bytes of the typed arrays it holds', () => {
    const made = tablesOf();
    const rows = addRows(made, TABLE, [...SHAPES, null, ...SHAPES]);
    const read = readColumns(made, rows);
    expect(read.byteLength).toBe(bytesOf(read));
    const made2 = shapeValuesOf(SHAPES, 'xy', 'xyz');
    expect(made2.byteLength).toBe(bytesOf(made2));
    expect(made2.byteLength).toBeGreaterThan(0);
  });
});

/** The objects reached from a value, the typed arrays left out */
function objectsIn(value: unknown, seen = new Set<object>()): number {
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value)) return 0;
  if (seen.has(value)) return 0;
  seen.add(value);
  const inner =
    value instanceof Map
      ? [...value.keys(), ...value.values()]
      : Array.isArray(value)
        ? value
        : Object.values(value);
  let count = 1;
  for (const entry of inner) count += objectsIn(entry, seen);
  return count;
}

/** A square of a ring of five points at `x` */
function square(x: number): Shape {
  return {
    name: 'Polygon',
    depth: 2,
    points: [
      [
        [x, 0],
        [x + 1, 0],
        [x + 1, 1],
        [x, 1],
        [x, 0],
      ],
    ],
  };
}

describe('the work of a read of the shapes, by the number of rows', () => {
  /** Tables of `count` squares, and their rows */
  function squares(count: number) {
    const made = tablesOf();
    const rows = addRows(
      made,
      TABLE,
      Array.from({ length: count }, (_, i) => square(i)),
    );
    return { made, rows };
  }

  /** The objects a read as columns makes: those of what it returns, and the shapes of rows made */
  function objectsOfRead(count: number): number {
    const { made, rows } = squares(count);
    const makers = [
      vi.spyOn(ShapeFormReader.prototype, 'fullCoordinatesOf'),
      vi.spyOn(ShapeFormReader.prototype, 'coordinatesOf'),
      vi.spyOn(ShapeFormReader.prototype, 'fullPosition'),
      vi.spyOn(ShapeFormReader.prototype, 'position'),
    ];
    vi.mocked(rowGeometryOfColumn).mockClear();
    vi.mocked(rowGeometryOfShape).mockClear();
    vi.mocked(rowInputOfGroup).mockClear();
    const read = made.tables.readValues(rows, ['geometry'], { shapes: 'columns' });
    const made_ =
      makers.reduce((sum, maker) => sum + maker.mock.calls.length, 0) +
      vi.mocked(rowGeometryOfColumn).mock.calls.length +
      vi.mocked(rowGeometryOfShape).mock.calls.length +
      vi.mocked(rowInputOfGroup).mock.calls.length;
    for (const maker of makers) maker.mockRestore();
    expect(shapesOfValues(read.shapes?.get('geometry') as ShapeValues)).toHaveLength(count);
    return objectsIn(read) + made_;
  }

  it('makes as many objects for 10,000 rows as for 1,000 when it reads the shapes as columns', () => {
    const few = objectsOfRead(1_000);
    const many = objectsOfRead(10_000);
    expect(few).toBeGreaterThan(0);
    expect(many / few).toBeLessThan(2);
  });

  it('makes no row whole when it reads one shape, as columns or as a shape per row', () => {
    for (const count of [1_000, 10_000]) {
      const { made, rows } = squares(count);
      vi.mocked(rowInputOfGroup).mockClear();
      made.tables.readValues(rows, ['geometry'], { shapes: 'columns' });
      const values = made.tables.readValues(rows, ['geometry']);
      expect(values.fields.get('geometry')?.[count - 1]).toEqual(square(count - 1));
      expect(vi.mocked(rowInputOfGroup)).toHaveBeenCalledTimes(0);
    }
  });
});
