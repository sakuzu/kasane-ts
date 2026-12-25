// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The reference model of the tables: what a write of rows and of groups means, as plainly as it
 * can be said
 *
 * A table holds rows; a row is placed by its parent (the table, or a group of the table) and its
 * key. The items of a table are its rows outside a group and its groups that hold a row not
 * deleted, in the order of their keys, then of their ids; the members of a group are in the order
 * of their keys, then of their ids. A row holds a value of a column or none: a value written is
 * written, and `undefined` takes it off (so does `null` for the shape and the flags; it is a value
 * of the type and of the look). A row deleted is kept by the token it was deleted with, until the
 * token is let go of: written not deleted, it comes back as it was, with the values written over;
 * written deleted, it stays deleted with them. A row nothing keeps can be forgotten, and its id is
 * then new again; a deleted row written without its deletion is made again of what it is written
 * (its parent and its key at least), and no token keeps it any more.
 */

import type { CoordinateDimensions } from '@sakuzu/tabane';
import type {
  ModelDepth,
  ModelGroupRead,
  ModelItem,
  ModelNewRow,
  ModelOperation,
  ModelRowRead,
  ModelRowValues,
  ModelShape,
  ModelSnapshot,
  ModelStep,
  ModelUse,
  ModelWriteField,
} from './types.js';

/** The tables a sequence uses */
export const TABLE_IDS: readonly string[] = ['t0', 't1', 't2'];

/** The ids of the rows a sequence uses */
export const ROW_IDS: readonly string[] = Array.from({ length: 24 }, (_, i) => `r${i}`);

/** The ids of the groups a sequence uses, and their handles */
export const GROUP_IDS: readonly string[] = Array.from({ length: 6 }, (_, i) => `g${i}`);
export const GROUP_HANDLE_BASE = 1000;

/** The names of the forms of the shapes, by depth */
const FORM_NAMES: readonly string[] = ['dot', 'path', 'area', 'areas'];

/** The types of the rows */
const TYPES: readonly string[] = ['plain', 'note', 'mark'];

/** The keys of the `keyed` column */
const ATTR_KEYS: readonly string[] = ['w', 'h', 'n', 's'];

/** The letters the keys of the order are made of */
const KEY_LETTERS = 'abc';

/** The dimensions of a row of a use, by the values it holds */
export function dimensionsOfRow(
  use: ModelUse,
  row: { readonly type?: unknown; readonly look?: unknown },
): CoordinateDimensions {
  return use.dimensions ? use.dimensions.getDimensions(row[use.dimensions.column]) : 'xy';
}

/** Numbers from 0 to 1 made from a seed (mulberry32) */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What values are made from: a seed */
class Values {
  private readonly random: () => number;
  constructor(seed: number) {
    this.random = seededRandom(seed);
  }

  int(n: number): number {
    return Math.floor(this.random() * n);
  }

  key(): string {
    const length = 1 + this.int(2);
    let key = '';
    for (let i = 0; i < length; i++) key += KEY_LETTERS[this.int(KEY_LETTERS.length)];
    return key;
  }

  type(): string {
    return TYPES[this.int(TYPES.length)];
  }

  /** A point: a value of each dimension, now and then none (NaN) past the first two */
  point(dims: CoordinateDimensions): number[] {
    return Array.from({ length: dims.length }, (_, k) =>
      k > 1 && this.int(5) === 0 ? Number.NaN : (this.int(41) - 20) / 2,
    );
  }

  list(dims: CoordinateDimensions): number[][] {
    return Array.from({ length: 1 + this.int(3) }, () => this.point(dims));
  }

  /** A shape of a row of the dimensions */
  shape(dims: CoordinateDimensions): ModelShape {
    const depth = this.int(4) as ModelDepth;
    const points =
      depth === 0
        ? this.point(dims)
        : depth === 1
          ? this.list(dims)
          : depth === 2
            ? Array.from({ length: 1 + this.int(2) }, () => this.list(dims))
            : Array.from({ length: 1 + this.int(2) }, () =>
                Array.from({ length: 1 + this.int(2) }, () => this.list(dims)),
              );
    return { dims, name: FORM_NAMES[depth], depth, points };
  }

