// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The tables joined to the words of the model: the implementation of the tables (`TablesStore`,
 * with its writer, `TablesWriter`) given the columns of the model, its operations written to them
 * as values of rows and of groups, and what is read of them in the words of the model
 *
 * Only what the tables declare is used: their writer, what lets go of a token, and what the side
 * that draws the rows reads (the items of a table walked in order, where a row is read, the
 * groups). A row is read back as their builder takes it.
 *
 * The shapes are written and read as a shape per row, or, for the subject of the columns
 * (`{ shapes: 'columns' }`), as the values of the `shape` column held as columns: written with
 * points of every dimension (`xyzm`, NaN for a dimension a row does not have), read back with the
 * rows read together.
 */

import type { CoordinateDimensions, Shape, ShapeForm } from '@sakuzu/tabane';
import { byteColumnFromStrings, strideOf } from '@sakuzu/tabane/columns';
import { FreshPageValues } from '../../row-blocks/page-values.js';
import { rowColumnLayoutOf } from '../../row-blocks/row-columns.js';
import { RowDimensionReads } from '../../row-blocks/row-dimensions.js';
import { createPageDataBuilder, type GroupEntry } from '../../row-blocks/row-group-builder.js';
import { pointPlaces } from '../../row-blocks/row-shape.js';
import { rowInputColumnsOf, rowInputOfGroup } from '../../tables/row-group-read.js';
import { createShapeValues, type ShapeValues, type TableColumns } from '../../tables/row-values.js';
import type { StyleTable } from '../../tables/style-table.js';
import { TablesStore } from '../../tables/tables-store.js';
import type { TableGroupField, TableGroupPatch } from '../../tables/tables-writer.js';
import { checkDerived, checkRevision, checkSettled, takeRevisionView } from '../derived-checks.js';
import { dimensionsOfRow, GROUP_HANDLE_BASE, GROUP_IDS, ROW_IDS, TABLE_IDS } from './model.js';
import type {
  ModelItem,
  ModelNewRow,
  ModelOperation,
  ModelRowRead,
  ModelRowValues,
  ModelShape,
  ModelSnapshot,
  ModelSubject,
  ModelUse,
} from './types.js';

/** One of how many operations settled every read of the order is compared after */
const EVERY_ORDER_READ = 16;
/**
 * One of how many operations settled the heavy checks are made after (`DerivedChecks.heavy`: the
 * searches of the boxes, the places of the parts of the deltas made again), as the sweeps of the
 * versions make them every 4 steps
 */
const EVERY_HEAVY = 4;

/** The columns of the rows of every use */
export const MODEL_COLUMNS: TableColumns = Object.freeze({
  shape: 'shape',
  type: Object.freeze({ type: 'value', dictionary: 'page' }),
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  attrs: 'struct',
  hidden: 'flag',
  pinned: 'flag',
});

/** The columns of the groups of every use */
export const MODEL_GROUP_COLUMNS: TableColumns = Object.freeze({ hidden: 'flag', pinned: 'flag' });

/**
 * The bit of the state of a row its flag `hidden` gives, which leaves it out of the orders listed
 */
const UNLISTED_ROW = 1;
/**
 * The bit of the state of a row its flag `pinned` gives, and a group by its flag `hidden` gives its
 * members, which leaves them out of the orders listed
 */
const UNLISTED_SHARED = 2;

/** What a row that does not give a field another row gives holds there: not read, not written */
const NOT_SELECTED = Symbol('not selected');

/**
 * The shape held as columns by a row the shapes are not written to: a form of its own, with a
 * value of every dimension, which most rows do not have (it would be refused if it were checked)
 */
const UNWRITTEN_SHAPE: ModelShape = {
  dims: 'xyzm',
  name: 'unwritten',
  depth: 0,
  points: [99, 99, 99, 99],
};

