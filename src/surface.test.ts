// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/// <reference types="node" />

/**
 * The names of the main entry. A name added here is kept until the next major version, and a name
 * taken away is a major version. The names of `@sakuzu/kasane/render` may change in a minor one
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as kasane from './index.js';

const VALUES = [
  'DEFAULT_TARGET_ROWS',
  'DEFAULT_TARGET_VERTICES',
  'ITEM_GROUP',
  'ITEM_ROW',
  'KasaneError',
  'createPageBuilder',
  'createRowValues',
  'createShapeValues',
  'createTables',
  'mergePages',
  'transferList',
];

const TYPES = [
  'BBox',
  'ColumnDeclaration',
  'CoordinateSystem',
  'GroupEntry',
  'GroupRef',
  'ItemRefs',
  'KasaneErrorCode',
  'Page',
  'PageBuilder',
  'PageBuilderOptions',
  'PageMerge',
  'ReadValuesOptions',
  'RebuildPagesOptions',
  'RowBBoxes',
  'RowDimensions',
  'RowField',
  'RowFieldValues',
  'RowInput',
  'RowRead',
  'RowRef',
  'RowShape',
  'RowValues',
  'RowsChange',
  'ScheduleIdleWork',
  'ShapeValues',
  'TableColumns',
  'TableGroupField',
  'TableGroupPatch',
  'TableListedView',
  'TableRowsChange',
  'TableScanOptions',
  'TableView',
  'Tables',
  'TablesOptions',
  'TablesWorker',
  'TablesWorkerBuildOptions',
  'TablesWrite',
  'TablesWriteOptions',
  'TablesWriter',
  'ValueDictionary',
  'ValueStates',
];

/** The members of the interfaces, as `<type>.<member>` (`?`: one that may be omitted) */
const MEMBERS = [
  'CoordinateSystem.getSortKey?',
  'CoordinateSystem.writeBBox',
  'GroupEntry.group',
  'GroupEntry.id',
  'GroupEntry.key',
  'ItemRefs.refs',
  'ItemRefs.types',
  'Page.groups',
  'Page.idHashes',
  'Page.ids',
  'Page.length',
  'Page.rows',
  'PageBuilder.addRow',
  'PageBuilder.finish',
  'PageBuilder.finishReady',
  'PageBuilder.length',
  'PageBuilder.listHeldRowIds',
  'PageBuilderOptions.columns',
  'PageBuilderOptions.coordinateSystem?',
  'PageBuilderOptions.groups?',
  'PageBuilderOptions.rowDimensions?',
  'PageBuilderOptions.targetRows?',
  'PageBuilderOptions.targetVertices?',
  'PageMerge.columns',
  'PageMerge.ends?',
  'PageMerge.groups?',
  'PageMerge.isSorted?',
  'PageMerge.rowDimensionMasks?',
  'PageMerge.sourceRows',
  'PageMerge.sources',
  'PageMerge.targetRows?',
  'PageMerge.targetVertices?',
  'ReadValuesOptions.objects?',
  'ReadValuesOptions.shapes?',
  'RebuildPagesOptions.budgetMs?',
  'RowBBoxes.column',
  'RowBBoxes.hasBBox',
  'RowBBoxes.writeBBox',
  'RowDimensions.column',
  'RowDimensions.getDimensions',
  'RowInput.deleted?',
  'RowInput.group?',
  'RowInput.id',
  'RowInput.key',
  'RowInput.values',
  'RowRead.getShape',
  'RowRead.getValue',
  'RowRead.row',
  'RowShape.dimensions',
  'RowShape.form',
  'RowShape.formRow',
  'RowValues.deleted?',
  'RowValues.fields',
  'RowValues.rows',
  'RowValues.selected?',
  'RowValues.shapes?',
  'RowsChange.tables',
  'ShapeValues.byteLength',
  'ShapeValues.dimensions',
  'ShapeValues.formIndex',
  'ShapeValues.formRow',
  'ShapeValues.forms',
  'TableGroupPatch.deleted?',
  'TableGroupPatch.fields',
  'TableGroupPatch.groups',
  'TableGroupPatch.selected?',
  'TableListedView.countGroupMembers',
  'TableListedView.itemCount',
  'TableListedView.listGroupMembers',
  'TableListedView.listItems',
  'TableRowsChange.changedKeys',
  'TableRowsChange.created',
  'TableRowsChange.deleted',
  'TableRowsChange.fields',
  'TableRowsChange.updated',
  'TableScanOptions.batchSize?',
  'TableScanOptions.bbox?',
  'TableScanOptions.order?',
  'TableScanOptions.tableIds?',
  'TableView.countGroupMembers',
  'TableView.getRowBBox',
  'TableView.getVisibleRowsVersion',
  'TableView.itemCount',
  'TableView.listGroupMembers',
  'TableView.listItems',
  'TableView.listRowRefs',
  'TableView.listVisibleRowRefs',
  'TableView.listed',
  'TableView.rowCount',
  'TableView.rowCountWithDeleted',
  'TableView.tableId',
  'Tables.get',
  'Tables.getGroupId',
  'Tables.getGroupKey',
  'Tables.getGroupRef',
  'Tables.getRowId',
  'Tables.getRowRef',
  'Tables.listKeys',
  'Tables.readValues',
  'Tables.scan',
  'TablesOptions.beforeRead?',
  'TablesOptions.columns',
  'TablesOptions.coordinateSystem?',
  'TablesOptions.getStateByte?',
  'TablesOptions.groupColumns?',
  'TablesOptions.hiddenMask?',
  'TablesOptions.onRelease?',
  'TablesOptions.orderFields?',
  'TablesOptions.rowBBoxes?',
  'TablesOptions.rowDimensions?',
  'TablesOptions.rowStateBitCount?',
  'TablesOptions.scheduleIdleWork?',
  'TablesOptions.stringCacheSize?',
  'TablesOptions.unlistedMask?',
  'TablesOptions.valueStates?',
  'TablesOptions.worker?',
  'TablesWorker.build',
  'TablesWorker.merge',
  'TablesWorkerBuildOptions.groups?',
  'TablesWorkerBuildOptions.targetRows?',
  'TablesWorkerBuildOptions.targetVertices?',
  'TablesWrite.emptied',
  'TablesWrite.kept',
  'TablesWrite.rows',
  'TablesWriteOptions.restoreToken?',
  'TablesWriter.addPages',
  'TablesWriter.allocateRowRefs',
  'TablesWriter.clear',
  'TablesWriter.createRestoreToken',
  'TablesWriter.forgetIds',
  'TablesWriter.getRowRefWithDeleted',
  'TablesWriter.rebuildPages',
  'TablesWriter.refreshBBoxes',
  'TablesWriter.release',
  'TablesWriter.setGroupStates',
  'TablesWriter.setRowStates',
  'TablesWriter.writeGroups',
  'TablesWriter.writeRows',
  'ValueStates.columnValues?',
  'ValueStates.groupFlags?',
  'ValueStates.rowFlags?',
];

