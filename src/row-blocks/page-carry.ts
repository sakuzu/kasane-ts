// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The rows a builder of pages holds until it gives them in pages (`createPageBuilder`)
 *
 * A builder holds each row added as it was added (its input, its points and its group), with the
 * bytes of its id and its key, and the entry of its value of each `whole` column. Once some of the
 * rows are given in pages (`PageBuilder.finishReady`), the rest are carried into rows held anew
 * (`HeldRows.carry`): their columns and the values of their `whole` columns are made again of them
 * alone, and the rows given are let go of. So what a builder holds, and the work of the pages it
 * builds next, follow the rows it still holds and the rows added since, not the rows it gave.
 *
 * A pure module: it depends on neither WebGL nor the DOM, so a Worker holds the rows as well.
 */

import { encodeCanonicalValue } from '@sakuzu/tabane';
import { ByteColumnBuilder } from '@sakuzu/tabane/columns';
import { hashByteRun } from '../hashes.js';
import { kasaneErrorOf } from '../kasane-error.js';
import { narrowIndexes } from './page-values.js';
import type { RowInput } from './row-group-builder.js';
import type { PageWhole } from './row-group-types.js';
import type { RowKeySource } from './row-keys.js';
import type { RowPoints } from './row-shape.js';

/** The fewest rows the arrays of the rows held have room for */
const FEWEST_ROWS = 16;

/**
 * The rows held by a builder, each at the place it was added (or carried) at
 *
 * @internal
 */
export class HeldRows {
  /** The input of each row */
  readonly rows: RowInput[] = [];
  /** The points of each row in plain arrays (null for none), written into its page once built */
  readonly geometries: Array<RowPoints | null> = [];
  /** The group of each row, as the builder is given it (-1 outside a group) */
  private groupRefs: Int32Array;
  private readonly ids: ByteColumnBuilder;
  private readonly keys: ByteColumnBuilder;

  /**
   * @param wholes The values of the `whole` columns of the rows, as they are held
   * @param expected The number of rows expected (the arrays start at that size, and grow: most
   *   builders are made for the row or two of a write)
   */
  constructor(
    readonly wholes: readonly WholeInput[],
    expected = FEWEST_ROWS,
  ) {
    const size = Math.max(FEWEST_ROWS, expected);
    this.groupRefs = new Int32Array(size);
    this.ids = new ByteColumnBuilder(size);
    this.keys = new ByteColumnBuilder(size);
  }

  /** The number of rows held */
  get length(): number {
    return this.rows.length;
  }

  /**
   * Holds a row: its values of the `whole` columns are read first, and a value refused leaves the
   * rows held as they were
   *
   * @param group The group of the row (-1 outside a group)
   * @throws `KasaneError` with the code `invalidInput` for a value of a `whole` column of the
   *   tables that cannot be held
   */
  add(row: RowInput, geometry: RowPoints | null, group: number): void {
    for (const whole of this.wholes) whole.prepare(row);
    const at = this.rows.length;
    for (const whole of this.wholes) whole.add(at);
    if (at >= this.groupRefs.length) this.groupRefs = growInt32(this.groupRefs, at + 1);
    this.groupRefs[at] = group;
    this.ids.add(row.id);
    this.keys.add(row.key);
    this.rows.push(row);
    this.geometries.push(geometry);
  }

  /**
   * The ids, the keys and the groups of the rows held, what their order is read from. Read once:
   * the rows held are then built or carried (`carry`), and no row is added to them
   */
  keySource(): RowKeySource {
    return {
      ids: this.ids.finish(),
      keys: this.keys.finish(),
      groups: this.groupRefs.slice(0, this.rows.length),
    };
  }

  /**
   * The rows held anew of some of these rows, in the order given: the rows left out are let go of
   *
   * @param order The rows carried, as their places here
   * @param keys The ids, the keys and the groups of these rows (`keySource`)
   */
  carry(order: Int32Array, keys: RowKeySource): HeldRows {
    const next = new HeldRows(
      this.wholes.map((whole) => whole.carried(order)),
      order.length,
    );
    for (let r = 0; r < order.length; r++) {
      const at = order[r];
      next.groupRefs[r] = keys.groups[at];
      next.ids.addEntry(keys.ids, at);
      next.keys.addEntry(keys.keys, at);
      next.rows.push(this.rows[at]);
      next.geometries.push(this.geometries[at]);
    }
    return next;
  }
}

