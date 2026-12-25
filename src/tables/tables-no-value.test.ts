// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A value of a row, and no value: one rule for every column
 *
 * - `undefined` takes a value off whatever the column; `null` does too in a `shape` and a `flag`
 *   column, and is a value of a `value` column (either dictionary) and of a key of a `struct`
 *   column. A `shape` column given as columns takes the shape off a row of -1
 * - A new row needs its parent and its key only, and holds no value of a column it is not given
 * - A write that gives a row without a shape a shape, or takes it off a row, puts the row in the
 *   delta: it comes into the spatial index, or leaves it; a shape taken off a row without one is
 *   written in place, and changes nothing. A row without a shape has no box: the boxes the user
 *   gives (`rowBBoxes`) are not asked of it
 * - What a row reads, written back to another row, makes the other row hold the same, its values
 *   of none included
 * - A deleted row written `deleted: 0` comes back as it was, the values given written over; written
 *   `deleted: 1` it stays deleted with the values given; written without its deletion it is made
 *   again as a new row of the values given alone (refused without its parent), and the token that
 *   kept it lets it go without telling it
 * - Every page holds the numbers of the column the tables keep, all 0 when none of its rows holds
 *   a value of it, built or merged: a value written to one of its rows, and a value taken off, are
 *   written in place, and a page without the numbers is refused. The number 0 of that column is
 *   taken in, whatever the page
 * - The flags of the groups follow the same rule; their fixed fields are kept by not writing them
 *   (a field not given, or not selected), and `undefined` is refused for them
 * - The value of a row read by what the user gives is undefined for a row of no type, and a value of
 *   a type that is not a string, in a page built on the main thread and in one a Worker built
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { describe, expect, it } from 'vitest';
import type { RowBBoxes } from '../row-blocks/row-boxes.js';
import { rowColumnLayoutOf } from '../row-blocks/row-columns.js';
import { createPageBuilder, createPageDataBuilder } from '../row-blocks/row-group-builder.js';
import { mergePages } from '../row-blocks/row-group-merge.js';
import type { PageData, PageDictionary } from '../row-blocks/row-group-types.js';
import type { RowRead } from '../row-blocks/row-read-type.js';
import { transferList } from '../row-blocks/transfer-list.js';
import { shapeValuesOf } from '../test-support/kasane-model/subject.js';
import type { RowField, RowValues, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import { checkStyleNumbers } from './write-checks.js';

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  fid: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});

const GROUP_COLUMNS: TableColumns = Object.freeze({ hidden: 'flag' });

const TABLE = '0000000000000-1';

/** The place of the column `look` in `PageData.wholes` */
const LOOK_AT = rowColumnLayoutOf(COLUMNS).wholes.indexOf('look');

/** Every field the rows of the tests hold */
const FIELDS: readonly RowField[] = [
  'parent',
  'key',
  'geometry',
  'type',
  'fid',
  'look',
  'properties',
  'pinned',
];

/** A point */
function point(x: number) {
  return { name: 'Point', depth: 0 as const, points: [x, x] };
}

/** The tables, the store of the side that draws, and what writes and reads them */
function tablesOf(options: Partial<Parameters<typeof createTables>[0]> = {}) {
  const released: number[] = [];
  const made = createTables({
    columns: COLUMNS,
    groupColumns: GROUP_COLUMNS,
    onRelease: (rows) => released.push(...rows),
    ...options,
  });
  const { tables, writer } = made;
  const store = listPages(tables) as TablesStore;
  const refOf = (id: string) => writer.allocateRowRefs(byteColumnFromStrings([id]))[0];
  /** Writes one row, its fields given as entries */
  const write = (
    ref: number,
    entries: ReadonlyArray<readonly [RowField, unknown]>,
    rest: Partial<RowValues> = {},
    restoreToken?: number,
  ) =>
    writer.writeRows(
      {
        rows: Int32Array.of(ref),
        fields: new Map(entries.map(([field, value]) => [field, [value]])),
        ...rest,
      },
      restoreToken === undefined ? {} : { restoreToken },
    );
  /** The fields of one row, read */
  const read = (ref: number, fields: readonly RowField[] = FIELDS) => {
    const values = tables.readValues(Int32Array.of(ref), fields);
    return Object.fromEntries(fields.map((field) => [field, values.fields.get(field)?.[0]]));
  };
  /** Whether a row is read from the delta of its table */
  const inDelta = (ref: number) => store.placeOf(ref)?.group.delta === true;
  /** The rows a scan of a box reads */
  const scanned = (box: [number, number, number, number]): number[] => {
    const out: number[] = [];
    for (const batch of tables.scan({ tableIds: [TABLE], bbox: box })) out.push(...batch);
    return out.sort((a, b) => a - b);
  };
  /** Runs the work of the tables to its end */
  const settle = () => {
    for (let i = 0; i < 32 && (i === 0 || store.hasPendingWork); i++) {
      store.addQueuedPages();
      store.flushVersions();
    }
  };
  return { tables, writer, store, refOf, write, read, inDelta, scanned, settle, released };
}

