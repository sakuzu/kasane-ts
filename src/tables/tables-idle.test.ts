// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The work the tables do while the page is idle: the build of the index of the boxes of the rows
 *
 * - Tables of many rows build the index in slices at the idle periods they are given
 *   (`scheduleIdleWork`), so that no search waits for it; a search before the build ends finishes it
 * - Tables given no idle periods leave the build to the first search
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPageDataBuilder } from '../row-blocks/row-group-builder.js';
import { IDLE_BUILD_FROM, type RowBoxIndex } from './row-box-index.js';
import type { TableColumns } from './row-values.js';
import { TablesStore } from './tables-store.js';
import type { ScheduleIdleWork } from './types.js';

const COLUMNS: TableColumns = Object.freeze({
  shape: 'shape',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
});
const COUNT = IDLE_BUILD_FROM + 100;

function blocks() {
  const builder = createPageDataBuilder({ columns: COLUMNS });
  for (let i = 0; i < COUNT; i++) {
    builder.addRow({
      id: `p${i}`,
      key: `a${String(i).padStart(6, '0')}`,
      values: { shape: { name: '', depth: 0, points: [i * 0.001, 0] } },
    });
  }
  return builder.finish();
}

/** Tables of one table `a` of `COUNT` rows */
function tablesOf(whenIdle?: ScheduleIdleWork): TablesStore {
  const store = new TablesStore({
    columns: COLUMNS,
    ...(whenIdle ? { scheduleIdleWork: whenIdle } : {}),
  });
  store.addPages('a', blocks());
  store.addQueuedPages();
  return store;
}

/** Idle periods kept in a list, run when the test says */
function idlePeriods() {
  const tasks: ((deadline: number) => void)[] = [];
  const whenIdle: ScheduleIdleWork = (task) => {
    tasks.push(task);
    return () => {
      const at = tasks.indexOf(task);
      if (at >= 0) tasks.splice(at, 1);
    };
  };
  return { tasks, whenIdle };
}

/** The index of the boxes of the rows of tables */
function indexOf(store: TablesStore): RowBoxIndex {
  return (store as unknown as { rowBoxes: RowBoxIndex }).rowBoxes;
}

/** The number of rows of the table whose boxes meet a box */
function countIn(store: TablesStore, minX: number, maxX: number): number {
  let count = 0;
  store.searchRowBoxes(store.rowTable('a') as never, minX, -1, maxX, 1, () => {
    count++;
  });
  return count;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the work of the tables while the page is idle', () => {
  it('builds the index of the boxes at the idle periods given', () => {
    const { tasks, whenIdle } = idlePeriods();
    const store = tablesOf(whenIdle);
    expect(tasks.length).toBeGreaterThan(0);
    expect(indexOf(store).building).toBe(true);
    for (let i = 0; i < 10_000 && tasks.length > 0; i++) {
      (tasks.shift() as (deadline: number) => void)(performance.now() + 50);
    }
    expect(indexOf(store).building).toBe(false);
    expect(indexOf(store).size).toBe(COUNT);
    expect(countIn(store, -0.0005, 0.0995)).toBe(100);
  });

  it('finishes the build at a search that comes before its end', () => {
    const { tasks, whenIdle } = idlePeriods();
    const store = tablesOf(whenIdle);
    expect(countIn(store, -0.0005, 0.0995)).toBe(100);
    expect(indexOf(store).building).toBe(false);
    expect(tasks).toHaveLength(0);
  });

  it('leaves the build to the first search in tables given no idle periods', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = tablesOf();
    expect(indexOf(store).building).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(countIn(store, -0.0005, 0.0995)).toBe(100);
    expect(indexOf(store).size).toBe(COUNT);
  });
});
