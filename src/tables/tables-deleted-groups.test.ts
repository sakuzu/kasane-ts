// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The groups whose rows the tables still hold copies of: groups given another table, and groups
 * deleted
 *
 * - The rows of a table a group left stay in the order of the key it had there: rows are written
 *   and read in their order, pages are rebuilt, and nothing throws, whatever key the group is given
 *   since, in the same write or after, and once it is deleted or written again
 * - A group that comes back to a table that holds rows of it is put at the key written last (the
 *   same as before, or another), and one given another table while its reorder waits takes the key
 *   written with it, the other groups of the reorder going in
 * - The key written last goes in: a key written back while a reorder waits takes it off
 * - A page that names a group of another table is refused, and nothing is changed
 * - The columns of the groups are made once, whatever the keys the tables keep
 * - A group is deleted after a row of it moved elsewhere, its copy still in the delta: new rows are
 *   written, and the rows read, in their order and with their values. When the group is deleted
 *   without a token, with a token let go of since, and when a rebuilt page drops the rows of a page
 *   that named it
 * - New rows gathered whose first or last one named a group deleted since are written after
 * - Sequences of writes made from a seed (rows and groups made, moved, deleted and read, the work
 *   done in between, the rebuilt pages held by the side that draws in half of them) throw nothing,
 *   keep every row group and part of the delta in the order of its table, know a group deleted
 *   while and only while a token keeps it or a row held names it, and leave the rows read as the
 *   same writes into new tables built again whole, and as they were written
 * - A group deleted is known by its id and its reference while a copy of a row names it, and is
 *   not once none does (the part that held it is made again or joined to another, its page is
 *   rebuilt, the new rows are taken in); written again meanwhile by its reference, it takes rows
 * - A table keeps no key of a group it holds no row of
 * - The work of a write that deletes a group, and of a rebuilt page that goes in, does not grow with
 *   the rows, the tables and the groups deleted
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPageDataBuilder } from '../row-blocks/row-group-builder.js';
import { compareRowKeys } from '../row-blocks/row-keys.js';
import { groupColumnWork, type TableGroupKeys } from './group-table.js';
import { pageWork } from './page-fills.js';
import type { RowGroup } from './row-group.js';
import type { RowTable } from './row-table.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import type { TableWorkBudget } from './types.js';
import { creationWork, groupWork } from './work-counts.js';

// Every count of the rows around the pages changed is checked against a count of every row
const checkNarrowed = pageWork.checkNarrowed;
beforeAll(() => {
  pageWork.checkNarrowed = true;
});
afterAll(() => {
  pageWork.checkNarrowed = checkNarrowed;
});

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});

/** The fields read to compare tables */
const FIELDS: readonly RowField[] = [
  'parent',
  'key',
  'geometry',
  'type',
  'look',
  'properties:n',
  'pinned',
  'deleted',
];

const T = 't';
const U = 'u';

/** The time a test of many sequences may take */
const LONG = 600_000;

/** A column of ids, as `allocateRowRefs` takes it */
function byteColumnOf(ids: readonly string[]) {
  const encoder = new TextEncoder();
  const parts = ids.map((id) => encoder.encode(id));
  const offsets = new Int32Array(parts.length + 1);
  for (let i = 0; i < parts.length; i++) offsets[i + 1] = offsets[i] + parts[i].length;
  const bytes = new Uint8Array(offsets[parts.length]);
  parts.forEach((part, i) => {
    bytes.set(part, offsets[i]);
  });
  return { offsets, bytes };
}

/** A row created: its id, where it is and its number */
interface NewRow {
  readonly id: string;
  readonly parent: string;
  readonly key: string;
  readonly n: number;
}

/** What is written of a row moved */
interface Move {
  readonly id: string;
  readonly parent?: string;
  readonly key: string;
}

/** Tables written by ids */
function tablesOf() {
  const { tables, writer } = createTables({ columns: COLUMNS });
  const store = listPages(tables) as TablesStore;
  let nextGroup = 1;

  const refsOf = (ids: readonly string[]): Int32Array =>
    Int32Array.from(ids, (id) => writer.getRowRefWithDeleted(id)?.row as number);

  const create = (rows: readonly NewRow[]): void => {
    writer.writeRows({
      rows: writer.allocateRowRefs(byteColumnOf(rows.map((row) => row.id))),
      fields: new Map<RowField, unknown[]>([
        [
          'geometry',
          rows.map(({ n }) => ({ name: 'Point', depth: 0 as const, points: [n, n / 2] })),
        ],
        ['parent', rows.map((row) => row.parent)],
        ['key', rows.map((row) => row.key)],
        ['type', rows.map(({ n }) => (n % 3 === 0 ? 'a' : 'b'))],
        ['look', rows.map(({ n }) => ({ width: n % 4 }))],
        ['properties:n', rows.map(({ n }) => n)],
        ['pinned', rows.map(({ n }) => n % 2 === 0)],
      ]),
    });
  };

  const move = (moves: readonly Move[]): void => {
    const fields = new Map<RowField, unknown[]>([['key', moves.map((entry) => entry.key)]]);
    if (moves.some((entry) => entry.parent !== undefined)) {
      fields.set(
        'parent',
        moves.map((entry) => entry.parent),
      );
    }
    writer.writeRows({ rows: refsOf(moves.map((entry) => entry.id)), fields });
  };

  const remove = (ids: readonly string[]): void => {
    writer.writeRows({
      rows: refsOf(ids),
      fields: new Map(),
      deleted: new Uint8Array(ids.length).fill(1),
    });
  };

  /** Writes a group, by the reference the tables know it by or a new one: its reference */
  const group = (id: string, key: string, parent: string): number => {
    const ref = tables.getGroupRef(id) ?? nextGroup++;
    writer.writeGroups({
      groups: Int32Array.of(ref),
      fields: new Map([
        ['id', [id]],
        ['key', [key]],
        ['parent', [parent]],
      ]),
    });
    return ref;
  };

  /** Writes a field of a group the tables know */
  const writeGroup = (id: string, field: 'key' | 'parent', value: string): void => {
    writer.writeGroups({
      groups: Int32Array.of(tables.getGroupRef(id) as number),
      fields: new Map([[field, [value]]]),
    });
  };

  const removeGroup = (id: string, restoreToken?: number): void => {
    writer.writeGroups(
      {
        groups: Int32Array.of(tables.getGroupRef(id) as number),
        fields: new Map(),
        deleted: Uint8Array.of(1),
      },
      restoreToken === undefined ? {} : { restoreToken },
    );
  };

  /** The ids of the rows of a table, in their order */
  const idsIn = (tableId: string): string[] => {
    const out: string[] = [];
    for (const batch of tables.scan({ tableIds: [tableId] })) {
      for (const row of batch) out.push(tables.getRowId(row) as string);
    }
    return out;
  };

  /** The rows of a table in their order, with every value of them */
  const read = (tableId: string): unknown[] => {
    const ids = idsIn(tableId);
    const values = tables.readValues(refsOf(ids), FIELDS);
    return ids.map((id, i) => [
      id,
      ...[...values.fields].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, list]) => list[i]),
      values.deleted?.[i],
    ]);
  };

  /** Takes the part of the side that draws: the rebuilt pages wait until `up` is true */
  const hold = () => {
    const state = { up: false, detach: () => {} };
    state.detach = store.attachReceiver({
      uploaded: () => state.up,
      swapped: () => {},
      dropped: () => {},
    });
    return state;
  };

  /** Lets go of every rebuilt page held, and does the work left */
  const finish = (held: { up: boolean; detach: () => void }): void => {
    held.up = true;
    held.detach();
    store.flushVersions();
    store.swap();
    store.flushVersions();
  };

  /** The keys of the groups as a table reads them */
  const keysOf = (tableId: string): TableGroupKeys =>
    (store.rowTable(tableId) as RowTable).groupKeys;

  return {
    tables,
    writer,
    store,
    create,
    move,
    remove,
    group,
    writeGroup,
    removeGroup,
    idsIn,
    read,
    hold,
    finish,
    keysOf,
  };
}