/** A shape of a row as the tables take one (undefined and null as they are given) */
function shapeGiven(shape: ModelShape | null | undefined): Shape | null | undefined {
  if (!shape) return shape;
  return { name: shape.name, depth: shape.depth, points: shape.points } as Shape;
}

/**
 * The fields of the values of rows a write of the model writes, with the rows each is written to:
 * a field a row gives is written (`undefined` and `null` as they are given); a field some rows do
 * not give selects the rows that give it, and holds a value no field takes for the others (not
 * read, not written)
 */
function fieldsOf(
  rows: ReadonlyArray<{
    readonly parent?: string;
    readonly key?: string;
    readonly values: ModelRowValues;
  }>,
): { fields: Map<string, unknown[]>; selected: Map<string, Uint8Array> } {
  const fields = new Map<string, unknown[]>();
  const selected = new Map<string, Uint8Array>();
  const set = (field: string, i: number, value: unknown): void => {
    let list = fields.get(field);
    if (!list) {
      list = new Array(rows.length).fill(NOT_SELECTED);
      fields.set(field, list);
    }
    list[i] = value;
  };
  rows.forEach(({ parent, key, values }, i) => {
    if (parent !== undefined) set('parent', i, parent);
    if (key !== undefined) set('key', i, key);
    if ('type' in values) set('type', i, values.type);
    if ('shape' in values) set('shape', i, values.shape);
    if ('look' in values) set('look', i, values.look);
    if ('hidden' in values) set('hidden', i, values.hidden);
    if ('pinned' in values) set('pinned', i, values.pinned);
    for (const [k, value] of Object.entries(values.attrs ?? {})) set(`attrs:${k}`, i, value);
  });
  for (const [field, list] of fields) {
    if (!list.includes(NOT_SELECTED)) continue;
    selected.set(
      field,
      Uint8Array.from(list, (value) => (value === NOT_SELECTED ? 0 : 1)),
    );
  }
  return { fields, selected };
}

/**
 * Values of a `shape` column held as columns, of a shape per row (undefined or null for a row
 * without one, -1 in `formIndex`): the forms by their depth and name in the order of their first
 * row, the points of each in `dims`, NaN at a dimension the shape does not have
 *
 * @param pointDims The dimensions the points of the shapes are given in, or those of each shape
 */
export function shapeValuesOf(
  shapes: ReadonlyArray<Shape | null | undefined>,
  pointDims: CoordinateDimensions | readonly CoordinateDimensions[],
  dims: CoordinateDimensions,
): ShapeValues {
  const keys = new Map<string, number>();
  const forms: Array<{
    name: string;
    depth: 0 | 1 | 2 | 3;
    rows: number;
    offsets: number[][];
    points: number[];
  }> = [];
  const formIndex = new Int16Array(shapes.length).fill(-1);
  const formRow = new Int32Array(shapes.length);
  shapes.forEach((shape, i) => {
    if (shape === undefined || shape === null) return;
    const key = `${shape.depth}:${shape.name}`;
    let f = keys.get(key);
    if (f === undefined) {
      f = forms.length;
      keys.set(key, f);
      forms.push({
        name: shape.name,
        depth: shape.depth,
        rows: 0,
        offsets: Array.from({ length: shape.depth }, () => [0]),
        points: [],
      });
    }
    const form = forms[f];
    formIndex[i] = f;
    formRow[i] = form.rows++;
    const places = pointPlaces(typeof pointDims === 'string' ? pointDims : pointDims[i], dims);
    const add = (value: unknown, level: number): void => {
      if (level === form.depth) {
        const point = value as readonly number[];
        for (const place of places) {
          form.points.push(place >= 0 ? point[place] : Number.NaN);
        }
        return;
      }
      const list = value as readonly unknown[];
      const offsets = form.offsets[level];
      offsets.push(offsets[offsets.length - 1] + list.length);
      for (const inner of list) add(inner, level + 1);
    };
    add(shape.points, 0);
  });
  return createShapeValues({
    dimensions: dims,
    forms: forms.map(
      (form): ShapeForm => ({
        name: form.name,
        depth: form.depth,
        rows: form.rows,
        offsets: form.offsets.map((o) => Int32Array.from(o)),
        points: Float64Array.from(form.points),
      }),
    ),
    formIndex,
    formRow,
  });
}