/** The names of the types a file exports */
function typesOf(file: string): string[] {
  const source = readFileSync(join(import.meta.dirname, file), 'utf8');
  const lists = [...source.matchAll(/export type \{([^}]*)\}/g)].map((match) => match[1]);
  return lists.flatMap((list) => list.split(',').map((name) => name.trim())).filter(Boolean);
}

/** The members of the interfaces the main entry exports, as `MEMBERS` names them */
function membersOf(file: string): string[] {
  const path = join(import.meta.dirname, file);
  const config = ts.readConfigFile(join(import.meta.dirname, '../tsconfig.json'), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    join(import.meta.dirname, '..'),
  );
  const program = ts.createProgram([path], { ...options, noEmit: true });
  const checker = program.getTypeChecker();
  const entry = checker.getSymbolAtLocation(program.getSourceFile(path) as ts.SourceFile);
  const members: string[] = [];
  for (const exported of checker.getExportsOfModule(entry as ts.Symbol)) {
    const symbol =
      exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    if (!(symbol.flags & ts.SymbolFlags.Interface)) continue;
    for (const member of checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol))) {
      const optional = member.flags & ts.SymbolFlags.Optional ? '?' : '';
      members.push(`${exported.name}.${member.name}${optional}`);
    }
  }
  return members.sort();
}

describe('the main entry', () => {
  it('exports these values', () => {
    expect(Object.keys(kasane).sort()).toEqual(VALUES);
  });

  it('exports these types', () => {
    expect(typesOf('index.ts').sort()).toEqual(TYPES);
  });

  it('exports interfaces of these members', () => {
    expect(membersOf('index.ts')).toEqual(MEMBERS);
  }, 60_000);
});
