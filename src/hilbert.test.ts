// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The Hilbert curve: it goes through each cell once, a cell next to the one before */

import { describe, expect, it } from 'vitest';
import { hilbertIndex } from './hilbert.js';

describe('hilbertIndex', () => {
  it('goes through the cells of a corner one after another, each next to the one before', () => {
    const cells = Array.from({ length: 256 }, (_, i) => [i % 16, i >> 4]);
    cells.sort((a, b) => hilbertIndex(a[0], a[1]) - hilbertIndex(b[0], b[1]));
    expect(cells.map(([x, y]) => hilbertIndex(x, y))).toEqual(cells.map((_, i) => i));
    for (let i = 1; i < cells.length; i++) {
      const [[ax, ay], [bx, by]] = [cells[i - 1], cells[i]];
      expect(Math.abs(ax - bx) + Math.abs(ay - by)).toBe(1);
    }
  });
});
