// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { describe, expect, it } from 'vitest';
import { listPages } from '../render.js';
import { createRowValues } from './row-values.js';
import { createTables } from './tables.js';
import type { TableGroupPatch } from './tables-writer.js';

function made() {
  const { tables, writer } = createTables({ columns: { kind: 'value', data: 'struct' } });
  const rows = writer.allocateRowRefs(byteColumnFromStrings(['a', 'b']));
  writer.writeRows(
    createRowValues({
      rows,
      fields: new Map([
        ['parent', ['t', 't']],
        ['key', ['a', 'b']],
        ['data:x', [1, 2]],
      ]),
    }),
  );
  return { tables, writer, rows };
}

const groupOf = (group: number, fields: Record<string, string>): TableGroupPatch => ({
  groups: Int32Array.of(group),
  fields: new Map(Object.entries(fields).map(([name, value]) => [name, [value]])),
});

describe('the names a read is given', () => {
  it('refuses a name that is no field, before any value is read', () => {
    const { tables, rows } = made();
    for (const field of ['colour', 'dat:x', 'kind:x', 'id', '']) {
      expect(() => tables.readValues(rows, [field]), field).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
    }
  });

  it('reads the fixed fields, the columns, a key no row holds and a whole struct column', () => {
    const { tables, rows } = made();
    const read = tables.readValues(rows, ['parent', 'key', 'deleted', 'kind', 'data', 'data:none']);
    expect(read.fields.get('data')).toEqual([{ x: 1 }, { x: 2 }]);
    expect(read.fields.get('data:none')).toEqual([undefined, undefined]);
    expect(read.deleted).toEqual(Uint8Array.of(0, 0));
  });

  it('reads and writes a key that is an empty string', () => {
    const { tables, writer, rows } = made();
    writer.writeRows(createRowValues({ rows, fields: new Map([['data:', ['p', undefined]]]) }));
    expect(tables.listKeys('data').sort()).toEqual(['', 'x']);
    expect(tables.readValues(rows, ['data:']).fields.get('data:')).toEqual(['p', undefined]);
    writer.rebuildPages();
    expect(tables.readValues(rows, ['data:']).fields.get('data:')).toEqual(['p', undefined]);
  });

  it('says how the keys are written when a struct column is written whole', () => {
    const { tables, writer, rows } = made();
    expect(() => writer.writeRows(tables.readValues(rows, ['data']))).toThrow(/"data:<key>"/);
  });
});

describe('the ids and the references of the groups written', () => {
  it('refuses a negative reference, written or deleted', () => {
    const { tables, writer } = made();
    const group = groupOf(-1, { id: 'g', parent: 't', key: 'c' });
    for (const patch of [group, { ...group, deleted: Uint8Array.of(1) }]) {
      expect(() => writer.writeGroups(patch)).toThrow(
        expect.objectContaining({ code: 'invalidInput' }),
      );
    }
    expect(tables.getGroupRef('g')).toBeUndefined();
  });

  it('refuses another id for a group, and writes nothing of the patch', () => {
    const { tables, writer } = made();
    writer.writeGroups(groupOf(1, { id: 'g', parent: 't', key: 'c' }));
    expect(() => writer.writeGroups(groupOf(1, { id: 'h', key: 'd' }))).toThrow(
      expect.objectContaining({ code: 'invalidInput' }),
    );
    expect(tables.getGroupKey(1)).toBe('c');
    writer.writeGroups(groupOf(1, { id: 'g', key: 'd' }));
    expect(tables.getGroupKey(1)).toBe('d');
  });

  it('refuses the id of another group, in the tables or in the patch', () => {
    const { tables, writer } = made();
    writer.writeGroups(groupOf(1, { id: 'g', parent: 't', key: 'c' }));
    const taken = expect.objectContaining({ code: 'alreadyExists' });
    expect(() => writer.writeGroups(groupOf(2, { id: 'g', parent: 't', key: 'd' }))).toThrow(taken);
    expect(() =>
      writer.writeGroups({
        groups: Int32Array.of(2, 3),
        fields: new Map([
          ['id', ['h', 'h']],
          ['parent', ['t', 't']],
          ['key', ['d', 'e']],
        ]),
      }),
    ).toThrow(taken);
    expect(tables.getGroupRef('g')).toBe(1);
    expect(tables.getGroupRef('h')).toBeUndefined();
  });
});

describe('the handle of a page rebuilt', () => {
  it('is the one of the page it takes the place of, in another object', () => {
    const { tables, writer, rows } = made();
    writer.rebuildPages();
    const pageNow = () => listPages(tables).rowTable('t')?.groupAt(0);
    const before = pageNow();
    writer.writeRows(
      createRowValues({ rows: rows.subarray(0, 1), fields: new Map([['kind', ['new']]]) }),
    );
    writer.rebuildPages();
    expect(pageNow()?.handle).toBe(before?.handle);
    expect(pageNow()).not.toBe(before);
  });
});
