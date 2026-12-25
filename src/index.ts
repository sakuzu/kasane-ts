// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The main entry, `@sakuzu/kasane`: rows held as tables of columns, in pages of typed
 * arrays
 *
 * The tables (`createTables`, its reading side `Tables` and the view of a table `TableView`, its
 * writing side `TablesWriter`, the options `TablesOptions`), the values of rows (`RowValues`,
 * `createRowValues`; a `shape` column held as columns, `ShapeValues`, `createShapeValues` and
 * `ReadValuesOptions`) and the changes the tables tell (`RowsChange`), the building of pages in a
 * Worker (`createPageBuilder`, `mergePages`, `transferList`, `Page`), the box `BBox`, the system
 * of coordinates `CoordinateSystem`, and `KasaneError`. What the side that draws reads of the
 * tables is in `@sakuzu/kasane/render` (`listPages`).
 *
 * @module
 */

// biome-ignore-all assist/source/organizeImports: the exports are grouped by task

// The tables
export type { Tables } from './tables/tables.js';
export { createTables } from './tables/tables.js';
export type { ItemRefs, TableListedView, TableView } from './tables/table-view.js';
export { ITEM_GROUP, ITEM_ROW } from './tables/table-view.js';
export type {
  RebuildPagesOptions,
  RowsChange,
  TableGroupField,
  TableGroupPatch,
  TableRowsChange,
  TablesWrite,
  TablesWriteOptions,
  TablesWriter,
} from './tables/tables-writer.js';
export type { TablesOptions } from './tables/tables-store.js';
export type { TablesWorker } from './tables/versions.js';
export type { ValueStates } from './tables/row-state.js';
export type { GroupRef, RowRef, ScheduleIdleWork, TableScanOptions } from './tables/types.js';

// The values of rows and the columns they are checked against
export type {
  ColumnDeclaration,
  ReadValuesOptions,
  RowField,
  RowFieldValues,
  RowValues,
  ShapeValues,
  TableColumns,
  ValueDictionary,
} from './tables/row-values.js';
export { createRowValues, createShapeValues } from './tables/row-values.js';

// Pages built in a Worker
export type {
  GroupEntry,
  PageBuilder,
  TablesWorkerBuildOptions,
  PageBuilderOptions,
  RowInput,
} from './row-blocks/row-group-builder.js';
export {
  createPageBuilder,
  DEFAULT_TARGET_ROWS,
  DEFAULT_TARGET_VERTICES,
} from './row-blocks/row-group-builder.js';
export type { PageMerge } from './row-blocks/row-group-merge.js';
export { mergePages } from './row-blocks/row-group-merge.js';
export type { Page } from './row-blocks/row-group-types.js';
export { transferList } from './row-blocks/transfer-list.js';

// What the user of the tables gives: boxes, dimensions and the system of coordinates
export type { RowBBoxes } from './row-blocks/row-boxes.js';
export type { RowRead, RowShape } from './row-blocks/row-read-type.js';
export type { RowDimensions } from './row-blocks/row-dimensions.js';
export type { BBox } from './bbox-type.js';
export type { CoordinateSystem } from './coordinate-system.js';

// Errors
export type { KasaneErrorCode } from './kasane-error.js';
export { KasaneError } from './kasane-error.js';