/**
 * The shape of each row of values of a `shape` column held as columns (null for a row of none),
 * as points of the dimensions of the row, as a shape per row is read
 *
 * @param dims The dimensions of each row (those of the values when omitted)
 * @throws When a point holds a value of a dimension its row does not have
 */
export function shapesOfValues(
  values: ShapeValues,
  dims?: readonly CoordinateDimensions[],
): Array<Shape | null> {
  const stride = strideOf(values.dimensions);
  const out: Array<Shape | null> = [];
  for (let i = 0; i < values.formIndex.length; i++) {
    const f = values.formIndex[i];
    if (f < 0) {
      out.push(null);
      continue;
    }
    const form = values.forms[f];
    const places = pointPlaces(values.dimensions, dims?.[i] ?? values.dimensions);
    const nest = (from: number, to: number, level: number): unknown[] => {
      const list: unknown[] = [];
      for (let k = from; k < to; k++) list.push(entry(k, level));
      return list;
    };
    const entry = (k: number, level: number): unknown => {
      if (level === form.depth) {
        const point = Array.from(form.points.subarray(k * stride, (k + 1) * stride));
        point.forEach((value, at) => {
          if (Number.isNaN(value) || places.includes(at)) return;
          throw new Error(`the row ${i} has a value of a dimension it does not have`);
        });
        return places.map((place) => (place >= 0 ? point[place] : Number.NaN));
      }
      const o = form.offsets[level];
      return nest(o[k], o[k + 1], level + 1);
    };
    out.push({
      name: form.name,
      depth: form.depth,
      points: entry(values.formRow[i], 0),
    } as Shape);
  }
  return out;
}

/** How the subject writes and reads the shapes */
export interface SubjectOptions {
  /** As a shape per row (`'values'`, the default), or as columns (`'columns'`) */
  readonly shapes?: 'values' | 'columns';
}

/**
 * The tables of a use, joined to the model
 */
