// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The values the modules of the tables share: each is made once and never changed */

import type { RowRef, TableWorkBudget } from './types.js';

/** No rows (shared) */
export const NO_HANDLES: ReadonlySet<RowRef> = new Set();

/** The numbers of the values of rows when the tables keep none (shared) */
export const NO_NUMBERS = new Uint32Array(0);

/** The keys of a write in place that writes no attribute (shared) */
export const NO_KEYS: readonly string[] = Object.freeze([]);

/** A budget without limit */
export const UNBOUNDED_BUDGET: TableWorkBudget = {
  canStep: () => true,
  step: (work) => work(Number.POSITIVE_INFINITY),
};
