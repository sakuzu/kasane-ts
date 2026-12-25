// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The dimensions of the rows (`RowDimensions`): those of the points of a row, which the user
 * declares to be read from the value the row holds of one `value` column
 *
 * The dimensions are never taken from the points. The function of the user is asked once per
 * value, by its canonical bytes, and not per row (`RowDimensionReads`); a row without a value has
 * the dimensions it gives for `undefined`. Without a declaration every row is `xy`.
 *
 * Inside, the dimensions of a row are a number, 1 for a z and 2 for an m added: the dimensions of
 * rows together are the numbers together (`|`), and a merge sent to a Worker takes a byte per row.
 *
 * A pure module, so it runs in a Worker as well.
 */

import { type ByteColumn, decodeCanonicalValue, encodeCanonicalValue } from '@sakuzu/tabane';
import { type CoordinateDimensions, isCoordinateDimensions } from '@sakuzu/tabane/columns';
import { hashByteRun } from '../hashes.js';
import { KasaneError, kasaneErrorOf } from '../kasane-error.js';
import type { RowColumnLayout } from './row-columns.js';
import type { PageData, PageDictionary, PageValues } from './row-group-types.js';

/**
 * Where the dimensions of the rows come from: a `value` column, and the dimensions of a row by
 * the value it holds there
 */
export interface RowDimensions {
  /** The name of the `value` column */
  readonly column: string;
  /**
   * The dimensions of the rows that hold a value (`undefined`: of the rows that hold none). It
   * gives the same dimensions for the same value each time: it is asked once per value, not per
   * row
   */
  readonly getDimensions: (value: unknown) => CoordinateDimensions;
}

/** The dimensions of each number: 1 for a z, 2 for an m, added */
const DIMENSIONS: readonly CoordinateDimensions[] = Object.freeze(['xy', 'xyz', 'xym', 'xyzm']);

/** The most a number of dimensions is: a z and an m */
export const MOST_DIMENSION_BITS = 3;

/**
 * The dimensions of a number of dimensions
 *
 * @internal
 */
export function dimensionsOfBits(bits: number): CoordinateDimensions {
  return DIMENSIONS[bits];
}

/**
 * The number of dimensions: 1 for a z, 2 for an m, added (0 for `xy`)
 *
 * @internal
 */
export function bitsOfDimensions(dimensions: CoordinateDimensions | undefined): number {
  return dimensions === undefined ? 0 : DIMENSIONS.indexOf(dimensions);
}

/**
 * The number of the dimensions of the points of a page: those of every form of its shapes (0 for
 * a page of no shape)
 *
 * @internal
 */
export function pageDimensionBits(data: PageData): number {
  let bits = 0;
  for (const shape of data.shapes) {
    for (const form of shape?.children ?? []) bits |= bitsOfDimensions(form.dimensions);
  }
  return bits;
}

/**
 * Whether a row of a page has a shape in its columns
 *
 * @internal
 */
export function hasShapeInPage(data: PageData, row: number): boolean {
  for (const shape of data.shapes) if (shape && shape.types[row] >= 0) return true;
  return false;
}

/** The values the tables keep of a column (`'tables'`), by number: what the dimensions read */
export interface KeptValueBytes {
  /** The canonical bytes of the value of a number */
  bytesOf(number: number): Uint8Array;
  /** The times a number was given again */
  epochOf(number: number): number;
}

/**
 * The most values the dimensions are kept of by their bytes: past it they are let go of, and a
 * value met again is asked about again (values that come and go do not add up)
 */
const MOST_VALUES = 4096;

/** No number kept yet: a builder of a row or two reads no value by its number */
const NO_BITS = new Uint8Array(0);
const NO_EPOCHS = new Uint32Array(0);

/** The dimensions not read yet, among the numbers kept by the number of a value */
const NOT_READ = 0xff;

/** What the dimensions of a value are asked of */
interface DimensionsOfValues {
  /** The dimensions of a row without a value */
  ofNone(): number;
  /** The dimensions of the value of some canonical bytes */
  ofBytes(bytes: Uint8Array): number;
}

/**
 * The dimensions a function of the user gives, each value asked about once: kept by the function,
 * so that the tables and every builder given it share them
 */
class ValueDimensions {
  /** The dimensions of a row without a value (-1: not asked yet) */
  private none = -1;
  /** The dimensions of the values met, by the hash of their canonical bytes */
  private readonly byHash = new Map<number, Array<{ bytes: Uint8Array; bits: number }>>();
  private valuesHeld = 0;

  constructor(private readonly read: RowDimensions['getDimensions']) {}