/** A row of every column, written as a new row */
function fullRow(made: ReturnType<typeof tablesOf>, id: string, x: number): number {
  const ref = made.refOf(id);
  made.write(ref, [
    ['parent', TABLE],
    ['key', `V${id}`],
    ['geometry', point(x)],
    ['type', 'a'],
    ['fid', `f${id}`],
    ['look', { tone: 1 }],
    ['properties:n', 1],
    ['properties:s', 'x'],
    ['pinned', true],
  ]);
  return ref;
}

describe('no value, in every column', () => {
  for (const none of [undefined, null] as const) {
    it(`takes the shape and the flag off a row with ${none}`, () => {
      const made = tablesOf();
      const ref = fullRow(made, 'a', 1);
      made.settle();
      made.write(ref, [
        ['geometry', none],
        ['pinned', none],
      ]);
      made.settle();
      const read = made.read(ref);
      expect(read.geometry).toBeUndefined();
      expect(read.pinned).toBe(false);
    });
  }

  it('takes the shape off a row of -1 in the shapes given as columns', () => {
    const made = tablesOf();
    const refs = [fullRow(made, 'a', 1), fullRow(made, 'b', 2)];
    made.settle();
    made.writer.writeRows({
      rows: Int32Array.from(refs),
      fields: new Map(),
      shapes: new Map([['geometry', shapeValuesOf([point(5), undefined], 'xy', 'xy')]]),
    });
    expect(made.read(refs[0]).geometry).toEqual(point(5));
    expect(made.read(refs[1]).geometry).toBeUndefined();
  });

  it('takes a value of a value column off with undefined, and keeps null as a value, in either dictionary', () => {
    const made = tablesOf();
    const ref = fullRow(made, 'a', 1);
    const other = fullRow(made, 'b', 2);
    made.settle();
    made.write(ref, [
      ['fid', undefined],
      ['look', undefined],
    ]);
    made.write(other, [
      ['fid', null],
      ['look', null],
    ]);
    made.settle();
    expect(made.read(ref)).toMatchObject({ fid: undefined, look: undefined });
    expect(made.read(other)).toMatchObject({ fid: null, look: null });
    // The values a row has none of, read, are not there
    const values = made.tables.readValues(Int32Array.of(ref, other), ['fid', 'look']);
    expect(values.fields.get('fid')).toEqual([undefined, null]);
    expect(values.fields.get('look')).toEqual([undefined, null]);
  });

  it('takes a key of a struct column off with undefined, and keeps null as its value', () => {
    const made = tablesOf();
    const ref = fullRow(made, 'a', 1);
    made.settle();
    made.write(ref, [
      ['properties:n', null],
      ['properties:s', undefined],
    ]);
    expect(made.read(ref).properties).toEqual({ n: null });
    expect(made.tables.listKeys('properties', Int32Array.of(ref))).toEqual(['n']);
    made.settle();
    expect(made.read(ref, ['properties:n', 'properties:s'])).toEqual({
      'properties:n': null,
      'properties:s': undefined,
    });
  });

  it('makes a new row of its parent and its key alone, holding no value of the other columns', () => {
    const made = tablesOf();
    const ref = made.refOf('a');
    made.write(ref, [
      ['parent', TABLE],
      ['key', 'V'],
    ]);
    expect(made.read(ref)).toEqual({
      parent: TABLE,
      key: 'V',
      geometry: undefined,
      type: undefined,
      fid: undefined,
      look: undefined,
      properties: {},
      pinned: false,
    });
    made.settle();
    expect(made.read(ref).geometry).toBeUndefined();
    expect(made.scanned([-1e9, -1e9, 1e9, 1e9])).toEqual([]);
    expect(made.tables.get(TABLE)?.rowCount).toBe(1);
  });

  it('refuses a new row without its key, and without its parent', () => {
    const made = tablesOf();
    expect(() => made.write(made.refOf('a'), [['parent', TABLE]])).toThrow(/needs key/);
    expect(() => made.write(made.refOf('b'), [['key', 'V']])).toThrow(/needs parent/);
  });
});

