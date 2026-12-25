// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The checks of the values a write takes, made before anything is written
 *
 * A write that throws changes nothing, and a write that does not throw leaves nothing a read
 * throws on later. So every value a write would hold is checked before the write changes
 * anything: a string is well-formed Unicode (a lone surrogate has no UTF-8, and putting U+FFFD in
 * its place would change the string unseen), and a value of a column is one the canonical form
 * holds (`encodeCanonicalValue` of Tabane: what it refuses is refused here, first). A value is
 * checked as it is: nothing is made of a row to check it, and an object given to many rows of one
 * write is checked once.
 */

import { type ByteColumn, encodeCanonicalValue } from '@sakuzu/tabane';
import { KasaneError } from '../kasane-error.js';

/** `String.prototype.isWellFormed` of the platform (undefined where it has none) */
const nativeWellFormed = (String.prototype as { isWellFormed?: (this: string) => boolean })
  .isWellFormed;

/**
 * Whether a string is well-formed Unicode: it holds no lone surrogate
 *
 * @internal
 */
export function isWellFormedString(value: string): boolean {
  return nativeWellFormed ? nativeWellFormed.call(value) : !holdsLoneSurrogate(value);
}

function holdsLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    const next = value.charCodeAt(i + 1);
    if (unit > 0xdbff || !(next >= 0xdc00 && next <= 0xdfff)) return true;
    i++;
  }
  return false;
}

/**
 * Whether an object has a property of its own (`Object.hasOwn`, which the platforms Kasane runs
 * on have)
 *
 * @internal
 */
export const hasOwnKey = (Object as unknown as { hasOwn(object: object, key: string): boolean })
  .hasOwn;

/**
 * What a value checked is, for the message of an error: a field of a row (the row by its
 * reference, or -1 for a row added to a builder)
 */
function where(field: string, row: number): string {
  return row < 0 ? `the ${field} of a row added` : `the ${field} of the row ${row}`;
}

/**
 * Checks that a string holds no lone surrogate
 *
 * @param field - The field the string is of (for the message of the error)
 * @param row - The row it is of (-1 for a row added to a builder)
 * @throws `KasaneError` with the code `invalidInput` when it holds one
 * @internal
 */
export function checkWellFormed(value: string, field: string, row: number): void {
  if (!isWellFormedString(value)) {
    throw new KasaneError(
      'invalidInput',
      `Kasane: ${where(field, row)} is a string with a lone surrogate`,
    );
  }
}

/**
 * Whether the bytes `[start, end)` are well-formed UTF-8: the bytes of a string that holds no lone
 * surrogate (no surrogate written as UTF-8, no form longer than needed, no code point above
 * U+10FFFF)
 *
 * @internal
 */
export function isWellFormedUtf8(bytes: Uint8Array, start: number, end: number): boolean {
  let k = start;
  while (k < end) {
    const b = bytes[k];
    if (b < 0x80) {
      k++;
      continue;
    }
    let count: number;
    let low = 0x80;
    let high = 0xbf;
    if (b >= 0xc2 && b <= 0xdf) count = 1;
    else if (b >= 0xe0 && b <= 0xef) {
      count = 2;
      if (b === 0xe0) low = 0xa0;
      // The surrogates, U+D800 to U+DFFF
      else if (b === 0xed) high = 0x9f;
    } else if (b >= 0xf0 && b <= 0xf4) {
      count = 3;
      if (b === 0xf0) low = 0x90;
      else if (b === 0xf4) high = 0x8f;
    } else return false;
    if (k + count >= end) return false;
    const second = bytes[k + 1];
    if (second < low || second > high) return false;
    for (let c = 2; c <= count; c++) {
      const next = bytes[k + c];
      if (next < 0x80 || next > 0xbf) return false;
    }
    k += count + 1;
  }
  return true;
}

/**
 * Checks that every entry of a column of ids is well-formed UTF-8 (the bytes of a string without
 * a lone surrogate)
 *
 * @throws `KasaneError` with the code `invalidInput` for an entry that is not
 * @internal
 */
export function checkIdBytes(ids: ByteColumn): void {
  const { bytes, offsets } = ids;
  for (let i = 0; i + 1 < offsets.length; i++) {
    if (!isWellFormedUtf8(bytes, offsets[i], offsets[i + 1])) {
      throw new KasaneError(
        'invalidInput',
        `Kasane: the id ${i} is not well-formed UTF-8 (the bytes of a string with a lone surrogate)`,
      );
    }
  }
}

