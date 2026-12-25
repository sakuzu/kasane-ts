// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows a write selects for each field (`RowValues.selected`)
 *
 * - One write gives each row its own fields: a field of a row not selected is not written, and
 *   the change of each table names the fields written to its rows
 * - A field of a row not selected is neither read nor checked: a value no field takes there is
 *   taken, and not written, in `fields` and in `shapes` (a row not selected keeps its shape,
 *   whatever its form), and a row given other dimensions without its shape is refused
 * - A write refused, by one cell selected, changes nothing
 * - A write that names a row twice is refused, and a selection that is not one
 * - The fixed fields are kept by not writing them; `undefined` and `null` written to them are
 *   refused, and a new row not written its key is refused
 * - A row a write writes nothing to (every field given selected, and not for the row) is left as
 *   it is and told in no table
 * - A row without a shape is given other dimensions; a shape given it is checked against them
 * - The parent of a group, as the parent of a row, is not the empty string
 * - A row of a page whose next version is being made is written again into it with the fields
 *   selected for it only
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { describe, expect, it } from 'vitest';
import { shapeValuesOf } from '../test-support/kasane-model/subject.js';
import {
  apply,
  attach,
  newModel,
  tablesOf as pendingTablesOf,
  type Step,
} from '../test-support/pending-versions/harness.js';
import { createRowValues, type RowField, type RowValues, type TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});

/** Two tables, and the type of the rows made in each */
const PLANE = 'plane';
const SPACE = 'space';
/** The types of the rows of two dimensions, and of three */
const FLAT = 'a';
const SOLID = 'solid';

/** A point of the values given */
function point(...values: number[]) {
  return { name: 'Point', depth: 0 as const, points: values };
}

/** The tables, what writes rows, and what reads them */
function tablesOf() {
  const made = createTables({
    columns: COLUMNS,
    rowDimensions: { column: 'type', getDimensions: (type) => (type === SOLID ? 'xyz' : 'xy') },
  });
  const { tables, writer } = made;
  const store = listPages(tables) as TablesStore;
  const written: number[] = [];
  store.onRowsWritten((_, list) => {
    for (const write of list) written.push(write.handle);
  });
  /** New rows, each of every column, in a table */
  const create = (table: string, ids: readonly string[]): Int32Array => {
    const rows = writer.allocateRowRefs(byteColumnFromStrings([...ids]));
    writer.writeRows({
      rows,
      fields: new Map<RowField, unknown[]>([
        ['parent', ids.map(() => table)],
        ['key', ids.map((id) => `V${id}`)],
        ['geometry', ids.map((_, i) => (table === SPACE ? point(i, i, i) : point(i, i)))],
        ['type', ids.map(() => (table === SPACE ? SOLID : FLAT))],
        ['look', ids.map(() => ({ tone: 1 }))],
        ['properties:n', ids.map((_, i) => i)],
        ['pinned', ids.map(() => false)],
      ]),
    });
    store.addQueuedPages();
    store.flushVersions();
    written.length = 0;
    return rows;
  };
  const FIELDS: RowField[] = [
    'parent',
    'key',
    'geometry',
    'type',
    'look',
    'properties:n',
    'properties:m',
    'pinned',
  ];
  /** Every field of rows, read as an object per row */
  const read = (rows: Int32Array) => {
    const values = tables.readValues(rows, FIELDS);
    return Array.from(rows, (_, i) =>
      Object.fromEntries(FIELDS.map((field) => [field, values.fields.get(field)?.[i]])),
    );
  };
  return { tables, writer, store, written, create, read };
}

