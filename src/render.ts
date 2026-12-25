// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The entry of the side that draws, `@sakuzu/kasane/render`: what it reads of the tables
 *
 * What the side that draws reads of the tables (`Pages`, given by `listPages(tables)`): the
 * columns of the pages without a copy (`PageData`, the values of their rows: `pageValue`, the
 * points of their rows: `geometryAt`, and the boxes of their rows: `pageRowBox`), where the row of
 * a handle is (`RowPlace`), the rebuilt pages (`rebuild(budget)`, `swap()`) and the constants of
 * the bits of the tables. The classes of the tables these read are here as types: only the tables
 * make them.
 *
 * Experimental: this entry may change in a minor release.
 *
 * @module
 * @experimental
 */

// biome-ignore-all assist/source/organizeImports: the exports are grouped by task

// The tables, as the side that draws reads them
export { listPages } from './tables/tables.js';
export type {
  DeltaStats,
  Pages,
  RowPlace,
  RowReadContext,
} from './tables/tables-store.js';
export type {
  DeltaRowsChange,
  InPlaceRowWrite,
  RowGroupHandle,
  TableWorkBudget,
} from './tables/types.js';
export {
  ROW_WRITE_GEOMETRY,
  ROW_WRITE_STATE,
  ROW_WRITE_STYLE,
  ROW_WRITE_VALUES,
} from './tables/types.js';
export type { IdIndex } from './tables/id-index.js';
export type { DeltaPart, DeltaRows } from './tables/delta.js';

// The rows of a table and its row groups
export type {
  DeltaPlaces,
  OrderRow,
  TableItems,
  TableOrder,
  TablePosition,
} from './tables/row-table.js';
export type { RowGeometryAt, RowGroup } from './tables/row-group.js';
export type {
  GeometryOverrides,
  OverrideValue,
  ValueOverrides,
} from './tables/value-overrides.js';
export type { RowTable } from './tables/row-table.js';
export { geometryAt } from './tables/row-group.js';
export { rowNumber, rowValue } from './tables/row-group-read.js';
export type { GroupFlagStates, GroupTable } from './tables/group-table.js';
export type { StyleTable } from './tables/style-table.js';
export type { WriteMarks } from './tables/write-marks.js';

// The items of a table in their order
export type { ItemKey, ItemWalk, ItemWalkSource } from './tables/item-walk.js';
export type { GroupKeySource, RowKeySource } from './row-blocks/row-keys.js';
export { compareRowKeys } from './row-blocks/row-keys.js';

// The state of the rows and the bits of the tables
export type { RowStates } from './tables/row-state.js';
export { STATE_DELETED, STATE_DELTA, STATE_WAIT } from './tables/row-state.js';

// The next versions of the row groups
export type {
  GroupVersion,
  GroupVersionReceiver,
  GroupVersionStatus,
  InPlaceEntry,
} from './tables/versions.js';

// The columns of the pages
export type {
  PageData,
  PageDictionary,
  PageIndexes,
  PageValues,
  PageWhole,
} from './row-blocks/row-group-types.js';
export { pageValue } from './row-blocks/page-values.js';
export { pageRowBox } from './row-blocks/row-bounds.js';
export type { RowColumnLayout } from './row-blocks/row-columns.js';
export {
  flagBitOf,
  rowColumnLayoutOf,
  shapeColumnOf,
  wholeColumnOf,
} from './row-blocks/row-columns.js';

// The readers of the shape columns
export type {
  ShapeColumn,
  ShapeColumnReader,
  ShapeForm,
  ShapeFullPoints,
  ShapePoint,
  ShapePoints,
} from './row-blocks/shape-reader.js';
export { ShapeFormReader } from './row-blocks/shape-reader.js';
