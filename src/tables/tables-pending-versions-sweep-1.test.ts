// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Sequences of writes made from seeds while next versions wait (see the harness): all held
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  arrivalScenes,
  FULL_SWEEP,
  KINDS,
  sweep,
} from '../test-support/pending-versions/harness.js';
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

describe.each([KINDS[2]])('$name', (kind) => {
  it(
    'read the rows written, in their order, and leave nothing waiting',
    async () => {
      arrivalScenes.editsAfterVersion = 0;
      const { count, failed } = await sweep(kind);
      expect(count).toBe(FULL_SWEEP ? kind.full : kind.count);
      expect(failed.map(({ seed, at, fail }) => `seed ${seed} at ${at}: ${fail}`)).toEqual([]);
      // A row of the group after the groups a next version swapped in is edited (`pastVersion`)
      expect(arrivalScenes.editsAfterVersion).toBeGreaterThan(0);
    },
    LONG,
  );
});
