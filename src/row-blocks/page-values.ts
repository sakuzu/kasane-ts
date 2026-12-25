// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The `value` columns whose values each page keeps (declared `'page'`, `PageValues`): how they
 * are built, found and read
 *
 * Such a column is the `whole` column of Tabane: the different values of its rows, each once, as
 * their canonical bytes, and the value of each row as a number: its value counted from 1, or 0 for
 * a row that holds no value. The numbers are as wide as the values are many (`pageIndexesOf`), so
 * a page holds as many different values as it has rows, and a row costs a byte while its page
 * holds 255 values or fewer. Two values are the same when their canonical bytes are.
 *
 * The bytes are made values only where they are read. What is read again and again (the type of
 * a row each frame, the boxes) reads a value made once per value of the page, shared and
 * frozen, the first time it is read (`pageValue`); a read handed out to the user makes its values
 * afresh and keeps none (`FreshPageValues`). What is made of a column is held under symbols, so a
 * page sent to a Worker (`structuredClone`) sends only its arrays.
 *
 * A pure module, so it runs in a Worker as well.
 */

import { type ByteColumn, decodeCanonicalValue, TabaneError } from '@sakuzu/tabane';
import { ByteColumnBuilder, byteColumnLength } from '@sakuzu/tabane/columns';
import { hashByteRun } from '../hashes.js';
import { KasaneError, kasaneErrorOf } from '../kasane-error.js';
import type { ValueDictionary } from '../tables/row-values.js';
import type { PageDictionary, PageIndexes, PageValues } from './row-group-types.js';

/** The most values of a page whose numbers take one byte per row */
const BYTE_VALUES = 0xff;
/** The most values of a page whose numbers take two bytes per row */
const SHORT_VALUES = 0xffff;

/**
 * The numbers of the rows of a column of a number of values: one byte per row up to 255 values,
 * two up to 65,535, four past that (0, no value, is not one of them)
 *
 * @internal
 */
export function pageIndexesOf(values: number, length: number): PageIndexes {
  if (values <= BYTE_VALUES) return new Uint8Array(length);
  if (values <= SHORT_VALUES) return new Uint16Array(length);
  return new Uint32Array(length);
}

/**
 * The numbers of the rows of a column, as wide as its number of values needs: the same array when
 * it needs four bytes per row, a narrower copy otherwise
 *
 * @internal
 */
export function narrowIndexes(indexes: Uint32Array, values: number): PageIndexes {
  if (values > SHORT_VALUES) return indexes;
  const narrow = pageIndexesOf(values, indexes.length);
  narrow.set(indexes);
  return narrow;
}

/**
 * The number of values of a column (its numbers run from 1 to it)
 *
 * @internal
 */
export function pageValueCount(column: PageValues): number {
  return byteColumnLength(column.values);
}

/**
 * The values of a column of pages as it is built: each different run of canonical bytes once,
 * numbered from 1 in the order they are first given
 *
 * @internal
 */
export class PageValuesBuilder {
  private readonly column = new ByteColumnBuilder(8);
  /** The numbers of the values of each hash of their bytes */
  private readonly buckets = new Map<number, number[]>();

  /** The number of values held */
  get count(): number {
    return this.column.length;
  }

  /** The number of the value of the bytes `[start, end)` of an array: a new one for new bytes */
  numberOf(bytes: Uint8Array, start = 0, end = bytes.length): number {
    const hash = hashByteRun(bytes, start, end);
    let bucket = this.buckets.get(hash);
    if (bucket) {
      const added = this.column.bytesAdded;
      for (const number of bucket) {
        const from = this.column.entryStart(number - 1);
        if (sameRun(added, from, this.column.entryEnd(number - 1), bytes, start, end)) {
          return number;
        }
      }
    } else {
      bucket = [];
      this.buckets.set(hash, bucket);
    }
    this.column.addBytes(bytes, start, end);
    const number = this.column.length;
    bucket.push(number);
    return number;
  }

  /**
   * The column of the rows: their numbers given (0 for no value), and the values (null when no
   * row holds a value: a column no row holds a value of has no arrays). The builder is not used
   * afterwards
   */
  finish(numbers: Uint32Array): PageValues | null {
    const count = this.column.length;
    if (count === 0) return null;
    return { indexes: narrowIndexes(numbers, count), values: this.column.finish() };
  }
}