type Tested = ReturnType<typeof tablesOf>;

/** A row in table `t` */
const inT = (id: string, key: string, n = 0): NewRow => ({ id, parent: T, key, n });

/** A row in a group or a table */
const row = (id: string, parent: string, key: string, n = 0): NewRow => ({ id, parent, key, n });

describe('the rows of a table a group left', () => {
  it('stay in their order when the group is given a key in the table it went to', () => {
    const tested = tablesOf();
    tested.group('g', 'W1', T);
    tested.create([row('a', T, 'VF'), row('m', 'g', 'VV')]);
    tested.store.flushVersions();
    tested.group('g', 'V', U);
    tested.create([row('n', T, 'V')]);
    expect(tested.idsIn(T)).toEqual(['n', 'a']);
    expect(tested.idsIn(U)).toEqual(['m']);
    tested.store.flushVersions();
    expect(tested.idsIn(T)).toEqual(['n', 'a']);
    expect(tested.idsIn(U)).toEqual(['m']);
  });

  it.each(['one write', 'two writes', 'a write once it is deleted'] as const)(
    'are read once the group is deleted, its table and key given in %s',
    (how) => {
      const tested = tablesOf();
      const ref = tested.group('g', 'X', T);
      tested.create([row('a', T, 'VV'), row('m', 'g', 'VV')]);
      tested.store.flushVersions();
      tested.move([{ id: 'm', parent: T, key: 'V' }]);
      if (how === 'a write once it is deleted') {
        tested.removeGroup('g');
        expect(tested.tables.getGroupRef('g')).toBe(ref);
      }
      if (how === 'two writes') {
        tested.writeGroup('g', 'parent', U);
        tested.writeGroup('g', 'key', 'VF');
      } else expect(tested.group('g', 'VF', U)).toBe(ref);
      tested.removeGroup('g');
      expect(tested.idsIn(T)).toEqual(['m', 'a']);
      tested.create([row('n', T, 'VF')]);
      expect(tested.idsIn(T)).toEqual(['m', 'n', 'a']);
      tested.store.flushVersions();
      expect(tested.idsIn(T)).toEqual(['m', 'n', 'a']);
      expect(tested.idsIn(U)).toEqual([]);
    },
  );

  it('let a page rebuilt go in after the key of another group is written', () => {
    const tested = tablesOf();
    tested.group('f', 'V', U);
    tested.group('g', 'W3', U);
    tested.writeGroup('f', 'key', 'W3');
    tested.create([
      row('r0', 'f', 'V'),
      row('r1', U, 'W3'),
      row('r2', U, 'W1'),
      row('r3', 'g', 'X'),
    ]);
    tested.store.flushVersions();
    tested.group('g', 'VF', T);
    tested.writeGroup('f', 'key', 'VF');
    expect(tested.idsIn(U)).toEqual(['r0', 'r2', 'r1']);
    expect(tested.idsIn(T)).toEqual(['r3']);
    tested.store.flushVersions();
    expect(tested.idsIn(U)).toEqual(['r0', 'r2', 'r1']);
    expect(tested.idsIn(T)).toEqual(['r3']);
  });
});

describe('a group that comes back to a table', () => {
  it.each([
    ['the same key', 'V1', false],
    ['another key', 'X', false],
    ['the same key, its copies gone meanwhile', 'V1', true],
    ['another key, its copies gone meanwhile', 'X', true],
  ] as const)('is at the key written last: %s', (_, key, rebuilt) => {
    const tested = tablesOf();
    tested.group('g', 'V1', T);
    tested.create([row('a', T, 'V'), row('m1', 'g', 'V'), row('m2', 'g', 'W'), row('b', T, 'W')]);
    tested.store.flushVersions();
    const before = { ...groupWork };
    tested.writeGroup('g', 'parent', U);
    if (key !== 'V1') tested.writeGroup('g', 'key', key);
    expect(tested.idsIn(T)).toEqual(['a', 'b']);
    if (rebuilt) tested.store.flushVersions();
    tested.writeGroup('g', 'parent', T);
    const there = key === 'V1' ? ['a', 'm1', 'm2', 'b'] : ['a', 'b', 'm1', 'm2'];
    expect(tested.idsIn(T)).toEqual(there);
    expect(tested.tables.getGroupKey(tested.tables.getGroupRef('g') as number)).toBe(key);
    tested.create([row('n', T, 'VZ')]);
    const withNew = [...there];
    withNew.splice(there.indexOf('b'), 0, 'n');
    expect(tested.idsIn(T)).toEqual(withNew);
    tested.store.flushVersions();
    expect(tested.idsIn(T)).toEqual(withNew);
    expect(tested.idsIn(U)).toEqual([]);
    expect(groupWork.left - before.left).toBe(2);
    expect(groupWork.cameBackSame - before.cameBackSame).toBe(!rebuilt && key === 'V1' ? 1 : 0);
    expect(groupWork.cameBackOther - before.cameBackOther).toBe(!rebuilt && key !== 'V1' ? 1 : 0);
    expect(tested.keysOf(T).keptCount).toBe(0);
  });

  it('is read where it was until its reorder goes in', () => {
    const tested = tablesOf();
    tested.group('g', 'V1', T);
    tested.create([row('a', T, 'V'), row('m', 'g', 'V'), row('b', T, 'W')]);
    tested.store.flushVersions();
    const held = tested.hold();
    tested.group('g', 'X', U);
    tested.writeGroup('g', 'parent', T);
    expect(tested.tables.getGroupKey(1)).toBe('X');
    expect(tested.idsIn(T)).toEqual(['a', 'm', 'b']);
    tested.finish(held);
    expect(tested.tables.getGroupKey(1)).toBe('X');
    expect(tested.idsIn(T)).toEqual(['a', 'b', 'm']);
  });
});