describe('one write of fields selected per row', () => {
  it('writes each row the fields selected for it, and tells each table the fields of its rows', () => {
    const made = tablesOf();
    const [a, b] = made.create(PLANE, ['a', 'b']);
    const [c] = made.create(SPACE, ['c']);
    const before = made.read(Int32Array.of(a, b, c));
    const change = made.writer.writeRows(
      createRowValues({
        rows: Int32Array.of(a, b, c),
        fields: new Map<RowField, unknown[]>([
          ['properties:n', [10, 20, 30]],
          ['pinned', [true, true, true]],
          ['type', ['t', 't', 't']],
          ['geometry', [point(9, 9), undefined, point(5, 5)]],
        ]),
        selected: new Map([
          ['properties:n', Uint8Array.of(1, 0, 0)],
          ['pinned', Uint8Array.of(0, 1, 0)],
          ['geometry', Uint8Array.of(0, 1, 1)],
        ]),
      }),
    );
    const after = made.read(Int32Array.of(a, b, c));
    // a: its attribute and its type; b: its flag, its type, its shape taken off; c: its type and
    // its shape
    expect(after[0]).toEqual({ ...before[0], 'properties:n': 10, type: 't' });
    expect(after[1]).toEqual({ ...before[1], pinned: true, type: 't', geometry: undefined });
    expect(after[2]).toEqual({ ...before[2], type: 't', geometry: point(5, 5) });
    const plane = change.rows.tables.get(PLANE);
    const space = change.rows.tables.get(SPACE);
    expect([...(plane?.updated ?? [])]).toEqual([a, b]);
    expect([...(plane?.fields ?? [])].sort()).toEqual(
      ['geometry', 'pinned', 'properties:n', 'type'].sort(),
    );
    expect([...(space?.updated ?? [])]).toEqual([c]);
    expect([...(space?.fields ?? [])].sort()).toEqual(['geometry', 'type']);
  });

  it('neither reads nor checks a field of a row not selected, and does not write it', () => {
    const made = tablesOf();
    const [a, b] = made.create(PLANE, ['a', 'b']);
    const before = made.read(Int32Array.of(a, b));
    const unwritten = Symbol('not a value');
    made.writer.writeRows({
      rows: Int32Array.of(a, b),
      fields: new Map<RowField, unknown[]>([
        // A value no column takes, a string with a lone surrogate, a shape that is none
        ['properties:n', [7, unwritten]],
        ['type', ['\ud800', 'u']],
        ['look', [new Map(), { tone: 3 }]],
        ['geometry', [{ name: 'Point', depth: 9 }, point(4, 4)]],
        ['pinned', [unwritten, true]],
        ['parent', [unwritten, PLANE]],
        ['key', [unwritten, 'Vb']],
      ]),
      selected: new Map([
        ['properties:n', Uint8Array.of(1, 0)],
        ['type', Uint8Array.of(0, 1)],
        ['look', Uint8Array.of(0, 1)],
        ['geometry', Uint8Array.of(0, 1)],
        ['pinned', Uint8Array.of(0, 1)],
        ['parent', Uint8Array.of(0, 1)],
        ['key', Uint8Array.of(0, 1)],
      ]),
    });
    const after = made.read(Int32Array.of(a, b));
    expect(after[0]).toEqual({ ...before[0], 'properties:n': 7 });
    expect(after[1]).toEqual({
      ...before[1],
      type: 'u',
      look: { tone: 3 },
      geometry: point(4, 4),
      pinned: true,
    });
  });

  it('keeps the shape of a row not selected whatever its form, given as columns', () => {
    const made = tablesOf();
    const [a, b, c] = made.create(PLANE, ['a', 'b', 'c']);
    const before = made.read(Int32Array.of(a, b, c));
    // a names no form (-1) and b a shape of a value of a dimension it has not: neither is
    // selected, so neither is taken off nor refused
    made.writer.writeRows({
      rows: Int32Array.of(a, b, c),
      fields: new Map(),
      shapes: new Map([
        ['geometry', shapeValuesOf([null, point(1, 1, 1, 1), point(8, 8)], 'xyzm', 'xyzm')],
      ]),
      selected: new Map([['geometry', Uint8Array.of(0, 0, 1)]]),
    });
    const after = made.read(Int32Array.of(a, b, c));
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toEqual(before[1]);
    expect(after[2]).toEqual({ ...before[2], geometry: point(8, 8) });
  });

  it('checks a row given other dimensions without its shape, by the shapes selected', () => {
    const made = tablesOf();
    const [a, b] = made.create(SPACE, ['a', 'b']);
    // a is given two dimensions with its shape of three values not written: refused, nothing
    // written
    const write = (selectedShape: Uint8Array) =>
      made.writer.writeRows({
        rows: Int32Array.of(a, b),
        fields: new Map<RowField, unknown[]>([
          ['parent', [PLANE, PLANE]],
          ['type', [FLAT, SOLID]],
          ['geometry', [point(3, 3), point(6, 6, 6)]],
        ]),
        selected: new Map([['geometry', selectedShape]]),
      });
    const before = made.read(Int32Array.of(a, b));
    expect(() => write(Uint8Array.of(0, 1))).toThrow(/is given the dimensions xy without its/);
    expect(made.read(Int32Array.of(a, b))).toEqual(before);
    // Its shape written, it is written: the rows of both dimensions are in one table
    write(Uint8Array.of(1, 1));
    const after = made.read(Int32Array.of(a, b));
    expect(after[0]).toMatchObject({ parent: PLANE, geometry: point(3, 3) });
    expect(after[1]).toMatchObject({ parent: PLANE, geometry: point(6, 6, 6) });
  });

  it('changes nothing when a field selected of one row is refused', () => {
    const made = tablesOf();
    const [a, b] = made.create(PLANE, ['a', 'b']);
    const before = made.read(Int32Array.of(a, b));
    const stamped = made.store.writeMarks.stamped;
    expect(() =>
      made.writer.writeRows({
        rows: Int32Array.of(a, b),
        fields: new Map<RowField, unknown[]>([
          ['properties:n', [5, 6]],
          ['type', ['t', '\ud800']],
        ]),
        selected: new Map([['type', Uint8Array.of(0, 1)]]),
      }),
    ).toThrow(expect.objectContaining({ code: 'invalidInput' }));
    expect(made.read(Int32Array.of(a, b))).toEqual(before);
    expect(made.written).toEqual([]);
    expect(made.store.writeMarks.stamped).toBe(stamped);
  });
});

