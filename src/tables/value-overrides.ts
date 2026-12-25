// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The values of the rows of a group written since the group was built
 *
 * The columns of a row group are read-only in their shape: an attribute column cannot take a
 * string of another length, a number where it holds none, or a key it does not have; a geometry
 * column cannot take a row of another number of coordinates. A row written in place keeps such
 * values here, per group, until the next version of the group folds them into its columns:
 *
 * - `ValueOverrides`: the attributes written, by row and key (a value, or absent for a key taken
 *   off the row)
 * - `GeometryOverrides`: the geometry of a row whose number of coordinates or rings changed, as a
 *   column of one row
 *
 * Every reader of the values of a row (`row-read.ts`) looks here first. The values are held as
 * their own bytes, so the dictionaries of the columns (which only grow) never take a value
 * written on the way. The bytes held are counted against one limit per group for both, past
 * which the group is due for its next version.
 */

import { decodeCanonicalValue, encodeCanonicalValue, valueFromInput } from '@sakuzu/tabane';
import {
  holdsNumber,
  numberTagOf,
  VALUE_ABSENT,
  VALUE_FALSE,
  VALUE_FLOAT,
  VALUE_INTEGER,
  VALUE_NESTED,
  VALUE_NULL,
  VALUE_OTHER,
  VALUE_STRING,
  VALUE_TRUE,
  valueTagOf,
} from '@sakuzu/tabane/columns';
import { KasaneError, kasaneErrorOf } from '../kasane-error.js';
import { type ShapeForm, ShapeFormReader } from '../row-blocks/shape-reader.js';
import { isWellFormedString } from './value-checks.js';

const encoder = new TextEncoder();

/**
 * The bytes the values written in place may take per row group (attributes and geometry
 * together) before the group is due for its next version
 *
 * A first estimate (25 groups of a large table at the limit hold about 6 MB), to be set from
 * the measurement of the writes of attributes.
 *
 * @internal
 */
export const OVERRIDE_BYTES_LIMIT = 256 * 1024;

/** What one entry costs besides its bytes (the entry of the maps and its object; an estimate) */
const ENTRY_OVERHEAD_BYTES = 48;

/** What the geometry of a row costs besides its arrays (an estimate) */
const GEOMETRY_OVERHEAD_BYTES = 96;

/**
 * One attribute written: its kind (`VALUE_ABSENT` to `VALUE_OTHER` of `value-column.ts`), with
 * its number or its bytes (UTF-8 for a string, canonical for a nested value or a value of another
 * kind)
 */
export interface OverrideValue {
  /** The kind of the value */
  readonly tag: number;
  /** The value, when it is a number */
  readonly number: number;
  /** The bytes of the value otherwise */
  readonly bytes: Uint8Array | null;
}

/** The geometry of a row written with another shape */
interface GeometryOverride {
  readonly column: ShapeForm;
  readonly reader: ShapeFormReader;
}

const DECODER = new TextDecoder();

/**
 * Encodes a value of an attribute (`undefined` takes the key off the row)
 *
 * @throws when the value is not one of the kinds of the canonical form
 * @internal
 */
export function encodeOverrideValue(value: unknown): OverrideValue {
  if (value === undefined) return { tag: VALUE_ABSENT, number: 0, bytes: null };
  if (value === null) return { tag: VALUE_NULL, number: 0, bytes: null };
  if (value === false) return { tag: VALUE_FALSE, number: 0, bytes: null };
  if (value === true) return { tag: VALUE_TRUE, number: 0, bytes: null };
  if (typeof value === 'number') return { tag: numberTagOf(value), number: value, bytes: null };
  if (typeof value === 'string') {
    if (!isWellFormedString(value)) {
      throw new KasaneError('invalidInput', 'ValueOverrides: a string with a lone surrogate');
    }
    return { tag: VALUE_STRING, number: 0, bytes: encoder.encode(value) };
  }
  // A bigint as the number or the big integer it is
  try {
    if (typeof value === 'bigint') return encodeOverrideValue(valueFromInput(value, 'The value'));
    return { tag: valueTagOf(value), number: 0, bytes: encodeCanonicalValue(value) };
  } catch (error) {
    throw kasaneErrorOf(error);
  }
}

/**
 * Decodes a value of an attribute written (undefined for a key taken off the row)
 *
 * @internal
 */
export function decodeOverrideValue(value: OverrideValue): unknown {
  switch (value.tag) {
    case VALUE_NULL:
      return null;
    case VALUE_FALSE:
      return false;
    case VALUE_TRUE:
      return true;
    case VALUE_INTEGER:
    case VALUE_FLOAT:
      return value.number;
    case VALUE_STRING:
      return DECODER.decode(value.bytes as Uint8Array);
    case VALUE_NESTED:
    case VALUE_OTHER:
      try {
        return decodeCanonicalValue(value.bytes as Uint8Array);
      } catch (error) {
        throw kasaneErrorOf(error);
      }
    default:
      return undefined;
  }
}