describe('a shape given or taken off', () => {
  it('puts the row in the delta, out of the spatial index and into it again', () => {
    const made = tablesOf();
    const ref = fullRow(made, 'a', 1);
    made.settle();
    expect(made.scanned([0, 0, 2, 2])).toEqual([ref]);
    made.write(ref, [['geometry', undefined]]);
    expect(made.inDelta(ref)).toBe(true);
    expect(made.scanned([0, 0, 2, 2])).toEqual([]);
    made.settle();
    expect(made.inDelta(ref)).toBe(false);
    expect(made.scanned([-1e9, -1e9, 1e9, 1e9])).toEqual([]);
    made.write(ref, [['geometry', point(7)]]);
    expect(made.inDelta(ref)).toBe(true);
    expect(made.scanned([6, 6, 8, 8])).toEqual([ref]);
    made.settle();
    expect(made.scanned([6, 6, 8, 8])).toEqual([ref]);
    expect(made.read(ref).geometry).toEqual(point(7));
  });

  it('writes a shape taken off a row without one in place, changing nothing', () => {
    const made = tablesOf();
    const ref = made.refOf('a');
    made.write(ref, [
      ['parent', TABLE],
      ['key', 'V'],
      ['type', 'a'],
    ]);
    made.settle();
    expect(made.inDelta(ref)).toBe(false);
    const write = made.write(ref, [['geometry', null]]);
    expect(made.inDelta(ref)).toBe(false);
    expect([...(write.rows.tables.get(TABLE)?.updated ?? [])]).toEqual([ref]);
    expect(made.read(ref).geometry).toBeUndefined();
  });

  it('asks no box of a row without a shape of what the user gives', () => {
    const asked: string[] = [];
    const boxes: RowBBoxes = {
      column: 'type',
      hasBBox: (type) => {
        asked.push(`hasBBox ${type}`);
        return true;
      },
      writeBBox: (row: RowRead, out: Float64Array) => {
        asked.push(`writeBBox ${row.row}`);
        const shape = row.getShape();
        if (!shape) throw new Error('asked the box of a row without a shape');
        const x = shape.form.points[shape.formRow * 2];
        out.set([x, x, x + 1, x + 1]);
        return true;
      },
    };
    const made = tablesOf({ rowBBoxes: boxes });
    const ref = made.refOf('a');
    made.write(ref, [
      ['parent', TABLE],
      ['key', 'V'],
      ['type', 'image'],
    ]);
    made.settle();
    made.write(ref, [['properties:n', 1]]);
    made.settle();
    expect(made.scanned([-1e9, -1e9, 1e9, 1e9])).toEqual([]);
    made.writer.refreshBBoxes();
    expect(made.scanned([-1e9, -1e9, 1e9, 1e9])).toEqual([]);
    expect(asked).toEqual([]);
    made.write(ref, [['geometry', point(3)]]);
    made.settle();
    expect(made.scanned([3, 3, 4, 4])).toEqual([ref]);
    expect(asked).toContain(`writeBBox ${ref}`);
  });
});