describe('a group given another table while its reorder waits', () => {
  it('takes the key written with it, and the other groups of the reorder go in', () => {
    const tested = tablesOf();
    tested.group('f', 'V1', T);
    tested.group('g', 'V2', T);
    tested.create([row('f1', 'f', 'V'), row('g1', 'g', 'V'), row('a', T, 'W'), row('c', U, 'W')]);
    tested.store.flushVersions();
    const held = tested.hold();
    tested.writeGroup('f', 'key', 'X1');
    tested.writeGroup('g', 'key', 'X2');
    expect(tested.idsIn(T)).toEqual(['f1', 'g1', 'a']);
    const undone = groupWork.reordersUndone;
    tested.writeGroup('g', 'parent', U);
    expect(groupWork.reordersUndone - undone).toBe(1);
    expect(tested.idsIn(T)).toEqual(['f1', 'a']);
    expect(tested.idsIn(U)).toEqual(['c', 'g1']);
    expect(tested.tables.getGroupKey(tested.tables.getGroupRef('g') as number)).toBe('X2');
    tested.finish(held);
    expect(tested.idsIn(T)).toEqual(['a', 'f1']);
    expect(tested.idsIn(U)).toEqual(['c', 'g1']);
    expect(tested.tables.getGroupKey(tested.tables.getGroupRef('f') as number)).toBe('X1');
    expect(tested.tables.getGroupKey(tested.tables.getGroupRef('g') as number)).toBe('X2');
  });
});

describe('a key of a group written while its reorder waits', () => {
  it.each(['alone', 'with another group'] as const)(
    'is the one that goes in when it is the key before: %s',
    (how) => {
      const tested = tablesOf();
      tested.group('f', 'V1', T);
      tested.group('g', 'V2', T);
      tested.create([row('f1', 'f', 'V'), row('g1', 'g', 'V'), row('a', T, 'W')]);
      tested.store.flushVersions();
      const held = tested.hold();
      if (how === 'with another group') tested.writeGroup('f', 'key', 'X1');
      tested.writeGroup('g', 'key', 'X2');
      tested.writeGroup('g', 'key', 'V2');
      const ref = tested.tables.getGroupRef('g') as number;
      expect(tested.tables.getGroupKey(ref)).toBe('V2');
      expect(tested.idsIn(T)).toEqual(['f1', 'g1', 'a']);
      tested.finish(held);
      expect(tested.tables.getGroupKey(ref)).toBe('V2');
      expect(tested.idsIn(T)).toEqual(how === 'alone' ? ['f1', 'g1', 'a'] : ['g1', 'a', 'f1']);
    },
  );

  it('leaves the reorder as it is when it is the key that waits', () => {
    const tested = tablesOf();
    tested.group('g', 'V2', T);
    tested.create([row('g1', 'g', 'V'), row('a', T, 'W')]);
    tested.store.flushVersions();
    const held = tested.hold();
    tested.writeGroup('g', 'key', 'X2');
    const waiting = tested.store.builtVersions(T);
    expect(waiting.length).toBe(1);
    tested.writeGroup('g', 'key', 'X2');
    expect(tested.store.builtVersions(T)).toEqual(waiting);
    tested.finish(held);
    expect(tested.idsIn(T)).toEqual(['a', 'g1']);
  });
});

describe('a page that names a group', () => {
  /** A page of one row in the group `g` */
  const pageOf = (group: number) => {
    const builder = createPageDataBuilder({
      columns: COLUMNS,
      groups: [{ group, id: 'g', key: 'W' }],
    });
    builder.addRow({
      id: 'p',
      key: 'V',
      group,
      values: { geometry: { name: 'Point', depth: 0, points: [0, 0] }, type: 'a', look: {} },
    });
    return builder.finish();
  };

  it('is taken in when the group is of its table', () => {
    const tested = tablesOf();
    const ref = tested.group('g', 'W', T);
    tested.create([row('a', T, 'X')]);
    tested.writer.addPages(T, pageOf(ref));
    expect(tested.idsIn(T)).toEqual(['p', 'a']);
  });

  it.each([T, 'v'])(
    'is refused when the group is of another table, nothing changed (%s)',
    (into) => {
      const tested = tablesOf();
      const ref = tested.group('g', 'W', U);
      tested.create([row('a', T, 'X'), row('b', U, 'X')]);
      tested.store.flushVersions();
      const before = [tested.read(T), tested.read(U), tested.store.size(), tested.store.revision];
      expect(() => tested.writer.addPages(into, pageOf(ref))).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
      expect(tested.tables.getRowRef('p')).toBeUndefined();
      expect([tested.read(T), tested.read(U), tested.store.size(), tested.store.revision]).toEqual(
        before,
      );
      expect(tested.tables.get('v')).toBeUndefined();
    },
  );
});

