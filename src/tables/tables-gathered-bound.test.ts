// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The count of the new rows gathered that go out all at once past their bound with more live rows
 * than it (`creationWork.liveCutOut`), which the checks of the sequences require to be 0. Live rows
 * that many hold a ready cut, so the count is seen here with the ready cuts withheld:
 *
 * - The live rows after the last ready cut are counted, whatever rows not live are among them
 * - Rows not live that take the rows past the bound, the live rows within it, are not counted
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readyCutRows } from '../row-blocks/page-cuts.js';
import {
  type NewRow,
  SMALL_PAGES,
  tablesOf,
  withPageWork,
} from '../test-support/pending-versions/harness.js';
import { creationWork } from './work-counts.js';

/** Whether the ready cuts of the rows gathered are withheld (none is found) */
const withheld = vi.hoisted(() => ({ on: false }));
vi.mock('../row-blocks/page-cuts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../row-blocks/page-cuts.js')>();
  return {
    ...actual,
    readyCuts: (...args: Parameters<typeof actual.readyCuts>) =>
      withheld.on ? new Int32Array(0) : actual.readyCuts(...args),
  };
});

beforeEach(() => {
  withheld.on = false;
  creationWork.liveCutOut = 0;
});

/** 64 new rows of the table `t` in one write (built into rows of their own), `live` of them live */
const rowsOf = (live: (i: number) => boolean): NewRow[] =>
  Array.from({ length: 64 }, (_, i) => ({
    id: `${(Math.imul(i + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-r${i}`,
    parent: 't',
    key: `r${String(i).padStart(6, '0')}`,
    n: i,
    ...(live(i) ? {} : { deleted: true }),
  }));

/** The times the rows of a write went out all at once with more live rows than their bound */
async function countOf(live: (i: number) => boolean, withhold: boolean): Promise<number> {
  return withPageWork(SMALL_PAGES, () => {
    const tested = tablesOf();
    withheld.on = withhold;
    tested.create(rowsOf(live));
    withheld.on = false;
    const times = creationWork.liveCutOut;
    creationWork.liveCutOut = 0;
    return times;
  });
}

describe('new rows gathered past their bound, their ready cuts withheld', () => {
  const most = readyCutRows(SMALL_PAGES.targetRows);

  it('are counted when every row is live', async () => {
    expect(await countOf(() => true, true)).toBe(1);
  });

  it('are counted when their live rows are past the bound, rows not live among them', async () => {
    // One row in eight not live: 56 live rows
    const live = (i: number) => i % 8 !== 3;
    expect(rowsOf(live).filter((row) => !row.deleted).length).toBeGreaterThan(most);
    expect(await countOf(live, true)).toBe(1);
    // Their ready cuts not withheld, never
    expect(await countOf(live, false)).toBe(0);
  });

  it('are not counted when rows not live take them past the bound', async () => {
    // One row in four live: 16 live rows
    const live = (i: number) => i % 4 === 0;
    expect(rowsOf(live).filter((row) => !row.deleted).length).toBeLessThanOrEqual(most);
    expect(await countOf(live, true)).toBe(0);
  });
});
