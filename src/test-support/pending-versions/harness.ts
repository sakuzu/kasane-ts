// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Sequences of writes run while next versions of row groups wait (for a side that draws, or for
 * a Worker), compared with a model after every step
 *
 * A sequence is data (its steps), made from a seed and the model alone, so a failing one can be
 * made shorter. A step that does not fit the model when run (a row that is not there any more) is
 * passed. After every step the rows each table reads, their order, their values (every 4 steps),
 * the copies of their states, and the ids deleted are compared with the model, and the things the
 * versions hold are checked: a copy waiting is a row of the delta of the table of its group, read
 * in another group; a table whose reorder waits has no other version; a reference freed is held by
 * no version. What the tables derive of their rows is checked after every step (the copies of the
 * states, the numbers of the order and windows of it, the groups named), the heavy checks (the
 * searches of the boxes, the places of the parts of the deltas, every read of the order) and the
 * revision every 4 steps (`derived-checks.ts`). At the end, once
 * the work is done, nothing waits, no work is left, the styles are used by the rows that hold
 * them, and the row groups are the rows of each table cut at once. The sweeps cut the rows into
 * small pages (`SMALL_PAGES`), and give pages one after another at the end of a table, the pages
 * of one builder carried over them or cut alone, with frames between them (`tail`).
 *
 * Sequences of arrivals (`generateArrivals`, run by `arrivals`) bring the rows of a table in ways
 * made from a seed (the sizes of the writes and of the pages, the frames between them, where they
 * come, the answers of a Worker, and what is written meanwhile), and a failing one is made shorter
 * (`shrinkSteps`). The new rows gathered are checked after every step (`checkGathered`).
 */

import type { CoordinateDimensions } from '@sakuzu/tabane';
import { utf8String } from '@sakuzu/tabane/columns';
import { readyCutRows } from '../../row-blocks/page-cuts.js';
import type { RowDimensions } from '../../row-blocks/row-dimensions.js';
import { createPageDataBuilder } from '../../row-blocks/row-group-builder.js';
import { mergePageData } from '../../row-blocks/row-group-merge.js';
import { compareRowKeys } from '../../row-blocks/row-keys.js';
import { CREATE_WAIT_FRAMES } from '../../tables/new-rows.js';
import { pageWork } from '../../tables/page-fills.js';
import type { RowGroup } from '../../tables/row-group.js';
import type { RowTable } from '../../tables/row-table.js';
import type { RowField, TableColumns } from '../../tables/row-values.js';
import { createTables, listPages } from '../../tables/tables.js';
import type { TablesOptions, TablesStore } from '../../tables/tables-store.js';
import type { TableWorkBudget } from '../../tables/types.js';
import { FOLD_INLINE_ROWS, versionWork } from '../../tables/versions.js';
import { creationWork } from '../../tables/work-counts.js';
import { checkDerived, checkRevision, checkSettled, takeRevisionView } from '../derived-checks.js';

export const COLUMNS: TableColumns = Object.freeze({
  geometry: 'shape',
  type: 'value',
  look: Object.freeze({ type: 'value', dictionary: 'tables' }),
  properties: 'struct',
  pinned: 'flag',
});
export const TABLES = ['t', 'u'];
export const KEYS = ['V', 'VF', 'VV', 'W1', 'W2', 'W3', 'X'];
export const GROUPS = ['e', 'f', 'g'];

export interface NewRow {
  id: string;
  parent: string;
  key: string;
  n: number;
  /** Written deleted (`create` only) */
  deleted?: boolean;
  /**
   * A member of a group that comes with the rows of a sequence of arrivals, not with the rows
   * before (`arrivalScenes.memberReorders`)
   */
  arrived?: boolean;
}

/** A step of a sequence */
export type Step =
  | { op: 'create'; rows: NewRow[] }
  /**
   * Rows given as pages (`addPages`), built with the target rows given; in another order than the
   * table's when a number to shuffle them by is given (`order`), and each in a call of its own
   * (`apart`) or all in one
   */
  | {
      op: 'pages';
      table: string;
      rows: NewRow[];
      targetRows?: number;
      order?: number;
      apart?: boolean;
    }
  /**
   * Pages given one after another at the end of a table, as the blocks of a table opened come, with
   * frames between them (a rebuild of the steps given, a swap, and the groups queued taken in): the
   * rows of each block given as the pages of one builder carried over the blocks (`carried`: cut as
   * the rows of the table), or as pages of their own (cut otherwise than the rows of the table)
   */
  | { op: 'tail'; table: string; blocks: NewRow[][]; carried: boolean; steps: number }
  /**
   * A frame (a rebuild of the steps given and a swap) and, when a next version of the table was
   * swapped in within it, an edit of the group after the last of the groups the versions of the
   * table swapped in: its first live row written the shape of `n`, or a row of it deleted
   * (`remove`). Made when it is run (the groups are known then): the model is changed then
   */
  | { op: 'pastVersion'; table: string; steps: number; n: number; remove: boolean }
  | { op: 'move'; moves: Array<{ id: string; parent?: string; key: string }> }
  | { op: 'value'; ids: string[]; what: number; n: number }
  | { op: 'remove'; ids: string[]; token?: string }
  | { op: 'restore'; ids: string[]; n: number }
  | { op: 'release'; token: string }
  | { op: 'forget'; ids: string[] }
  | { op: 'group'; id: string; key: string; table: string }
  | { op: 'gkey'; id: string; key: string }
  | { op: 'gtable'; id: string; table: string }
  | { op: 'gremove'; id: string; token?: string }
  | { op: 'read' }
  | { op: 'flush' }
  /** A frame: a rebuild and a swap, and the groups queued taken in as a host does (`take`) */
  | { op: 'frame'; steps: number; take?: boolean }
  | { op: 'up'; up: boolean }
  | { op: 'each'; salt: number }
  | { op: 'mark' }
  /**
   * The Worker answers: every answer waiting, in the order asked, or the ones at the places picked
   * (each taken modulo the answers left, in the order picked)
   */
  | { op: 'settle'; picks?: number[] }
  | { op: 'rebuild'; steps: number }
  | { op: 'swap'; answers: boolean[] }
  | { op: 'revive'; ids: string[]; n: number }
  | { op: 'keep'; ids: string[]; token: string }
  | { op: 'clear' }
  | { op: 'state'; ids: string[]; bits: number }
  | { op: 'toDelta'; ids: string[] };

interface ModelRow {
  parent: string;
  key: string;
  /** The number the geometry is made of (null: the row has none) */
  g: number | null;
  /** The value of `properties:n` */
  n: number;
  /** The width of the look (null: the row has none) */
  l: number | null;
  deleted: boolean;
  token: string | null;
  /** The bits of the state */
  s?: number;
}

export interface Model {
  rows: Map<string, ModelRow>;
  groups: Map<string, { table: string; key: string; deleted: boolean; token: string | null }>;
  tokens: Set<string>;
}

export const newModel = (): Model => ({ rows: new Map(), groups: new Map(), tokens: new Set() });