/** Whether `a[aStart, aEnd)` and `b[bStart, bEnd)` hold the same bytes */
function sameRun(
  a: Uint8Array,
  aStart: number,
  aEnd: number,
  b: Uint8Array,
  bStart: number,
  bEnd: number,
): boolean {
  if (aEnd - aStart !== bEnd - bStart) return false;
  for (let k = 0; k < aEnd - aStart; k++) if (a[aStart + k] !== b[bStart + k]) return false;
  return true;
}

// === What is made of a column, held under symbols ===

/**
 * The values made of a column so far, by number: those not made hold undefined, which no value is
 * (`undefined` has no canonical bytes). Made only by `pageValue`; until then {@link NONE_MADE}
 */
const VALUES = Symbol('values');
/** The rest of what is made of a column */
const MADE_OF = Symbol('made of');

/**
 * The values made of a column no value of which was read by `pageValue`: one shared array, so a
 * column whose numbers were looked up (`pageNumberOf`) allocates no entries for its values. Being
 * frozen and empty, its elements are of another kind than the arrays `pageValue` makes: the read of
 * `pageValue` then sees two shapes of array, which is accepted (it reads it once per column before
 * the first value is made)
 */
const NONE_MADE: readonly unknown[] = Object.freeze([]);

/** What is made of a column besides its values, each part the first time it is needed */
class MadeOfColumn {
  /** The numbers of the values by the hash of their bytes */
  numbers: Map<number, number[]> | null = null;
  /**
   * The numbers found of the bytes looked up, by the array (a write makes the bytes of a value
   * once, and looks them up for each row it writes; the values of a page never change)
   */
  readonly found = new WeakMap<Uint8Array, number>();
  /** What others work out of the values of the column, by what they key it with */
  readonly derived = new Map<object, unknown>();
}

/** A column with what is made of it (both symbols set together, so made columns share one shape) */
interface MadeColumn extends PageValues {
  [VALUES]?: readonly unknown[];
  [MADE_OF]?: MadeOfColumn;
}

/** What is made of a column (made empty the first time) */
function madeOf(column: PageValues): MadeOfColumn {
  const own = column as MadeColumn;
  let made = own[MADE_OF];
  if (made === undefined) {
    made = new MadeOfColumn();
    own[VALUES] = NONE_MADE;
    own[MADE_OF] = made;
  }
  return made;
}

/**
 * The value of a row of a `value` column each page keeps: shared and frozen (a value is made once
 * per value of the page, the first time it is read), undefined for a row that holds no value. For
 * what reads values again and again without keeping them (the drawing reads the type of a row each
 * frame); a read handed out reads `TableView.readValues`, whose values are its own
 *
 * @throws `KasaneError` when the bytes of the value are not the canonical bytes of one
 */
export function pageValue(column: PageValues, row: number): unknown {
  // A row with no value, or a value made, is one or two reads of arrays; the rest is kept out, so
  // that this is inlined
  const number = column.indexes[row];
  if (number === 0) return undefined;
  const value = (column as MadeColumn)[VALUES]?.[number];
  return value !== undefined ? value : unmadeValue(column, number);
}

/** The value of a number of a column not made yet: made, kept frozen, and given */
function unmadeValue(column: PageValues, number: number): unknown {
  madeOf(column);
  const own = column as MadeColumn;
  let values = own[VALUES] as unknown[];
  if (values === NONE_MADE) {
    values = new Array(pageValueCount(column) + 1).fill(undefined);
    own[VALUES] = values;
  }
  const value = Object.freeze(valueOfNumber(column, number));
  values[number] = value;
  return value;
}

/**
 * What is worked out of the values of a column once, kept with the column under a key: made by
 * `make` the first time (the bits of the state each value gives a row, kept per tables). `make`
 * gives a value other than undefined (undefined is what was not made, so it would run each time)
 *
 * @internal
 */
export function derivedOfColumn<T>(column: PageValues, key: object, make: () => T): T {
  const { derived } = madeOf(column);
  const kept = derived.get(key);
  if (kept !== undefined) return kept as T;
  const value = make();
  derived.set(key, value);
  return value;
}