describe('what a row reads, written back to another row', () => {
  it('makes the other row hold the same, its values of none included', () => {
    const made = tablesOf();
    const full = fullRow(made, 'a', 1);
    const empty = made.refOf('b');
    made.write(empty, [
      ['parent', TABLE],
      ['key', 'Vb'],
    ]);
    made.settle();
    const fields: RowField[] = ['geometry', 'type', 'fid', 'look', 'pinned'];
    const read = made.tables.readValues(Int32Array.of(empty), fields);
    made.writer.writeRows({ ...read, rows: Int32Array.of(full) });
    made.settle();
    expect(made.read(full, fields)).toEqual(made.read(empty, fields));
    expect(made.read(full, fields)).toEqual({
      geometry: undefined,
      type: undefined,
      fid: undefined,
      look: undefined,
      pinned: false,
    });
    // As columns too: the shape comes back
    const back = made.refOf('c');
    made.write(back, [
      ['parent', TABLE],
      ['key', 'Vc'],
      ['geometry', point(9)],
    ]);
    const shapes = made.tables.readValues(Int32Array.of(back), ['geometry'], {
      shapes: 'columns',
    });
    made.writer.writeRows({ ...shapes, rows: Int32Array.of(full) });
    expect(made.read(full).geometry).toEqual(point(9));
    const none = made.tables.readValues(Int32Array.of(empty), ['geometry'], { shapes: 'columns' });
    made.writer.writeRows({ ...none, rows: Int32Array.of(full) });
    expect(made.read(full).geometry).toBeUndefined();
  });
});

describe('a deleted row written', () => {
  /** A row of every column, deleted and kept by a token */
  function deletedRow() {
    const made = tablesOf();
    const ref = fullRow(made, 'a', 1);
    made.settle();
    const token = made.writer.createRestoreToken();
    made.write(ref, [], { deleted: Uint8Array.of(1) }, token);
    return { made, ref, token };
  }

  it('comes back as it was, with the values given written over, written deleted 0', () => {
    const { made, ref } = deletedRow();
    made.write(
      ref,
      [
        ['properties:n', 2],
        ['look', undefined],
      ],
      { deleted: Uint8Array.of(0) },
    );
    expect(made.read(ref)).toMatchObject({
      geometry: point(1),
      type: 'a',
      fid: 'fa',
      look: undefined,
      properties: { n: 2, s: 'x' },
      pinned: true,
    });
  });

  it('stays deleted with the values given, written deleted 1, and comes back with them', () => {
    const { made, ref, token } = deletedRow();
    made.write(
      ref,
      [
        ['geometry', undefined],
        ['properties:n', 3],
      ],
      { deleted: Uint8Array.of(1) },
    );
    expect(made.writer.getRowRefWithDeleted('a')?.deleted).toBe(true);
    expect(made.scanned([-1e9, -1e9, 1e9, 1e9])).toEqual([]);
    made.settle();
    expect(made.writer.getRowRefWithDeleted('a')?.deleted).toBe(true);
    made.write(ref, [], { deleted: Uint8Array.of(0) });
    expect(made.read(ref)).toMatchObject({ geometry: undefined, properties: { n: 3, s: 'x' } });
    made.writer.release(token);
    expect(made.released).toEqual([]);
  });

  it('is made again as a new row of the values given alone, written without its deletion, and its token lets it go untold', () => {
    const { made, ref, token } = deletedRow();
    const write = made.write(ref, [
      ['parent', TABLE],
      ['key', 'W'],
      ['properties:n', 4],
    ]);
    expect([...(write.rows.tables.get(TABLE)?.created ?? [])]).toEqual([ref]);
    expect(made.tables.getRowRef('a')).toBe(ref);
    expect(made.read(ref)).toEqual({
      parent: TABLE,
      key: 'W',
      geometry: undefined,
      type: undefined,
      fid: undefined,
      look: undefined,
      properties: { n: 4 },
      pinned: false,
    });
    made.writer.release(token);
    made.settle();
    expect(made.released).toEqual([]);
    expect(made.writer.getRowRefWithDeleted('a')?.deleted).toBe(false);
  });

  it('is refused without its parent, written without its deletion, and stays as it was', () => {
    const { made, ref, token } = deletedRow();
    expect(() => made.write(ref, [['key', 'W']])).toThrow(/needs parent/);
    expect(made.writer.getRowRefWithDeleted('a')?.deleted).toBe(true);
    made.writer.release(token);
    expect(made.released).toEqual([ref]);
  });
});