  /** A look: an object, or now and then the value null */
  look(): Record<string, unknown> | null {
    const r = this.int(4);
    if (r === 0) return {};
    if (r === 1) return { tone: this.int(3) };
    if (r === 2) return { tone: this.int(3), line: 'thin' };
    return null;
  }

  /** What lowers a flag: false, or no value (`undefined`, `null`) */
  lowered(): false | null | undefined {
    const r = this.int(3);
    return r === 0 ? false : r === 1 ? null : undefined;
  }

  attrValue(): unknown {
    const r = this.int(4);
    if (r === 0) return this.int(100);
    if (r === 1) return `v${this.int(5)}`;
    if (r === 2) return this.int(2) === 0;
    return null;
  }

  attrs(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of ATTR_KEYS) if (this.int(3) === 0) out[key] = this.attrValue();
    return out;
  }
}

/** The order of two strings by their code points (the order of their UTF-8 bytes) */
function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface RowState {
  status: 'live' | 'deleted' | 'none';
  table: string;
  group: string | null;
  key: string;
  /** The type (undefined for none) */
  type: unknown;
  shape: ModelShape | null;
  /** The look (undefined for none) */
  look: unknown;
  attrs: Record<string, unknown>;
  hidden: boolean;
  pinned: boolean;
  /** The token that keeps it deleted (null for none) */
  keptBy: number | null;
}

interface GroupState {
  status: 'live' | 'deleted' | 'none';
  table: string;
  key: string;
  hidden: boolean;
  pinned: boolean;
  keptBy: number | null;
}

/**
 * The model of the tables
 */
export class TablesModel {
  private readonly rows = new Map<string, RowState>();
  private readonly groups = new Map<string, GroupState>();
  /** The rows and the groups each token was given to keep, in the order they were deleted */
  private readonly tokenRows: string[][] = [];
  private readonly tokenGroups: string[][] = [];
  /** The tokens not let go of */
  private readonly liveTokens = new Set<number>();
  private readonly released: string[] = [];
  private kept: boolean | null = null;

  constructor(readonly use: ModelUse) {}

  private rowOf(id: string): RowState | undefined {
    return this.rows.get(id);
  }

  private statusOf(id: string): RowState['status'] {
    return this.rows.get(id)?.status ?? 'none';
  }

  private groupStatusOf(id: string): GroupState['status'] {
    return this.groups.get(id)?.status ?? 'none';
  }

  private liveGroups(): string[] {
    return GROUP_IDS.filter((id) => this.groupStatusOf(id) === 'live');
  }

  /** The parents a row can be given: the tables, and the groups not deleted */
  private parents(): string[] {
    return [...TABLE_IDS, ...this.liveGroups()];
  }

  /** Whether a group is named by a row the tables still hold */
  private named(group: string): boolean {
    for (const row of this.rows.values()) {
      if (row.status !== 'none' && row.group === group) return true;
    }
    return false;
  }

  /** A new row: now and then without a type, a shape or a look (it holds none of them then) */
  private newRow(id: string, parent: string, values: Values): ModelNewRow {
    const key = values.key();
    const type = values.int(6) === 0 ? undefined : values.type();
    const look = values.int(5) === 0 ? undefined : values.look();
    const dims = dimensionsOfRow(this.use, { type, look });
    const shape = values.int(6) === 0 ? undefined : values.shape(dims);
    return {
      id,
      parent,
      key,
      values: {
        ...(type !== undefined && { type }),
        ...(shape !== undefined && { shape }),
        ...(look !== undefined && { look }),
        attrs: values.attrs(),
        hidden: values.int(4) === 0,
        pinned: values.int(4) === 0,
      },
    };
  }

  /**
   * The write of a value the dimensions of a row may be read from: a row that has a shape and is
   * given other dimensions is given a shape of them too (now and then its shape is taken off)
   */
  private writeOfValue(
    id: string,
    row: RowState,
    written: ModelRowValues,
    values: Values,
  ): ModelOperation & { readonly kind: 'writeRow' } {
    const dims = dimensionsOfRow(this.use, { type: row.type, look: row.look, ...written });
    if (!row.shape || dims === row.shape.dims) return { kind: 'writeRow', id, values: written };
    const shape = values.int(6) === 0 ? null : values.shape(dims);
    return { kind: 'writeRow', id, values: { ...written, shape } };
  }

