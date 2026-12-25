// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Sequences of writes made from seeds while next versions wait (see the harness): each held by its
 * version, and a Worker
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FULL_KINDS, FULL_SWEEP, KINDS, sweep } from '../test-support/pending-versions/harness.js';
import { pageWork } from './page-fills.js';

// Every count of the rows around the pages changed is checked against a count of every row
const checkNarrowed = pageWork.checkNarrowed;
beforeAll(() => {
  pageWork.checkNarrowed = true;
});
afterAll(() => {
  pageWork.checkNarrowed = checkNarrowed;
});

const LONG = 3_600_000;

describe.each([KINDS[4], KINDS[7], KINDS[8], ...(FULL_SWEEP ? [FULL_KINDS[1]] : [])])(
  '$name',
  (kind) => {
    it(
      'read the rows written, in their order, and leave nothing waiting',
      async () => {
        const { count, failed } = await sweep(kind);
        expect(count).toBe(FULL_SWEEP ? kind.full : kind.count);
        expect(failed.map(({ seed, at, fail }) => `seed ${seed} at ${at}: ${fail}`)).toEqual([]);
      },
      LONG,
    );
  },
);