describe('the column the tables keep, on a page of no value of it', () => {
  /** A page of two rows of no look, taken in */
  function pageOfNoLook() {
    const made = tablesOf();
    const builder = createPageBuilder({ columns: COLUMNS });
    for (const id of ['a', 'b']) {
      builder.addRow({ id, key: `V${id}`, values: { geometry: point(1), type: 't' } });
    }
    made.writer.addPages(TABLE, builder.finish());
    made.store.addQueuedPages();
    const refs = Int32Array.from(['a', 'b'], (id) => made.tables.getRowRef(id) as number);
    return { made, refs };
  }

  it('has its numbers, all 0', () => {
    const { made, refs } = pageOfNoLook();
    const place = made.store.placeOf(refs[0]);
    const column = place?.group.data.wholes[LOOK_AT] as PageDictionary;
    expect([...column.indexes]).toEqual([0, 0]);
    expect(column.dictionary).toBeNull();
    expect(made.read(refs[0]).look).toBeUndefined();
  });

  it('writes a value to one of its rows in place, and reads the value', () => {
    const { made, refs } = pageOfNoLook();
    made.write(refs[0], [['look', { tone: 2 }]]);
    expect(made.inDelta(refs[0])).toBe(false);
    expect(made.store.deltaStats().rows).toBe(0);
    expect(made.read(refs[0]).look).toEqual({ tone: 2 });
    expect(made.read(refs[1]).look).toBeUndefined();
    made.settle();
    expect(made.read(refs[0]).look).toEqual({ tone: 2 });
    expect(made.read(refs[1]).look).toBeUndefined();
  });

  it('writes a value taken off in place', () => {
    const { made, refs } = pageOfNoLook();
    made.write(refs[0], [['look', undefined]]);
    expect(made.inDelta(refs[0])).toBe(false);
    made.write(refs[0], [['look', { tone: 2 }]]);
    made.write(refs[0], [['look', undefined]]);
    expect(made.inDelta(refs[0])).toBe(false);
    expect(made.read(refs[0]).look).toBeUndefined();
    expect(made.store.styles.size).toBe(0);
  });

  it('is held by a page built and by a page merged, and a page without it is refused', () => {
    const builder = createPageDataBuilder({ columns: COLUMNS });
    builder.addRow({ id: 'a', key: 'Va', values: { geometry: point(1) } });
    builder.addRow({ id: 'b', key: 'Vb', values: { geometry: point(2) } });
    const [built] = builder.finish() as PageData[];
    const column = built.wholes[LOOK_AT] as PageDictionary;
    expect([...column.indexes]).toEqual([0, 0]);
    // A page sent from a Worker keeps it
    const [sent] = structuredClone([built], { transfer: transferList([built]) }) as PageData[];
    expect([...(sent.wholes[LOOK_AT] as PageDictionary).indexes]).toEqual([0, 0]);
    // Numbered as the tables number it (no value stays 0), and merged
    (sent.wholes[LOOK_AT] as PageDictionary).dictionary = null;
    const [merged] = mergePages({
      columns: COLUMNS,
      sources: [sent],
      sourceRows: Int32Array.of(0, 1, 0, 0),
    }) as PageData[];
    expect([...(merged.wholes[LOOK_AT] as PageDictionary).indexes]).toEqual([0, 0]);
    // Without it, a page is refused by a merge and by the tables
    const lacking: PageData = {
      ...merged,
      wholes: merged.wholes.map((w, i) => (i === LOOK_AT ? null : w)),
    };
    expect(() =>
      mergePages({
        columns: COLUMNS,
        sources: [lacking],
        sourceRows: Int32Array.of(0, 0),
      }),
    ).toThrow(expect.objectContaining({ code: 'invalidInput' }));
    const made = tablesOf();
    expect(() => made.writer.addPages(TABLE, [lacking])).toThrow(
      expect.objectContaining({ code: 'invalidInput' }),
    );
    made.writer.addPages(TABLE, [merged]);
    made.store.addQueuedPages();
    expect(made.read(made.tables.getRowRef('a') as number).look).toBeUndefined();
  });

  it('takes in the number 0 of a page numbered already, and checks the others', () => {
    const made = tablesOf();
    const builder = createPageDataBuilder({ columns: COLUMNS });
    builder.addRow({ id: 'a', key: 'Va', values: { geometry: point(1), look: { tone: 1 } } });
    builder.addRow({ id: 'b', key: 'Vb', values: { geometry: point(2) } });
    const [page] = builder.finish() as PageData[];
    const column = page.wholes[LOOK_AT] as PageDictionary;
    // Numbered as the tables number it: entry 1 is the number of its value, 0 stays 0
    const number = made.store.styles.intern({ tone: 1 });
    made.store.styles.retain(number);
    for (let r = 0; r < page.length; r++) {
      (column.indexes as Uint32Array)[r] = column.indexes[r] === 0 ? 0 : number;
    }
    column.dictionary = null;
    made.writer.addPages(TABLE, [page]);
    made.store.addQueuedPages();
    expect(made.read(made.tables.getRowRef('a') as number).look).toEqual({ tone: 1 });
    expect(made.read(made.tables.getRowRef('b') as number).look).toBeUndefined();
    expect(() => checkStyleNumbers(Uint32Array.of(0, number), made.store.styles)).not.toThrow();
    expect(() => checkStyleNumbers(Uint32Array.of(0, number + 1), made.store.styles)).toThrow(
      /unknown/,
    );
  });
});