describe('the rows a write writes nothing to', () => {
  it('are left as they are and told in no table, every field given being selected', () => {
    const made = tablesOf();
    const [a, b] = made.create(PLANE, ['a', 'b']);
    const [c] = made.create(SPACE, ['c']);
    const before = made.read(Int32Array.of(a, b, c));
    // b and c are selected by no field: only a is written, and only the plane is told
    const change = made.writer.writeRows({
      rows: Int32Array.of(a, b, c),
      fields: new Map<RowField, unknown[]>([
        ['properties:n', [10, 20, 30]],
        ['look', [{ tone: 2 }, { tone: 2 }, { tone: 2 }]],
      ]),
      selected: new Map([
        ['properties:n', Uint8Array.of(1, 0, 0)],
        ['look', Uint8Array.of(1, 0, 0)],
      ]),
    });
    const afterA = { ...before[0], 'properties:n': 10, look: { tone: 2 } };
    expect(made.read(Int32Array.of(a, b, c))).toEqual([afterA, before[1], before[2]]);
    expect([...change.rows.tables.keys()]).toEqual([PLANE]);
    expect([...(change.rows.tables.get(PLANE)?.updated ?? [])]).toEqual([a]);
    expect(made.written).toEqual([a]);
    // A write that selects no row writes and tells nothing
    made.written.length = 0;
    const stamped = made.store.writeMarks.stamped;
    const none = made.writer.writeRows({
      rows: Int32Array.of(a, b),
      fields: new Map(),
      shapes: new Map([['geometry', shapeValuesOf([point(1, 1), point(2, 2)], 'xy', 'xy')]]),
      selected: new Map([['geometry', Uint8Array.of(0, 0)]]),
    });
    expect(none.rows.tables.size).toBe(0);
    expect(made.written).toEqual([]);
    expect(made.read(Int32Array.of(a, b))).toEqual([afterA, before[1]]);
    expect(made.store.writeMarks.stamped).toBe(stamped);
  });

  it('are written and told when a field is given without a selection, or the deletion', () => {
    const made = tablesOf();
    const [a, b] = made.create(PLANE, ['a', 'b']);
    const change = made.writer.writeRows({
      rows: Int32Array.of(a, b),
      fields: new Map<RowField, unknown[]>([
        ['properties:n', [10, 20]],
        ['pinned', [true, true]],
      ]),
      selected: new Map([['properties:n', Uint8Array.of(1, 0)]]),
    });
    expect([...(change.rows.tables.get(PLANE)?.updated ?? [])]).toEqual([a, b]);
    const deletion = made.writer.writeRows({
      rows: Int32Array.of(a, b),
      fields: new Map<RowField, unknown[]>([['properties:n', [1, 2]]]),
      deleted: Uint8Array.of(0, 0),
      selected: new Map([['properties:n', Uint8Array.of(1, 0)]]),
    });
    expect([...(deletion.rows.tables.get(PLANE)?.updated ?? [])]).toEqual([a, b]);
    expect(made.read(Int32Array.of(a, b)).map((row) => row['properties:n'])).toEqual([1, 1]);
  });
});

