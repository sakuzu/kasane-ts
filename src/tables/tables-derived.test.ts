// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What the tables derive of their rows at the end of each operation, in the cases the writes
 * once left it as it was before
 *
 * - A value of a page that gives a row bits of its state (`valueStates.columnValues`), written in
 *   place, makes the copy of the state of the row again, its flags not changed
 * - The bits of the state of a group set (`setGroupStates`) are taken by its members read from
 *   the new rows written before their groups are taken in
 * - The drawing is told of that write as a write of the state of the row (`ROW_WRITE_STATE`)
 * - The bits of the state of a row set (`setRowStates`) are taken by the copy of it a version
 *   keeps waiting in a group (the sequence of the sweep of the versions that once left it
 *   without them, the copies checked after every step)
 * - The order of the rows of a table is not made again for a write in place of an attribute, a
 *   style, a shape or a flag that is not the deletion
 * - What the sides that draw the rows are told of an operation is told once it ends, once each, in
 *   the order it happened, a write a side makes as it is told told on its own
 * - The revision of the tables stays for a write in place of an attribute or a style alone (what
 *   the reads give does not change), the drawing told of it
 * - The revision changes with what happened only: not for an attribute written with a deletion
 *   column that deletes no row or with the table the row is in, nor for an attribute of a row
 *   whose box the user of the tables gives (found by its new box all the same); it changes for its
 *   shape, and once the id of a new row written deleted, not taken in yet, is forgotten
 * - A version started under a write mark keeps in the delta a row of it written under the mark,
 *   whatever listens to the stamps (`WriteMarks.onStamp`)
 */

import { describe, expect, it } from 'vitest';
import type { RowBBoxes } from '../row-blocks/row-boxes.js';
import { createPageBuilder } from '../row-blocks/row-group-builder.js';
import { checkStateCopies } from '../test-support/derived-checks.js';
import {
  attach,
  generate,
  KINDS,
  type NewRow,
  newModel,
  run,
  tablesOf as tablesOf2,
} from '../test-support/pending-versions/harness.js';
import type { RowTable } from './row-table.js';
import type { RowField, TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';
import { type InPlaceRowWrite, ROW_WRITE_STATE } from './types.js';
import { orderWork } from './work-counts.js';

/** Rows of the table `t`, keys after one another */
const rowsOf = (count: number, from = 0): NewRow[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `r${from + i}`,
    parent: 't',
    key: `V${String(from + i).padStart(3, '0')}`,
    n: from + i,
  }));

const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
});

const T = 't';

/** The bit of the state a row of the type `a` takes */
const TYPE_A = 1 << 4;
/** The bit of the state the members of a group take */
const SHOWN = 1 << 5;

/** The tables, the rows of whose type `a` take a bit of their state */
function tablesOf() {
  const made = createTables({
    columns: COLUMNS,
    rowStateBitCount: 2,
    valueStates: { columnValues: [{ column: 'type', values: ['a'], mask: TYPE_A }] },
  });
  return { ...made, store: listPages(made.tables) as TablesStore };
}

/** The copy of the state of a row where it is read */
function copyOf(store: TablesStore, id: string): number {
  const handle = store.getRowRefWithDeleted(id)?.row as number;
  if (!store.findPlace(handle)) throw new Error(`no place of ${id}`);
  return (store.foundGroup?.state[store.foundRow] as number) ?? -1;
}

