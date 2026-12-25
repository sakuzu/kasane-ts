// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The values of a `shape` column read as columns (`ShapeColumnsRead`, `Tables.readValues`) */

import type { CoordinateDimensions, ShapeForm } from '@sakuzu/tabane';
import { copyCoordinates, dimensionsWithin, strideOf } from '@sakuzu/tabane/columns';
import { KasaneError } from '../kasane-error.js';
import { dimensionsOfBits } from '../row-blocks/row-dimensions.js';
import { copyPoints, pointPlaces } from '../row-blocks/row-shape.js';
import type { ShapeFormReader } from '../row-blocks/shape-reader.js';
import { type ShapeValues, shapeValuesBytes } from './row-values.js';

/** The most forms of values of a `shape` column held as columns (the forms of an `Int16Array`) */
const MOST_FORMS = 32_767;

/**
 * Values of a `shape` column read as columns (`Tables.readValues`), gathered a row at a time: the
 * readers of the forms the rows are read from and the rows there first, counted by form (a name
 * and a depth), then the points and offsets of each form copied into their arrays once. What is
 * made is a few arrays per form, whatever the number of rows
 */
export class ShapeColumnsRead {
  /** The reader of each row, as an index into `readers` (-1 for a row without a shape) */
  private readonly readerOf: Int32Array;
  /** The row of each row in its reader */
  private readonly rowOf: Int32Array;
  /** The readers met, in the order of their first row */
  private readonly readers: ShapeFormReader[] = [];
  private readonly readerNumbers = new Map<ShapeFormReader, number>();
  /** The form of each reader */
  private readonly formOfReader: number[] = [];
  /** The forms by their depth and name */
  private readonly formNumbers = new Map<string, number>();
  /**
   * The forms: their name, depth, and the entries of each level (the rows first, the points
   * last)
   */
  private readonly forms: Array<{ name: string; depth: 0 | 1 | 2 | 3; entries: number[] }> = [];
  /** The dimensions of the rows read together (`bitsOfDimensions`) */
  private dimensionBits = 0;
  /** The reader of the row before, and its number (rows of one page come one after another) */
  private lastReader: ShapeFormReader | null = null;
  private lastNumber = -1;

  constructor(rows: number) {
    this.readerOf = new Int32Array(rows).fill(-1);
    this.rowOf = new Int32Array(rows);
  }

  /**
   * Row `i` has the shape of row `at` of a reader
   *
   * @param dimensions The dimensions of the row (`bitsOfDimensions`), which may be fewer than
   *   those of the reader: it holds NaN at the others
   */
  add(i: number, reader: ShapeFormReader, at: number, dimensions: number): void {
    this.dimensionBits |= dimensions;
    let number = this.lastReader === reader ? this.lastNumber : this.readerNumbers.get(reader);
    if (number === undefined) {
      number = this.readers.length;
      this.readers.push(reader);
      this.readerNumbers.set(reader, number);
      const key = `${reader.depth}:${reader.type}`;
      let form = this.formNumbers.get(key);
      if (form === undefined) {
        form = this.forms.length;
        if (form >= MOST_FORMS) {
          throw new KasaneError(
            'invalidState',
            `Tables: the rows read have more than ${MOST_FORMS} forms`,
          );
        }
        this.forms.push({
          name: reader.type,
          depth: reader.depth as 0 | 1 | 2 | 3,
          entries: new Array(reader.depth + 1).fill(0),
        });
        this.formNumbers.set(key, form);
      }
      this.formOfReader.push(form);
    }
    this.lastReader = reader;
    this.lastNumber = number;
    this.readerOf[i] = number;
    this.rowOf[i] = at;
    const entries = this.forms[this.formOfReader[number]].entries;
    entries[0]++;
    let a = at;
    let b = at + 1;
    for (let level = 0; level < reader.depth; level++) {
      const o = reader.offsets[level];
      a = o[a];
      b = o[b];
      entries[level + 1] += b - a;
    }
  }

  /** The values: the arrays of each form made at their sizes, and filled in the order of the rows */
  finish(): ShapeValues {
    const n = this.readerOf.length;
    const dimensions: CoordinateDimensions = dimensionsOfBits(this.dimensionBits);
    const stride = strideOf(dimensions);
    const offsetsOf: Int32Array[][] = [];
    const pointsOf: Float64Array[] = [];
    const cursors: Int32Array[] = [];
    for (const { depth, entries } of this.forms) {
      const offsets: Int32Array[] = [];
      for (let level = 0; level < depth; level++) offsets.push(new Int32Array(entries[level] + 1));
      offsetsOf.push(offsets);
      pointsOf.push(new Float64Array(entries[depth] * stride));
      cursors.push(new Int32Array(depth + 1));
    }
    const formIndex = new Int16Array(n).fill(-1);
    const formRow = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const number = this.readerOf[i];
      if (number < 0) continue;
      const reader = this.readers[number];
      const form = this.formOfReader[number];
      const offsets = offsetsOf[form];
      const cursor = cursors[form];
      formIndex[i] = form;
      formRow[i] = cursor[0];
      // The entries of each level of the row, copied after those of the rows before it
      let a = this.rowOf[i];
      let b = a + 1;
      for (let level = 0; level < reader.depth; level++) {
        const source = reader.offsets[level];
        const target = offsets[level];
        const at = cursor[level];
        const shift = cursor[level + 1] - source[a];
        for (let k = 1; k <= b - a; k++) target[at + k] = source[a + k] + shift;
        cursor[level] += b - a;
        const next = source[a];
        b = source[b];
        a = next;
      }
      const depth = reader.depth;
      const points = pointsOf[form];
      const from = reader.dimensions;
      if (dimensionsWithin(from, dimensions)) {
        copyCoordinates(reader.coords, from, a, b - a, points, dimensions, cursor[depth]);
      } else {
        // The page holds a dimension no row read has: left out
        const places = pointPlaces(from, dimensions);
        copyPoints(reader.coords, reader.stride, a, b - a, points, cursor[depth], places);
      }
      cursor[depth] += b - a;
    }
    const forms: ShapeForm[] = this.forms.map(({ name, depth, entries }, f) => ({
      name,
      depth,
      rows: entries[0],
      offsets: offsetsOf[f],
      points: pointsOf[f],
    }));
    return {
      dimensions,
      forms,
      formIndex,
      formRow,
      byteLength: shapeValuesBytes({ forms, formIndex, formRow }),
    };
  }
}