  /** The write of a field of a row (null when it cannot be done) */
  private writeOf(
    id: string,
    row: RowState,
    field: ModelWriteField,
    values: Values,
  ): (ModelOperation & { readonly kind: 'writeRow' }) | null {
    switch (field) {
      case 'shape':
        return {
          kind: 'writeRow',
          id,
          values: { shape: values.shape(dimensionsOfRow(this.use, row)) },
        };
      case 'unshape':
        return { kind: 'writeRow', id, values: { shape: values.int(2) === 0 ? null : undefined } };
      case 'look':
        return this.writeOfValue(id, row, { look: values.look() }, values);
      case 'unlook':
        return this.writeOfValue(id, row, { look: undefined }, values);
      case 'type':
        return this.writeOfValue(id, row, { type: values.type() }, values);
      case 'untype':
        return this.writeOfValue(id, row, { type: undefined }, values);
      case 'key':
        return { kind: 'writeRow', id, key: values.key(), values: {} };
      case 'parent': {
        const parents = this.parents();
        return {
          kind: 'writeRow',
          id,
          parent: parents[values.int(parents.length)],
          values: {},
        };
      }
      case 'flag': {
        const hidden = values.int(2) === 0;
        const now = hidden ? row.hidden : row.pinned;
        const next = now ? values.lowered() : true;
        return { kind: 'writeRow', id, values: hidden ? { hidden: next } : { pinned: next } };
      }
      case 'attr':
        return {
          kind: 'writeRow',
          id,
          values: { attrs: { [ATTR_KEYS[values.int(ATTR_KEYS.length)]]: values.attrValue() } },
        };
      case 'unattr': {
        const keys = Object.keys(row.attrs);
        const key = keys.length > 0 ? keys[values.int(keys.length)] : ATTR_KEYS[values.int(4)];
        return { kind: 'writeRow', id, values: { attrs: { [key]: undefined } } };
      }
    }
  }