describe('the groups', () => {
  it('lower a flag written undefined or null, and keep their fixed fields not selected', () => {
    const made = tablesOf();
    const groups = Int32Array.of(1, 2, 3);
    made.writer.writeGroups({
      groups,
      fields: new Map([
        ['id', ['g1', 'g2', 'g3']],
        ['parent', [TABLE, TABLE, TABLE]],
        ['key', ['A', 'B', 'C']],
        ['hidden', [true, true, true]],
      ]),
    });
    made.writer.writeGroups({
      groups,
      fields: new Map([
        ['key', [undefined, 'D', undefined]],
        ['hidden', [undefined, null, false]],
      ]),
      selected: new Map([['key', Uint8Array.of(0, 1, 0)]]),
    });
    const bit = made.store.groups.flagBitOf('hidden');
    for (const group of groups) expect(made.store.groups.flagsOf(group) & bit).toBe(0);
    expect(made.tables.getGroupRef('g1')).toBe(1);
    expect(made.tables.getGroupKey(1)).toBe('A');
    expect(made.tables.getGroupKey(2)).toBe('D');
    expect(() =>
      made.writer.writeGroups({ groups: Int32Array.of(1), fields: new Map([['hidden', [1]]]) }),
    ).toThrow(/not a boolean/);
    // `undefined` keeps no fixed field: it is refused
    expect(() =>
      made.writer.writeGroups({
        groups: Int32Array.of(1),
        fields: new Map([['key', [undefined]]]),
      }),
    ).toThrow(/key of the group 1 is not a string/);
  });
});

describe('the values of a row read by what the user gives', () => {
  it('are those the row holds, undefined for none, of a page or of rows written', () => {
    const asked = new Set<unknown>();
    const read = new Set<unknown>();
    const rowBoxes: RowBBoxes = {
      column: 'type',
      hasBBox: (type) => {
        asked.add(type);
        return true;
      },
      writeBBox: (row, out) => {
        read.add(row.getValue('type'));
        out.set([0, 0, 1, 1]);
        return true;
      },
    };
    const columns: TableColumns = Object.freeze({ geometry: 'shape', type: 'value' });
    const builder = createPageBuilder({ columns });
    builder.addRow({ id: 'a', key: 'Va', values: { geometry: point(1) } });
    builder.addRow({ id: 'b', key: 'Vb', values: { geometry: point(2), type: 7 } });
    builder.addRow({ id: 'c', key: 'Vc', values: { geometry: point(3), type: 'c' } });
    const paged = createTables({ columns, rowBBoxes: rowBoxes });
    paged.writer.addPages(TABLE, builder.finish());
    const written = createTables({ columns, rowBBoxes: rowBoxes });
    written.writer.writeRows({
      rows: written.writer.allocateRowRefs(byteColumnFromStrings(['a', 'b', 'c'])),
      fields: new Map<RowField, unknown[]>([
        ['parent', [TABLE, TABLE, TABLE]],
        ['key', ['Va', 'Vb', 'Vc']],
        ['geometry', [point(1), point(2), point(3)]],
        ['type', [undefined, 7, 'c']],
      ]),
    });
    for (const { tables } of [paged, written]) {
      asked.clear();
      read.clear();
      expect(tables.get(TABLE)?.listVisibleRowRefs([0, 0, 1, 1]).length).toBe(3);
      expect(asked).toEqual(new Set([undefined, 7, 'c']));
      expect(read).toEqual(new Set([undefined, 7, 'c']));
    }
  });
});
