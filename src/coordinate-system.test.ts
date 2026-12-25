// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The system of coordinates of the plane
 */

import { describe, expect, it } from 'vitest';
import { planarRowBox } from './coordinate-system.js';

describe('the plane', () => {
  it('makes the bbox of x and y, NaN for none or a NaN x or y, whatever the other values', () => {
    const out = new Float64Array(8);
    planarRowBox(Float64Array.of(1, 5, 99, 3, 2, -99), 3, 0, 2, out, 4);
    expect(Array.from(out.subarray(4))).toEqual([1, 2, 3, 5]);
    planarRowBox(Float64Array.of(1, 5, Number.NaN, 3, 2, Number.NaN), 3, 0, 2, out, 0);
    expect(Array.from(out.subarray(0, 4))).toEqual([1, 2, 3, 5]);
    planarRowBox(Float64Array.of(1, Number.NaN), 2, 0, 1, out, 0);
    expect(out.subarray(0, 4).every(Number.isNaN)).toBe(true);
    planarRowBox(Float64Array.of(), 2, 0, 0, out, 4);
    expect(out.subarray(4).every(Number.isNaN)).toBe(true);
  });
});