describe('the columns of the groups', () => {
  /** The entries of the columns and lists of 1,000 groups made by 200 writes of a key of a row */
  const entriesMade = (kept: boolean): number => {
    const tested = tablesOf();
    const ref = tested.group('g', 'W', T);
    for (let i = 1; i < 1_000; i++) tested.group(`g${i}`, 'W', T);
    tested.create([row('a', T, 'V'), row('m', 'g', 'V'), row('b', T, 'X')]);
    tested.store.flushVersions();
    if (kept) {
      // The copy of `m` stays in the page of the table, at the key the group had there
      tested.hold();
      tested.group('g', 'Z', U);
      expect(tested.keysOf(T).keptCount).toBe(1);
      expect(tested.keysOf(T).keyList()).toHaveLength(1_000);
      const keys = new Map(
        tested
          .keysOf(T)
          .keyList()
          .map((entry) => [entry.group, entry.key]),
      );
      const all = new Map(tested.store.groups.keyList().map((entry) => [entry.group, entry.key]));
      expect(keys.get(ref)).toBe('W');
      expect(all.get(ref)).toBe('Z');
      all.set(ref, 'W');
      expect(keys).toEqual(all);
      // Two tables read the same columns
      expect(tested.keysOf(T).keys).toBe(tested.keysOf(U).keys);
    }
    const before = groupColumnWork.entriesMade;
    for (let i = 0; i < 200; i++) tested.move([{ id: 'b', key: `X${i}` }]);
    return groupColumnWork.entriesMade - before;
  };

  it('are made with as many entries whether a table keeps a key or not', () => {
    expect(entriesMade(false)).toBeLessThanOrEqual(16);
    expect(entriesMade(true)).toBeLessThanOrEqual(16);
  });
});

/**
 * Leaves a copy of row `a` in the delta of table `parent`, in a part with rows that are read, that
 * names the group `e`
 */
function leaveCopy(tested: Tested, parent = T): number {
  for (const [id, key] of [
    ['a', 'V'],
    ['b', 'X1'],
    ['c', 'X2'],
    ['d', 'W1'],
  ]) {
    tested.create([{ id, parent, key, n: id.charCodeAt(0) }]);
  }
  const ref = tested.group('e', 'W2', parent);
  tested.move([{ id: 'a', parent: 'e', key: 'V' }]);
  tested.move([
    { id: 'c', parent, key: 'VF' },
    { id: 'b', parent, key: 'VV' },
  ]);
  tested.move([{ id: 'a', parent, key: 'W3' }]);
  return ref;
}

/** The rows of `leaveCopy` and the new row `n` after them, as they are read */
const WITH_NEW = ['c', 'b', 'd', 'a', 'n'];

/** A budget of some steps */
function steps(count: number): TableWorkBudget {
  let left = count;
  return {
    canStep: () => left > 0,
    step: (work) => {
      left--;
      return work(Number.POSITIVE_INFINITY);
    },
  };
}

describe('new rows after a group is deleted', () => {
  it('are written while a copy in the delta names the group', () => {
    const tested = tablesOf();
    leaveCopy(tested);
    tested.removeGroup('e');
    tested.create([inT('n', 'W4', 7)]);
    expect(tested.idsIn(T)).toEqual(WITH_NEW);
    const read = tested.tables.readValues(
      Int32Array.from(WITH_NEW, (id) => tested.tables.getRowRef(id) as number),
      ['parent', 'key', 'properties:n'],
    );
    expect(read.fields.get('parent')).toEqual([T, T, T, T, T]);
    expect(read.fields.get('key')).toEqual(['VF', 'VV', 'W1', 'W3', 'W4']);
    expect(read.fields.get('properties:n')).toEqual([99, 98, 100, 97, 7]);
    tested.store.flushVersions();
    expect(tested.idsIn(T)).toEqual(WITH_NEW);
  });

  it('are written once the token that kept the group is let go of', () => {
    const tested = tablesOf();
    leaveCopy(tested);
    const token = tested.writer.createRestoreToken();
    tested.removeGroup('e', token);
    expect(tested.tables.getGroupRef('e')).toBe(1);
    tested.writer.release(token);
    tested.create([inT('n', 'W4', 7)]);
    expect(tested.idsIn(T)).toEqual(WITH_NEW);
    tested.store.flushVersions();
    expect(tested.idsIn(T)).toEqual(WITH_NEW);
  });

  it('are written once a rebuilt page dropped the rows that named the group', () => {
    const tested = tablesOf();
    // A page of table `t` whose rows name the group, all deleted and forgotten: they stay in the
    // page until it is rebuilt, and do not follow the group
    tested.group('e', 'W2', T);
    tested.create([inT('p0', 'A', 0), inT('p1', 'Z', 1)]);
    const members = Array.from({ length: 100 }, (_, i) => `m${i}`);
    tested.create(members.map((id, n) => ({ id, parent: 'e', key: 'V', n })));
    tested.store.flushVersions();
    const rows = Int32Array.from(members, (id) => tested.tables.getRowRef(id) as number);
    tested.remove(members);
    tested.writer.forgetIds(rows);
    // A copy that names the group in the delta of table `u`
    tested.writeGroup('e', 'parent', U);
    leaveCopy(tested, U);
    tested.removeGroup('e');
    // The page is rebuilt, and nothing else
    const page = tested.store.rowTable(T)?.groupAt(0).handle as number;
    tested.store.urgeVersions([page]);
    tested.store.rebuild(steps(1));
    expect(tested.store.rowTable(T)?.groupRowCount).toBe(2);
    expect(tested.store.rowTable(U)?.groupCount).toBe(0);
    tested.create([{ id: 'n', parent: U, key: 'W4', n: 7 }]);
    expect(tested.idsIn(U)).toEqual(WITH_NEW);
    expect(tested.idsIn(T)).toEqual(['p0', 'p1']);
    tested.store.flushVersions();
    expect(tested.idsIn(U)).toEqual(WITH_NEW);
  });

  it.each(['first', 'last'] as const)(
    'are written after new rows gathered whose %s row named the group',
    (which) => {
      const tested = tablesOf();
      tested.group('e', which === 'first' ? 'A' : 'Y', T);
      const rows = Array.from({ length: 100 }, (_, i) => inT(`r${i}`, `K${100 + i}`, i));
      tested.create([...rows, { id: 'm', parent: 'e', key: 'V', n: 100 }]);
      tested.move([{ id: 'm', parent: T, key: 'L' }]);
      tested.removeGroup('e');
      tested.create([inT('n', 'Z', 7)]);
      const expected = [...rows.map((row) => row.id), 'm', 'n'];
      expect(tested.idsIn(T)).toEqual(expected);
      tested.store.flushVersions();
      expect(tested.idsIn(T)).toEqual(expected);
      expect(tested.tables.getGroupRef('e')).toBeUndefined();
    },
  );
});

/** The keys of the rows and the groups of the sequences */
const KEYS = ['V', 'VF', 'VV', 'W1', 'W2', 'W3', 'X'];
const GROUPS = ['e', 'f', 'g'];
const TABLES = [T, U];

