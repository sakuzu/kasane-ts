// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * What the Worker of the user of the tables answers (`pagesAnswered`), every way it can fail told
 * as one: a refusal
 */

import { KasaneError } from '../kasane-error.js';
import type { Page, PageData } from '../row-blocks/row-group-types.js';

/**
 * Asks the Worker for pages of rows. The promise is rejected when the Worker refuses, when asking
 * it throws, and when what it answers is not pages of as many rows as it was given
 *
 * @param rows The number of rows it is given
 * @param ask Hands the rows to the Worker (`TablesWorker.merge` or `TablesWorker.build`)
 */
export function pagesAnswered(rows: number, ask: () => Promise<Page[]>): Promise<PageData[]> {
  let answer: Promise<Page[]>;
  try {
    answer = Promise.resolve(ask());
  } catch (error) {
    return Promise.reject(error);
  }
  return answer.then((pages) => {
    let answered = 0;
    if (Array.isArray(pages)) for (const page of pages) answered += page.length;
    if (answered !== rows) {
      throw new KasaneError(
        'invalidInput',
        `Tables: the Worker was given ${rows} rows and answered no pages of as many rows`,
      );
    }
    // The Worker builds and merges with the builder and the merge of the tables
    return pages as PageData[];
  });
}