  /** The dimensions of a row without a value */
  ofNone(): number {
    if (this.none < 0) this.none = this.ask(undefined);
    return this.none;
  }

  /**
   * The dimensions of the value of the canonical bytes `[start, end)` of an array
   *
   * @throws `KasaneError` with the code `invalidInput` when `getDimensions` gives no dimensions,
   *   and what `getDimensions` throws
   */
  ofBytes(bytes: Uint8Array, start = 0, end = bytes.length): number {
    const hash = hashByteRun(bytes, start, end);
    for (const held of this.byHash.get(hash) ?? []) {
      if (sameRun(held.bytes, bytes, start, end)) return held.bits;
    }
    let value: unknown;
    try {
      value = decodeCanonicalValue(bytes, start, end);
    } catch (error) {
      throw kasaneErrorOf(error);
    }
    const bits = this.ask(value);
    if (this.valuesHeld >= MOST_VALUES) {
      this.byHash.clear();
      this.valuesHeld = 0;
    }
    const entry = { bytes: bytes.slice(start, end), bits };
    const bucket = this.byHash.get(hash);
    if (bucket) bucket.push(entry);
    else this.byHash.set(hash, [entry]);
    this.valuesHeld++;
    return bits;
  }

  /** Asks the user for the dimensions of a value */
  private ask(value: unknown): number {
    const dimensions: unknown = this.read(value);
    if (!isCoordinateDimensions(dimensions)) {
      throw new KasaneError(
        'invalidInput',
        `Kasane: rowDimensions.getDimensions gives ${String(dimensions)}, which are not dimensions`,
      );
    }
    return bitsOfDimensions(dimensions);
  }
}

/** The dimensions given, by the function that gives them */
const GIVEN = new WeakMap<RowDimensions['getDimensions'], ValueDimensions>();

/**
 * The place in `PageData.wholes` of the column the dimensions are read from
 *
 * @throws `KasaneError` with the code `invalidInput` when the column is not a `value` column, or
 *   `getDimensions` is not a function
 */
function dimensionsPlaceOf(declared: RowDimensions, layout: RowColumnLayout): number {
  const at = layout.wholes.indexOf(declared.column);
  if (at < 0) {
    throw new KasaneError(
      'invalidInput',
      `Kasane: the dimensions of the rows are read from ${JSON.stringify(declared.column)}, which is not a value column`,
    );
  }
  if (typeof declared.getDimensions !== 'function') {
    throw new KasaneError('invalidInput', 'Kasane: rowDimensions.getDimensions is not a function');
  }
  return at;
}

function valueDimensionsOf(read: RowDimensions['getDimensions']): ValueDimensions {
  let values = GIVEN.get(read);
  if (!values) {
    values = new ValueDimensions(read);
    GIVEN.set(read, values);
  }
  return values;
}

/**
 * The dimensions of rows by their values of the column declared, each value asked about once
 *
 * @internal
 */
export class RowDimensionReads {
  /** The name of the column */
  readonly column: string;
  /** The place of the column in `PageData.wholes` */
  readonly at: number;
  /** Whether the tables keep the values of the column (`'tables'`) */
  private readonly inTables: boolean;
  private readonly values: ValueDimensions;
  /** The dimensions of the values of each page, by number (0: no value) */
  private ofColumns: WeakMap<ByteColumn, Uint8Array> | null = null;
  /** The values of the page read last, and their dimensions (rows of a page follow each other) */
  private lastColumn: ByteColumn | null = null;
  private lastBits: Uint8Array = NO_BITS;
  /** The dimensions of the values the tables keep, by number, and the epochs they were read at */
  private keptBits: Uint8Array = NO_BITS;
  private keptEpochs: Uint32Array = NO_EPOCHS;

  /**
   * @throws `KasaneError` with the code `invalidInput` when the column is not a `value` column, or
   *   `getDimensions` is not a function
   */
  constructor(declared: RowDimensions, layout: RowColumnLayout) {
    this.column = declared.column;
    this.at = dimensionsPlaceOf(declared, layout);
    this.inTables = layout.dictionaries[this.at] === 'tables';
    this.values = valueDimensionsOf(declared.getDimensions);
  }

  /** The dimensions of a row without a value */
  ofNone(): number {
    return this.values.ofNone();
  }

  /**
   * The dimensions of the value of the canonical bytes `[start, end)` of an array
   *
   * @throws `KasaneError` with the code `invalidInput` when `getDimensions` gives no dimensions,
   *   and what `getDimensions` throws
   */
  ofBytes(bytes: Uint8Array, start = 0, end = bytes.length): number {
    return this.values.ofBytes(bytes, start, end);
  }

