// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Sequences of writes made from seeds while next versions wait (see the harness): the write mark
 * moved on, references given again, and the even seeds held
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FULL_SWEEP, KINDS, sweep } from '../test-support/pending-versions/harness.js';
import { pageWork } from './page-fills.js';
import { swapWork } from './work-counts.js';

// Every count of the rows around the pages changed is checked against a count of every row
const checkNarrowed = pageWork.checkNarrowed;
beforeAll(() => {
  pageWork.checkNarrowed = true;
});
afterAll(() => {
  pageWork.checkNarrowed = checkNarrowed;
});

const LONG = 3_600_000;

const before = { ...swapWork };

describe.each([KINDS[5], KINDS[6], KINDS[1]])('$name', (kind) => {
  it(
    'read the rows written, in their order, and leave nothing waiting',
    async () => {
      const { count, failed } = await sweep(kind);
      expect(count).toBe(FULL_SWEEP ? kind.full : kind.count);
      expect(failed.map(({ seed, at, fail }) => `seed ${seed} at ${at}: ${fail}`)).toEqual([]);
    },
    LONG,
  );
});

it('take every way a row is decided again as its version goes in', () => {
  const taken = Object.fromEntries(
    Object.entries(swapWork).map(([name, count]) => [
      name,
      count - before[name as keyof typeof swapWork] > 0,
    ]),
  );
  expect(taken).toEqual(Object.fromEntries(Object.keys(swapWork).map((name) => [name, true])));
});