/**
 * The value of a number of a column, made of its bytes (undefined for 0, no value)
 *
 * @throws `KasaneError` when the bytes are not the canonical bytes of one value
 * @internal
 */
export function valueOfNumber(column: PageValues, number: number): unknown {
  if (number === 0) return undefined;
  const { bytes, offsets } = column.values;
  try {
    return decodeCanonicalValue(bytes, offsets[number - 1], offsets[number]);
  } catch (error) {
    throw kasaneErrorOf(error);
  }
}

/**
 * The number of the value of some canonical bytes in a column: 0 when the column holds no such
 * value. The numbers of the values by their bytes are made the first time they are looked up
 *
 * @internal
 */
export function pageNumberOf(column: PageValues, bytes: Uint8Array): number {
  const made = madeOf(column);
  const known = made.found.get(bytes);
  if (known !== undefined) return known;
  const numbers = made.numbers ?? startNumbers(column, made);
  const found = numberIn(numbers, column.values, bytes, 0, bytes.length);
  made.found.set(bytes, found);
  return found;
}

/** The numbers of the values of a column by the hash of their bytes */
function startNumbers(column: PageValues, made: MadeOfColumn): Map<number, number[]> {
  const numbers = new Map<number, number[]>();
  const { bytes, offsets } = column.values;
  const count = offsets.length - 1;
  for (let number = 1; number <= count; number++) {
    const hash = hashByteRun(bytes, offsets[number - 1], offsets[number]);
    const bucket = numbers.get(hash);
    if (bucket) bucket.push(number);
    else numbers.set(hash, [number]);
  }
  made.numbers = numbers;
  return numbers;
}

/** The number of the value of the bytes `[start, end)` among values by hash (0 for none) */
function numberIn(
  numbers: ReadonlyMap<number, readonly number[]>,
  values: ByteColumn,
  bytes: Uint8Array,
  start: number,
  end: number,
): number {
  const { bytes: held, offsets } = values;
  for (const number of numbers.get(hashByteRun(bytes, start, end)) ?? []) {
    if (sameRun(held, offsets[number - 1], offsets[number], bytes, start, end)) return number;
  }
  return 0;
}

/**
 * The values of `value` columns each page keeps, for one read handed out or one batch of rows
 * built again: made afresh of their bytes, and kept by nobody once the read ends (nothing is put on
 * the columns). A value that is not an object (a string, a number, a boolean, null) is made once
 * per value of each column read. An object is made for each row when the read is handed out, so no
 * two rows of a read share one (`'own'`), unless the reader asks for one frozen object the rows
 * share (`'shared'`); rows built again share it, as the builder only reads them
 *
 * @internal
 */
export class FreshPageValues {
  /** The values made of each column read (entries not made hold undefined) */
  private readonly made = new Map<PageValues, unknown[]>();
  /** The column read last, and its values made (most rows follow a row of the same page) */
  private column: PageValues | null = null;
  private madeOfColumn: unknown[] = [];

  /** @param objects - Whether each row has an object of its own, or the rows share a frozen one */
  constructor(private readonly objects: 'own' | 'shared') {}

  /**
   * The value of a row of a column (undefined for a row that holds no value)
   *
   * @throws `KasaneError` when the bytes of the value are not the canonical bytes of one
   */
  valueOf(column: PageValues, row: number): unknown {
    const number = column.indexes[row];
    if (number === 0) return undefined;
    if (column !== this.column) {
      let made = this.made.get(column);
      if (!made) {
        made = [];
        this.made.set(column, made);
      }
      this.column = column;
      this.madeOfColumn = made;
    }
    // No value is undefined: an entry undefined is one not made
    const kept = this.madeOfColumn[number];
    if (kept !== undefined) return kept;
    const value = valueOfNumber(column, number);
    if (this.objects === 'own' && value !== null && typeof value === 'object') return value;
    this.madeOfColumn[number] = frozenWhole(value);
    return value;
  }
}

/** A value just made, frozen with everything in it: the rows share it */
function frozenWhole(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  for (const item of Object.values(value)) frozenWhole(item);
  return Object.freeze(value);
}

/**
 * The values of `value` columns each page keeps for rows built again together (a write, a move to
 * the delta, a version): objects shared among the rows, nothing kept on the pages
 *
 * @internal
 */
export function rebuildReads(): FreshPageValues {
  return new FreshPageValues('shared');
}