  /** The operation a step is now (null when it cannot be done) */
  resolve(step: ModelStep): ModelOperation | null {
    switch (step.kind) {
      case 'create': {
        const id = ROW_IDS[step.row % ROW_IDS.length];
        const row = this.rowOf(id);
        // A new row, or one deleted (made again from nothing; a token that kept it keeps it no
        // more)
        if (row && row.status !== 'deleted' && row.status !== 'none') return null;
        const parents = this.parents();
        const values = new Values(step.seed);
        return {
          kind: 'createRows',
          rows: [this.newRow(id, parents[step.parent % parents.length], values)],
        };
      }
      case 'addBlock': {
        const table = TABLE_IDS[step.table % TABLE_IDS.length];
        const values = new Values(step.seed);
        const free = ROW_IDS.filter((id) => this.statusOf(id) === 'none');
        if (free.length === 0) return null;
        const groups = this.liveGroups().filter((g) => this.groups.get(g)?.table === table);
        const parents = [table, ...groups];
        const start = values.int(free.length);
        const ids = [...free.slice(start), ...free.slice(0, start)].slice(0, 1 + (step.rows % 4));
        const rows = ids.map((id) => this.newRow(id, parents[values.int(parents.length)], values));
        return { kind: 'addBlock', table, rows };
      }
      case 'write': {
        const live = ROW_IDS.filter((id) => this.statusOf(id) === 'live');
        if (live.length === 0) return null;
        const id = live[step.row % live.length];
        return this.writeOf(id, this.rowOf(id) as RowState, step.field, new Values(step.seed));
      }
      case 'writeDeleted': {
        // A row a token keeps holds its place while it is deleted
        const kept = ROW_IDS.filter((id) => {
          const row = this.rowOf(id);
          return row?.status === 'deleted' && row.keptBy !== null;
        });
        if (kept.length === 0) return null;
        const id = kept[step.row % kept.length];
        const values = new Values(step.seed);
        const write = this.writeOf(id, this.rowOf(id) as RowState, step.field, values);
        return write && { ...write, deleted: true };
      }
      case 'writeMany': {
        // Each write of a row of its own, made as one write
        const rows: Array<ModelOperation & { readonly kind: 'writeRow' }> = [];
        const named = new Set<string>();
        for (const write of step.writes) {
          const one = this.resolve({
            kind: write.deleted ? 'writeDeleted' : 'write',
            row: write.row,
            field: write.field,
            seed: write.seed,
          });
          if (one?.kind !== 'writeRow' || named.has(one.id)) continue;
          named.add(one.id);
          rows.push(one);
        }
        return rows.length === 0 ? null : { kind: 'writeRows', rows };
      }
      case 'delete': {
        const live = ROW_IDS.filter((id) => this.statusOf(id) === 'live');
        if (live.length === 0) return null;
        const ids = [...new Set(step.rows.map((r) => live[r % live.length]))];
        return { kind: 'deleteRows', ids, token: step.keep ? this.tokenRows.length : null };
      }
      case 'restore': {
        const tokens = [...this.liveTokens].filter((token) =>
          this.tokenRows[token].some((id) => this.rowOf(id)?.keptBy === token),
        );
        if (tokens.length === 0) return null;
        const token = tokens[step.token % tokens.length];
        const ids = this.tokenRows[token].filter((id) => this.rowOf(id)?.keptBy === token);
        // Now and then with values written over
        const values = new Values(step.seed);
        const r = values.int(4);
        if (r === 0) return { kind: 'restoreRows', ids, values: { attrs: values.attrs() } };
        if (r === 1) {
          // The rows are given one shape: when they are of one dimensions, it may have points
          const look = values.look();
          const [dims, ...others] = new Set(
            ids.map((id) => dimensionsOfRow(this.use, { type: this.rowOf(id)?.type, look })),
          );
          const shape = values.int(2) === 0 && others.length === 0 ? values.shape(dims) : undefined;
          return { kind: 'restoreRows', ids, values: { shape, look } };
        }
        return { kind: 'restoreRows', ids };
      }
      case 'release': {
        const tokens = [...this.liveTokens];
        if (tokens.length === 0) return null;
        return { kind: 'release', token: tokens[step.token % tokens.length] };
      }
      case 'forget': {
        const loose = ROW_IDS.filter((id) => {
          const row = this.rowOf(id);
          return row?.status === 'deleted' && row.keptBy === null;
        });
        if (loose.length === 0) return null;
        return { kind: 'forget', ids: [...new Set(step.rows.map((r) => loose[r % loose.length]))] };
      }
      case 'createGroup': {
        const id = GROUP_IDS[step.group % GROUP_IDS.length];
        if (this.groupStatusOf(id) !== 'none') return null;
        const values = new Values(step.seed);
        return {
          kind: 'createGroup',
          id,
          handle: GROUP_HANDLE_BASE + GROUP_IDS.indexOf(id),
          table: TABLE_IDS[step.table % TABLE_IDS.length],
          key: values.key(),
          flags: { hidden: values.int(4) === 0, pinned: values.int(4) === 0 },
        };
      }
      case 'writeGroup': {
        const live = this.liveGroups();
        if (live.length === 0) return null;
        const id = live[step.group % live.length];
        const group = this.groups.get(id) as GroupState;
        const handle = GROUP_HANDLE_BASE + GROUP_IDS.indexOf(id);
        const values = new Values(step.seed);
        switch (step.field) {
          case 'key':
            return { kind: 'writeGroup', id, handle, key: values.key() };
          case 'parent':
            return {
              kind: 'writeGroup',
              id,
              handle,
              table: TABLE_IDS[values.int(TABLE_IDS.length)],
            };
          case 'flag':
            return values.int(2) === 0
              ? { kind: 'writeGroup', id, handle, flags: { hidden: !group.hidden } }
              : { kind: 'writeGroup', id, handle, flags: { pinned: !group.pinned } };
        }
        return null;
      }
      case 'writeGroupMany': {
        // Each write of a group of its own, made as one write
        const groups: Array<ModelOperation & { readonly kind: 'writeGroup' }> = [];
        const named = new Set<string>();
        for (const write of step.writes) {
          const one = this.resolve({ kind: 'writeGroup', ...write });
          if (one?.kind !== 'writeGroup' || named.has(one.id)) continue;
          named.add(one.id);
          groups.push(one);
        }
        return groups.length === 0 ? null : { kind: 'writeGroups', groups };
      }
      case 'deleteGroup': {
        // A group no row names: what is done of the rows of a group deleted is the user's
        const free = this.liveGroups().filter((id) => !this.named(id));
        if (free.length === 0) return null;
        const id = free[step.group % free.length];
        return {
          kind: 'deleteGroup',
          id,
          handle: GROUP_HANDLE_BASE + GROUP_IDS.indexOf(id),
          token: step.keep ? this.tokenRows.length : null,
        };
      }
      case 'restoreGroup': {
        const kept = GROUP_IDS.filter((id) => {
          const group = this.groups.get(id);
          return group?.status === 'deleted' && group.keptBy !== null;
        });
        if (kept.length === 0) return null;
        const id = kept[step.token % kept.length];
        return { kind: 'restoreGroup', id, handle: GROUP_HANDLE_BASE + GROUP_IDS.indexOf(id) };
      }
    }
  }

