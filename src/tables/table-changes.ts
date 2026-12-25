// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** What a write tells it wrote to the rows of each table, as it is gathered and returned */

import type { RowField } from './row-values.js';
import type { RowsChange, TableRowsChange } from './tables-writer.js';

/** The rows of a write that writes none */
export const NO_ROWS: RowsChange = { tables: new Map() };

/** What a change wrote to the rows of one table, as it is gathered */
export interface TableChangeDraft {
  readonly created: number[];
  readonly updated: number[];
  readonly deleted: number[];
  readonly fields: Set<RowField>;
  readonly changedKeys: Set<string>;
}

/** The draft of the change of a table */
export function draftOf(changes: Map<string, TableChangeDraft>, tableId: string): TableChangeDraft {
  let draft = changes.get(tableId);
  if (!draft) {
    draft = {
      created: [],
      updated: [],
      deleted: [],
      fields: new Set(),
      changedKeys: new Set(),
    };
    changes.set(tableId, draft);
  }
  return draft;
}

/** The changes of the tables, as the writer returns them */
export function finishChanges(
  changes: Map<string, TableChangeDraft>,
): Map<string, TableRowsChange> {
  const out = new Map<string, TableRowsChange>();
  for (const [tableId, draft] of changes) {
    out.set(tableId, {
      created: Int32Array.from(draft.created),
      updated: Int32Array.from(draft.updated),
      deleted: Int32Array.from(draft.deleted),
      fields: draft.fields,
      changedKeys: draft.changedKeys,
    });
  }
  return out;
}