// === The checks of a column given ===

/**
 * Checks the form of a `value` column of a page, as its declaration says it holds its values: a
 * number per row of the page, of a kind the column takes, and its values (those of a column each
 * page keeps, or the dictionary of a page from a Worker) a column of bytes (`checkByteColumn`).
 * A column of `'page'` no row of the page holds a value of is null; a column of `'tables'` is in
 * every page (its numbers all 0 when no row holds a value)
 *
 * @param rows - The number of rows of the page
 * @param where - What the column is, for the message of the error
 * @throws `KasaneError` with the code `invalidInput` when it is not of the form
 * @internal
 */
export function checkWholeForm(
  whole: unknown,
  dictionary: ValueDictionary,
  rows: number,
  where: string,
): void {
  if (whole === null && dictionary === 'page') return;
  const column = whole as Partial<PageValues & PageDictionary> | null | undefined;
  const indexes = column?.indexes;
  const kinds =
    dictionary === 'page'
      ? indexes instanceof Uint8Array ||
        indexes instanceof Uint16Array ||
        indexes instanceof Uint32Array
      : indexes instanceof Uint32Array;
  if (typeof column !== 'object' || column === null || !kinds) {
    throw new KasaneError('invalidInput', `${where} has no numbers of its rows`);
  }
  if ((indexes as ArrayLike<number>).length !== rows) {
    throw new KasaneError(
      'invalidInput',
      `${where} has ${(indexes as ArrayLike<number>).length} numbers for ${rows} rows`,
    );
  }
  if (dictionary === 'page') checkByteColumn(column.values, `the values of ${where}`);
  else if (column.dictionary) checkByteColumn(column.dictionary, `the dictionary of ${where}`);
}

/**
 * Checks that a column of bytes is one: offsets an `Int32Array` from 0 that never go down, the
 * last no further than the bytes, which are a `Uint8Array`
 *
 * @param where - What the column is, for the message of the error
 * @throws `KasaneError` with the code `invalidInput` when it is not
 * @internal
 */
export function checkByteColumn(column: unknown, where: string): void {
  const given = column as Partial<ByteColumn> | null | undefined;
  const offsets = given?.offsets;
  const bytes = given?.bytes;
  if (!(offsets instanceof Int32Array) || !(bytes instanceof Uint8Array)) {
    throw new KasaneError('invalidInput', `${where} are not a column of bytes`);
  }
  let ok = offsets.length > 0 && offsets[0] === 0;
  for (let k = 1; ok && k < offsets.length; k++) ok = offsets[k] >= offsets[k - 1];
  if (!ok || offsets[offsets.length - 1] > bytes.length) {
    throw new KasaneError('invalidInput', `${where} have offsets that do not run through bytes`);
  }
}

/**
 * Checks the values of a column of bytes of the form checked (`checkByteColumn`): each the
 * canonical bytes of a value, and no two the same (Tabane holds each different value once), so
 * that no read throws later
 *
 * @param where - What the column is, for the message of the error
 * @throws `KasaneError` with the code `invalidInput` for bytes that are not
 * @internal
 */
export function checkByteValues(values: ByteColumn, where: string): void {
  const { bytes, offsets } = values;
  // The numbers of the values by the hash of their bytes: one number, or those of a hash shared
  const numbers = new Map<number, number | number[]>();
  for (let number = 1; number < offsets.length; number++) {
    const start = offsets[number - 1];
    const end = offsets[number];
    try {
      decodeCanonicalValue(bytes, start, end);
    } catch (error) {
      if (!(error instanceof TabaneError)) throw error;
      throw new KasaneError('invalidInput', `${where} hold what is not a value: ${error.message}`, {
        cause: error,
      });
    }
    const hash = hashByteRun(bytes, start, end);
    const held = numbers.get(hash);
    if (held === undefined) {
      numbers.set(hash, number);
      continue;
    }
    const same = typeof held === 'number' ? [held] : held;
    for (const other of same) {
      if (sameRun(bytes, offsets[other - 1], offsets[other], bytes, start, end)) {
        throw new KasaneError('invalidInput', `${where} hold the value ${number} twice`);
      }
    }
    if (typeof held === 'number') numbers.set(hash, [held, number]);
    else held.push(number);
  }
}