  /** Places a row by its parent */
  private place(row: { table: string; group: string | null }, parent: string): void {
    const group = this.groups.get(parent);
    if (group && GROUP_IDS.includes(parent)) {
      row.table = group.table;
      row.group = parent;
    } else {
      row.table = parent;
      row.group = null;
    }
  }

  /** Writes the values given (a key there is written, `undefined` taking the value off) */
  private writeValues(row: RowState, values: ModelRowValues): void {
    if ('type' in values) row.type = values.type;
    if ('shape' in values) row.shape = values.shape ?? null;
    if ('look' in values) row.look = values.look;
    if ('hidden' in values) row.hidden = values.hidden === true;
    if ('pinned' in values) row.pinned = values.pinned === true;
    for (const [key, value] of Object.entries(values.attrs ?? {})) {
      if (value === undefined) delete row.attrs[key];
      else row.attrs[key] = value;
    }
  }

  /** Writes a row (one a token keeps deleted, written deleted, stays deleted with the values) */
  private writeRow(operation: ModelOperation & { readonly kind: 'writeRow' }): void {
    const row = this.rowOf(operation.id) as RowState;
    if (operation.parent !== undefined) this.place(row, operation.parent);
    if (operation.key !== undefined) row.key = operation.key;
    this.writeValues(row, operation.values);
    this.kept = false;
  }

  /** Writes a group: the rows of a group given another table go with it */
  private writeGroup(operation: ModelOperation & { readonly kind: 'writeGroup' }): void {
    const group = this.groups.get(operation.id) as GroupState;
    if (operation.key !== undefined) group.key = operation.key;
    if (operation.flags?.hidden !== undefined) group.hidden = operation.flags.hidden;
    if (operation.flags?.pinned !== undefined) group.pinned = operation.flags.pinned;
    if (operation.table !== undefined) {
      group.table = operation.table;
      for (const row of this.rows.values()) {
        if (row.status !== 'none' && row.group === operation.id) row.table = operation.table;
      }
    }
    this.kept = false;
  }

  private newToken(token: number | null): void {
    if (token === null) return;
    this.tokenRows[token] = [];
    this.tokenGroups[token] = [];
    this.liveTokens.add(token);
  }

