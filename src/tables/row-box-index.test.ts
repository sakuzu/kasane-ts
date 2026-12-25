// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The build of the index of the boxes of the rows in slices while the page is idle: a search in
 * the middle of a build answers what the index answers once built, and the rows written while it
 * goes on are read
 */

import { describe, expect, it } from 'vitest';
import {
  IDLE_BUILD_FROM,
  orderedKeyBits,
  RowBoxIndex,
  type RowBoxSource,
} from './row-box-index.js';

/** Rows on a grid of a hundred columns, each a box of a fifth of a cell; some rows deleted */
function source(count: number) {
  const boxes = new Float64Array(count * 4);
  const deleted = new Set<number>();
  for (let h = 0; h < count; h++) {
    // The handles go round the grid out of order, so that a run of handles is not a run of cells
    const cell = (h * 7919) % count;
    const x = cell % 100;
    const y = Math.floor(cell / 100);
    boxes.set([x, y, x + 0.2, y + 0.2], h * 4);
  }
  const handles = Int32Array.from({ length: count }, (_, h) => h);
  const rows: RowBoxSource & {
    move(handle: number, x: number, y: number): void;
    remove(handle: number): void;
    brute(minX: number, minY: number, maxX: number, maxY: number): number[];
  } = {
    boxOf(handle, out) {
      if (deleted.has(handle)) return null;
      out.set(boxes.subarray(handle * 4, handle * 4 + 4));
      return 0;
    },
    rowLists: () => [handles],
    countRows: () => count,
    move(handle, x, y) {
      boxes.set([x, y, x + 0.2, y + 0.2], handle * 4);
    },
    remove(handle) {
      deleted.add(handle);
    },
    brute(minX, minY, maxX, maxY) {
      const out: number[] = [];
      for (let h = 0; h < count; h++) {
        if (deleted.has(h)) continue;
        const at = h * 4;
        if (boxes[at] <= maxX && boxes[at + 2] >= minX && boxes[at + 1] <= maxY) {
          if (boxes[at + 3] >= minY) out.push(h);
        }
      }
      return out;
    },
  };
  return rows;
}

/** A scheduler of idle periods run by the test, and a clock that moves a step at every read */
function idle() {
  const tasks: ((deadline: number) => void)[] = [];
  let time = 0;
  return {
    scheduleIdleWork: (task: (deadline: number) => void) => {
      tasks.push(task);
      return () => {
        const at = tasks.indexOf(task);
        if (at >= 0) tasks.splice(at, 1);
      };
    },
    now: () => time++,
    /** Runs the next idle period, of 50 ticks of the clock; false when none waits */
    run(): boolean {
      const task = tasks.shift();
      if (!task) return false;
      task(time + 50);
      return true;
    },
    get waiting(): number {
      return tasks.length;
    },
  };
}

const sorted = (rows: number[]) => [...rows].sort((a, b) => a - b);

const BOXES: [number, number, number, number][] = [
  [10, 10, 12.5, 11.5],
  [0, 0, 100, 1],
  [49.9, 49.9, 50.1, 50.1],
  [-5, -5, 0.1, 0.1],
  [200, 200, 300, 300],
];