describe('a row without a shape given other dimensions', () => {
  it('is written them, having no positions; a shape given it is checked against them', () => {
    const made = tablesOf();
    const [a, b] = made.create(SPACE, ['a', 'b']);
    // The shapes taken off, a and b have no positions
    made.writer.writeRows({
      rows: Int32Array.of(a, b),
      fields: new Map<RowField, unknown[]>([['geometry', [null, null]]]),
    });
    made.store.addQueuedPages();
    made.store.flushVersions();
    made.writer.writeRows({
      rows: Int32Array.of(a),
      fields: new Map<RowField, unknown[]>([['type', [FLAT]]]),
    });
    expect(made.read(Int32Array.of(a))[0]).toMatchObject({ type: FLAT, geometry: undefined });
    // A shape of the dimensions it had is refused, one of those it is given is written
    const before = made.read(Int32Array.of(b));
    const write = (geometry: unknown) =>
      made.writer.writeRows({
        rows: Int32Array.of(b),
        fields: new Map<RowField, unknown[]>([
          ['type', [FLAT]],
          ['geometry', [geometry]],
        ]),
      });
    expect(() => write(point(1, 1, 1))).toThrow(expect.objectContaining({ code: 'invalidInput' }));
    expect(made.read(Int32Array.of(b))).toEqual(before);
    write(point(1, 1));
    expect(made.read(Int32Array.of(b))[0]).toMatchObject({ type: FLAT, geometry: point(1, 1) });
  });
});

describe('what a write is refused for', () => {
  it('refuses a row named twice, writing nothing', () => {
    const made = tablesOf();
    const [a, b] = made.create(PLANE, ['a', 'b']);
    const before = made.read(Int32Array.of(a, b));
    expect(() =>
      made.writer.writeRows({
        rows: Int32Array.of(a, b, a),
        fields: new Map<RowField, unknown[]>([['properties:n', [1, 2, 3]]]),
      }),
    ).toThrow(/row \d+ is given twice/);
    expect(made.read(Int32Array.of(a, b))).toEqual(before);
    expect(made.written).toEqual([]);
    // Once each, the same rows are written
    made.writer.writeRows({
      rows: Int32Array.of(a, b),
      fields: new Map<RowField, unknown[]>([['properties:n', [1, 2]]]),
    });
    expect(made.read(Int32Array.of(a, b)).map((row) => row['properties:n'])).toEqual([1, 2]);
  });

  it('refuses a selection that is not one', () => {
    const made = tablesOf();
    const [a] = made.create(PLANE, ['a']);
    const values = (selected: unknown): RowValues =>
      ({
        rows: Int32Array.of(a),
        fields: new Map<RowField, unknown[]>([['type', ['t']]]),
        deleted: Uint8Array.of(0),
        selected,
      }) as RowValues;
    for (const selected of [
      [['type', Uint8Array.of(1)]],
      new Map([['type', [1]]]),
      new Map([['type', Uint8Array.of(1, 1)]]),
      new Map([['look', Uint8Array.of(1)]]),
      new Map([['deleted', Uint8Array.of(1)]]),
    ]) {
      expect(() => made.writer.writeRows(values(selected))).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
      expect(() => createRowValues(values(selected))).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
    }
    expect(made.read(Int32Array.of(a))[0].type).toBe('a');
  });
});