/**
 * Whether two values written are the same value: NaN is the same as NaN, 0 and -0 are not
 *
 * @internal
 */
export function sameOverrideValue(a: OverrideValue, b: OverrideValue): boolean {
  if (a.tag !== b.tag) return false;
  if (holdsNumber(a.tag)) return Object.is(a.number, b.number);
  if (a.bytes === null || b.bytes === null) return a.bytes === b.bytes;
  if (a.bytes.length !== b.bytes.length) return false;
  for (let i = 0; i < a.bytes.length; i++) if (a.bytes[i] !== b.bytes[i]) return false;
  return true;
}

/** The bytes an attribute written takes */
function valueBytes(value: OverrideValue): number {
  return ENTRY_OVERHEAD_BYTES + (value.bytes?.length ?? 0);
}

/** The bytes the arrays of a geometry column take */
function columnBytes(column: ShapeForm): number {
  let bytes = column.coords.byteLength;
  for (const offsets of column.offsets ?? []) bytes += offsets.byteLength;
  return bytes;
}

/**
 * The attributes written in place of the rows of one group (`ValueOverrides`), with the bytes
 * they take
 */
export class ValueOverrides {
  /** The attributes written, by key then row */
  private readonly values = new Map<string, Map<number, OverrideValue>>();
  private size = 0;

  /** The bytes held */
  get bytes(): number {
    return this.size;
  }

  /** Whether nothing is held */
  get empty(): boolean {
    return this.values.size === 0;
  }

  /** The attribute written of a row under a key (undefined when it is not written) */
  get(row: number, key: string): OverrideValue | undefined {
    return this.values.get(key)?.get(row);
  }

  /** Whether an attribute of a row is written */
  has(row: number): boolean {
    for (const rows of this.values.values()) if (rows.has(row)) return true;
    return false;
  }

  /** Calls `visit` with every attribute written of a row */
  forEach(row: number, visit: (key: string, value: OverrideValue) => void): void {
    for (const [key, rows] of this.values) {
      const value = rows.get(row);
      if (value) visit(key, value);
    }
  }

  /** The keys written of any row, each once (a key taken off a row included) */
  keys(): IterableIterator<string> {
    return this.values.keys();
  }

  /** The rows written under a key, with what was written (undefined for a key not written) */
  rowsOf(key: string): ReadonlyMap<number, OverrideValue> | undefined {
    return this.values.get(key);
  }

  /** Writes an attribute of a row */
  set(row: number, key: string, value: OverrideValue): void {
    let rows = this.values.get(key);
    if (!rows) {
      rows = new Map();
      this.values.set(key, rows);
    }
    const old = rows.get(row);
    if (old) this.size -= valueBytes(old);
    rows.set(row, value);
    this.size += valueBytes(value);
  }

  /** Takes off what is written of an attribute of a row (the column is read again) */
  delete(row: number, key: string): void {
    const rows = this.values.get(key);
    const old = rows?.get(row);
    if (!rows || !old) return;
    rows.delete(row);
    this.size -= valueBytes(old);
    if (rows.size === 0) this.values.delete(key);
  }
}

/**
 * The geometry written in place of the rows of one group that does not fit its columns
 * (`GeometryOverrides`): the geometry of a row whose number of coordinates, rings or parts
 * changed, as a column of one row, with the bytes they take
 */
export class GeometryOverrides {
  /** The geometry of the rows written with another shape */
  private readonly geometries = new Map<number, GeometryOverride>();
  private size = 0;

  /** The bytes held */
  get bytes(): number {
    return this.size;
  }

  /** Whether nothing is held */
  get empty(): boolean {
    return this.geometries.size === 0;
  }

  /** The geometry column of one row a row is read from (undefined when not written) */
  geometry(row: number): ShapeFormReader | undefined {
    return this.geometries.get(row)?.reader;
  }

  /** Writes the geometry of a row as a column of one row */
  setGeometry(row: number, column: ShapeForm): void {
    this.deleteGeometry(row);
    const reader = new ShapeFormReader(column);
    this.geometries.set(row, { column, reader });
    this.size += GEOMETRY_OVERHEAD_BYTES + columnBytes(column);
  }

  /** Takes off the geometry written of a row */
  deleteGeometry(row: number): void {
    const old = this.geometries.get(row);
    if (!old) return;
    this.geometries.delete(row);
    this.size -= GEOMETRY_OVERHEAD_BYTES + columnBytes(old.column);
  }
}