describe('the build of the index of the boxes of the rows', () => {
  const count = IDLE_BUILD_FROM * 3;

  it('is done in slices while the page is idle, and answers as the rows are', () => {
    const rows = source(count);
    const clock = idle();
    const index = new RowBoxIndex(rows, clock);
    index.mark([0]);
    expect(clock.waiting).toBe(1);
    let slices = 0;
    while (clock.run()) slices++;
    expect(slices).toBeGreaterThan(10);
    expect(index.building).toBe(false);
    expect(index.size).toBe(count);
    for (const box of BOXES) expect(sorted(index.search(0, ...box))).toEqual(rows.brute(...box));
  });

  it('answers a search in the middle of a build as once built', () => {
    for (const slices of [1, 3, 8, 20, 40]) {
      const rows = source(count);
      const clock = idle();
      const index = new RowBoxIndex(rows, clock);
      index.markAll();
      for (let i = 0; i < slices; i++) clock.run();
      for (const box of BOXES) {
        expect(sorted(index.search(0, ...box))).toEqual(rows.brute(...box));
      }
      expect(index.building).toBe(false);
      expect(index.size).toBe(count);
    }
  });

  it('reads the rows written in the middle of a build', () => {
    const rows = source(count);
    const clock = idle();
    const index = new RowBoxIndex(rows, clock);
    index.markAll();
    for (let i = 0; i < 5; i++) clock.run();
    // A row read already and one not read yet move; a row is deleted
    rows.move(0, 300, 300);
    rows.move(count - 1, 300.1, 300.1);
    rows.remove(5);
    index.mark([0, count - 1, 5]);
    while (clock.run());
    expect(sorted(index.search(0, 299, 299, 301, 301))).toEqual([0, count - 1]);
    for (const box of BOXES) expect(sorted(index.search(0, ...box))).toEqual(rows.brute(...box));
    expect(index.size).toBe(count - 1);
  });

  it('starts again when every row is to be read in the middle of a build', () => {
    const rows = source(count);
    const clock = idle();
    const index = new RowBoxIndex(rows, clock);
    index.markAll();
    for (let i = 0; i < 5; i++) clock.run();
    for (let h = 0; h < 10; h++) rows.move(h, 400, 400);
    index.markAll();
    while (clock.run());
    expect(sorted(index.search(0, 399, 399, 401, 401))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(index.size).toBe(count);
  });

  it('leaves a small build to the first search', () => {
    const rows = source(IDLE_BUILD_FROM - 1);
    const clock = idle();
    const index = new RowBoxIndex(rows, clock);
    index.markAll();
    expect(clock.waiting).toBe(0);
    const box: [number, number, number, number] = [10, 10, 12.5, 11.5];
    expect(sorted(index.search(0, ...box))).toEqual(rows.brute(...box));
  });
});

describe('the order of the rows of the index', () => {
  it('is the key of the system of the coordinates when it gives one', () => {
    const count = IDLE_BUILD_FROM * 2;
    const rows = source(count);
    const clock = idle();
    const centers: number[] = [];
    const index = new RowBoxIndex(rows, {
      ...clock,
      // A key of its own: negative and fractional, so not one of the Hilbert curve
      sortKey: (x, y) => {
        centers.push(x);
        return -y * 1000 + x / 7;
      },
    });
    index.markAll();
    while (clock.run());
    expect(centers).toHaveLength(count);
    for (const box of BOXES) expect(sorted(index.search(0, ...box))).toEqual(rows.brute(...box));
  });

  it('sorts the bits of the keys as the keys', () => {
    const keys = [-1e300, -5.5, -1, -0.25, 0, 1e-300, 0.25, 1, 2, 3.75, 1e6, 2 ** 40, 1e300];
    const bits = keys.map(orderedKeyBits);
    for (let k = 1; k < bits.length; k++) expect(bits[k]).toBeGreaterThanOrEqual(bits[k - 1]);
    expect(orderedKeyBits(-1)).toBeLessThan(orderedKeyBits(1));
    expect(orderedKeyBits(1)).toBeLessThan(orderedKeyBits(2));
  });
});

/** Rows of random boxes, from points to wide boxes, and a search of them row by row */
function randomRows(count: number, seed: number) {
  let s = seed;
  const random = () => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return s / 2 ** 32;
  };
  const boxes = new Float64Array(count * 4);
  const deleted = new Set<number>();
  const place = (h: number) => {
    const x = 139 + random() * 0.5;
    const y = 35 + random() * 0.5;
    const kind = random();
    // A point, a small box or a wide one
    const w = kind < 0.5 ? 0 : kind < 0.9 ? random() * 0.001 : random() * 0.2;
    const h2 = kind < 0.5 ? 0 : kind < 0.9 ? random() * 0.001 : random() * 0.2;
    boxes.set([x, y, x + w, y + h2], h * 4);
  };
  for (let h = 0; h < count; h++) place(h);
  const reads = { built: 0, marked: 0 };
  const handles = Int32Array.from({ length: count }, (_, h) => h);
  return {
    random,
    reads,
    place,
    source: {
      boxOf(handle: number, out: Float64Array, inBuild: boolean) {
        if (inBuild) reads.built++;
        else reads.marked++;
        if (deleted.has(handle)) return null;
        out.set(boxes.subarray(handle * 4, handle * 4 + 4));
        return handle % 3 === 0 ? 1 : 0;
      },
      rowLists: () => [handles],
      countRows: () => count,
    } satisfies RowBoxSource,
    box: (h: number) => Array.from(boxes.subarray(h * 4, h * 4 + 4)),
    remove: (h: number) => deleted.add(h),
    brute(table: number, minX: number, minY: number, maxX: number, maxY: number): number[] {
      const out: number[] = [];
      for (let h = 0; h < count; h++) {
        if (deleted.has(h) || (h % 3 === 0 ? 1 : 0) !== table) continue;
        const at = h * 4;
        if (boxes[at] <= maxX && boxes[at + 2] >= minX && boxes[at + 1] <= maxY) {
          if (boxes[at + 3] >= minY) out.push(h);
        }
      }
      return out;
    },
  };
}