/**
 * The values of a `whole` column of the rows held, as their canonical bytes, each different value
 * once (`ValueInterner`); each page holds the values of its rows, numbered from 1 in the order of
 * their first rows, and 0 for a row that holds no value. The tables number the values of a column
 * they keep (`'tables'`) in their own table when they take the page in, and every page holds its
 * numbers; a column each page keeps (`'page'`) is kept so, and a page none of whose rows holds a
 * value of it has no arrays of it
 *
 * @internal
 */
export class WholeInput {
  /**
   * The entry of the canonical bytes of the value of each row held (-1 for a row that holds no
   * value)
   */
  private refs: Int32Array;
  private readonly interner = new ValueInterner();

  /**
   * @param place The place of the column in `PageData.wholes`
   * @param inTables Whether the tables keep the values of the column (`'tables'`)
   * @param read The value of the column of a row
   * @param expected The number of rows expected (the array starts at that size)
   */
  constructor(
    readonly place: number,
    private readonly inTables: boolean,
    private readonly read: (row: RowInput) => unknown,
    expected = FEWEST_ROWS,
  ) {
    this.refs = new Int32Array(Math.max(FEWEST_ROWS, expected));
  }

  /**
   * Reads the value of a row about to be added, as {@link WholeInput.add} takes it: checks that it
   * can be held, and changes nothing
   */
  prepare(row: RowInput): void {
    // `undefined` is no value; `null` is a value, in either dictionary
    const value = this.read(row);
    this.prepared = value;
    this.found = value === undefined ? null : this.interner.find(value);
  }

  /** Takes the value of the row prepared last ({@link WholeInput.prepare}) as the row `at` */
  add(at: number): void {
    const found = this.found;
    const entry = found === null ? -1 : this.interner.take(this.prepared, found);
    this.prepared = null;
    this.found = null;
    if (at >= this.refs.length) this.refs = growInt32(this.refs, at + 1);
    this.refs[at] = entry;
  }

  /** The value of the row prepared, and its entry or its bytes (`ValueInterner.find`) */
  private prepared: unknown = null;
  private found: number | Uint8Array | null = null;

  /**
   * The values of some of the rows held, in the order given, held anew: each value one of them
   * holds once, the others let go of
   *
   * @param order The rows carried, as their places here
   */
  carried(order: Int32Array): WholeInput {
    const next = new WholeInput(this.place, this.inTables, this.read, order.length);
    // The entry anew of each entry here
    const entries = new Map<number, number>();
    for (let r = 0; r < order.length; r++) {
      const entry = this.refs[order[r]];
      let at = -1;
      if (entry >= 0) {
        at = entries.get(entry) ?? -1;
        if (at < 0) {
          at = next.interner.add(this.interner.bytesOf(entry));
          entries.set(entry, at);
        }
      }
      next.refs[r] = at;
    }
    return next;
  }

  /** The column of the rows of a page (`order` holds the places of its rows here) */
  build(order: Int32Array): PageWhole | null {
    const length = order.length;
    const numbers = new Uint32Array(length);
    // The number in the page of each entry of the values of the rows held
    const local = new Map<number, number>();
    const values = new ByteColumnBuilder(8);
    for (let r = 0; r < length; r++) {
      const global = this.refs[order[r]];
      if (global < 0) continue;
      let at = local.get(global);
      if (at === undefined) {
        values.addBytes(this.interner.bytesOf(global));
        at = values.length;
        local.set(global, at);
      }
      numbers[r] = at;
    }
    // A column of the tables has its numbers in every page, all 0 when no row holds a value (any
    // value is written to any row in place); a column of the page no row holds a value of has none
    if (this.inTables) return { indexes: numbers, dictionary: values.finish() };
    if (local.size === 0) return null;
    return { indexes: narrowIndexes(numbers, local.size), values: values.finish() };
  }
}

