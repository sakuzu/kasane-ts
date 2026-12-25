// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The columns the user of the tables declares, as the places a page holds them in
 * (`rowColumnLayoutOf`)
 *
 * A page holds its columns by type, each type in the order the columns of that type are
 * declared: the `shape` columns in `shapes`, the `value` columns in `wholes`, the `struct` columns
 * in `keyed`, and the `flag` columns as bits of one byte per row, after the bit of the deleted
 * mark. The names are read once, when the tables are created; what reads the rows reads them by
 * these places, never by a name.
 *
 * A pure module (no state), so it runs in a Worker as well.
 */

import { KasaneError } from '../kasane-error.js';
import { columnTypeOf, type TableColumns, type ValueDictionary } from '../tables/row-values.js';
import { ROW_FLAG_DELETED } from './row-group-types.js';

/** The number of bits of the byte of the flags of a row */
const FLAG_BITS = 8;

/**
 * The places of the columns declared in a page
 */
export interface RowColumnLayout {
  /** The names of the `shape` columns, in the order of `PageData.shapes` */
  readonly shapes: readonly string[];
  /** The names of the `value` columns, in the order of `PageData.wholes` */
  readonly wholes: readonly string[];
  /** Where the values of each `value` column are kept, in the order of `wholes` */
  readonly dictionaries: readonly ValueDictionary[];
  /** The names of the `struct` columns, in the order of `PageData.keyed` */
  readonly keyed: readonly string[];
  /** The names of the `flag` columns, in the order of their bits */
  readonly flags: readonly string[];
}

/**
 * The places of the columns declared, read once from their declaration
 *
 * @throws `KasaneError` with the code `invalidInput` when more `flag` columns are declared than
 *   the byte of the flags of a row holds besides the deleted mark
 */
export function rowColumnLayoutOf(columns: TableColumns): RowColumnLayout {
  const shapes: string[] = [];
  const wholes: string[] = [];
  const dictionaries: ValueDictionary[] = [];
  const keyed: string[] = [];
  const flags: string[] = [];
  for (const [name, declared] of Object.entries(columns)) {
    switch (columnTypeOf(declared)) {
      case 'shape':
        shapes.push(name);
        break;
      case 'value':
        wholes.push(name);
        dictionaries.push(typeof declared === 'string' ? 'page' : declared.dictionary);
        break;
      case 'struct':
        keyed.push(name);
        break;
      case 'flag':
        flags.push(name);
        break;
    }
  }
  if (flags.length > FLAG_BITS - 1) {
    throw new KasaneError(
      'invalidInput',
      `The rows hold at most ${FLAG_BITS - 1} flag columns, not ${flags.length}`,
    );
  }
  return Object.freeze({
    shapes: Object.freeze(shapes),
    wholes: Object.freeze(wholes),
    dictionaries: Object.freeze(dictionaries),
    keyed: Object.freeze(keyed),
    flags: Object.freeze(flags),
  });
}

/**
 * The place of a `shape` column in `PageData.shapes` (-1 for a name that is not one)
 */
export function shapeColumnOf(layout: RowColumnLayout, name: string): number {
  return layout.shapes.indexOf(name);
}

/**
 * The place of a `value` column in `PageData.wholes` (-1 for a name that is not one)
 */
export function wholeColumnOf(layout: RowColumnLayout, name: string): number {
  return layout.wholes.indexOf(name);
}

/**
 * The bit of a `flag` column in `PageData.flags` (0 for a name that is not one): the bits
 * after the deleted mark, in the order the columns are declared
 */
export function flagBitOf(layout: RowColumnLayout, name: string): number {
  const at = layout.flags.indexOf(name);
  return at < 0 ? 0 : ROW_FLAG_DELETED << (at + 1);
}