describe('the packed tree of the index', () => {
  it('finds the rows of random boxes as a search of every row does, edges included', () => {
    for (const count of [1, 16, 17, 300, 5000, IDLE_BUILD_FROM + 7]) {
      const rows = randomRows(count, count);
      const index = new RowBoxIndex(rows.source);
      index.markAll();
      for (let q = 0; q < 60; q++) {
        const table = q % 2;
        let box: [number, number, number, number];
        if (q % 3 === 0) {
          // A box whose edges are on the edges of a row, as a click on a point is
          const [minX, minY, maxX, maxY] = rows.box(Math.floor(rows.random() * count));
          box =
            q % 6 === 0
              ? [maxX, maxY, maxX + 0.01, maxY + 0.01]
              : [minX - 0.01, minY - 0.01, minX, minY];
        } else {
          const x = 139 + rows.random() * 0.5;
          const y = 35 + rows.random() * 0.5;
          const size = rows.random() < 0.5 ? rows.random() * 0.0005 : rows.random() * 0.1;
          box = [x, y, x + size, y + size];
        }
        expect(sorted(index.search(table, ...box))).toEqual(rows.brute(table, ...box));
      }
      expect(index.size).toBe(count);
    }
  });

  it('reads the box of a row again only on the edge of a box searched', () => {
    const count = 20_000;
    const rows = randomRows(count, 7);
    const index = new RowBoxIndex(rows.source);
    index.markAll();
    index.search(0, 0, 0, 0, 0);
    expect(rows.reads.built).toBe(count);
    rows.reads.marked = 0;
    const found = index.search(0, 139.1, 35.1, 139.3, 35.3);
    expect(found.length).toBeGreaterThan(1000);
    expect(rows.reads.marked).toBeLessThan(found.length / 20);
  });

  it('keeps the rows written in their own index, and builds the packed tree again once they are many', () => {
    const count = 20_000;
    const rows = randomRows(count, 11);
    const index = new RowBoxIndex(rows.source);
    index.markAll();
    index.search(0, 0, 0, 0, 0);
    // A few rows moved and one deleted: searched in the rows written
    for (let h = 0; h < 50; h++) rows.place(h);
    rows.remove(60);
    index.mark([...Array.from({ length: 50 }, (_, h) => h), 60]);
    rows.reads.built = 0;
    const box: [number, number, number, number] = [139, 35, 139.5, 35.5];
    for (const table of [0, 1]) {
      expect(sorted(index.search(table, ...box))).toEqual(rows.brute(table, ...box));
    }
    expect(rows.reads.built).toBe(0);
    expect(index.size).toBe(count - 1);
    // Rows written one by one past a quarter of the rows: the packed tree is built again
    for (let h = 0; h < count / 4 + 10; h++) {
      rows.place(h);
      index.markOne(h);
      if (h % 1000 === 0) index.search(0, 0, 0, 0, 0);
    }
    index.search(0, 0, 0, 0, 0);
    index.search(0, 0, 0, 0, 0);
    expect(rows.reads.built).toBeGreaterThan(0);
    for (const table of [0, 1]) {
      expect(sorted(index.search(table, ...box))).toEqual(rows.brute(table, ...box));
    }
    expect(index.size).toBe(count - 1);
  });
});