/** Numbers below a bound made from a seed */
export function seeded(seed: number): (below: number) => number {
  let a = seed >>> 0;
  return (below) => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return Math.floor((((x ^ (x >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
}

function byteColumnOf(ids: readonly string[]) {
  const encoder = new TextEncoder();
  const parts = ids.map((id) => encoder.encode(id));
  const offsets = new Int32Array(parts.length + 1);
  for (let i = 0; i < parts.length; i++) offsets[i + 1] = offsets[i] + parts[i].length;
  const bytes = new Uint8Array(offsets[parts.length]);
  parts.forEach((part, i) => {
    bytes.set(part, offsets[i]);
  });
  return { offsets, bytes };
}

/** A budget of a number of steps */
export function steps(count: number): TableWorkBudget {
  let left = count;
  return {
    canStep: () => left > 0,
    step: (work) => {
      left--;
      return work(Number.POSITIVE_INFINITY);
    },
  };
}

/**
 * The shapes of the rows (`shapeOf`). Plain: a point or a line of 3 points. Counted: as many
 * coordinates as the number decides, from 1 to 60, and 100 to 200 for one row in 20 (a row of more
 * than half of the target coordinates of `SMALL_PAGES`). With `dimensions`, the dimensions of a
 * row are read from the width of its look (`ROW_DIMENSIONS`), rows of all of them in each table
 */
export const harnessShapes = { counted: false, dimensions: false };

/** The dimensions of the rows by the width of their look (from 0 to 3), `xy` for a row without */
const OF_WIDTH: readonly CoordinateDimensions[] = ['xy', 'xyz', 'xym', 'xyzm'];
const ROW_DIMENSIONS: RowDimensions = {
  column: 'look',
  getDimensions: (look) =>
    look === undefined ? 'xy' : OF_WIDTH[(look as { width: number }).width],
};

/** What the tables and the builders are given of the dimensions of the rows */
const rowDimensions = () => (harnessShapes.dimensions ? { rowDimensions: ROW_DIMENSIONS } : {});

/**
 * The shape a number makes. Plain: even numbers make a point, odd ones a line of 3 points (a
 * write in place changes the shape). Counted: see `harnessShapes`
 */
export const shapeOf = (n: number) => {
  if (harnessShapes.counted) {
    const mixed = Math.imul(n + 1, 2654435761) >>> 0;
    const count = mixed % 20 === 0 ? 100 + ((mixed >>> 5) % 101) : 1 + ((mixed >>> 5) % 60);
    return count === 1
      ? { name: 'Point', depth: 0 as const, points: [n, n / 2] }
      : {
          name: 'LineString',
          depth: 1 as const,
          points: Array.from({ length: count }, (_, k) => [n + k, n + (k % 2)]),
        };
  }
  return n % 2 === 0
    ? { name: 'Point', depth: 0 as const, points: [n, n / 2] }
    : {
        name: 'LineString',
        depth: 1 as const,
        points: [
          [n, n],
          [n + 1, n],
          [n + 2, n + 1],
        ],
      };
};

/**
 * The shape a number makes for a row of the width of a look (null: a row without a look), as
 * points of the dimensions of the row (`harnessShapes.dimensions`)
 */
const shapeIn = (n: number, l: number | null) => {
  const shape = shapeOf(n);
  const more = harnessShapes.dimensions ? OF_WIDTH[l ?? 0].length - 2 : 0;
  if (more === 0) return shape;
  const pointIn = (point: number[]) => [...point, ...[n + 0.25, n + 0.5].slice(0, more)];
  return {
    ...shape,
    points:
      shape.depth === 0
        ? pointIn(shape.points as number[])
        : (shape.points as number[][]).map(pointIn),
  };
};

const valuesOf = (n: number) => ({
  geometry: shapeIn(n, n % 4),
  type: n % 3 === 0 ? 'a' : 'b',
  look: { width: n % 4 },
  properties: { n },
  pinned: n % 2 === 0,
});

/**
 * The tables tested, with a stand-in for a Worker: it merges when given, and answers on `settle`
 *
 * @param declared More of what the tables are made with (the state of the rows declared)
 */
export function tablesOf(
  withWorker = false,
  declared: Pick<TablesOptions, 'hiddenMask' | 'unlistedMask' | 'valueStates'> = {},
) {
  const queue: Array<() => void> = [];
  const worker = {
    merge: (merge: never) => {
      const out = mergePageData(merge);
      return new Promise((resolve) => queue.push(() => resolve(out as never)));
    },
    build: (
      rows: readonly never[],
      options: { groups: never; targetRows?: number; targetVertices?: number },
    ) => {
      const builder = createPageDataBuilder({
        columns: COLUMNS,
        ...rowDimensions(),
        groups: options.groups,
        targetRows: options.targetRows,
        targetVertices: options.targetVertices,
      });
      for (const row of rows) builder.addRow(row);
      const out = builder.finish();
      return new Promise((resolve) => queue.push(() => resolve(out as never)));
    },
  };
  const { tables, writer } = createTables({
    columns: COLUMNS,
    ...rowDimensions(),
    rowStateBitCount: 2,
    ...declared,
    ...(withWorker ? { worker: worker as never } : {}),
  });
  const store = listPages(tables) as TablesStore;
  let nextGroup = 1;
  const tokens = new Map<string, number>();
  const refsOf = (ids: readonly string[]): Int32Array =>
    Int32Array.from(ids, (id) => writer.getRowRefWithDeleted(id)?.row as number);
  const tokenOf = (name: string): number => {
    let token = tokens.get(name);
    if (token === undefined) {
      token = writer.createRestoreToken();
      tokens.set(name, token);
    }
    return token;
  };
  // Written without their deletion (but the rows written deleted): a deleted row (kept by a token or
  // not) is made again of what it is written, and a token that kept it keeps it no more
  const create = (rows: readonly NewRow[]): void => {
    writer.writeRows({
      ...(rows.some((row) => row.deleted)
        ? { deleted: Uint8Array.from(rows, (row) => (row.deleted ? 1 : 0)) }
        : {}),
      rows: writer.allocateRowRefs(byteColumnOf(rows.map((row) => row.id))),
      fields: new Map<RowField, unknown[]>([
        ['geometry', rows.map(({ n }) => shapeIn(n, n % 4))],
        ['parent', rows.map((row) => row.parent)],
        ['key', rows.map((row) => row.key)],
        ['type', rows.map(({ n }) => (n % 3 === 0 ? 'a' : 'b'))],
        ['look', rows.map(({ n }) => ({ width: n % 4 }))],
        ['properties:n', rows.map(({ n }) => n)],
        ['pinned', rows.map(({ n }) => n % 2 === 0)],
      ]),
    });
  };
  /** A builder of pages of rows of a table, as a host builds them */
  const builderOf = (table: string, model: Model, targetRows: number) => {
    const groups = [...model.groups]
      .filter(([, g]) => g.table === table)
      .flatMap(([id]) => {
        const group = tables.getGroupRef(id);
        return group === undefined
          ? []
          : [{ group, id, key: store.groups.orderOf(group) as string }];
      });
    // Built as a host builds them
    const builder = createPageDataBuilder({
      columns: COLUMNS,
      ...rowDimensions(),
      groups,
      targetRows,
      targetVertices: (pageWork.targetVertices * targetRows) / pageWork.targetRows,
    });
    const add = (rows: readonly NewRow[]): void => {
      for (const { id, parent, key, n } of rows) {
        builder.addRow({
          id,
          key,
          ...(parent === table ? {} : { group: tables.getGroupRef(parent) as number }),
          values: valuesOf(n),
        } as never);
      }
    };
    return { builder, add };
  };
  const pages = (
    table: string,
    rows: readonly NewRow[],
    model: Model,
    targetRows = pageWork.targetRows,
    how: { order?: number; apart?: boolean } = {},
  ): void => {
    const { builder, add } = builderOf(table, model, targetRows);
    add(rows);
    const built = builder.finish();
    if (how.order) {
      const int = seeded(how.order);
      for (let i = built.length - 1; i > 0; i--) {
        const j = int(i + 1);
        [built[i], built[j]] = [built[j], built[i]];
      }
    }
    if (how.apart) for (const page of built) writer.addPages(table, [page] as never);
    else writer.addPages(table, built as never);
  };
  /**
   * One builder of pages carried over blocks of rows of a table, as a host builds the blocks of a
   * table it opens: each block given (`block`) adds its rows and gives the pages decided
   * (`finishReady`), and the last one (`last`) gives the rest (`finish`). Returns the pages given
   */
  const carried = (table: string, model: Model) => {
    const { builder, add } = builderOf(table, model, pageWork.targetRows);
    return (rows: readonly NewRow[], last: boolean): number => {
      add(rows);
      const built = last ? builder.finish() : builder.finishReady();
      if (built.length > 0) writer.addPages(table, built as never);
      return built.length;
    };
  };
  const group = (id: string, key: string, parent: string): number => {
    const ref = tables.getGroupRef(id) ?? nextGroup++;
    writer.writeGroups({
      groups: Int32Array.of(ref),
      fields: new Map([
        ['id', [id]],
        ['key', [key]],
        ['parent', [parent]],
      ]),
    });
    return ref;
  };
  const writeGroup = (id: string, field: 'key' | 'parent', value: string): void => {
    writer.writeGroups({
      groups: Int32Array.of(tables.getGroupRef(id) as number),
      fields: new Map([[field, [value]]]),
    });
  };
  const idsIn = (tableId: string): string[] => {
    const out: string[] = [];
    for (const batch of tables.scan({ tableIds: [tableId] })) {
      for (const row of batch) out.push(tables.getRowId(row) as string);
    }
    return out;
  };
  return {
    tables,
    writer,
    store,
    refsOf,
    tokenOf,
    create,
    pages,
    carried,
    group,
    writeGroup,
    idsIn,
    queue,
  };
}

export type Tested = ReturnType<typeof tablesOf>;

const tableOfRow = (m: Model, row: ModelRow): string =>
  m.groups.get(row.parent)?.table ?? row.parent;

/** The ids of the rows of a table the model reads, in their order */
export function idsWritten(m: Model, tableId: string): string[] {
  const list: Array<{ id: string; order: string[] }> = [];
  for (const [id, row] of m.rows) {
    if (row.deleted || tableOfRow(m, row) !== tableId) continue;
    const group = m.groups.get(row.parent);
    list.push({ id, order: group ? [group.key, row.parent, row.key, id] : [row.key, id, '', ''] });
  }
  list.sort((a, b) => {
    for (let i = 0; i < 4; i++)
      if (a.order[i] !== b.order[i]) return a.order[i] < b.order[i] ? -1 : 1;
    return 0;
  });
  return list.map((entry) => entry.id);
}

/** What the side that draws answers: the answers of a `swap` step, or by `up` or by the salt */
export interface Held {
  answers?: boolean[] | null;
  up: boolean;
  salt: number | null;
  detach: () => void;
}

/**
 * Applies a step to the model, and to the tables when given (a step that does not fit the model
 * is passed: a sequence made shorter)
 *
 * @returns Whether it did something
 */
export function apply(step: Step, m: Model, t: Tested | null, held: Held | null): boolean {
  const liveGroup = (id: string) => {
    const g = m.groups.get(id);
    return !!g && !g.deleted;
  };
  const placeOk = (p: string) => TABLES.includes(p) || liveGroup(p);
  const write = (work: (into: Tested) => void) => {
    if (t) work(t);
  };
  const live = (id: string) => {
    const row = m.rows.get(id);
    return !!row && !row.deleted;
  };
  switch (step.op) {
    case 'create': {
      const rows = step.rows.filter((r) => placeOk(r.parent) && !live(r.id));
      if (rows.length === 0) return false;
      for (const r of rows) {
        m.rows.set(r.id, {
          parent: r.parent,
          key: r.key,
          g: r.n,
          n: r.n,
          l: r.n % 4,
          deleted: r.deleted === true,
          token: null,
          s: m.rows.get(r.id)?.s,
        });
      }
      write((into) => into.create(rows));
      return true;
    }
    case 'pages': {
      const rows = step.rows.filter(
        (r) =>
          !m.rows.has(r.id) &&
          (r.parent === step.table ||
            (liveGroup(r.parent) && m.groups.get(r.parent)?.table === step.table)),
      );
      if (rows.length === 0) return false;
      write((into) =>
        into.pages(step.table, rows, m, step.targetRows, { order: step.order, apart: step.apart }),
      );
      for (const r of rows) {
        m.rows.set(r.id, {
          parent: r.parent,
          key: r.key,
          g: r.n,
          n: r.n,
          l: r.n % 4,
          deleted: false,
          token: null,
        });
      }
      return true;
    }
    case 'tail': {
      const blocks = step.blocks
        .map((block) => block.filter((r) => !m.rows.has(r.id) && r.parent === step.table))
        .filter((block) => block.length > 0);
      if (blocks.length === 0) return false;
      write((into) => {
        const give = step.carried ? into.carried(step.table, m) : null;
        blocks.forEach((block, b) => {
          if (b > 0 && step.table === 't') {
            // Pages that come while the pages of the table are cut again or counted
            const going = goingOn(into);
            if (going?.version || going?.count) {
              if (step.carried) arrivalScenes.carriedAtEndInWork++;
              else arrivalScenes.pagesAtEndInWork++;
            }
          }
          if (give) give(block, b === blocks.length - 1);
          else into.pages(step.table, block, m);
          const budget = steps(step.steps);
          into.store.rebuild(budget);
          into.store.swap();
          if (into.store.hasQueuedBlocks) into.store.advanceQueuedBlocks(budget);
        });
      });
      for (const block of blocks) {
        for (const r of block) {
          m.rows.set(r.id, {
            parent: r.parent,
            key: r.key,
            g: r.n,
            n: r.n,
            l: r.n % 4,
            deleted: false,
            token: null,
          });
        }
      }
      return true;
    }
    case 'pastVersion': {
      if (!t) return false;
      // The groups the versions of the table swap in within the frame
      const versions = insideOf(t).swaps.versions;
      const swappedIn = new Set<RowGroup>();
      const swap = versions.swap;
      versions.swap = (version) => {
        const change = swap.call(versions, version);
        if (version.status === 'swapped' && version.table.tableId === step.table) {
          for (const group of version.groups ?? []) swappedIn.add(group);
        }
        return change;
      };
      try {
        t.store.rebuild(steps(step.steps));
        t.store.swap();
      } finally {
        Reflect.deleteProperty(versions, 'swap');
      }
      const table = t.store.rowTable(step.table);
      if (!table) return true;
      let last = -1;
      for (let g = 0; g < table.groupCount; g++) if (swappedIn.has(table.groupAt(g))) last = g;
      if (last < 0 || last + 1 >= table.groupCount) return true;
      // The live rows of the group after them, read there
      const after = table.groupAt(last + 1);
      const inside = insideOf(t);
      const ids: string[] = [];
      for (let r = 0; r < after.data.length; r++) {
        const handle = after.data.rows[r];
        const id = t.tables.getRowId(handle) as string;
        if (!live(id) || inside.ids.mainGroup(handle) !== after.handle) continue;
        if (inside.ids.deltaTable(handle) < 0) ids.push(id);
      }
      if (ids.length === 0) return true;
      const id = ids[step.remove ? step.n % ids.length : 0];
      const row = m.rows.get(id) as ModelRow;
      if (step.remove) {
        row.deleted = true;
        row.token = null;
        t.writer.writeRows({
          rows: t.refsOf([id]),
          fields: new Map(),
          deleted: Uint8Array.of(1),
        });
      } else {
        row.g = step.n;
        t.writer.writeRows({
          rows: t.refsOf([id]),
          fields: new Map([['geometry', [shapeIn(step.n, row.l)]]]),
        });
      }
      if (step.table === 't') arrivalScenes.editsAfterVersion++;
      return true;
    }
    case 'move': {
      const moves = step.moves.filter(
        (v) => live(v.id) && (v.parent === undefined || placeOk(v.parent)),
      );
      if (moves.length === 0) return false;
      for (const v of moves) {
        const row = m.rows.get(v.id) as ModelRow;
        row.parent = v.parent ?? row.parent;
        row.key = v.key;
      }
      write((into) => {
        const fields = new Map<RowField, unknown[]>([['key', moves.map((v) => v.key)]]);
        if (moves.some((v) => v.parent !== undefined)) {
          fields.set(
            'parent',
            moves.map((v) => v.parent),
          );
        }
        into.writer.writeRows({ rows: into.refsOf(moves.map((v) => v.id)), fields });
      });
      return true;
    }
    case 'value': {
      const ids = step.ids.filter(live);
      if (ids.length === 0) return false;
      const fields = new Map<RowField, unknown[]>();
      // 8 takes the geometry and the look off (the row leaves the index of the boxes)
      const off = (step.what & 8) !== 0;
      if (off) {
        fields.set(
          'geometry',
          ids.map(() => undefined),
        );
        fields.set(
          'look',
          ids.map(() => undefined),
        );
      }
      if (step.what & 1 && !off)
        fields.set(
          'geometry',
          ids.map((id) =>
            shapeIn(step.n, step.what & 4 ? step.n % 4 : (m.rows.get(id) as ModelRow).l),
          ),
        );
      if (step.what & 2)
        fields.set(
          'properties:n',
          ids.map(() => step.n),
        );
      if (step.what & 4 && !off)
        fields.set(
          'look',
          ids.map(() => ({ width: step.n % 4 })),
        );
      // A row that has a shape is given other dimensions with its shape only
      const reshaped =
        harnessShapes.dimensions && (step.what & 5) === 4 && !off
          ? Uint8Array.from(ids, (id) => {
              const { g, l } = m.rows.get(id) as ModelRow;
              return g !== null && (l ?? 0) !== step.n % 4 ? 1 : 0;
            })
          : null;
      if (reshaped?.includes(1)) {
        fields.set(
          'geometry',
          ids.map((id, i) =>
            reshaped[i] ? shapeIn((m.rows.get(id) as ModelRow).g as number, step.n % 4) : null,
          ),
        );
      }
      for (const id of ids) {
        const row = m.rows.get(id) as ModelRow;
        if (off) {
          row.g = null;
          row.l = null;
        }
        if (step.what & 1 && !off) row.g = step.n;
        if (step.what & 2) row.n = step.n;
        if (step.what & 4 && !off) row.l = step.n % 4;
      }
      write((into) =>
        into.writer.writeRows({
          rows: into.refsOf(ids),
          fields,
          ...(reshaped?.includes(1) && {
            selected: new Map<RowField, Uint8Array>([['geometry', reshaped]]),
          }),
        }),
      );
      return true;
    }
    case 'remove': {
      const ids = step.ids.filter(live);
      if (ids.length === 0) return false;
      for (const id of ids) {
        const row = m.rows.get(id) as ModelRow;
        row.deleted = true;
        row.token = step.token ?? null;
      }
      if (step.token) m.tokens.add(step.token);
      write((into) =>
        into.writer.writeRows(
          {
            rows: into.refsOf(ids),
            fields: new Map(),
            deleted: new Uint8Array(ids.length).fill(1),
          },
          step.token ? { restoreToken: into.tokenOf(step.token) } : {},
        ),
      );
      return true;
    }
    case 'restore': {
      const ids = step.ids.filter(
        (id) => m.rows.get(id)?.deleted && m.rows.get(id)?.token !== null,
      );
      if (ids.length === 0) return false;
      for (const id of ids) {
        const row = m.rows.get(id) as ModelRow;
        row.deleted = false;
        row.token = null;
        row.n = step.n;
      }
      write((into) =>
        into.writer.writeRows({
          rows: into.refsOf(ids),
          fields: new Map([['properties:n', ids.map(() => step.n)]]),
          deleted: new Uint8Array(ids.length),
        }),
      );
      return true;
    }
    case 'revive':
    case 'keep': {
      // A row deleted that nothing keeps is written only while the tables have a place of it (a
      // row kept by a token is always put back: its place is not looked at). Made from the model
      // alone, a sequence does not know: the model is changed only when the step is run
      if (!t) return false;
      const ids = step.ids.filter((id) => {
        const row = m.rows.get(id);
        if (!row?.deleted) return false;
        if (row.token !== null) return step.op === 'revive';
        const found = t.writer.getRowRefWithDeleted(id);
        return !!found && t.store.findPlace(found.row);
      });
      if (ids.length === 0) return false;
      if (step.op === 'revive') {
        for (const id of ids) {
          const row = m.rows.get(id) as ModelRow;
          row.deleted = false;
          row.token = null;
          row.n = step.n;
        }
        t.writer.writeRows({
          rows: t.refsOf(ids),
          fields: new Map([['properties:n', ids.map(() => step.n)]]),
          deleted: new Uint8Array(ids.length),
        });
      } else {
        for (const id of ids) (m.rows.get(id) as ModelRow).token = step.token;
        m.tokens.add(step.token);
        t.writer.writeRows(
          { rows: t.refsOf(ids), fields: new Map(), deleted: new Uint8Array(ids.length).fill(1) },
          { restoreToken: t.tokenOf(step.token) },
        );
      }
      return true;
    }
    case 'clear': {
      for (const row of m.rows.values()) {
        row.deleted = true;
        row.token = null;
      }
      for (const g of m.groups.values()) g.token = null;
      m.tokens.clear();
      write((into) => into.writer.clear());
      return true;
    }
    case 'state': {
      const ids = step.ids.filter(live);
      if (ids.length === 0) return false;
      for (const id of ids) (m.rows.get(id) as ModelRow).s = step.bits;
      write((into) => into.writer.setRowStates(into.refsOf(ids), 3, step.bits));
      return true;
    }
    case 'toDelta': {
      // Rows of groups put into the delta as they are: what is read stays as it was
      const ids = step.ids.filter(live);
      if (ids.length === 0) return false;
      write((into) => into.store.toDelta([...into.refsOf(ids)]));
      return true;
    }
    case 'release': {
      if (!m.tokens.has(step.token)) return false;
      m.tokens.delete(step.token);
      for (const row of m.rows.values()) if (row.token === step.token) row.token = null;
      for (const g of m.groups.values()) if (g.token === step.token) g.token = null;
      write((into) => into.writer.release(into.tokenOf(step.token)));
      return true;
    }
    case 'forget': {
      const ids = step.ids.filter(
        (id) => m.rows.get(id)?.deleted && m.rows.get(id)?.token === null,
      );
      if (ids.length === 0) return false;
      for (const id of ids) m.rows.delete(id);
      write((into) => {
        const refs = ids
          .map((id) => into.writer.getRowRefWithDeleted(id)?.row)
          .filter((r): r is number => r !== undefined);
        into.writer.forgetIds(Int32Array.from(refs));
      });
      return true;
    }
    case 'group': {
      m.groups.set(step.id, { key: step.key, table: step.table, deleted: false, token: null });
      write((into) => into.group(step.id, step.key, step.table));
      return true;
    }
    case 'gkey': {
      if (!liveGroup(step.id)) return false;
      (m.groups.get(step.id) as { key: string }).key = step.key;
      write((into) => into.writeGroup(step.id, 'key', step.key));
      return true;
    }
    case 'gtable': {
      if (!liveGroup(step.id)) return false;
      (m.groups.get(step.id) as { table: string }).table = step.table;
      write((into) => into.writeGroup(step.id, 'parent', step.table));
      return true;
    }
    case 'gremove': {
      if (!liveGroup(step.id)) return false;
      const g = m.groups.get(step.id) as { deleted: boolean; token: string | null };
      g.deleted = true;
      g.token = step.token ?? null;
      if (step.token) m.tokens.add(step.token);
      write((into) =>
        into.writer.writeGroups(
          {
            groups: Int32Array.of(into.tables.getGroupRef(step.id) as number),
            fields: new Map(),
            deleted: Uint8Array.of(1),
          },
          step.token ? { restoreToken: into.tokenOf(step.token) } : {},
        ),
      );
      return true;
    }
    case 'read':
      write((into) => {
        for (const id of TABLES) {
          const view = into.tables.get(id);
          void view?.rowCount;
          void view?.itemCount;
          into.idsIn(id);
        }
      });
      return true;
    case 'flush':
      write((into) => into.store.flushVersions());
      return true;
    case 'frame':
      write((into) => {
        const budget = steps(step.steps);
        into.store.rebuild(budget);
        into.store.swap();
        if (step.take && into.store.hasQueuedBlocks) into.store.advanceQueuedBlocks(budget);
      });
      return true;
    case 'up':
      if (!held) return false;
      held.up = step.up;
      return true;
    case 'each':
      if (!held) return false;
      held.salt = step.salt;
      return true;
    case 'rebuild':
      write((into) => into.store.rebuild(steps(step.steps)));
      return true;
    case 'swap':
      if (held) held.answers = [...step.answers];
      write((into) => into.store.swap());
      if (held) held.answers = null;
      return true;
    case 'settle':
      write((into) => {
        if (!step.picks) {
          for (const done of into.queue.splice(0)) done();
          return;
        }
        for (const pick of step.picks) {
          if (into.queue.length === 0) break;
          const at = pick % into.queue.length;
          if (at > 0) arrivalScenes.answersOutOfOrder++;
          into.queue.splice(at, 1)[0]();
        }
      });
      return true;
    case 'mark':
      write((into) => into.store.setWriteMark(writeMarkOf(into) + 1));
      return true;
  }
}

/** What a sequence is made with */
export interface Options {
  len: number;
  /** Whether the side that draws holds the versions: in none, in the even seeds, in all, or each */
  hold: 'none' | 'half' | 'all' | 'each';
  /** Whether the write mark is moved on */
  marks: boolean;
  /** Whether rows are moved, deleted and forgotten, and new ones made at once */
  reuse?: boolean;
  /** Whether a Worker builds the versions */
  worker?: boolean;
  /** Whether rows of groups are put into the delta as they are */
  toDelta?: boolean;
  /** Whether the rows are of every dimensions (`harnessShapes.dimensions`) */
  dimensions?: boolean;
}

/** Whether the sequences of a seed write groups (half of them) */
export const writesGroups = (seed: number): boolean => (seed >> 1) % 2 === 0;

/** A sequence made from a seed and the model alone */
export function generate(seed: number, o: Options): Step[] {
  const int = seeded(seed * 7919 + 13);
  const pick = <V>(list: readonly V[]): V => list[int(list.length)];
  const m = newModel();
  const out: Step[] = [];
  const withGroups = writesGroups(seed);
  const holds = o.hold === 'half' ? seed % 2 === 0 : o.hold !== 'none';
  let made = 0;
  let tail = 0;
  let tokenCount = 0;
  let up = false;
  const gone: string[] = [];
  const held: Held = { up: false, salt: null, detach: () => {} };
  const push = (step: Step) => {
    out.push(step);
    apply(step, m, null, held);
  };
  const live = () => [...m.groups].filter(([, g]) => !g.deleted).map(([id]) => id);
  const place = () => pick([...TABLES, ...live()]);
  const someOf = (ids: string[], count: number) => [
    ...new Set(Array.from({ length: ids.length > 0 ? count : 0 }, () => pick(ids))),
  ];
  const alive = () => [...m.rows].filter(([, r]) => !r.deleted).map(([id]) => id);
  const deletedRows = (kept: boolean) =>
    [...m.rows].filter(([, r]) => r.deleted && (r.token !== null) === kept).map(([id]) => id);
  const newId = () => `n${String(made).padStart(5, '0')}`;
  const create = (count: number) => {
    const parent = place();
    const mixed = count > 1 && int(3) === 0;
    push({
      op: 'create',
      rows: Array.from({ length: count }, () => {
        const id = newId();
        return { id, parent: mixed ? place() : parent, key: pick(KEYS), n: made++ };
      }),
    });
  };
  const runRows = (count: number, parent: () => string): NewRow[] => {
    const prefix = pick(['A', 'K', ...KEYS, 'Z']);
    return Array.from({ length: count }, (_, i) => {
      const id = newId();
      return { id, parent: parent(), key: `${prefix}${String(i).padStart(3, '0')}`, n: made++ };
    });
  };
  const token = () => `k${tokenCount++}`;
  const work = () => {
    if (int(2) === 0) push({ op: 'flush' });
    else push({ op: 'frame', steps: 1 + int(3) });
  };
  const actions: Array<() => void> = [
    () => create(1),
    () => create(1),
    () => create(70),
    () => {
      const p = place();
      push({ op: 'create', rows: runRows(70, () => p) });
    },
    () => {
      const table = pick(TABLES);
      const inTable = live().filter((id) => m.groups.get(id)?.table === table);
      const p = pick([table, table, ...inTable]);
      push({ op: 'pages', table, rows: runRows(pick([1, 5, 70]), () => p) });
    },
    () => {
      // Pages given one after another at the end of a table (their keys after every key)
      const table = pick(TABLES);
      const blocks = Array.from({ length: 2 + int(4) }, () =>
        Array.from({ length: pick([1, 5, 12, 30]) }, () => {
          const key = `Zz${String(tail++).padStart(5, '0')}`;
          return { id: newId(), parent: table, key, n: made++ };
        }),
      );
      push({ op: 'tail', table, blocks, carried: int(2) === 0, steps: pick([1, 4, 64]) });
    },
    () => {
      const moves = someOf(alive(), 1 + int(3)).map((id) => ({
        id,
        parent: place(),
        key: pick(KEYS),
      }));
      if (moves.length) push({ op: 'move', moves });
    },
    () => {
      const moves = someOf(alive(), 1 + int(3)).map((id) => ({ id, key: pick(KEYS) }));
      if (moves.length) push({ op: 'move', moves });
    },
    () => {
      const ids = someOf(alive(), 1 + int(3));
      if (ids.length) push({ op: 'value', ids, what: 1 + int(15), n: made++ });
    },
    () => {
      const ids = someOf(alive(), 1 + int(3));
      if (ids.length) push({ op: 'remove', ids, ...(int(2) === 0 ? { token: token() } : {}) });
    },
    () => {
      // Moved and deleted, one after the other
      const ids = someOf(alive(), 1 + int(2));
      if (ids.length) {
        push({ op: 'move', moves: ids.map((id) => ({ id, parent: place(), key: pick(KEYS) })) });
        push({ op: 'remove', ids, ...(int(2) === 0 ? { token: token() } : {}) });
      }
    },
    () => {
      const ids = someOf(deletedRows(true), 1 + int(3));
      if (ids.length) push({ op: 'restore', ids, n: made++ });
    },
    () => {
      const list = [...m.tokens];
      if (list.length) push({ op: 'release', token: pick(list) });
    },
    () => {
      const ids = someOf(deletedRows(false), 1 + int(3));
      if (ids.length) {
        push({ op: 'forget', ids });
        gone.push(...ids);
      }
    },
    () => {
      // Made again with the same id (an id forgotten, and an id of a row deleted)
      const ids = someOf(
        [
          ...gone.filter((id) => !m.rows.has(id)),
          ...[...m.rows].filter(([, r]) => r.deleted).map(([id]) => id),
        ],
        1 + int(2),
      );
      if (ids.length) {
        push({
          op: 'create',
          rows: ids.map((id) => ({ id, parent: place(), key: pick(KEYS), n: made++ })),
        });
      }
    },
    () => push({ op: 'read' }),
    work,
    work,
    // A row after the groups a next version swapped in edited (made when it is run)
    () =>
      out.push({
        op: 'pastVersion',
        table: pick(TABLES),
        steps: 1 + int(4),
        n: made++,
        remove: int(2) === 0,
      }),
  ];
  if (withGroups) {
    const someGroup = () => {
      const ids = live();
      return ids.length ? pick(ids) : null;
    };
    actions.push(
      () => push({ op: 'group', id: pick(GROUPS), key: pick(KEYS), table: pick(TABLES) }),
      () => push({ op: 'group', id: pick(GROUPS), key: pick(KEYS), table: pick(TABLES) }),
      () => {
        const id = someGroup();
        if (id) push({ op: 'gkey', id, key: pick(KEYS) });
      },
      () => {
        const id = someGroup();
        if (id) push({ op: 'gkey', id, key: pick(KEYS) });
      },
      () => {
        const id = someGroup();
        if (id) push({ op: 'gtable', id, table: pick(TABLES) });
      },
      () => {
        const id = someGroup();
        if (id) push({ op: 'gremove', id, ...(int(3) === 0 ? { token: token() } : {}) });
      },
      () => {
        const id = someGroup();
        if (!id) return;
        const { table } = m.groups.get(id) as { table: string };
        const members = [...m.rows]
          .filter(([, r]) => r.parent === id && !r.deleted)
          .map(([rid]) => rid);
        if (members.length) {
          push({
            op: 'move',
            moves: members.map((member) => ({ id: member, parent: table, key: pick(KEYS) })),
          });
        }
        push({ op: 'gremove', id, ...(int(3) === 0 ? { token: token() } : {}) });
      },
    );
  }
  if (holds) {
    if (o.hold === 'each') {
      actions.push(
        () => push({ op: 'each', salt: int(1000) }),
        () => push({ op: 'each', salt: int(1000) }),
      );
    } else {
      actions.push(() => {
        up = !up;
        push({ op: 'up', up });
      });
    }
  }
  if (o.marks) actions.push(...Array.from({ length: 3 }, () => () => push({ op: 'mark' })));
  if (o.worker) {
    actions.push(
      () => push({ op: 'settle' }),
      () => push({ op: 'settle' }),
      () => push({ op: 'frame', steps: 4 }),
      () => push({ op: 'frame', steps: 4 }),
    );
  }
  if (o.reuse) {
    // Moved, deleted and forgotten, and new rows made at once (the references freed are given to
    // them)
    const again = () => {
      const ids = someOf(alive(), 1 + int(2));
      if (!ids.length) return;
      if (int(4) > 0) {
        push({
          op: 'move',
          moves: ids.map((id) => ({ id, parent: pick(TABLES), key: pick(KEYS) })),
        });
      }
      push({ op: 'remove', ids });
      push({ op: 'forget', ids });
      gone.push(...ids);
      if (int(3) === 0) push({ op: 'frame', steps: 3 });
      create(1 + int(2));
    };
    actions.push(...Array.from({ length: 6 }, () => again));
  }
  // Rows deleted written not deleted, and deleted again with a token (the model is changed when
  // they are run: whether the tables have a place of the row is known then), the tables cleared,
  // and the states of rows written
  const loose = () => [...m.rows].filter(([, r]) => r.deleted).map(([id]) => id);
  const revive = () => {
    const ids = someOf(loose(), 1 + int(3));
    if (ids.length) out.push({ op: 'revive', ids, n: made++ });
  };
  const keep = () => {
    const ids = someOf(loose(), 1 + int(3));
    if (ids.length) out.push({ op: 'keep', ids, token: token() });
  };
  const state = () => {
    const ids = someOf(alive(), 1 + int(3));
    if (ids.length) push({ op: 'state', ids, bits: 1 + int(3) });
  };
  actions.push(revive, revive, revive, keep, keep, state, state, () => {
    if (int(5) === 0) push({ op: 'clear' });
  });
  if (o.toDelta) {
    actions.push(
      () => {
        const ids = someOf(alive(), 1 + int(3));
        if (ids.length) push({ op: 'toDelta', ids });
      },
      () => {
        const ids = someOf(alive(), 1 + int(3));
        if (ids.length) push({ op: 'toDelta', ids });
      },
    );
  }
  for (let i = 0; i < o.len; i++) pick(actions)();
  return out;
}

/** The inside of the tables a sequence looks at */
interface Inside {
  swaps: {
    versions: {
      pending: Map<
        number,
        {
          id: number;
          stays: Set<number>;
          log: Array<{ handle: number }>;
          dropped: number[];
          groups: RowGroup[] | null;
          orders: unknown;
          table: RowTable;
        }
      >;
      waiting: Map<number, { group: RowGroup; row: number }>;
      /** Puts a version in place of its groups (`pastVersion` sees through it what is swapped in) */
      swap(version: { table: RowTable; status: string; groups: RowGroup[] | null }): unknown;
      reorders(table: RowTable | undefined): unknown[];
      hasPending(table: RowTable): boolean;
      startReorder(...args: unknown[]): unknown;
    };
  };
  ids: {
    free(h: number): void;
    has(h: number): boolean;
    deltaTable(h: number): number;
    mainGroup(h: number): number;
  };
  places: { groupsByHandle: Map<number, { table: RowTable; group: RowGroup }> };
  newRows: {
    creations: ReadonlyArray<{
      readonly size: number;
      readonly status: string;
      readonly cutOut: boolean;
      readonly idle: number;
    }>;
  };
  writeMarks: { mark: number };
  /** The counts of the live rows of tables going on, and the tables changed since they were last counted */
  pageFills: {
    counts: Map<RowTable, unknown>;
    changed: Set<RowTable>;
  };
  foundGroup: RowGroup;
  foundRow: number;
  /** The rows forgotten, and the references of the rows gone waiting for versions to be freed */
  kept: { forgotten: Set<number>; goneHandles: Map<number, number> };
}

const insideOf = (tested: Tested): Inside => tested.store as unknown as Inside;

const writeMarkOf = (tested: Tested): number => insideOf(tested).writeMarks.mark;

/** Throws when the row groups and the parts of the deltas of a table are not in its order */
export function checkOrder(tested: Tested): void {
  for (const tableId of TABLES) {
    const table = tested.store.rowTable(tableId);
    if (!table) continue;
    const keys = table.groupKeys;
    // A row whose id is forgotten and the row made again with its id have the same keys (their
    // references differ)
    const after = (a: RowGroup, i: number, b: RowGroup, j: number) => {
      const order = compareRowKeys(a.data, i, b.data, j, keys);
      return order < 0 || (order === 0 && a.data.rows[i] !== b.data.rows[j]);
    };
    let before: { group: RowGroup; row: number } | null = null;
    for (let g = 0; g < table.groupCount; g++) {
      const group = table.groupAt(g);
      for (let r = 0; r < group.data.length; r++) {
        if (before && !after(before.group, before.row, group, r)) {
          throw new Error(`ORDER the row groups of ${tableId} are not in order`);
        }
        before = { group, row: r };
      }
    }
    if (table.delta.keysRevision !== keys.keysRevision) continue;
    for (const { group } of table.delta.parts) {
      for (let r = 1; r < group.data.length; r++) {
        if (!after(group, r - 1, group, r)) {
          throw new Error(`ORDER a part of the delta of ${tableId} is not in order`);
        }
      }
    }
  }
}

const VALUE_FIELDS: readonly RowField[] = ['parent', 'key', 'geometry', 'look', 'properties:n'];

/**
 * Throws when the rows the tables read are not the ones of the model, in its order (only the set
 * while a reorder of the table waits: its rows are read in the order before), with its values
 * (`values`), and the copies of their states; or when a row deleted is not, or the other way
 */
export function checkRead(m: Model, tested: Tested, values: boolean): void {
  const inside = insideOf(tested);
  for (const tableId of TABLES) {
    let got = tested.idsIn(tableId);
    let want = idsWritten(m, tableId);
    if (inside.swaps.versions.reorders(tested.store.rowTable(tableId)).length > 0) {
      got = [...got].sort();
      want = [...want].sort();
    }
    if (got.join() !== want.join()) {
      const w = new Set(want);
      const g = new Set(got);
      const extra = got.filter((id) => !w.has(id));
      const lost = want.filter((id) => !g.has(id));
      const twice = got.filter((id, i) => got.indexOf(id) !== i);
      const kind = twice.length
        ? 'TWICE'
        : extra.length && lost.length
          ? 'EXTRA+LOST'
          : extra.length
            ? 'EXTRA'
            : lost.length
              ? 'LOST'
              : 'PLACE';
      const back = extra.filter((id) => !m.rows.has(id) || m.rows.get(id)?.deleted).length;
      throw new Error(
        `READ ${kind}${back ? ' (deleted)' : ''} in ${tableId} extra=${extra.slice(0, 4)} lost=${lost.slice(0, 4)} twice=${twice.slice(0, 4)}`,
      );
    }
    if (want.length === 0) continue;
    const refs = tested.refsOf(got);
    if (values) {
      const read = tested.tables.readValues(refs, VALUE_FIELDS);
      got.forEach((id, i) => {
        const row = m.rows.get(id) as ModelRow;
        const at = (f: string) => read.fields.get(f as RowField)?.[i];
        const fields: Array<[string, unknown, unknown]> = [
          ['parent', at('parent'), row.parent],
          ['key', at('key'), row.key],
          ['n', at('properties:n'), row.n],
          [
            'look',
            JSON.stringify(at('look')),
            JSON.stringify(row.l === null ? undefined : { width: row.l }),
          ],
          [
            'geometry',
            JSON.stringify((at('geometry') as { points: unknown } | undefined)?.points),
            JSON.stringify(row.g === null ? undefined : shapeIn(row.g, row.l).points),
          ],
        ];
        for (const [f, a, b] of fields) {
          if (a !== b) throw new Error(`VALUE ${f} of ${id} in ${tableId}: ${a} not ${b}`);
        }
      });
    }
    // The copy of the state of a row where it is read holds the bits written
    got.forEach((id, i) => {
      if (!tested.store.findPlace(refs[i])) throw new Error(`STATE no place of ${id}`);
      const copy = inside.foundGroup.state[inside.foundRow] & 3;
      const bits = m.rows.get(id)?.s ?? 0;
      if (copy !== bits) throw new Error(`STATE the copy of ${id} is ${copy} not ${bits}`);
    });
  }
  // The rows deleted (their ids not forgotten) are, and only they
  for (const [id, row] of m.rows) {
    const found = tested.writer.getRowRefWithDeleted(id);
    if (row.deleted && found && !found.deleted) throw new Error(`LOOKUP ${id} is not deleted`);
    if (!row.deleted && (!found || found.deleted)) throw new Error(`LOOKUP ${id} is deleted`);
  }
}

/**
 * Throws when a copy waiting is not a row of the delta of the table of its group read in another
 * group, or a table whose reorder waits has another version
 */
export function checkHeld(tested: Tested): void {
  const inside = insideOf(tested);
  for (const [handle, copy] of inside.swaps.versions.waiting) {
    const placed = inside.places.groupsByHandle.get(copy.group.handle);
    if (!placed || placed.group !== copy.group) {
      throw new Error(`WAITING the group of the copy of ${handle} is not in a table`);
    }
    if (inside.ids.deltaTable(handle) !== placed.table.serial) {
      throw new Error(`WAITING ${handle} is not a row of the delta of the table of its copy`);
    }
    const main = inside.ids.mainGroup(handle);
    if (main < 0 || main === copy.group.handle) {
      throw new Error(`WAITING ${handle} is not read in another group`);
    }
  }
  for (const tableId of TABLES) {
    const table = tested.store.rowTable(tableId);
    if (!table || inside.swaps.versions.reorders(table).length === 0) continue;
    const others = [...inside.swaps.versions.pending.values()].filter((v) => v.table === table);
    if (others.length !== 1) throw new Error(`REORDER ${tableId} has ${others.length} versions`);
  }
}

/**
 * Throws when new rows gathered hold more than the row limit of a page and one (`readyCutRows`),
 * every row counted (written deleted or not): the pages that end at the ready cuts of their rows
 * are cut out as they come, and all of them once they are past it. Also when they went out all at
 * once past it with more live rows after their last ready cut than it (`creationWork.liveCutOut`):
 * live rows that many hold a ready cut, so only rows not live take them past it. The ones cut out
 * are not gathered: they are built from the next frame, and no write continues them
 */
export function checkGathered(tested: Tested): void {
  if (creationWork.liveCutOut > 0) {
    const times = creationWork.liveCutOut;
    creationWork.liveCutOut = 0;
    throw new Error(
      `GATHERED new rows of more live rows than their bound went out all at once (${times} times)`,
    );
  }
  const most = readyCutRows(pageWork.targetRows);
  for (const creation of insideOf(tested).newRows.creations) {
    if (creation.status !== 'gathering') continue;
    if (creation.cutOut) {
      if (creation.idle <= CREATE_WAIT_FRAMES) {
        throw new Error(`GATHERED new rows cut out are continued (${creation.size} rows)`);
      }
      continue;
    }
    if (creation.size > most) {
      throw new Error(`GATHERED new rows gathered hold ${creation.size} rows, past ${most}`);
    }
  }
}

/**
 * The scenes the steps of the sequences came to, counted over every sequence run (so that a test
 * sees that the sequences it runs come to the scenes they are made for):
 *
 * - `deltaInVersion`: rows of a write that went to the delta while a next version of their table
 *   was pending
 * - `writeInCount`: a write that began again a count of the live rows of its table going on (it
 *   changed the table: a write of values or states that changes none is not counted)
 * - `memberReorders`: a group given a new key whose members are cut out of their pages, among them
 *   a member that came with the rows of the sequence (`NewRow.arrived`): the version that puts
 *   them in their new order started
 * - `answersOutOfOrder`: an answer of the Worker given before one asked earlier
 * - `pagesAtEndInWork`: pages of their own given at the end of the table after others (`tail`),
 *   while a next version of the table was pending or its live rows were counted
 * - `carriedAtEndInWork`: the same, of pages of one builder carried over the blocks
 * - `editsAfterVersion`: a row of the group after the groups a next version of the table swapped
 *   in within a frame edited after the frame (`pastVersion`)
 */
export const arrivalScenes = {
  deltaInVersion: 0,
  writeInCount: 0,
  memberReorders: 0,
  answersOutOfOrder: 0,
  pagesAtEndInWork: 0,
  carriedAtEndInWork: 0,
  editsAfterVersion: 0,
};

/** What was going on in the table `t` before a step (`countScenes`) */
interface Going {
  version: boolean;
  count: boolean;
}

/** What is going on in the table `t` (null while it is not there) */
function goingOn(tested: Tested): Going | null {
  const inside = insideOf(tested);
  const table = tested.store.rowTable('t');
  if (!table) return null;
  return {
    version: inside.swaps.versions.hasPending(table),
    count: inside.pageFills.counts.has(table),
  };
}

/** Counts the scenes of `arrivalScenes` a step came to, from what was going on before it */
function countScenes(tested: Tested, step: Step, before: Going): void {
  const inside = insideOf(tested);
  const table = tested.store.rowTable('t');
  // The count going on was let go of, and the table is to be counted again
  if (
    before.count &&
    table &&
    !inside.pageFills.counts.has(table) &&
    inside.pageFills.changed.has(table)
  ) {
    arrivalScenes.writeInCount++;
  }
  if ((step.op === 'create' || step.op === 'pages') && before.version) {
    const inDelta = step.rows.some((row) => {
      const handle = tested.writer.getRowRefWithDeleted(row.id)?.row;
      return handle !== undefined && inside.ids.deltaTable(handle) >= 0;
    });
    if (inDelta) arrivalScenes.deltaInVersion++;
  }
}

/** What a sequence ran to: its failure (null for none) and the step it failed at */
export interface Result {
  fail: string | null;
  at: number;
}

/** Counts the answers of the side that draws (`swapped`, `dropped`) */
export const ends = { swapped: 0, dropped: 0 };

/** Attaches a side that draws, answering as `Held` says */
export function attach(tested: Tested, each: boolean): Held {
  const state: Held = { up: false, salt: each ? 0 : null, detach: () => {} };
  state.detach = tested.store.attachReceiver({
    uploaded: (version) =>
      state.answers
        ? (state.answers.shift() ?? false)
        : state.salt === null
          ? state.up
          : ((version.id * 2654435761 + state.salt * 40503) >>> 7) % 3 === 0,
    swapped: () => {
      ends.swapped++;
    },
    dropped: () => {
      ends.dropped++;
    },
  });
  return state;
}

/** How a sequence is run */
export interface RunOptions {
  /** Whether a side that draws holds the versions */
  hold: boolean;
  /** Whether it answers each version by the salt (the versions go in another order) */
  each: boolean;
  /** Whether the checks are made after every step, or at the end only */
  check: 'each' | 'end';
  /** Whether a Worker builds the versions (every version: none is merged on the main thread) */
  worker?: boolean;
  /** Whether the rows are of every dimensions (`harnessShapes.dimensions`) */
  dimensions?: boolean;
}

/**
 * Runs a sequence on new tables. What the tables report (a version that went wrong, with no caller
 * to throw to) fails it
 */
export async function run(list: readonly Step[], o: RunOptions): Promise<Result> {
  versionWork.inlineRows = o.worker ? 0 : FOLD_INLINE_ROWS;
  const report = console.error;
  const reported: unknown[] = [];
  harnessShapes.dimensions = o.dimensions === true;
  console.error = (error: unknown) => {
    reported.push(error);
  };
  try {
    return await runOn(list, o, reported);
  } finally {
    console.error = report;
    harnessShapes.dimensions = false;
    versionWork.inlineRows = FOLD_INLINE_ROWS;
  }
}

async function runOn(list: readonly Step[], o: RunOptions, reported: unknown[]): Promise<Result> {
  const tested = tablesOf(o.worker === true);
  const turn = async () => {
    for (let k = 0; k < 4; k++) await Promise.resolve();
  };
  const m = newModel();
  const held = o.hold ? attach(tested, o.each) : null;
  const inside = insideOf(tested);
  // A reference freed is held by no copy waiting, and by no version but a reorder (its groups,
  // the rows that stay in the delta, the rows it leaves out, the values written in place)
  const freedHeld: string[] = [];
  const free = inside.ids.free.bind(inside.ids);
  inside.ids.free = (h: number) => {
    if (inside.ids.has(h)) {
      if (inside.swaps.versions.waiting.has(h)) freedHeld.push(`a copy waiting holds ${h}`);
      for (const v of inside.swaps.versions.pending.values()) {
        if (v.orders) continue;
        if (v.stays.has(h)) freedHeld.push(`the version ${v.id} keeps ${h} in the delta`);
        if (v.dropped.includes(h)) freedHeld.push(`the version ${v.id} leaves ${h} out`);
        if (v.log.some((e) => e.handle === h)) freedHeld.push(`the version ${v.id} wrote ${h}`);
        if (v.groups?.some((g) => g.data.rows.includes(h))) {
          freedHeld.push(`the version ${v.id} holds ${h}`);
        }
      }
    }
    free(h);
  };
  // The ids of the members of groups that came with the rows of the sequence
  const arrived = new Set<string>();
  const versions = inside.swaps.versions;
  const startReorder = versions.startReorder.bind(versions);
  versions.startReorder = (...args: unknown[]) => {
    const groups = args[1] as readonly RowGroup[];
    const holds = (group: RowGroup): boolean => {
      for (let r = 0; r < group.data.length; r++) {
        if (group.data.groups[r] < 0) continue;
        if (arrived.has(tested.tables.getRowId(group.data.rows[r]) as string)) return true;
      }
      return false;
    };
    if (groups.some(holds)) arrivalScenes.memberReorders++;
    return startReorder(...args);
  };
  let at = 0;
  /**
   * @param heavy Whether the heavy checks of what the tables derive are made, and every read of
   *   the order compared (`DerivedChecks`): every 4 steps (when the values are compared), and at
   *   the end
   */
  const look = (values: boolean, heavy = values) => {
    if (reported.length > 0) throw new Error(`REPORTED ${String(reported[0])}`);
    if (freedHeld.length > 0) throw new Error(`FREED ${freedHeld[0]}`);
    checkOrder(tested);
    checkRead(m, tested, values);
    checkHeld(tested);
    checkGathered(tested);
    checkDerived(tested.store, { heavy, orders: heavy ? 'every' : 'sampled' });
  };
  try {
    for (; at < list.length; at++) {
      // The revision is checked every 4 steps (a view of the rows read is made before the step)
      const view = o.check === 'each' && at % 4 === 0 ? takeRevisionView(tested.store) : null;
      const before = goingOn(tested);
      const step = list[at];
      if (step.op === 'create' || step.op === 'pages') {
        for (const row of step.rows) if (row.arrived) arrived.add(row.id);
      }
      apply(step, m, tested, held);
      if (before) countScenes(tested, list[at], before);
      if (view) checkRevision(view, tested.store);
      if (o.worker) await turn();
      if (o.check === 'each') look(at % 4 === 0);
    }
    if (held) {
      held.up = true;
      held.salt = null;
      held.detach();
    }
    if (o.worker) {
      for (let k = 0; k < 64 && (tested.store.hasPendingWork || tested.queue.length > 0); k++) {
        tested.store.flushVersions();
        for (const done of tested.queue.splice(0)) done();
        await turn();
        tested.store.rebuild(steps(9));
        tested.store.swap();
        tested.store.addQueuedPages();
      }
    }
    tested.store.flushVersions();
    tested.store.swap();
    tested.store.flushVersions();
    if (tested.store.hasPendingWork) throw new Error('END work is left once flushed');
    look(true);
    checkSettled(tested.store);
    const pending = inside.swaps.versions.pending.size;
    const waiting = inside.swaps.versions.waiting.size;
    const left = inside.kept.goneHandles.size;
    if (pending + waiting + left > 0) {
      throw new Error(`END ${pending} versions, ${waiting} copies, ${left} references wait`);
    }
    return { fail: null, at: -1 };
  } catch (error) {
    return { fail: (error as Error).message, at };
  }
}

/** A kind of sequences: how they are made and run, and how many */
export interface Kind {
  name: string;
  options: Options;
  run: RunOptions;
  /** The seeds run by the tests (from 1) */
  count: number;
  /** The seeds of the whole sweep */
  full: number;
}

const kind = (
  name: string,
  options: Partial<Options>,
  hold: Options['hold'],
  count: number,
  full: number,
): Kind => ({
  name,
  options: { len: 40, hold, marks: false, ...options },
  run: {
    hold: hold !== 'none',
    each: hold === 'each',
    check: 'each',
    worker: options.worker,
    dimensions: options.dimensions,
  },
  count,
  full,
});

/** The kinds of sequences */
export const KINDS: readonly Kind[] = [
  kind('none held', {}, 'none', 500, 6_000),
  kind('the even seeds held', {}, 'half', 500, 6_000),
  kind('all held', {}, 'all', 1_000, 12_000),
  kind('all held, 80 steps', { len: 80 }, 'all', 500, 6_000),
  kind('each held by its version', {}, 'each', 500, 6_000),
  kind('all held, the write mark moved on', { marks: true }, 'all', 500, 6_000),
  kind('references given again, each held by its version', { reuse: true }, 'each', 500, 6_000),
  kind('a Worker, all held', { worker: true }, 'all', 500, 6_000),
  kind('a Worker, none held', { worker: true }, 'none', 500, 6_000),
  kind('rows put in the delta as they are, each held', { toDelta: true }, 'each', 500, 6_000),
  kind('rows of every dimensions, all held', { dimensions: true }, 'all', 500, 6_000),
  kind(
    'rows of every dimensions put in the delta, each held',
    { dimensions: true, toDelta: true },
    'each',
    500,
    6_000,
  ),
  kind(
    'rows of every dimensions, a Worker, references given again, all held',
    { dimensions: true, worker: true, reuse: true },
    'all',
    500,
    6_000,
  ),
];

/** The kinds the whole sweep adds */
export const FULL_KINDS: readonly Kind[] = [
  kind('references given again, all held', { reuse: true }, 'all', 0, 6_000),
  kind(
    'a Worker, references given again, each held, 80 steps',
    { worker: true, reuse: true, len: 80 },
    'each',
    0,
    3_000,
  ),
];

/** Whether the whole sweep is run */
export const FULL_SWEEP = process.env.KASANE_VERSIONS_SWEEP === 'full';

/**
 * The values the sweeps cut the rows into pages with (`pageWork`): small targets, so that tens
 * of rows make many pages, and few rows cut again at once
 */
export const SMALL_PAGES = {
  targetRows: 16,
  targetVertices: 160,
  recutRunRows: 48,
  strictFlush: true,
};

/** Runs work with the values of `pageWork` given, and puts the ones before back */
export async function withPageWork<R>(
  values: Partial<typeof pageWork>,
  work: () => Promise<R> | R,
): Promise<R> {
  const before = { ...pageWork };
  Object.assign(pageWork, values);
  try {
    return await work();
  } finally {
    Object.assign(pageWork, before);
  }
}

/** Runs the seeds of a kind (the ones `only` takes, when given), with small pages (`SMALL_PAGES`) */
export async function sweep(
  k: Kind,
  only?: (seed: number) => boolean,
): Promise<{ count: number; failed: Array<{ seed: number; at: number; fail: string }> }> {
  const last = FULL_SWEEP ? k.full : k.count;
  const failed: Array<{ seed: number; at: number; fail: string }> = [];
  let count = 0;
  await withPageWork(SMALL_PAGES, async () => {
    for (let seed = 1; seed <= last; seed++) {
      if (only && !only(seed)) continue;
      const holds = k.options.hold === 'half' ? seed % 2 === 0 : k.run.hold;
      const r = await run(generate(seed, k.options), { ...k.run, hold: holds });
      count++;
      if (r.fail) failed.push({ seed, at: r.at, fail: r.fail });
    }
  });
  return { count, failed };
}

/** How the rows of a sequence of arrivals come (`generateArrivals`) */
export interface ArrivalOptions {
  /**
   * Whether a Worker builds the new rows and the versions, and when it answers: at once (by the
   * next step), or late (after frames made from the seed, not in the order it was asked)
   */
  worker?: 'atOnce' | 'late';
  /**
   * Whether rows come as pages (`addPages`): a third, two thirds or all of the writes; pages of
   * sizes made from the seed (one page of a whole write among them, and pages cut with other
   * targets than the table's), given in one call or a call each, in the order of the table or
   * not, and the writes given in another order than the table's in half of the seeds; or, in half
   * of the seeds whose rows come at the end of the table, as the blocks of a table opened, one
   * after another in the order of the table with a frame between them (`tail`): the pages of one
   * builder carried over them, or the pages of each cut alone
   */
  pages?: boolean;
  /**
   * Whether rows are written meanwhile among the rows that came, while their pages are cut again or
   * counted: new rows into the delta, as writes of few rows and
   * as pages whose keys are among those of the pages of the table, and more writes once the last
   * rows came (in two seeds of three: the others end with the rows that came)
   */
  meanwhile?: boolean;
  /** Whether the rows come as members of the group in half of the seeds that make one */
  inGroup?: boolean;
}

/** An id whose head the number mixes, so that the hashes of the ids spread as those made at random */
const mixedId = (prefix: string, n: number): string =>
  `${(Math.imul(n + 1, 2654435761) >>> 0).toString(16).padStart(8, '0')}-${prefix}${n}`;

/**
 * A sequence of arrivals made from a seed: rows of a table come in writes of sizes made from the
 * seed (fewer than `CREATE_GROUP_MIN_ROWS` among them), with frames between them (more than
 * `CREATE_WAIT_FRAMES` among them), at the head of the table, between two of its pages or at its
 * end, the table holding rows or none before; some written deleted; written again, deleted and put
 * back, written another shape in place, and their next versions dropped by a reorder of a group,
 * while they come.
 * The steps are those of `run`: once they are run, the work is done and the pages are checked
 * against the rows cut at once (`checkSettled`)
 *
 * Made with the targets of `pageWork` (the place between two pages is found by cutting the rows
 * before and the members of the group as the builder does)
 */
export function generateArrivals(seed: number, o: ArrivalOptions = {}): Step[] {
  const int = seeded(seed * 104_729 + 7);
  const pick = <V>(list: readonly V[]): V => list[int(list.length)];
  const out: Step[] = [];
  let made = 0;
  let tokens = 0;
  const pad = (i: number): string => String(i).padStart(4, '0');
  const work = (): void => {
    out.push({ op: 'frame', steps: 1 + int(4), take: true });
    if (o.worker === 'atOnce') out.push({ op: 'settle' });
    if (o.worker === 'late') {
      // None of the answers, every one, or some of them anywhere among those asked
      const answers = int(4);
      if (answers === 1) out.push({ op: 'settle' });
      if (answers >= 2) {
        out.push({ op: 'settle', picks: Array.from({ length: 1 + int(3) }, () => int(8)) });
      }
    }
  };

  // The rows of the table before, settled, and a group of some of them
  const before = int(3) === 0 ? 0 : 20 + int(100);
  const prior: NewRow[] = Array.from({ length: before }, (_, i) => ({
    id: mixedId('p', made),
    parent: 't',
    key: `M${pad(i * 4)}`,
    n: made++,
  }));
  if (before > 0) {
    out.push({ op: 'create', rows: prior });
    out.push({ op: 'flush' });
  }
  // The group between two rows before (its key is none of theirs), and its members
  const grouped = before > 0 && int(2) === 0;
  const groupKey = `M${pad(int(before) * 4 + 2)}`;
  const members: NewRow[] = grouped
    ? Array.from({ length: 1 + int(8) }, (_, i) => ({
        id: mixedId('q', made),
        parent: 'g',
        key: `G${pad(i)}`,
        n: made++,
      }))
    : [];
  if (grouped) {
    out.push({ op: 'group', id: 'g', key: groupKey, table: 't' });
    out.push({ op: 'create', rows: members });
    out.push({ op: 'flush' });
  }

  // Where the rows come: the head, after a page of the rows before, or the end; or among the members
  // of the group, before them or after one of them
  const parent = o.inGroup && grouped && int(2) === 0 ? 'g' : 't';
  let prefix = 'Z';
  const at = parent === 'g' ? 3 : before === 0 ? 2 : int(3);
  if (at === 0) prefix = 'A';
  if (at === 3) {
    const after = int(members.length + 1);
    prefix = after === 0 ? 'F' : `G${pad(after - 1)}~`;
  }
  if (at === 1) {
    // The rows before and the members of the group cut as the table cuts them: the key of the
    // order of a member among the items of the table is that of its group
    const builder = createPageDataBuilder({
      columns: COLUMNS,
      groups: grouped ? [{ group: 1, id: 'g', key: groupKey }] : [],
      targetRows: pageWork.targetRows,
      targetVertices: pageWork.targetVertices,
    });
    const keyOf = new Map<string, string>();
    for (const { id, key, n } of prior) {
      builder.addRow({ id, key, values: valuesOf(n) } as never);
      keyOf.set(id, key);
    }
    for (const { id, key, n } of members) {
      builder.addRow({ id, key, group: 1, values: valuesOf(n) } as never);
      keyOf.set(id, groupKey);
    }
    const pages = builder.finish();
    const lastOf = (k: number): string =>
      keyOf.get(utf8String(pages[k].ids, pages[k].length - 1)) as string;
    // After the last row of a page but the last, unless the page after begins within the same
    // group (its key is a head of the keys that follow it): after the last page when none is
    const ends = pages
      .slice(0, -1)
      .map((_, k) => k)
      .filter((k) => lastOf(k) !== keyOf.get(utf8String(pages[k + 1].ids, 0)));
    prefix = `${lastOf(ends.length > 0 ? ends[int(ends.length)] : pages.length - 1)}~`;
  }

  // The rows that come, in writes, of which some are written deleted (tenths of the rows of half of
  // the writes) in a sequence of four
  const dead = int(4) === 0 ? pick([5, 9, 10]) : 0;
  const count = 30 + int(300);
  const rows: NewRow[] = Array.from({ length: count }, (_, i) => ({
    id: mixedId('r', made),
    parent,
    key: `${prefix}${pad(i)}`,
    n: made++,
    ...(parent === 'g' ? { arrived: true } : {}),
  }));
  const writes: NewRow[][] = [];
  for (let from = 0; from < count; ) {
    const size = int(3) === 0 ? 1 + int(63) : 64 + int(60);
    writes.push(rows.slice(from, from + size));
    from += size;
  }
  // The writes that come as pages: a third, two thirds or all of them
  const paged = o.pages ? int(3) : -1;
  // In half of the seeds of pages at the end of the table, the writes come as the blocks of a table
  // opened, in the order of the table, a frame apart, so that the pages come while the pages before
  // them are cut again or counted: the pages of one builder carried over them, or each cut alone
  const blocks = paged >= 0 && at === 2 && int(2) === 0;
  // Not in the order of their keys, now and then (in half of the seeds of pages)
  if (!blocks && (int(5) === 0 || (o.pages && int(2) === 0))) {
    for (let i = writes.length - 1; i > 0; i--) {
      const j = int(i + 1);
      [writes[i], writes[j]] = [writes[j], writes[i]];
    }
  }
  const written: NewRow[] = [];
  const kept: Array<{ ids: string[] }> = [];
  // New rows among the rows written, to the delta: a write of few rows, or a page (its keys among
  // the keys of pages of the table), in two seeds of three
  const meanwhile = o.meanwhile === true && int(3) > 0;
  let among = 0;
  const writeAmong = (): void => {
    if (written.length === 0) return;
    const after = pick(written).key;
    const fresh = Array.from({ length: 1 + int(6) }, () => ({
      id: mixedId('s', made),
      parent,
      key: `${after}y${pad(among++)}`,
      n: made++,
      ...(parent === 'g' ? { arrived: true } : {}),
    }));
    out.push(
      int(3) === 0
        ? { op: 'pages', table: 't', rows: fresh, targetRows: pageWork.targetRows }
        : { op: 'create', rows: fresh },
    );
    written.push(...fresh);
  };
  if (blocks) {
    out.push({ op: 'tail', table: 't', blocks: writes, carried: int(2) === 0, steps: 64 });
    written.push(...rows);
  }
  for (const write of blocks ? [] : writes) {
    if (paged >= 0 && int(3) <= paged) {
      // Pages cut with the targets of the table, with smaller or larger ones, or one page of the
      // whole write
      out.push({
        op: 'pages',
        table: 't',
        rows: write,
        targetRows: pick([4, 16, 40, 1000]),
        ...(int(2) === 0 ? { order: 1 + int(1_000) } : {}),
        ...(int(2) === 0 ? { apart: true } : {}),
      });
    } else {
      // The rows of a write not in the order of their keys, now and then
      const sent =
        dead > 0 && int(2) === 0
          ? write.map((row) => (int(10) < dead ? { ...row, deleted: true } : row))
          : write;
      out.push({ op: 'create', rows: int(4) === 0 ? [...sent].reverse() : sent });
    }
    written.push(...write);
    // Frames between the writes: none, a few, or past the wait of the new rows
    const frames = pick([0, 0, 1, 2, 4]);
    for (let f = 0; f < frames; f++) work();
    // What happens to the rows while they come
    const some = (k: number): string[] => [
      ...new Set(Array.from({ length: 1 + int(k) }, () => pick(written).id)),
    ];
    switch (int(8)) {
      case 0:
        out.push({ op: 'value', ids: some(3), what: pick([1, 2, 5]), n: made++ });
        break;
      case 1: {
        const token = `k${tokens++}`;
        const ids = some(4);
        out.push({ op: 'remove', ids, token });
        kept.push({ ids });
        break;
      }
      case 2:
        out.push({ op: 'remove', ids: some(2) });
        break;
      case 3: {
        const back = kept.shift();
        if (back) out.push({ op: 'restore', ids: back.ids, n: made++ });
        break;
      }
      case 4:
        if (grouped)
          out.push({ op: 'gkey', id: 'g', key: pick(['A', `M${pad(int(before) * 4)}`]) });
        break;
      case 5:
        out.push({
          op: 'move',
          moves: some(2).map((id) => ({ id, key: `${prefix}${pad(int(count))}x` })),
        });
        break;
      case 6:
      case 7:
        if (meanwhile) writeAmong();
        break;
      default:
        break;
    }
  }
  for (let f = 0; f < 4; f++) {
    work();
    // A row after the groups a next version swapped in edited, its first live row or another
    if (int(2) === 0) {
      out.push({
        op: 'pastVersion',
        table: 't',
        steps: 1 + int(4),
        n: made++,
        remove: int(2) === 0,
      });
    }
    // Rows written once the last rows came, while their pages are cut again
    if (meanwhile && int(2) === 0) writeAmong();
    // The group given a new key once its members came, in pages most of them
    if (o.inGroup && grouped && int(4) === 0) {
      out.push({ op: 'gkey', id: 'g', key: pick(['A', `M${pad(int(before) * 4)}`, groupKey]) });
    }
  }
  if (meanwhile) for (let f = 0; f < 4; f++) work();
  return out;
}

/**
 * Makes a failing sequence shorter, as `shrinkModelSteps` does: runs of steps are taken out, halved
 * down to one, while the sequence still fails
 */
export async function shrinkSteps(
  list: readonly Step[],
  fails: (list: readonly Step[]) => Promise<boolean>,
): Promise<Step[]> {
  let current = [...list];
  let size = Math.max(1, Math.floor(current.length / 2));
  while (size >= 1) {
    let removed = false;
    for (let start = 0; start < current.length; ) {
      const candidate = [...current.slice(0, start), ...current.slice(start + size)];
      if (candidate.length < current.length && (await fails(candidate))) {
        current = candidate;
        removed = true;
      } else {
        start += size;
      }
    }
    if (!removed || size === 1) size = Math.floor(size / 2);
  }
  return current;
}

/** How the arrivals of the seeds are run (`arrivals`) */
export interface ArrivalRun extends ArrivalOptions {
  /** The shapes of the rows counted (`harnessShapes`) on these seeds */
  counted?: (seed: number) => boolean;
  /** The seeds run with the Worker of `worker` (every seed when omitted), the others without one */
  workerOn?: (seed: number) => boolean;
}

/**
 * Runs the arrivals of seeds with small pages (`SMALL_PAGES`): a seed that fails is made shorter
 * and given with its steps
 */
export async function arrivals(
  seeds: number,
  o: ArrivalRun,
): Promise<Array<{ seed: number; at: number; fail: string; steps: string }>> {
  const failed: Array<{ seed: number; at: number; fail: string; steps: string }> = [];
  await withPageWork(SMALL_PAGES, async () => {
    for (let seed = 1; seed <= seeds; seed++) {
      harnessShapes.counted = o.counted?.(seed) ?? false;
      try {
        const worker = o.worker !== undefined && (o.workerOn?.(seed) ?? true);
        const options: RunOptions = {
          hold: false,
          each: false,
          check: 'each',
          worker,
        };
        const list = generateArrivals(seed, worker ? o : { ...o, worker: undefined });
        const r = await run(list, options);
        if (!r.fail) continue;
        const shorter = await shrinkSteps(
          list,
          async (candidate) => (await run(candidate, options)).fail !== null,
        );
        const last = await run(shorter, options);
        failed.push({
          seed,
          at: last.at,
          fail: last.fail ?? r.fail,
          steps: JSON.stringify(shorter).slice(0, 2_000),
        });
      } finally {
        harnessShapes.counted = false;
      }
    }
  });
  return failed;
}