/**
 * The checks of the values of columns of one write: each value is checked as the canonical form
 * holds it, and an object given to many rows is checked once (its canonical bytes kept for the
 * write, so an object the tables keep in their dictionary is encoded once too)
 *
 * @internal
 */
export class ValueChecks {
  /** The canonical bytes of the objects checked (none kept when the checks keep none) */
  private readonly checked = new Map<object, Uint8Array>();
  /** The canonical bytes of the values that are not objects asked for (`bytesOf`) */
  private readonly primitives = new Map<unknown, Uint8Array>();

  /**
   * @param keep - Whether an object checked is kept with its bytes, and not checked again (one
   *   write); false checks an object each time it is given (a builder, whose rows come one at a
   *   time, and whose objects may change between them)
   */
  constructor(private readonly keep = true) {}

  /**
   * Checks a value of a column (`undefined` is no value, and passes): a string holds no lone
   * surrogate, and any other value is one the canonical form holds
   *
   * @param field - The field the value is of (for the message of the error)
   * @param row - The row it is of (-1 for a row added to a builder)
   * @throws `KasaneError` with the code `invalidInput` when it is not
   */
  check(value: unknown, field: string, row: number): void {
    switch (typeof value) {
      case 'undefined':
      case 'boolean':
      case 'number':
        return;
      case 'string':
        checkWellFormed(value, field, row);
        return;
      case 'object': {
        if (value === null || this.checked.has(value)) return;
        const bytes = encodeChecked(value, field, row);
        if (this.keep) this.checked.set(value, bytes);
        return;
      }
      default:
        encodeChecked(value, field, row);
    }
  }

  /**
   * The canonical bytes of a value, each value encoded once for the checks: the same array for the
   * same object, and for the same value that is not an object (-0, whose bytes are not those of 0
   * though a map takes it as 0, is encoded each time)
   *
   * @throws `KasaneError` with the code `invalidInput` for a value that cannot be held
   */
  bytesOf(value: unknown): Uint8Array {
    if (typeof value !== 'object' || value === null) {
      if (Object.is(value, -0)) return encodeChecked(value, 'value', -1);
      let bytes = this.primitives.get(value);
      if (!bytes) {
        bytes = encodeChecked(value, 'value', -1);
        this.primitives.set(value, bytes);
      }
      return bytes;
    }
    let bytes = this.checked.get(value);
    if (!bytes) {
      bytes = encodeChecked(value, 'value', -1);
      this.checked.set(value, bytes);
    }
    return bytes;
  }
}

/** The canonical bytes of a value, refused as `invalidInput` when the form does not hold it */
function encodeChecked(value: unknown, field: string, row: number): Uint8Array {
  try {
    return encodeCanonicalValue(value);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new KasaneError(
      'invalidInput',
      `Kasane: ${where(field, row)} cannot be held: ${reason}`,
      {
        cause: error,
      },
    );
  }
}

/**
 * Checks a shape value as a row of a number of values per point takes it, without making the
 * shape of the row: its depth is one of a shape (0 to 3), its lists are lists, and every point
 * has as many values as a point of the row
 *
 * @param stride - The number of values of a point of the row (that of its dimensions)
 * @param field - The field the shape is of (for the message of the error)
 * @param row - The row it is of (-1 for a row added to a builder)
 * @throws `KasaneError` with the code `invalidInput` when it is not so
 * @internal
 */
export function checkShapeOf(
  shape: { readonly depth: unknown; readonly points: unknown },
  stride: number,
  field: string,
  row: number,
): void {
  const depth = shape.depth;
  if (depth !== 0 && depth !== 1 && depth !== 2 && depth !== 3) {
    throw new KasaneError('invalidInput', `Kasane: ${where(field, row)} has no depth of a shape`);
  }
  if (!pointsFit(shape.points, depth, stride)) {
    throw new KasaneError(
      'invalidInput',
      `Kasane: ${where(field, row)} has a list that is not one, or a point of another number of values than its dimensions (${stride})`,
    );
  }
}

/** Whether the points of a shape of a depth are lists of points of `stride` values */
function pointsFit(points: unknown, depth: number, stride: number): boolean {
  if (points === null || points === undefined) return false;
  if (depth === 0) {
    return (points as { length?: unknown }).length === stride;
  }
  // An array is read by its places (no iterator is made per list)
  if (Array.isArray(points)) {
    for (let i = 0; i < points.length; i++) {
      if (!pointsFit(points[i], depth - 1, stride)) return false;
    }
    return true;
  }
  if (typeof (points as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function') {
    return false;
  }
  for (const item of points as Iterable<unknown>) {
    if (!pointsFit(item, depth - 1, stride)) return false;
  }
  return true;
}
