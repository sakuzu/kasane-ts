// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * A row group as a table holds it (`RowGroup`): the columns of its rows as they were built, the
 * values written over them in place since, the copies of the state of its rows and their write
 * marks; and the reads of the geometry of one of its rows
 */

import type { BBox } from '../bbox-type.js';
import { pageRowBox } from '../row-blocks/row-bounds.js';
import type { PageData } from '../row-blocks/row-group-types.js';
import {
  type ShapeColumnReader,
  type ShapeFormReader,
  shapeColumnReaderOf,
  shapeRowOf,
} from '../row-blocks/shape-reader.js';
import type { RowGroupHandle } from './types.js';
import type { GeometryOverrides, ValueOverrides } from './value-overrides.js';

/**
 * The `shape` column and the `keyed` column of the rows the tables read and write in place past
 * the columns of their page (`GeometryOverrides`, `ValueOverrides`), and index for the boxes
 * of the rows: the first of each kind declared. The tables hold at most one of each for now
 *
 * @internal
 */
export const SHAPE_COLUMN = 0;
/** @internal */
export const KEYED_COLUMN = 0;

/**
 * A row group as a table holds it
 */
export interface RowGroup {
  /**
   * The handle of the group. A group built again is another object, and takes the handle of the one
   * it takes the place of when it is one for one: tell groups apart by the object
   */
  readonly handle: RowGroupHandle;
  /** The columns of the rows */
  readonly data: PageData;
  /** The copy of the state of each row (`row-state.ts`) */
  readonly state: Uint16Array;
  /**
   * The byte of the state of each row the drawing side reads, made of its copy by the user of the
   * tables (`getStateByte`)
   */
  readonly gpuState: Uint8Array;
  /** Changes with every change of the state of a row of the group */
  stateVersion: number;
  /**
   * Changes with every change of whether a row of the group is read there, deleted or listed (the
   * bits of its copy of the state the order of its table is made of: `STATE_ELSEWHERE`,
   * `STATE_DELETED` and the bits of `unlistedMask`), and when a group a row of it is a member of is
   * listed or left out by the bits it gives its members. Written by the copies of the state only
   */
  orderVersion: number;
  /**
   * The write mark each row was last written in (`write-marks.ts`): made when first read, every
   * row with the mark the group was made at until then
   */
  readonly marks: Uint32Array;
  /**
   * The write mark its rows last changed in: a row written, come in or gone, or gone from it to
   * the delta (the mark it was made at for a group made outside a write)
   */
  mark: number;
  /**
   * The union of the bboxes of the rows (null when no row has a geometry). A row written in
   * place only widens it
   */
  bounds: BBox | null;
  /** The column of each attribute key */
  readonly propertyIndex: ReadonlyMap<string, number>;
  /** The reader of the `shape` column of the group (made on the first read) */
  readers: ShapeColumnReader | null;
  /** The attributes written in place since the group was built (null before the first) */
  values: ValueOverrides | null;
  /** The geometry written in place that does not fit the columns (null before the first) */
  geometries: GeometryOverrides | null;
  /**
   * The rows moved since the group was built: 1 for a row whose positions were written since
   * (a group with many is due for its next version, `GroupVersions.checkMoved`). Null before the
   * first
   */
  unindexed: Uint8Array | null;
  /** The number of rows marked in `unindexed` */
  unindexedCount: number;
  /**
   * Whether the group holds rows of the delta of its table (a part of it, `DeltaPart`; not a group
   * of the order)
   */
  readonly delta: boolean;
  /**
   * Whether the group holds new rows read before their own row groups are taken in (neither a
   * group of the order nor the delta: it is read, not drawn)
   */
  readonly pending: boolean;
  /**
   * Whether the last count of its table found its live rows other than a page of the rows of the
   * table cut at once (`PageFills`): it is cut again
   */
  unsettled: boolean;
}

/**
 * The geometry column a row is read from and its row there
 */
export interface RowGeometryAt {
  /** The reader of the form */
  readonly reader: ShapeFormReader;
  /** The row in the form */
  readonly at: number;
}

/**
 * Makes the row group of a table for its columns, every row of it and itself with a write mark
 *
 * @internal
 */
export function createRowGroup(
  handle: RowGroupHandle,
  data: PageData,
  mark: number,
  delta = false,
  pending = false,
): RowGroup {
  // The marks of the rows are one value until a row is read or written (a group opened is not)
  let marks: Uint32Array | null = null;
  return {
    handle,
    data,
    state: new Uint16Array(data.length),
    gpuState: new Uint8Array(data.length),
    stateVersion: 0,
    orderVersion: 0,
    get marks(): Uint32Array {
      marks ??= new Uint32Array(data.length).fill(mark);
      return marks;
    },
    mark,
    bounds: unionOfRows(data),
    propertyIndex: new Map((data.keyed[KEYED_COLUMN]?.keys ?? []).map((key, i) => [key, i])),
    readers: null,
    values: null,
    geometries: null,
    unindexed: null,
    unindexedCount: 0,
    delta,
    pending,
    unsettled: false,
  };
}

/**
 * The bytes the values written in place of a group hold (attributes and geometry together)
 *
 * @internal
 */
export function overrideBytesOf(group: RowGroup): number {
  return (group.values?.bytes ?? 0) + (group.geometries?.bytes ?? 0);
}

/**
 * The geometry column of a row and its row there: the geometry written in place of another
 * shape when there is one, the column of the group otherwise (undefined for a row without a
 * geometry)
 */
export function geometryAt(group: RowGroup, row: number): RowGeometryAt | undefined {
  const written = group.geometries?.geometry(row);
  if (written) return { reader: written, at: 0 };
  return columnGeometryAt(group, row);
}

/**
 * The geometry column of the group a row is in and its row there, without what was written in
 * place (undefined for a row without a geometry in the columns)
 *
 * @internal
 */
export function columnGeometryAt(group: RowGroup, row: number): RowGeometryAt | undefined {
  const shape = group.data.shapes[SHAPE_COLUMN];
  if (!shape) return undefined;
  const form = shape.types[row];
  if (form < 0) return undefined;
  group.readers ??= shapeColumnReaderOf(shape);
  return { reader: group.readers.readers[form], at: shapeRowOf(shape, row) };
}

/**
 * Widens a bbox to hold another (null widens nothing)
 *
 * @internal
 */
export function widenBounds(
  bounds: BBox | null,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): BBox {
  if (!bounds) return [minX, minY, maxX, maxY];
  return [
    Math.min(bounds[0], minX),
    Math.min(bounds[1], minY),
    Math.max(bounds[2], maxX),
    Math.max(bounds[3], maxY),
  ];
}

/** The box of a row read by `unionOfRows` */
const UNION_BOX = new Float64Array(4);

/** The union of the bboxes of the rows (null when no row has one) */
function unionOfRows(data: PageData): BBox | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const box = UNION_BOX;
  for (let row = 0; row < data.length; row++) {
    if (!pageRowBox(data, row, box)) continue;
    if (box[0] < minX) minX = box[0];
    if (box[1] < minY) minY = box[1];
    if (box[2] > maxX) maxX = box[2];
    if (box[3] > maxY) maxY = box[3];
  }
  return minX === Number.POSITIVE_INFINITY ? null : [minX, minY, maxX, maxY];
}