describe('what the tables derive of their rows', () => {
  it('makes the copy of the state of a row written a value that gives it bits again', () => {
    const { writer, store } = tablesOf();
    const builder = createPageBuilder({ columns: COLUMNS });
    for (const [id, type] of [
      ['r1', 'a'],
      ['r2', 'b'],
    ] as const) {
      builder.addRow({
        id,
        key: id === 'r1' ? 'V1' : 'V2',
        values: { geometry: { name: 'Point', depth: 0, points: [1, 2] }, type },
      });
    }
    writer.addPages(T, builder.finish());
    store.addQueuedPages();
    expect(copyOf(store, 'r1') & TYPE_A).toBe(TYPE_A);
    const told: InPlaceRowWrite[] = [];
    store.onRowsWritten((_, writes) => {
      told.push(...writes);
    });
    const revision = store.revision;
    // The page holds the value: the row is written in place
    writer.writeRows({
      rows: Int32Array.of(store.getRowRefWithDeleted('r1')?.row as number),
      fields: new Map<RowField, unknown[]>([['type', ['b']]]),
    });
    // The copy of a row read changed: the revision too
    expect(store.revision).not.toBe(revision);
    expect(store.findPlace(store.getRowRefWithDeleted('r1')?.row as number)).toBe(true);
    expect(store.foundGroup?.delta).toBe(false);
    expect(copyOf(store, 'r1') & TYPE_A).toBe(0);
    // The drawing is told of a write of the state of the row
    expect(told.map(({ what }) => what & ROW_WRITE_STATE)).toEqual([ROW_WRITE_STATE]);
    expect(() => checkStateCopies(store)).not.toThrow();
  });

  it('gives the members of a group read from the new rows the bits of the state of the group', () => {
    const { tables, writer, store } = tablesOf();
    const group = 1;
    writer.writeGroups({
      groups: Int32Array.of(group),
      fields: new Map([
        ['id', ['g']],
        ['key', ['K']],
        ['parent', [T]],
      ]),
    });
    // Enough new rows of one write to be built into groups of their own: read from their inputs
    // until then
    const count = 80;
    const ids = Array.from({ length: count }, (_, i) => `n${String(i).padStart(3, '0')}`);
    const rows = writer.allocateRowRefs(
      (() => {
        const builder = createPageBuilder({ columns: COLUMNS });
        for (const id of ids) builder.addRow({ id, key: id, values: {} });
        return builder.finish()[0].ids;
      })(),
    );
    writer.writeRows({
      rows,
      deleted: new Uint8Array(count),
      fields: new Map<RowField, unknown[]>([
        ['geometry', ids.map(() => ({ name: 'Point', depth: 0, points: [1, 2] }))],
        ['parent', ids.map(() => 'g')],
        ['key', ids],
        ['type', ids.map(() => 'b')],
      ]),
    });
    expect(tables.getRowId(rows[0])).toBe(ids[0]);
    // Read from the new rows built to be read
    expect(store.findPlace(rows[0])).toBe(true);
    expect(store.foundGroup?.pending).toBe(true);
    writer.setGroupStates(Int32Array.of(group), SHOWN, SHOWN);
    expect(copyOf(store, ids[0]) & SHOWN).toBe(SHOWN);
    expect(() => checkStateCopies(store)).not.toThrow();
  });

  it('gives the copy of a row a version keeps waiting the bits of the state of the row', async () => {
    const kind = KINDS.find(({ name }) => name === 'all held');
    if (!kind) throw new Error('no kind');
    expect(await run(generate(200, kind.options), kind.run)).toEqual({ fail: null, at: -1 });
  });
});

describe('the versions watching the rows of the deltas written', () => {
  it('keep a row of a delta written under the mark they started under, whoever listens to the stamps', () => {
    const tested = tablesOf2();
    attach(tested, false);
    tested.pages('t', rowsOf(8), newModel());
    tested.store.addQueuedPages();
    // Rows of the delta (too few to be built into groups of their own)
    tested.create(rowsOf(2, 20));
    tested.store.writeMarks.onStamp = () => {};
    tested.store.flushVersions();
    const versions = (
      tested.store as unknown as {
        swaps: { versions: { pending: Map<number, { stays: Set<number>; deltaMark: number }> } };
      }
    ).swaps.versions.pending;
    const version = [...versions.values()].find(
      (v) => v.deltaMark === tested.store.writeMarks.mark,
    );
    expect(version).toBeDefined();
    const handle = tested.refsOf(['r20'])[0];
    tested.writer.writeRows({
      rows: Int32Array.of(handle),
      fields: new Map<RowField, unknown[]>([['properties:n', [99]]]),
    });
    expect(tested.store.findPlace(handle) && tested.store.foundGroup?.delta).toBe(true);
    expect(version?.stays.has(handle)).toBe(true);
  });
});