export function tablesSubject(use: ModelUse, options: SubjectOptions = {}): ModelSubject {
  const asColumns = options.shapes === 'columns';
  const rowDimensions = use.dimensions ? { rowDimensions: use.dimensions } : {};
  const released: string[] = [];
  const idOfHandle = new Map<number, string>();
  const store = new TablesStore({
    columns: MODEL_COLUMNS,
    groupColumns: MODEL_GROUP_COLUMNS,
    orderFields: use.relocating,
    ...rowDimensions,
    // The orders listed: a row left out by its flag `hidden`, and a bit a row holds by its flag
    // `pinned` that a group gives its members by its flag `hidden` (a group left out of the items
    // whose members may hold the bit already)
    unlistedMask: UNLISTED_ROW | UNLISTED_SHARED,
    valueStates: {
      rowFlags: [
        { column: 'hidden', mask: UNLISTED_ROW },
        { column: 'pinned', mask: UNLISTED_SHARED },
      ],
      groupFlags: [{ column: 'hidden', mask: UNLISTED_SHARED }],
    },
    onRelease: (handles) => {
      for (const handle of handles) released.push(idOfHandle.get(handle) ?? `#${handle}`);
    },
  });
  const layout = rowColumnLayoutOf(MODEL_COLUMNS);
  const columns = rowInputColumnsOf(
    layout,
    use.dimensions ? new RowDimensionReads(use.dimensions, layout) : null,
  );
  const tokens: number[] = [];
  /**
   * The values of rows of a write: its shapes as columns for the subject of the columns (a row
   * not selected given a shape of its own, which is not written), and the rows each field selected
   * is written to
   */
  const valuesOf = (
    handles: Int32Array,
    { fields, selected }: { fields: Map<string, unknown[]>; selected: Map<string, Uint8Array> },
  ) => {
    const chosen = selected.size > 0 ? { selected } : {};
    const given = fields
      .get('shape')
      ?.map((shape) => (shape === NOT_SELECTED ? UNWRITTEN_SHAPE : shape)) as
      | Array<ModelShape | null | undefined>
      | undefined;
    if (!given) return { rows: handles, fields, ...chosen };
    const shapes = given.map(shapeGiven);
    if (!asColumns) {
      fields.set('shape', shapes);
      return { rows: handles, fields, ...chosen };
    }
    fields.delete('shape');
    const dims = given.map((shape) => shape?.dims ?? 'xy');
    return {
      rows: handles,
      fields,
      shapes: new Map([['shape', shapeValuesOf(shapes, dims, 'xyzm')]]),
      ...chosen,
    };
  };
  let kept: boolean | null = null;
  /** What the revision changes with, before the operation applied last */
  let before = takeRevisionView(store);
  /**
   * The operations settled: every read of the order is compared after one of every
   * `EVERY_ORDER_READ` (and once the versions went in), numbers and windows of it after the others
   * (`DerivedChecks.orders`), and the heavy checks made after one of every `EVERY_HEAVY`
   */
  let settled = 0;

  const handlesOf = (ids: readonly string[]): Int32Array => {
    const handles = store.allocateRowRefs(byteColumnFromStrings([...ids]));
    handles.forEach((handle, i) => {
      idOfHandle.set(handle, ids[i]);
    });
    return handles;
  };
  const tokenOf = (token: number | null): number | undefined => {
    if (token === null) return undefined;
    tokens[token] ??= store.createRestoreToken();
    return tokens[token];
  };
  const writeGroups = (patch: TableGroupPatch, token?: number): void => {
    kept = store.writeGroups(patch, token === undefined ? {} : { restoreToken: token }).kept;
  };
  const groupFields = (entries: ReadonlyArray<readonly [string, unknown]>) =>
    new Map(entries.map(([field, value]) => [field as TableGroupField, [value]]));

  const addBlock = (table: string, rows: readonly ModelNewRow[]): void => {
    const groups: GroupEntry[] = [];
    for (const id of GROUP_IDS) {
      const handle = store.groups.handleOfId(id);
      if (handle >= 0 && store.groups.tableOf(handle) === table) {
        groups.push({ group: handle, id, key: store.groups.orderOf(handle) ?? '' });
      }
    }
    const builder = createPageDataBuilder({
      columns: MODEL_COLUMNS,
      groups,
      ...rowDimensions,
      targetRows: 2,
    });
    for (const row of rows) {
      const group = store.groups.handleOfId(row.parent);
      builder.addRow({
        id: row.id,
        key: row.key,
        ...(group >= 0 ? { group } : {}),
        values: {
          type: row.values.type,
          shape: shapeGiven(row.values.shape),
          look: row.values.look,
          attrs: row.values.attrs,
          hidden: row.values.hidden,
          pinned: row.values.pinned,
        },
      });
    }
    kept = store.addPages(table, builder.finish()).kept;
    for (const row of rows) {
      const found = store.getRowRefWithDeleted(row.id);
      if (found) idOfHandle.set(found.row, row.id);
    }
  };

  return {
    apply(operation: ModelOperation): void {
      before = takeRevisionView(store);
      switch (operation.kind) {
        case 'createRows': {
          // Written without their deletion: a deleted row is made again of what it is written
          const handles = handlesOf(operation.rows.map(({ id }) => id));
          kept = store.writeRows(valuesOf(handles, fieldsOf(operation.rows))).kept;
          return;
        }
        case 'addBlock':
          addBlock(operation.table, operation.rows);
          return;
        case 'writeRow': {
          const handles = handlesOf([operation.id]);
          kept = store.writeRows({
            ...valuesOf(handles, fieldsOf([operation])),
            ...(operation.deleted && { deleted: Uint8Array.of(1) }),
          }).kept;
          return;
        }
        case 'writeRows': {
          // One write: each row the fields of its own, the rows written deleted kept deleted
          const handles = handlesOf(operation.rows.map(({ id }) => id));
          const deleted = operation.rows.some((row) => row.deleted)
            ? Uint8Array.from(operation.rows, (row) => (row.deleted ? 1 : 0))
            : undefined;
          kept = store.writeRows({
            ...valuesOf(handles, fieldsOf(operation.rows)),
            ...(deleted && { deleted }),
          }).kept;
          return;
        }
        case 'deleteRows': {
          const handles = handlesOf(operation.ids);
          const token = tokenOf(operation.token);
          kept = store.writeRows(
            { rows: handles, fields: new Map(), deleted: new Uint8Array(handles.length).fill(1) },
            token === undefined ? {} : { restoreToken: token },
          ).kept;
          return;
        }
        case 'restoreRows': {
          const handles = handlesOf(operation.ids);
          const values = operation.values ?? {};
          kept = store.writeRows({
            ...valuesOf(handles, fieldsOf(operation.ids.map(() => ({ values })))),
            deleted: new Uint8Array(handles.length),
          }).kept;
          return;
        }
        case 'release':
          store.release(tokens[operation.token]);
          return;
        case 'forget': {
          const handles = operation.ids.map((id) => store.getRowRefWithDeleted(id)?.row ?? -1);
          store.forgetIds(Int32Array.from(handles.filter((handle) => handle >= 0)));
          return;
        }
        case 'createGroup':
          writeGroups({
            groups: Int32Array.of(operation.handle),
            fields: groupFields([
              ['id', operation.id],
              ['key', operation.key],
              ['parent', operation.table],
              ['hidden', operation.flags.hidden],
              ['pinned', operation.flags.pinned],
            ]),
          });
          return;
        case 'writeGroup':
        case 'writeGroups': {
          // One write: each group the fields of its own, a field selecting the groups it is given
          const list = operation.kind === 'writeGroup' ? [operation] : operation.groups;
          const fields = new Map<TableGroupField, unknown[]>();
          const set = (field: string, g: number, value: unknown): void => {
            let values = fields.get(field);
            if (!values) {
              values = new Array(list.length).fill(NOT_SELECTED);
              fields.set(field, values);
            }
            values[g] = value;
          };
          list.forEach((write, g) => {
            if (write.key !== undefined) set('key', g, write.key);
            if (write.table !== undefined) set('parent', g, write.table);
            for (const [flag, value] of Object.entries(write.flags ?? {})) set(flag, g, value);
          });
          const selected = new Map<TableGroupField, Uint8Array>();
          for (const [field, values] of fields) {
            if (!values.includes(NOT_SELECTED)) continue;
            selected.set(
              field,
              Uint8Array.from(values, (value) => (value === NOT_SELECTED ? 0 : 1)),
            );
          }
          writeGroups({
            groups: Int32Array.from(list, (write) => write.handle),
            fields,
            ...(selected.size > 0 && { selected }),
          });
          return;
        }
        case 'deleteGroup':
          writeGroups(
            {
              groups: Int32Array.of(operation.handle),
              fields: new Map(),
              deleted: Uint8Array.of(1),
            },
            tokenOf(operation.token),
          );
          return;
        case 'restoreGroup':
          writeGroups({
            groups: Int32Array.of(operation.handle),
            fields: new Map(),
            deleted: Uint8Array.of(0),
          });
          return;
      }
    },
    settle(): void {
      const every = settled % EVERY_ORDER_READ === 0;
      const heavy = settled % EVERY_HEAVY === 0;
      settled++;
      checkRevision(before, store);
      checkDerived(store, { heavy, orders: every ? 'every' : 'sampled' });
      store.addQueuedPages();
      store.flushVersions();
      if (store.hasPendingWork) throw new Error('work is left once the versions are flushed');
      // Once the versions went in: every read of the order after one of every `EVERY_ORDER_READ`
      checkDerived(store, { heavy, orders: every ? 'every' : 'none' });
      checkSettled(store);
    },
    read(): ModelSnapshot {
      const groups = store.groups;
      const tables: Record<string, ModelItem[]> = {};
      for (const table of TABLE_IDS) {
        const items: ModelItem[] = [];
        const walk = store.walkItems(table);
        for (
          let code = walk?.bottom(-1) ?? null;
          walk && code !== null;
          code = walk.above(code, -1)
        ) {
          if ((code & 1) === 0) {
            items.push({ row: store.ids.idOf(code >> 1) ?? `#${code >> 1}` });
          } else {
            const group = code >> 1;
            items.push({
              group: groups.idOf(group) ?? `#${group}`,
              members: walk.members(group).map((handle) => store.ids.idOf(handle) ?? `#${handle}`),
            });
          }
        }
        tables[table] = items;
      }
      const rows: Record<string, ModelRowRead | 'deleted' | 'none'> = {};
      // The subject of the columns reads the shapes of every row together
      const shapeOf = new Map<string, Shape | null>();
      if (asColumns) {
        const ids = ROW_IDS.filter((id) => store.getRowRefWithDeleted(id)?.deleted === false);
        const handles = Int32Array.from(ids, (id) => store.getRowRefWithDeleted(id)?.row ?? -1);
        const read = store.readValues(handles, ['shape'], { shapes: 'columns' });
        const values = read.shapes?.get('shape');
        if (!values) throw new Error('the shapes are not read as columns');
        const by = use.dimensions?.column;
        const held = by ? store.readValues(handles, [by]).fields.get(by) : undefined;
        const dims = ids.map((_, i) =>
          by ? dimensionsOfRow(use, { [by]: held?.[i] }) : ('xy' as const),
        );
        shapesOfValues(values, dims).forEach((shape, i) => {
          shapeOf.set(ids[i], shape);
        });
      }
      for (const id of ROW_IDS) {
        const found = store.getRowRefWithDeleted(id);
        if (!found) rows[id] = 'none';
        else if (found.deleted) rows[id] = 'deleted';
        else {
          const place = store.placeOf(found.row);
          if (!place) {
            rows[id] = 'none';
            continue;
          }
          const input = rowInputOfGroup(
            columns,
            store.styles as StyleTable,
            place.group,
            place.row,
            new FreshPageValues('own'),
          );
          const group = input.group ?? -1;
          const shape = asColumns ? shapeOf.get(id) : (input.values.shape as Shape | null);
          const dims = dimensionsOfRow(use, input.values);
          rows[id] = {
            table: place.table.tableId,
            group: group >= 0 ? (groups.idOf(group) ?? `#${group}`) : null,
            key: input.key,
            type: input.values.type,
            shape: shape ? { ...shape, dims } : null,
            look: input.values.look,
            attrs: input.values.attrs as Record<string, unknown>,
            hidden: input.values.hidden === true,
            pinned: input.values.pinned === true,
          };
        }
      }
      const held: Record<string, { table: string; key: string; hidden: boolean; pinned: boolean }> =
        {};
      const hiddenBit = groups.flagBitOf('hidden');
      const pinnedBit = groups.flagBitOf('pinned');
      for (const id of GROUP_IDS) {
        const handle = GROUP_HANDLE_BASE + GROUP_IDS.indexOf(id);
        if (!groups.has(handle)) continue;
        const flags = groups.flagsOf(handle);
        held[id] = {
          table: groups.tableOf(handle) ?? '',
          key: groups.orderOf(handle) ?? '',
          hidden: (flags & hiddenBit) !== 0,
          pinned: (flags & pinnedBit) !== 0,
        };
      }
      // The keys of the struct column, as the reading side lists them
      const attrKeys = store.listKeys('attrs').sort();
      return { tables, rows, groups: held, attrKeys, released: [...released], kept };
    },
  };
}