describe('the fixed fields', () => {
  it('are kept by a row they are not written to', () => {
    const made = tablesOf();
    const [a, b] = made.create(PLANE, ['a', 'b']);
    made.writer.writeRows({
      rows: Int32Array.of(a, b),
      fields: new Map<RowField, unknown[]>([
        ['parent', [SPACE, undefined]],
        ['key', [undefined, 'Vz']],
        ['geometry', [point(2, 2), undefined]],
      ]),
      selected: new Map([
        ['parent', Uint8Array.of(1, 0)],
        ['key', Uint8Array.of(0, 1)],
        ['geometry', Uint8Array.of(1, 0)],
      ]),
    });
    const [ra, rb] = made.read(Int32Array.of(a, b));
    expect(ra).toMatchObject({ parent: SPACE, key: 'Va', geometry: point(2, 2) });
    expect(rb).toMatchObject({ parent: PLANE, key: 'Vz', geometry: point(1, 1) });
  });

  it('refuses undefined and null written to them, and a new row not written its key', () => {
    const made = tablesOf();
    const [a] = made.create(PLANE, ['a']);
    for (const [field, value] of [
      ['parent', undefined],
      ['parent', null],
      ['key', undefined],
      ['key', null],
    ] as const) {
      expect(() =>
        made.writer.writeRows({ rows: Int32Array.of(a), fields: new Map([[field, [value]]]) }),
      ).toThrow(expect.objectContaining({ code: 'invalidInput' }));
    }
    expect(made.read(Int32Array.of(a))[0]).toMatchObject({ parent: PLANE, key: 'Va' });
    const [fresh] = made.writer.allocateRowRefs(byteColumnFromStrings(['fresh']));
    expect(() =>
      made.writer.writeRows({
        rows: Int32Array.of(fresh),
        fields: new Map<RowField, unknown[]>([
          ['parent', [PLANE]],
          ['key', ['Vf']],
        ]),
        selected: new Map([['key', Uint8Array.of(0)]]),
      }),
    ).toThrow(/a new row needs key/);
    expect(made.store.placeOf(fresh)).toBeUndefined();
  });
});

describe('the parent of a group', () => {
  it('is the id of a table, the empty string refused as for a row', () => {
    const made = tablesOf();
    const group = (parent: string) =>
      made.writer.writeGroups({
        groups: Int32Array.of(1),
        fields: new Map([
          ['id', ['g1']],
          ['parent', [parent]],
          ['key', ['G1']],
        ]),
      });
    expect(() => group('')).toThrow(/parent of the group 1 is not an id/);
    expect(made.tables.getGroupKey(1)).toBeUndefined();
    group(PLANE);
    expect(made.tables.getGroupKey(1)).toBe('G1');
    const [a] = made.create(PLANE, ['a']);
    expect(() =>
      made.writer.writeRows({
        rows: Int32Array.of(a),
        fields: new Map<RowField, unknown[]>([['parent', ['']]]),
      }),
    ).toThrow(/parent of the row \d+ is not an id/);
  });
});

describe('a row of a page whose next version is being made', () => {
  it('is written again into it with the fields selected for it only', () => {
    const tested = pendingTablesOf(false);
    const model = newModel();
    const held = attach(tested, false);
    // The page of n0 and n2 is built again with n1, and the version waits for the side that draws
    const steps: Step[] = [
      {
        op: 'pages',
        table: 'u',
        rows: [
          { id: 'n0', parent: 'u', key: 'VV040', n: 40 },
          { id: 'n2', parent: 'u', key: 'VV042', n: 42 },
        ],
      },
      { op: 'create', rows: [{ id: 'n1', parent: 'u', key: 'W3', n: 41 }] },
      { op: 'remove', ids: ['n0'], token: 'k0' },
      { op: 'flush' },
    ];
    for (const step of steps) apply(step, model, tested, held);
    // n2 is written its attribute, and n0, kept deleted, its flag
    const rows = tested.refsOf(['n2', 'n0']);
    const before = tested.tables.readValues(rows, ['properties:n', 'pinned']);
    tested.writer.writeRows({
      rows,
      fields: new Map<RowField, unknown[]>([
        ['properties:n', [142, 140]],
        ['pinned', [false, true]],
      ]),
      deleted: Uint8Array.of(0, 1),
      selected: new Map([
        ['properties:n', Uint8Array.of(1, 0)],
        ['pinned', Uint8Array.of(0, 1)],
      ]),
    });
    held.up = true;
    tested.store.flushVersions();
    expect(tested.store.versionStats().swapped).toBeGreaterThan(0);
    const after = tested.tables.readValues(rows, ['properties:n', 'pinned']);
    expect(after.fields.get('properties:n')).toEqual([142, before.fields.get('properties:n')?.[1]]);
    expect(after.fields.get('pinned')).toEqual([before.fields.get('pinned')?.[0], true]);
    expect(tested.writer.getRowRefWithDeleted('n0')?.deleted).toBe(true);
  });
});