describe('the order of the rows of a table', () => {
  it('is not made again for a write in place of an attribute, a style, a shape or a flag', () => {
    const tested = tablesOf2();
    tested.pages('t', rowsOf(8), newModel());
    tested.store.addQueuedPages();
    const table = tested.store.rowTable('t');
    table?.itemsOf();
    const built = orderWork.built;
    const handle = tested.refsOf(['r2'])[0];
    // The row stays a point: its shape is written in place
    for (const [field, value] of [
      ['properties:n', 7],
      ['look', { width: 3 }],
      ['geometry', { name: 'Point', depth: 0, points: [5, 6] }],
      ['pinned', false],
    ] as const) {
      tested.writer.writeRows({
        rows: Int32Array.of(handle),
        fields: new Map<RowField, unknown[]>([[field, [value]]]),
      });
      expect(tested.store.findPlace(handle) && tested.store.foundGroup?.delta).toBe(false);
      table?.itemsOf();
      expect(orderWork.built).toBe(built);
    }
    // A row deleted in place is not an item any more: made again
    tested.writer.writeRows({
      rows: Int32Array.of(handle),
      fields: new Map(),
      deleted: Uint8Array.of(1),
    });
    table?.itemsOf();
    expect(orderWork.built).toBe(built + 1);
  });
});

describe('what the sides that draw the rows are told', () => {
  it('is told once, in its order, when a side writes as it is told', () => {
    const tested = tablesOf2();
    tested.pages('t', rowsOf(4), newModel());
    tested.pages(
      'u',
      rowsOf(4, 10).map((row) => ({ ...row, parent: 'u' })),
      newModel(),
    );
    tested.store.addQueuedPages();
    const [r1, r2, r11] = tested.refsOf(['r1', 'r2', 'r11']);
    const told: string[] = [];
    let wrote = false;
    tested.store.onRowsWritten((tableId, writes) => {
      told.push(`${tableId}:${writes.map(({ handle }) => handle).join(',')}`);
      if (wrote) return;
      wrote = true;
      // Written as it is told: told on its own, before what the first write tells next
      tested.writer.writeRows({
        rows: Int32Array.of(r2),
        fields: new Map<RowField, unknown[]>([['properties:n', [70]]]),
      });
    });
    tested.writer.writeRows({
      rows: Int32Array.of(r1, r11),
      fields: new Map<RowField, unknown[]>([['properties:n', [50, 60]]]),
    });
    expect(told).toEqual([`t:${r1}`, `t:${r2}`, `u:${r11}`]);
  });
});

describe('the revision of the tables', () => {
  it('stays for a write in place of an attribute or a style alone', () => {
    const tested = tablesOf2();
    tested.pages('t', rowsOf(8), newModel());
    tested.store.addQueuedPages();
    const handle = tested.refsOf(['r2'])[0];
    const told: number[] = [];
    tested.store.onRowsWritten((_, writes) => {
      told.push(writes.length);
    });
    for (const [field, value] of [
      ['properties:n', 7],
      ['look', { width: 3 }],
    ] as const) {
      const revision = tested.store.revision;
      tested.writer.writeRows({
        rows: Int32Array.of(handle),
        fields: new Map<RowField, unknown[]>([[field, [value]]]),
      });
      expect(tested.store.revision).toBe(revision);
    }
    // The drawing is told of them all the same
    expect(told).toEqual([1, 1]);
  });
});