  /** Does an operation */
  apply(operation: ModelOperation): void {
    switch (operation.kind) {
      case 'createRows':
      case 'addBlock': {
        for (const { id, parent, key, values } of operation.rows) {
          // A row made again starts from nothing (and no token keeps it any more)
          const row: RowState = {
            status: 'live',
            table: '',
            group: null,
            key,
            type: undefined,
            shape: null,
            look: undefined,
            attrs: {},
            hidden: false,
            pinned: false,
            keptBy: null,
          };
          this.place(row, parent);
          this.writeValues(row, values);
          this.rows.set(id, row);
        }
        this.kept = false;
        return;
      }
      case 'writeRow': {
        this.writeRow(operation);
        return;
      }
      case 'writeRows': {
        // The rows are others: each is written as if alone
        for (const write of operation.rows) this.writeRow(write);
        return;
      }
      case 'deleteRows': {
        this.newToken(operation.token);
        for (const id of operation.ids) {
          const row = this.rowOf(id) as RowState;
          row.status = 'deleted';
          row.keptBy = operation.token;
          if (operation.token !== null) this.tokenRows[operation.token].push(id);
        }
        this.kept = operation.token !== null && operation.ids.length > 0;
        return;
      }
      case 'restoreRows': {
        for (const id of operation.ids) {
          const row = this.rowOf(id) as RowState;
          row.status = 'live';
          row.keptBy = null;
          this.writeValues(row, operation.values ?? {});
        }
        this.kept = false;
        return;
      }
      case 'release': {
        const token = operation.token;
        this.liveTokens.delete(token);
        for (const id of this.tokenRows[token]) {
          const row = this.rowOf(id);
          if (row?.keptBy !== token) continue;
          row.keptBy = null;
          this.released.push(id);
        }
        for (const id of this.tokenGroups[token]) {
          const group = this.groups.get(id);
          if (group?.keptBy !== token) continue;
          group.keptBy = null;
          // A group deleted that no row names is taken out
          group.status = 'none';
        }
        return;
      }
      case 'forget': {
        for (const id of operation.ids) {
          const row = this.rowOf(id) as RowState;
          row.status = 'none';
        }
        return;
      }
      case 'createGroup': {
        this.groups.set(operation.id, {
          status: 'live',
          table: operation.table,
          key: operation.key,
          hidden: operation.flags.hidden,
          pinned: operation.flags.pinned,
          keptBy: null,
        });
        this.kept = false;
        return;
      }
      case 'writeGroup': {
        this.writeGroup(operation);
        return;
      }
      case 'writeGroups': {
        for (const write of operation.groups) this.writeGroup(write);
        return;
      }
      case 'deleteGroup': {
        this.newToken(operation.token);
        const group = this.groups.get(operation.id) as GroupState;
        if (operation.token === null) {
          group.status = 'none';
        } else {
          group.status = 'deleted';
          group.keptBy = operation.token;
          this.tokenGroups[operation.token].push(operation.id);
        }
        this.kept = operation.token !== null;
        return;
      }
      case 'restoreGroup': {
        const group = this.groups.get(operation.id) as GroupState;
        group.status = 'live';
        group.keptBy = null;
        this.kept = false;
        return;
      }
    }
  }

  /** What the tables give to read now */
  snapshot(): ModelSnapshot {
    const tables: Record<string, ModelItem[]> = {};
    for (const table of TABLE_IDS) {
      const items: Array<{ key: string; id: string; item: ModelItem }> = [];
      const members = new Map<string, Array<{ key: string; id: string }>>();
      for (const [id, row] of this.rows) {
        if (row.status !== 'live' || row.table !== table) continue;
        if (row.group === null) items.push({ key: row.key, id, item: { row: id } });
        else {
          let list = members.get(row.group);
          if (!list) {
            list = [];
            members.set(row.group, list);
          }
          list.push({ key: row.key, id });
        }
      }
      for (const [group, list] of members) {
        list.sort((a, b) => compareCodePoints(a.key, b.key) || compareCodePoints(a.id, b.id));
        const state = this.groups.get(group) as GroupState;
        items.push({
          key: state.key,
          id: group,
          item: { group, members: list.map(({ id }) => id) },
        });
      }
      items.sort((a, b) => compareCodePoints(a.key, b.key) || compareCodePoints(a.id, b.id));
      tables[table] = items.map(({ item }) => item);
    }
    const rows: Record<string, ModelRowRead | 'deleted' | 'none'> = {};
    for (const id of ROW_IDS) {
      const row = this.rows.get(id);
      if (!row || row.status === 'none') rows[id] = 'none';
      else if (row.status === 'deleted') rows[id] = 'deleted';
      else {
        rows[id] = {
          table: row.table,
          group: row.group,
          key: row.key,
          type: row.type,
          shape: row.shape,
          look: row.look,
          attrs: { ...row.attrs },
          hidden: row.hidden,
          pinned: row.pinned,
        };
      }
    }
    const groups: Record<string, ModelGroupRead> = {};
    for (const id of GROUP_IDS) {
      const group = this.groups.get(id);
      if (!group || group.status === 'none') continue;
      groups[id] = {
        table: group.table,
        key: group.key,
        hidden: group.hidden,
        pinned: group.pinned,
      };
    }
    const attrKeys = new Set<string>();
    for (const row of this.rows.values()) {
      if (row.status !== 'live') continue;
      for (const key of Object.keys(row.attrs)) attrKeys.add(key);
    }
    return {
      tables,
      rows,
      groups,
      attrKeys: [...attrKeys].sort(),
      released: [...this.released],
      kept: this.kept,
    };
  }
}
