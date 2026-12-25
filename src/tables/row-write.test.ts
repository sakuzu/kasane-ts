// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The bytes of the values written in place over a row group: counted as they are written, and a
 * row group past the limit of its overrides (`OVERRIDE_BYTES_LIMIT`) is due for its next version
 */

import { describe, expect, it } from 'vitest';
import { createPageDataBuilder } from '../row-blocks/row-group-builder.js';
import { overrideBytesOf } from './row-group.js';
import type { TableColumns } from './row-values.js';
import { writeRowValue } from './row-write.js';
import { TablesStore } from './tables-store.js';
import { OVERRIDE_BYTES_LIMIT } from './value-overrides.js';

const COLUMNS: TableColumns = Object.freeze({
  shape: 'shape',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  attrs: 'struct',
});

/** Tables of one table `t` of one row `r0`, whose value of `name` is `a` */
function tablesOfOneRow(): TablesStore {
  const store = new TablesStore({ columns: COLUMNS });
  const builder = createPageDataBuilder({ columns: COLUMNS });
  builder.addRow({
    id: 'r0',
    key: 'k0',
    values: { shape: { name: '', depth: 0, points: [0, 0] }, attrs: { name: 'a' } },
  });
  store.addPages('t', builder.finish());
  store.addQueuedPages();
  return store;
}

describe('the bytes written in place', () => {
  it('are counted as they are written, past the limit of a group', () => {
    const store = tablesOfOneRow();
    const group = store.rowTable('t')?.groupAt(0);
    if (!group) throw new Error('no row group');
    const long = 'x'.repeat(4096);
    let written = 0;
    for (let i = 0; overrideBytesOf(group) <= OVERRIDE_BYTES_LIMIT; i++) {
      writeRowValue(group, 0, `key${i}`, long);
      written++;
    }
    // About the bytes of the strings, each with what its entry costs
    expect(written).toBeGreaterThan(OVERRIDE_BYTES_LIMIT / (4096 + 256));
    expect(written).toBeLessThan(OVERRIDE_BYTES_LIMIT / 4096 + 2);
  });

  it('make a group past the limit due for its next version, written through the tables', () => {
    const store = tablesOfOneRow();
    const group = store.rowTable('t')?.groupAt(0);
    const handle = store.getRowRefWithDeleted('r0')?.row;
    if (!group || handle === undefined) throw new Error('no row');
    const long = 'x'.repeat(1024);
    let before = 0;
    for (let i = 0; store.groupsDue.size === 0 && i < 1000; i++) {
      before = overrideBytesOf(group);
      store.writeRows({
        rows: Int32Array.of(handle),
        fields: new Map([[`attrs:k${i}`, [long]]]),
      });
    }
    expect(store.groupsDue.has(group.handle)).toBe(true);
    // Due at the write that took it past the limit, not before
    expect(before).toBeLessThanOrEqual(OVERRIDE_BYTES_LIMIT);
    expect(overrideBytesOf(group)).toBeGreaterThan(OVERRIDE_BYTES_LIMIT);
  });
});