/**
 * Shares the canonical bytes of the values of a column (one entry per distinct value, counted
 * from 0): an object given again, and a value that is not an object given again, is found without
 * being encoded again. The value taken last is looked at first, and the maps are made once a
 * second value is taken: a builder of one row makes none
 */
class ValueInterner {
  private readonly entries: Uint8Array[] = [];
  /** The entries by the hash of their bytes (null: one entry at most) */
  private buckets: Map<number, number[]> | null = null;
  /** The value taken last, and its entry (-1: none taken) */
  private lastValue: unknown;
  private lastEntry = -1;
  /** The entries of the values taken before the last one */
  private byObject: WeakMap<object, number> | null = null;
  /** The entries of the values that are not objects (-0 left out: a map takes it as 0) */
  private byValue: Map<unknown, number> | null = null;

  /**
   * The entry of a value, or its canonical bytes when it has none yet: nothing is changed (what
   * is found is taken with {@link ValueInterner.take})
   *
   * @throws `KasaneError` with the code `invalidInput` for a value that cannot be held
   */
  find(value: unknown): number | Uint8Array {
    if (this.lastEntry >= 0 && Object.is(value, this.lastValue)) return this.lastEntry;
    const object = typeof value === 'object' && value !== null ? value : null;
    // -0 is looked up by its bytes only: the map would find the entry of 0
    const known = object
      ? this.byObject?.get(object)
      : Object.is(value, -0)
        ? undefined
        : this.byValue?.get(value);
    if (known !== undefined) return known;
    let bytes: Uint8Array;
    try {
      bytes = encodeCanonicalValue(value);
    } catch (error) {
      throw kasaneErrorOf(error);
    }
    if (this.buckets === null) {
      return this.entries.length > 0 && sameBytes(this.entries[0], bytes) ? 0 : bytes;
    }
    const bucket = this.buckets.get(hashByteRun(bytes, 0, bytes.length));
    for (const entry of bucket ?? []) {
      if (sameBytes(this.entries[entry], bytes)) return entry;
    }
    return bytes;
  }

  /** The entry of a value found (`find`): a new one for bytes that have none */
  take(value: unknown, found: number | Uint8Array): number {
    const entry = typeof found === 'number' ? found : this.add(found);
    if (this.lastEntry >= 0 && !Object.is(value, this.lastValue)) this.keepLast();
    this.lastValue = value;
    this.lastEntry = entry;
    return entry;
  }

  /** Keeps the entry of the value taken last by the value, before another one is taken */
  private keepLast(): void {
    const value = this.lastValue;
    if (typeof value === 'object' && value !== null) {
      this.byObject ??= new WeakMap();
      this.byObject.set(value, this.lastEntry);
    } else if (!Object.is(value, -0)) {
      this.byValue ??= new Map();
      this.byValue.set(value, this.lastEntry);
    }
  }

  /** A new entry of some bytes that no entry holds */
  add(bytes: Uint8Array): number {
    const entry = this.entries.length;
    this.entries.push(bytes);
    if (entry === 0) return entry;
    if (this.buckets === null) {
      this.buckets = new Map();
      this.addToBucket(0);
    }
    this.addToBucket(entry);
    return entry;
  }

  /** Puts an entry in the bucket of the hash of its bytes */
  private addToBucket(entry: number): void {
    const buckets = this.buckets as Map<number, number[]>;
    const bytes = this.entries[entry];
    const hash = hashByteRun(bytes, 0, bytes.length);
    const bucket = buckets.get(hash);
    if (bucket) bucket.push(entry);
    else buckets.set(hash, [entry]);
  }

  /** The canonical bytes of an entry */
  bytesOf(entry: number): Uint8Array {
    return this.entries[entry];
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return false;
  return true;
}

function growInt32(array: Int32Array, length: number): Int32Array {
  let size = array.length * 2;
  while (size < length) size *= 2;
  const next = new Int32Array(size);
  next.set(array);
  return next;
}
