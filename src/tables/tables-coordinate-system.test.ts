// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The system of the coordinates given to the tables (`TablesOptions.coordinateSystem`)
 *
 * - The spatial index asks the system given for the sort key of every row (`getSortKey`), with the
 *   center of the box `writeBBox` made
 * - The keys change no answer: a range finds the same rows as over the plane
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { describe, expect, it } from 'vitest';
import { type CoordinateSystem, planarCoordinates } from '../coordinate-system.js';
import { createPageBuilder } from '../row-blocks/row-group-builder.js';
import type { TableColumns } from './row-values.js';
import { createTables, listPages } from './tables.js';
import type { TablesStore } from './tables-store.js';

const COLUMNS: TableColumns = Object.freeze({ geometry: 'shape' });
const TABLE = '0000000000000-1';
const ROWS = 50;

/** The plane, with its own order of the index: the centers from the right to the left */
class RightToLeft implements CoordinateSystem {
  readonly centers: number[] = [];

  writeBBox(...args: Parameters<CoordinateSystem['writeBBox']>): void {
    planarCoordinates.writeBBox(...args);
  }

  getSortKey(centerX: number, _centerY: number): number {
    this.centers.push(centerX);
    return -centerX;
  }
}

/** The numbers of the rows a range finds, of points at `x = 10 * i` */
function found(coordinateSystem: CoordinateSystem | undefined): number[] {
  const { tables, writer } = createTables({ columns: COLUMNS, coordinateSystem });
  const builder = createPageBuilder({ columns: COLUMNS, coordinateSystem });
  const ids = Array.from({ length: ROWS }, (_, i) => `r${i}`);
  ids.forEach((id, i) => {
    builder.addRow({
      id,
      key: `K${String(i).padStart(6, '0')}`,
      values: { geometry: { name: 'Point', depth: 0, points: [i * 10, 0] } },
    });
  });
  writer.addPages(TABLE, builder.finish());
  (listPages(tables) as TablesStore).addQueuedPages();
  const refs = Array.from(writer.allocateRowRefs(byteColumnFromStrings(ids)));
  const rows = Array.from(tables.get(TABLE)?.listVisibleRowRefs([95, -1, 205, 1]) ?? []);
  return rows.map((ref) => refs.indexOf(ref)).sort((a, b) => a - b);
}

describe('the system of the coordinates of the tables', () => {
  it('is asked for the sort key of every row', () => {
    const system = new RightToLeft();
    const rows = found(system);
    expect(rows).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    expect(rows).toEqual(found(undefined));
    expect([...system.centers].sort((a, b) => a - b)).toEqual(
      Array.from({ length: ROWS }, (_, i) => i * 10),
    );
  });
});