  /**
   * The dimensions of a row of a page, by the value its columns hold
   *
   * @param kept The values the tables keep (not read for a column each page keeps, or a page whose
   *   values are not numbered yet)
   */
  ofRow(data: PageData, row: number, kept: KeptValueBytes): number {
    const whole = data.wholes[this.at];
    if (!whole) return this.ofNone();
    const number = whole.indexes[row];
    if (number === 0) return this.ofNone();
    const values = this.inTables
      ? (whole as PageDictionary).dictionary
      : (whole as PageValues).values;
    return values ? this.ofColumn(values)[number] : this.ofKept(number, kept);
  }

  /** The dimensions of the values of a page, by number: every value asked about at once */
  private ofColumn(values: ByteColumn): Uint8Array {
    if (values === this.lastColumn) return this.lastBits;
    this.ofColumns ??= new WeakMap();
    let bits = this.ofColumns.get(values);
    if (!bits) {
      const { bytes, offsets } = values;
      bits = new Uint8Array(offsets.length);
      for (let number = 1; number < offsets.length; number++) {
        bits[number] = this.ofBytes(bytes, offsets[number - 1], offsets[number]);
      }
      this.ofColumns.set(values, bits);
    }
    this.lastColumn = values;
    this.lastBits = bits;
    return bits;
  }

  /** The dimensions of a value the tables keep, by its number */
  private ofKept(number: number, kept: KeptValueBytes): number {
    if (number >= this.keptBits.length) {
      const size = Math.max(16, number + 1, this.keptBits.length * 2);
      const bits = new Uint8Array(size).fill(NOT_READ);
      bits.set(this.keptBits);
      const epochs = new Uint32Array(size);
      epochs.set(this.keptEpochs);
      this.keptBits = bits;
      this.keptEpochs = epochs;
    }
    const epoch = kept.epochOf(number);
    if (this.keptBits[number] === NOT_READ || this.keptEpochs[number] !== epoch) {
      this.keptBits[number] = this.ofBytes(kept.bytesOf(number));
      this.keptEpochs[number] = epoch;
    }
    return this.keptBits[number];
  }
}

/**
 * The dimensions of rows by the values they are given with, for one builder or one write: an
 * object given to many rows is made canonical once. Most writes give one value, so the map of the
 * objects is made with the second
 *
 * @internal
 */
export class GivenRowDimensions {
  /** The dimensions of the objects given before the last value (null: no object before it) */
  private byObject: WeakMap<object, number> | null = null;
  /** The value given last, and its dimensions (-1: none given) */
  private lastValue: unknown;
  private lastBits = -1;

  /**
   * @param reads What the dimensions of a value are asked of
   * @param encode The canonical bytes of a value
   */
  constructor(
    private readonly reads: DimensionsOfValues,
    private readonly encode: (value: unknown) => Uint8Array = encodeGiven,
  ) {}

  /**
   * The dimensions of a row that is given a value (`undefined`: none)
   *
   * @throws `KasaneError` with the code `invalidInput` for a value that cannot be held, or one
   *   `getDimensions` gives no dimensions for, and what `getDimensions` throws
   */
  of(value: unknown): number {
    if (value === undefined) return this.reads.ofNone();
    if (this.lastBits >= 0 && Object.is(value, this.lastValue)) return this.lastBits;
    const known = isObject(value) ? this.byObject?.get(value) : undefined;
    const bits = known ?? this.reads.ofBytes(this.encode(value));
    if (isObject(this.lastValue)) {
      this.byObject ??= new WeakMap();
      this.byObject.set(this.lastValue, this.lastBits);
    }
    this.lastValue = value;
    this.lastBits = bits;
    return bits;
  }
}

/**
 * The dimensions of the rows a builder is given, by their values of the column declared
 *
 * @throws `KasaneError` with the code `invalidInput` when the column is not a `value` column, or
 *   `getDimensions` is not a function
 * @internal
 */
export function givenRowDimensionsOf(
  declared: RowDimensions,
  layout: RowColumnLayout,
): GivenRowDimensions {
  dimensionsPlaceOf(declared, layout);
  return new GivenRowDimensions(valueDimensionsOf(declared.getDimensions));
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function encodeGiven(value: unknown): Uint8Array {
  try {
    return encodeCanonicalValue(value);
  } catch (error) {
    throw kasaneErrorOf(error);
  }
}

/** Whether an array holds the bytes `[start, end)` of another */
function sameRun(held: Uint8Array, bytes: Uint8Array, start: number, end: number): boolean {
  if (held.length !== end - start) return false;
  for (let k = 0; k < held.length; k++) if (held[k] !== bytes[start + k]) return false;
  return true;
}