describe('the revision of the tables, by what happened', () => {
  it('stays for an attribute written with no row deleted or with the table of the row', () => {
    const tested = tablesOf2();
    tested.pages('t', rowsOf(8), newModel());
    tested.store.addQueuedPages();
    const handle = tested.refsOf(['r2'])[0];
    let told = 0;
    tested.store.onRowsWritten((_, writes) => {
      told += writes.length;
    });
    const attribute = (n: number): Map<RowField, unknown[]> => new Map([['properties:n', [n]]]);
    for (const patch of [
      { rows: Int32Array.of(handle), fields: attribute(41), deleted: Uint8Array.of(0) },
      { rows: Int32Array.of(handle), fields: attribute(42).set('parent', ['t']) },
    ]) {
      const revision = tested.store.revision;
      tested.writer.writeRows(patch);
      expect(tested.store.findPlace(handle) && tested.store.foundGroup?.delta).toBe(false);
      expect(tested.store.revision).toBe(revision);
    }
    expect(told).toBe(2);
  });

  it('stays for an attribute of a row whose box is given, which is found by its new box', () => {
    const boxes: RowBBoxes = {
      column: 'type',
      hasBBox: (type) => type === 'a',
      writeBBox: (row, out) => {
        const size = (row.getValue('properties:size') as number | undefined) ?? 1;
        out[0] = 1000;
        out[1] = 1000;
        out[2] = 1000 + size;
        out[3] = 1000 + size;
        return true;
      },
    };
    const { writer, tables } = createTables({ columns: COLUMNS, rowBBoxes: boxes });
    const store = listPages(tables) as TablesStore;
    const builder = createPageBuilder({ columns: COLUMNS });
    for (const [id, type] of [
      ['g1', 'a'],
      ['g2', 'b'],
    ] as const) {
      builder.addRow({
        id,
        key: id,
        values: {
          geometry: { name: 'Point', depth: 0, points: [1, 2] },
          type,
          properties: { size: 1 },
        },
      });
    }
    writer.addPages(T, builder.finish());
    store.addQueuedPages();
    const table = store.rowTable(T) as RowTable;
    const handle = store.getRowRefWithDeleted('g1')?.row as number;
    const found = (minX: number): number[] => {
      const out: number[] = [];
      store.searchRowBoxes(table, minX, minX, minX + 1, minX + 1, (group, row) => {
        out.push(group.data.rows[row]);
      });
      return out;
    };
    expect(found(1040)).toEqual([]);
    let told = 0;
    store.onRowsWritten((_, writes) => {
      told += writes.length;
    });
    const revision = store.revision;
    writer.writeRows({
      rows: Int32Array.of(handle),
      fields: new Map<RowField, unknown[]>([['properties:size', [50]]]),
    });
    // The box given is read again: found by it; the revision as it was (the tables make no box)
    expect(store.revision).toBe(revision);
    expect(found(1040)).toEqual([handle]);
    expect(told).toBe(1);
    // A write of its shape changes the revision
    writer.writeRows({
      rows: Int32Array.of(handle),
      fields: new Map<RowField, unknown[]>([
        ['geometry', [{ name: 'Point', depth: 0, points: [3, 4] }]],
      ]),
    });
    expect(store.revision).not.toBe(revision);
  });

  it('changes once the id of a new row written deleted is forgotten, the row out of the order', () => {
    const tested = tablesOf2();
    const count = 80;
    const ids = Array.from({ length: count }, (_, i) => `d${String(i).padStart(3, '0')}`);
    const rows = tested.writer.allocateRowRefs(
      (() => {
        const builder = createPageBuilder({ columns: COLUMNS });
        for (const id of ids) builder.addRow({ id, key: id, values: {} });
        return builder.finish()[0].ids;
      })(),
    );
    const deleted = new Uint8Array(count);
    deleted[3] = 1;
    // Enough new rows of one write to be built into groups of their own: read from their inputs
    tested.writer.writeRows({
      rows,
      deleted,
      fields: new Map<RowField, unknown[]>([
        ['geometry', ids.map(() => ({ name: 'Point', depth: 0, points: [1, 2] }))],
        ['parent', ids.map(() => 't')],
        ['key', ids],
        ['type', ids.map(() => 'b')],
      ]),
    });
    const table = tested.store.rowTable('t') as RowTable;
    expect(Array.from(table.rowOrder().handles)).toContain(rows[3]);
    expect(tested.store.findPlace(rows[3]) && tested.store.foundGroup?.pending).toBe(true);
    const revision = tested.store.revision;
    tested.writer.forgetIds(Int32Array.of(rows[3]));
    expect(tested.store.revision).not.toBe(revision);
    expect(Array.from(table.rowOrder().handles)).not.toContain(rows[3]);
  });
});