/** Numbers made from a seed */
function seeded(seed: number): (below: number) => number {
  let a = seed >>> 0;
  return (below) => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return Math.floor((((x ^ (x >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
}

/** What a sequence wrote: the rows that are there, and the groups rows name */
interface Written {
  readonly rows: Map<string, { parent: string; key: string; n: number }>;
  readonly groups: Map<string, { table: string; key: string; deleted: boolean }>;
}

/** The ids of the rows of a table as they were written, in their order */
function idsWritten({ rows, groups }: Written, tableId: string): string[] {
  const list: Array<{ id: string; order: string[] }> = [];
  for (const [id, { parent, key }] of rows) {
    const group = groups.get(parent);
    if ((group?.table ?? parent) !== tableId) continue;
    list.push({ id, order: group ? [group.key, parent, key, id] : [key, id, '', ''] });
  }
  list.sort((a, b) => {
    for (let i = 0; i < 4; i++) {
      if (a.order[i] !== b.order[i]) return a.order[i] < b.order[i] ? -1 : 1;
    }
    return 0;
  });
  return list.map((entry) => entry.id);
}

/** What a test reads of the new rows gathered */
interface Gathered {
  readonly table: RowTable;
  readonly first: { readonly groups: Int32Array };
  readonly last: { readonly groups: Int32Array };
  readonly inputs: ReadonlyMap<number, { readonly group?: number }>;
}

/** The tables that hold a row, a copy of one or an end of new rows that names a group */
function tablesNaming(tested: Tested, group: number): string[] {
  const named = (groups: Iterable<number>): boolean => [...groups].includes(group);
  const { creations } = (tested.store as unknown as { newRows: { creations: readonly Gathered[] } })
    .newRows;
  return TABLES.filter((tableId) => {
    const table = tested.store.rowTable(tableId);
    if (!table) return false;
    for (let g = 0; g < table.groupCount; g++) {
      if (named(table.groupAt(g).data.groups)) return true;
    }
    if (table.delta.parts.some((part) => named(part.group.data.groups))) return true;
    return creations.some(
      (creation) =>
        creation.table === table &&
        (named(creation.first.groups) ||
          named(creation.last.groups) ||
          [...creation.inputs.values()].some((input) => input.group === group)),
    );
  });
}

/** Throws unless every row group and part of the delta of the tables is in the order of its keys */
function checkOrder(tested: Tested, at: string): void {
  for (const tableId of TABLES) {
    const table = tested.store.rowTable(tableId);
    if (!table) continue;
    const keys = table.groupKeys;
    const after = (a: RowGroup, i: number, b: RowGroup, j: number): boolean =>
      compareRowKeys(a.data, i, b.data, j, keys) < 0;
    let before: { group: RowGroup; row: number } | null = null;
    for (let g = 0; g < table.groupCount; g++) {
      const group = table.groupAt(g);
      for (let r = 0; r < group.data.length; r++) {
        if (before && !after(before.group, before.row, group, r)) {
          throw new Error(`the row groups of ${tableId} are not in order ${at}`);
        }
        before = { group, row: r };
      }
    }
    if (table.delta.keysRevision !== keys.keysRevision) continue;
    for (const { group } of table.delta.parts) {
      for (let r = 1; r < group.data.length; r++) {
        if (!after(group, r - 1, group, r)) {
          throw new Error(`a part of the delta of ${tableId} is not in order ${at}`);
        }
      }
    }
  }
}

/**
 * Throws unless the groups deleted are known while and only while a token keeps them or a row held
 * names them, and each table keeps the keys of the groups that left it whose rows it holds, and of
 * no other
 *
 * @param refs The reference of each group
 * @param kept The groups a token keeps
 */
function checkNamed(
  tested: Tested,
  { groups }: Written,
  refs: ReadonlyMap<string, number>,
  kept: ReadonlyMap<string, number>,
  at: string,
): void {
  for (const [id, ref] of refs) {
    const naming = tablesNaming(tested, ref);
    const known = tested.tables.getGroupRef(id) !== undefined;
    const { deleted, table } = groups.get(id) as { deleted: boolean; table: string };
    if (known !== (!deleted || kept.has(id) || naming.length > 0)) {
      throw new Error(`the group ${id} is ${known ? 'known' : 'unknown'} ${at}`);
    }
    for (const tableId of TABLES) {
      const keeps = tested.store.rowTable(tableId)?.groupKeys.keeps(ref) ?? false;
      if (keeps !== (known && tableId !== table && naming.includes(tableId))) {
        throw new Error(`${tableId} keeps ${keeps ? 'the' : 'no'} key of the group ${id} ${at}`);
      }
    }
  }
}

/** A sequence of steps made from a seed, done on tables as it is made */
function runSequence(
  seed: number,
  tested: Tested,
  length = 40,
): { written: Written; writes: Array<(into: Tested) => void> } {
  const int = seeded(seed);
  const pick = <V>(list: readonly V[]): V => list[int(list.length)];
  const written: Written = { rows: new Map(), groups: new Map() };
  const { rows, groups } = written;
  const writes: Array<(into: Tested) => void> = [];
  const write = (step: (into: Tested) => void): void => {
    writes.push(step);
    step(tested);
  };
  let made = 0;
  const refs = new Map<string, number>();
  /** The token that keeps each group, and the tokens of the tables written into */
  const kept = new Map<string, number>();
  const tokens = new Map<Tested, number[]>();
  const live = (): string[] => [...groups].filter(([, g]) => !g.deleted).map(([id]) => id);
  const place = (): string => pick([...TABLES, ...live()]);
  const create = (count: number): void => {
    const parent = place();
    // The rows of some writes are in more than one place
    const mixed = count > 1 && int(3) === 0;
    const list = Array.from({ length: count }, () => {
      const id = `n${String(made).padStart(5, '0')}`;
      return { id, parent: mixed ? place() : parent, key: pick(KEYS), n: made++ };
    });
    for (const { id, parent: at, key, n } of list) rows.set(id, { parent: at, key, n });
    write((into) => into.create(list));
  };
  const move = (moves: readonly Move[]): void => {
    for (const { id, parent, key } of moves) {
      const row = rows.get(id) as { parent: string; key: string };
      row.parent = parent ?? row.parent;
      row.key = key;
    }
    write((into) => into.move(moves));
  };
  const some = (count: number): string[] => {
    const ids = [...rows.keys()];
    return [...new Set(Array.from({ length: ids.length > 0 ? count : 0 }, () => pick(ids)))];
  };
  const removeGroup = (id: string): void => {
    (groups.get(id) as { deleted: boolean }).deleted = true;
    if (int(3) > 0) {
      write((into) => into.removeGroup(id));
      return;
    }
    write((into) => {
      const token = into.writer.createRestoreToken();
      tokens.set(into, [...(tokens.get(into) ?? []), token]);
      into.removeGroup(id, token);
      if (into === tested) kept.set(id, token);
    });
  };
  const removeRows = (): void => {
    const ids = some(1 + int(3));
    if (ids.length === 0) return;
    for (const id of ids) rows.delete(id);
    write((into) => into.remove(ids));
  };
  const actions: Array<() => void> = [
    () => create(1),
    () => create(70),
    () => {
      const moves = some(1 + int(3)).map((id) => ({ id, parent: place(), key: pick(KEYS) }));
      if (moves.length > 0) move(moves);
    },
    removeRows,
    () => {
      const id = pick(GROUPS);
      const [key, table] = [pick(KEYS), pick(TABLES)];
      groups.set(id, { key, table, deleted: false });
      kept.delete(id);
      write((into) => {
        const ref = into.group(id, key, table);
        if (into === tested) refs.set(id, ref);
      });
    },
    () => {
      const ids = live();
      if (ids.length === 0) return;
      const [id, key] = [pick(ids), pick(KEYS)];
      (groups.get(id) as { key: string }).key = key;
      write((into) => into.writeGroup(id, 'key', key));
    },
    () => {
      const ids = live();
      if (ids.length === 0) return;
      const [id, table] = [pick(ids), pick(TABLES)];
      (groups.get(id) as { table: string }).table = table;
      write((into) => into.writeGroup(id, 'parent', table));
    },
    () => {
      const ids = live();
      if (ids.length > 0) removeGroup(pick(ids));
    },
    () => {
      const ids = live();
      if (ids.length === 0) return;
      const id = pick(ids);
      const { table } = groups.get(id) as { table: string };
      const members = [...rows].filter(([, row]) => row.parent === id).map(([row]) => row);
      if (members.length > 0) {
        move(members.map((member) => ({ id: member, parent: table, key: pick(KEYS) })));
      }
      removeGroup(id);
    },
    () => {
      write((into) => {
        const token = tokens.get(into)?.shift();
        if (token === undefined) return;
        into.writer.release(token);
        if (into !== tested) return;
        for (const [id, by] of kept) if (by === token) kept.delete(id);
      });
    },
    () => {
      for (const tableId of TABLES) {
        const view = tested.tables.get(tableId);
        void view?.rowCount;
        void view?.itemCount;
        tested.idsIn(tableId);
      }
    },
    () => {
      if (int(2) === 0) tested.store.flushVersions();
      else {
        tested.store.rebuild(steps(1 + int(3)));
        tested.store.swap();
      }
    },
  ];
  const held = seed % 2 === 0 ? tested.hold() : { up: true, detach: () => {} };
  if (seed % 2 === 0) {
    actions.push(() => {
      held.up = !held.up;
    });
  }
  for (let i = 0; i < length; i++) {
    pick(actions)();
    checkOrder(tested, `at step ${i}`);
    checkNamed(tested, written, refs, kept, `at step ${i}`);
  }
  tested.finish(held);
  checkOrder(tested, 'at the end');
  checkNamed(tested, written, refs, kept, 'at the end');
  for (const id of live()) {
    const ref = tested.tables.getGroupRef(id) as number;
    expect(tested.tables.getGroupKey(ref), `seed ${seed}, the key of ${id}`).toBe(
      groups.get(id)?.key,
    );
  }
  return { written, writes };
}

describe('sequences of writes of rows and groups', () => {
  it(
    'throw nothing, keep their rows in order, and leave them as the same writes into new tables',
    () => {
      const thrown: string[] = [];
      const before = { ...groupWork };
      for (let seed = 1; seed <= 3_000; seed++) {
        const tested = tablesOf();
        try {
          const { written, writes } = runSequence(seed, tested);
          const again = tablesOf();
          for (const write of writes) write(again);
          again.store.flushVersions();
          for (const tableId of TABLES) {
            expect(tested.idsIn(tableId), `seed ${seed}`).toEqual(idsWritten(written, tableId));
            expect(tested.read(tableId), `seed ${seed}`).toEqual(again.read(tableId));
          }
        } catch (error) {
          thrown.push(`${seed}: ${error instanceof Error ? error.message : error}`);
        }
      }
      expect(thrown).toEqual([]);
      // Every way a group is given another table was taken
      expect(groupWork.left - before.left).toBeGreaterThan(0);
      expect(groupWork.cameBackSame - before.cameBackSame).toBeGreaterThan(0);
      expect(groupWork.cameBackOther - before.cameBackOther).toBeGreaterThan(0);
      expect(groupWork.reordersUndone - before.reordersUndone).toBeGreaterThan(0);
    },
    LONG,
  );
});

describe('a group deleted', () => {
  /** Expects the group `e` (its reference 1) to be known when a row held names it, and only then */
  const expectKnownAsNamed = (tested: Tested): boolean => {
    const named = tablesNaming(tested, 1).length > 0;
    expect(tested.tables.getGroupRef('e')).toBe(named ? 1 : undefined);
    expect(tested.tables.getGroupId(1)).toBe(named ? 'e' : undefined);
    expect(tested.tables.getGroupKey(1)).toBe(named ? 'W2' : undefined);
    return named;
  };

  it('is not known once the part that held its copy is made again', () => {
    const tested = tablesOf();
    leaveCopy(tested);
    tested.removeGroup('e');
    expect(expectKnownAsNamed(tested)).toBe(true);
    // Most rows of the part are gone
    tested.remove(['a', 'b', 'c']);
    tested.move([
      { id: 'b', parent: U, key: 'X1' },
      { id: 'c', parent: U, key: 'X2' },
    ]);
    expect(expectKnownAsNamed(tested)).toBe(false);
  });

  it('is not known once the part that held its copy is joined to another', () => {
    const tested = tablesOf();
    leaveCopy(tested);
    tested.removeGroup('e');
    let writes = 0;
    while (expectKnownAsNamed(tested) && writes < 20) {
      tested.create([inT(`n${writes}`, `Y${writes}`)]);
      writes++;
    }
    expect(writes).toBeLessThan(20);
    expect(tested.store.deltaRowCount()).toBe(4 + writes);
    expect(tested.idsIn(T).slice(0, 4)).toEqual(['c', 'b', 'd', 'a']);
  });

  it('is not known once the page that held its copy is rebuilt, no row deleted', () => {
    const tested = tablesOf();
    tested.group('e', 'W2', T);
    tested.create([row('a', T, 'V'), row('m', 'e', 'V')]);
    tested.store.flushVersions();
    tested.move([{ id: 'm', parent: T, key: 'X' }]);
    tested.removeGroup('e');
    expect(expectKnownAsNamed(tested)).toBe(true);
    tested.store.flushVersions();
    expect(expectKnownAsNamed(tested)).toBe(false);
    expect(tested.idsIn(T)).toEqual(['a', 'm']);
  });

  it.each(['a row', 'the first row', 'the last row'] as const)(
    'is not known once the new rows are taken in, of which %s named it',
    (which) => {
      const tested = tablesOf();
      tested.group('e', 'W2', T);
      const prefix = which === 'the first row' ? 'X' : which === 'the last row' ? 'A' : 'W';
      const rows = Array.from({ length: 100 }, (_, i) => inT(`r${i}`, `${prefix}${100 + i * 5}`));
      tested.create([...rows, row('m', 'e', 'V')]);
      if (which === 'a row') {
        // Its members are deleted with it: they are members still, until they are dropped
        tested.removeGroup('e');
        expect(expectKnownAsNamed(tested)).toBe(true);
        tested.move([{ id: 'm', parent: T, key: 'Z' }]);
        expect(expectKnownAsNamed(tested)).toBe(false);
        return;
      }
      tested.move([{ id: 'm', parent: T, key: 'Z' }]);
      tested.removeGroup('e');
      expect(expectKnownAsNamed(tested)).toBe(true);
      tested.store.addQueuedPages();
      expect(expectKnownAsNamed(tested)).toBe(false);
    },
  );

  it('comes back by its reference while a copy names it, and takes rows', () => {
    const tested = tablesOf();
    const ref = leaveCopy(tested);
    tested.removeGroup('e');
    expect(tested.group('e', 'W2', T)).toBe(ref);
    tested.create([row('n', 'e', 'V')]);
    tested.move([{ id: 'd', parent: 'e', key: 'W' }]);
    expect(tested.idsIn(T)).toEqual(['c', 'b', 'n', 'd', 'a']);
    tested.store.flushVersions();
    expect(tested.idsIn(T)).toEqual(['c', 'b', 'n', 'd', 'a']);
    expect(tested.tables.getGroupRef('e')).toBe(ref);
  });

  it('is kept by the token of a write that deletes it again, its last copy gone in the write', () => {
    const tested = tablesOf();
    for (const [id, key] of [
      ['a', 'V'],
      ['b', 'X1'],
      ['c', 'X2'],
      ['d', 'W1'],
    ]) {
      tested.create([inT(id, key)]);
    }
    const e = tested.group('e', 'W2', T);
    const f = tested.group('f', 'A', T);
    tested.move([{ id: 'a', parent: 'e', key: 'V' }]);
    tested.move([
      { id: 'c', parent: 'f', key: 'VF' },
      { id: 'b', parent: 'f', key: 'VV' },
    ]);
    tested.move([{ id: 'a', parent: T, key: 'W3' }]);
    tested.removeGroup('e');
    expect(expectKnownAsNamed(tested)).toBe(true);
    // The members of `f` leave the part of the copy, which is made again in the write
    const token = tested.writer.createRestoreToken();
    tested.writer.writeGroups(
      {
        groups: Int32Array.of(e, f),
        fields: new Map([['parent', [undefined, U]]]),
        deleted: Uint8Array.of(1, 0),
      },
      { restoreToken: token },
    );
    expect(tablesNaming(tested, e)).toEqual([]);
    expect(tested.tables.getGroupRef('e')).toBe(e);
    expect(tested.tables.getGroupKey(e)).toBe('W2');
    tested.writer.release(token);
    expect(tested.tables.getGroupRef('e')).toBeUndefined();
    expect(tested.idsIn(T)).toEqual(['d', 'a']);
    expect(tested.idsIn(U)).toEqual(['c', 'b']);
  });
});

describe('a reference used again once its group is taken out', () => {
  it('takes no key of a reorder that waited with the group before', () => {
    const tested = tablesOf();
    tested.group('f', 'V1', T);
    const ref = tested.group('g', 'V2', T);
    tested.create([row('m', 'f', 'V'), inT('a', 'W')]);
    tested.store.flushVersions();
    // The rebuilt pages of table `t` go in when `up` is true, those of table `u` are held
    let up = false;
    tested.store.attachReceiver({
      uploaded: (version) => up && version.table.tableId === T,
      swapped: () => {},
      dropped: () => {},
    });
    tested.writer.writeGroups({
      groups: Int32Array.of(tested.tables.getGroupRef('f') as number, ref),
      fields: new Map([['key', ['X1', 'X2']]]),
    });
    expect(tested.tables.getGroupKey(ref)).toBe('X2');
    tested.removeGroup('g');
    expect(tested.tables.getGroupRef('g')).toBeUndefined();
    tested.writer.writeGroups({
      groups: Int32Array.of(ref),
      fields: new Map([
        ['id', ['h']],
        ['key', ['V']],
        ['parent', [U]],
      ]),
    });
    const inH = Array.from({ length: 70 }, (_, i) => row(`h${i}`, 'h', `V${100 + i}`));
    const inU = Array.from({ length: 70 }, (_, i) => row(`u${i}`, U, `W${100 + i}`));
    tested.create(inH);
    tested.create(inU);
    tested.store.addQueuedPages();
    tested.writeGroup('h', 'key', 'X2');
    up = true;
    tested.store.swap();
    checkOrder(tested, 'once the reorder of the other table is in');
    expect(tested.idsIn(T)).toEqual(['a', 'm']);
    expect(tested.idsIn(U)).toEqual([...inH, ...inU].map(({ id }) => id));
    expect(tested.tables.getGroupKey(ref)).toBe('X2');
  });
});

describe('the key a table keeps of a group that left it', () => {
  it('is forgotten once its page is rebuilt without the copies of the rows', () => {
    const tested = tablesOf();
    tested.group('g', 'W', T);
    tested.create([row('a', T, 'V'), row('m', 'g', 'V')]);
    tested.store.flushVersions();
    tested.writeGroup('g', 'parent', U);
    expect(tested.keysOf(T).keptCount).toBe(1);
    tested.store.flushVersions();
    expect(tested.keysOf(T).keptCount).toBe(0);
    expect(tested.keysOf(U).keptCount).toBe(0);
    expect(tested.tables.getGroupRef('g')).toBe(1);
  });

  it('is not brought back by a rebuilt page that was held when the group left', () => {
    const tested = tablesOf();
    tested.group('g', 'W', T);
    tested.create([inT('a', 'V'), inT('b', 'X'), row('c', U, 'V')]);
    tested.store.flushVersions();
    const held = tested.hold();
    // The page rebuilt takes the row of the group from the delta
    tested.create([row('m', 'g', 'V')]);
    tested.store.flushVersions();
    expect(tested.store.builtVersions(T).length).toBe(1);
    tested.writeGroup('g', 'parent', U);
    expect(tablesNaming(tested, 1)).toEqual([U]);
    expect(tested.keysOf(T).keptCount).toBe(0);
    held.up = true;
    tested.store.swap();
    expect(tablesNaming(tested, 1)).toEqual([U]);
    tested.writeGroup('g', 'key', 'A');
    tested.create([inT('n', 'VV')]);
    checkOrder(tested, 'at the end');
    expect(tested.idsIn(T)).toEqual(['a', 'n', 'b']);
    tested.finish(held);
    expect(tested.idsIn(T)).toEqual(['a', 'n', 'b']);
    expect(tested.idsIn(U)).toEqual(['m', 'c']);
  });

  it('is not kept after the write when no row it holds names the group', () => {
    const tested = tablesOf();
    tested.create([inT('a', 'V'), row('b', U, 'V')]);
    tested.group('g', 'W', T);
    tested.writeGroup('g', 'parent', U);
    expect(tested.keysOf(T).keptCount).toBe(0);
    expect(tested.keysOf(U).keptCount).toBe(0);
  });

  it('is forgotten when every row is taken out of the tables', () => {
    const tested = tablesOf();
    const ref = tested.group('g', 'W', T);
    tested.create([row('a', T, 'V'), row('m', 'g', 'V')]);
    tested.store.flushVersions();
    tested.group('g', 'X', U);
    tested.writer.clear();
    expect(tested.store.groups.keepersOf(ref).size).toBe(0);
    tested.create([row('n', 'g', 'V'), row('b', T, 'V')]);
    expect(tested.idsIn(T)).toEqual(['b']);
    expect(tested.idsIn(U)).toEqual(['n']);
  });
});

describe('the work of a write that deletes a group', () => {
  /** A group `g` of table `t` whose one row left it, its copy still in the delta */
  const leaveGroup = (tested: Tested): void => {
    tested.group('g', 'W', T);
    tested.create([row('m', 'g', 'V')]);
    tested.move([{ id: 'm', parent: T, key: 'V' }]);
  };

  /** Expects a count of work not to grow as what it is counted for does */
  const expectSame = (few: number, many: number): void => {
    expect((many + 1) / (few + 1)).toBeLessThan(2);
  };

  it('reads as many rows of the delta whatever the delta holds', () => {
    const work = (count: number): number => {
      const tested = tablesOf();
      for (let i = 0; i < count; i += 50) {
        tested.create(Array.from({ length: 50 }, (_, k) => inT(`r${i + k}`, `X${i + k}`)));
      }
      expect(tested.store.deltaRowCount()).toBe(count);
      leaveGroup(tested);
      const before = tested.store.deltaStats().rowsRead;
      tested.removeGroup('g');
      return tested.store.deltaStats().rowsRead - before;
    };
    expectSame(work(100), work(2_000));
  });

  it('reads as many new rows whatever the rows gathered', () => {
    const work = (count: number): number => {
      const tested = tablesOf();
      tested.create([inT('z', 'Z')]);
      leaveGroup(tested);
      tested.store.flushVersions();
      tested.create(
        Array.from({ length: count }, (_, i) => inT(`r${i}`, `A${String(i).padStart(5, '0')}`)),
      );
      expect(tested.store.deltaRowCount()).toBe(0);
      // The rows gathered read together are counted too: those of each creation they are in (a
      // creation for each page whose cut they decide, and one for the rows after)
      const { creations } = (
        tested.store as unknown as { newRows: { creations: ReadonlyArray<{ size: number }> } }
      ).newRows;
      expect(creations.reduce((sum, creation) => sum + creation.size, 0)).toBe(count);
      let together = 0;
      for (const creation of creations) {
        const rows = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(creation), 'rows');
        const size = creation.size;
        Object.defineProperty(creation, 'rows', {
          get(this: object) {
            together += size;
            return rows?.get?.call(this);
          },
        });
      }
      const before = creationWork.rowsRead;
      tested.removeGroup('g');
      return creationWork.rowsRead - before + together;
    };
    expectSame(work(100), work(10_000));
  });

  it('searches as many tables whatever the tables', () => {
    const work = (count: number): number => {
      const tested = tablesOf();
      for (let i = 0; i < count; i++) tested.create([row(`r${i}`, `table${i}`, 'V')]);
      leaveGroup(tested);
      const before = groupWork.tablesSearched;
      tested.removeGroup('g');
      const searched = groupWork.tablesSearched - before;
      expect(searched).toBeGreaterThan(0);
      return searched;
    };
    expectSame(work(2), work(200));
  });
});

describe('the work of a rebuilt page that goes in', () => {
  it('looks at as many groups whatever the groups deleted that rows elsewhere name', () => {
    const work = (count: number): number => {
      const tested = tablesOf();
      for (let i = 0; i < count; i++) tested.group(`g${i}`, `W${i}`, U);
      tested.create(Array.from({ length: count }, (_, i) => row(`m${i}`, `g${i}`, 'V')));
      tested.group('g', 'W', T);
      tested.create([inT('a', 'V'), row('m', 'g', 'V')]);
      tested.store.flushVersions();
      for (let i = 0; i < count; i++) tested.removeGroup(`g${i}`);
      tested.move([{ id: 'm', parent: T, key: 'X' }]);
      tested.removeGroup('g');
      const before = { ...groupWork };
      tested.store.flushVersions();
      expect(tested.tables.getGroupRef('g')).toBeUndefined();
      expect(tested.tables.getGroupRef('g0')).toBe(1);
      expect(groupWork.checked - before.checked).toBeGreaterThan(0);
      return groupWork.checked - before.checked;
    };
    expect(work(1_000)).toBeLessThan(work(10) * 2);
  });
});
