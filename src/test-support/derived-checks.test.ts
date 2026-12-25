// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The checks of what the tables derive of their rows: they pass on the tables as they are, and
 * throw on tables whose derived things were broken on purpose (a copy of a state written over, an
 * order kept from before a write, a box not read again, a revision not changed, a key kept of a
 * group no row names, a style counted once more)
 */

import { describe, expect, it } from 'vitest';
import type { RowGroup } from '../tables/row-group.js';
import type { RowTable } from '../tables/row-table.js';
import type { TableDefinition } from '../tables/table-definition.js';
import {
  checkBoxes,
  checkDerived,
  checkGroupsNamed,
  checkOrders,
  checkRevision,
  checkSettled,
  checkStateCopies,
  takeRevisionView,
} from './derived-checks.js';
import { type NewRow, tablesOf } from './pending-versions/harness.js';

/** Rows of the table `t`, keys after one another */
const rowsOf = (count: number, from = 0): NewRow[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `r${from + i}`,
    parent: 't',
    key: `V${String(from + i).padStart(3, '0')}`,
    n: from + i,
  }));

/** Tables of rows in row groups, and of some in the delta */
function filled() {
  const tested = tablesOf();
  tested.pages('t', rowsOf(8), { rows: new Map(), groups: new Map(), tokens: new Set() });
  tested.store.addQueuedPages();
  tested.create(rowsOf(2, 20));
  return tested;
}

describe('the checks of what the tables derive', () => {
  it('pass on the tables as they are', () => {
    const tested = filled();
    tested.store.rowTable('t')?.itemsOf();
    expect(() => checkDerived(tested.store)).not.toThrow();
    expect(() => checkSettled(tested.store)).not.toThrow();
  });

  it('throw on a copy of a state written over', () => {
    const tested = filled();
    const group = tested.store.rowTable('t')?.groupAt(0) as RowGroup;
    group.state[1] ^= 1;
    expect(() => checkStateCopies(tested.store)).toThrow(/COPY/);
  });

  it('throw on a byte of the drawing side not made of its copy', () => {
    const tested = filled();
    const group = tested.store.rowTable('t')?.groupAt(0) as RowGroup;
    group.gpuState[0] = 7;
    expect(() => checkStateCopies(tested.store)).toThrow(/COPY/);
  });

  it('throw on an order and items kept from before a write', () => {
    const tested = filled();
    const table = tested.store.rowTable('t') as RowTable;
    const inside = table as unknown as {
      extrasAt: { delta: number };
      sections: { sections: Array<{ version: number }> };
    };
    table.itemsOf();
    // A row made into the delta: the rows read outside the groups kept as they were before it
    tested.create(rowsOf(1, 40));
    inside.extrasAt.delta = table.delta.revision;
    expect(() => checkOrders(tested.store)).toThrow(/ORDER the order/);
    inside.extrasAt.delta = -1;
    table.itemsOf();
    // A row deleted in place: the section of its row group kept as it was before it
    const before = tested.store.revision;
    tested.writer.writeRows({
      rows: tested.refsOf(['r1']),
      fields: new Map(),
      deleted: Uint8Array.of(1),
    });
    expect(tested.store.revision).not.toBe(before);
    inside.sections.sections[0].version = table.groupAt(0).orderVersion;
    expect(() => checkOrders(tested.store)).toThrow(/ORDER the items/);
  });

  it('throw on a box not read again', () => {
    const tested = filled();
    expect(() => checkBoxes(tested.store)).not.toThrow();
    // The positions of a row moved without the index told
    const group = tested.store.rowTable('t')?.groupAt(0) as RowGroup;
    const data = group.data as unknown as {
      rowBounds: Float64Array;
      shapes: Array<{ children: Array<{ coords: Float64Array }> }>;
    };
    if (data.rowBounds.length > 0) data.rowBounds.fill(5_000, 0, 4);
    else for (const child of data.shapes[0].children) child.coords.fill(5_000);
    expect(() => checkBoxes(tested.store)).toThrow(/BOXES/);
  });

  it('throw on a revision not changed with the rows read', () => {
    const tested = filled();
    const view = takeRevisionView(tested.store);
    expect(() => checkRevision(view, tested.store)).not.toThrow();
    // The box of a row read moved, the revision as it was
    const group = tested.store.rowTable('t')?.groupAt(0) as RowGroup;
    const data = group.data as unknown as {
      rowBounds: Float64Array;
      shapes: Array<{ children: Array<{ coords: Float64Array }> }>;
    };
    if (data.rowBounds.length > 0) data.rowBounds.fill(5_000, 0, 4);
    else for (const child of data.shapes[0].children) child.coords.fill(5_000);
    expect(() => checkRevision(view, tested.store)).toThrow(/REVISION/);
  });

  it('throw on a key kept of a group no row names', () => {
    const tested = filled();
    const keys = tested.store.rowTable('t')?.groupKeys as unknown as {
      kept: Map<number, unknown>;
    };
    keys.kept.set(99, { order: 'x' });
    expect(() => checkGroupsNamed(tested.store)).toThrow(/GROUPS/);
  });

  it('throw on a style counted once more than its rows use it', () => {
    const tested = filled();
    tested.store.flushVersions();
    const group = tested.store.rowTable('t')?.groupAt(0) as RowGroup;
    const definition = (tested.store as unknown as { definition: TableDefinition }).definition;
    const numbers = definition.keptNumbers(group.data) as Uint32Array;
    expect(() => checkSettled(tested.store)).not.toThrow();
    tested.store.styles.retain(numbers[0]);
    expect(() => checkSettled(tested.store)).toThrow(/SETTLED/);
  });
});
