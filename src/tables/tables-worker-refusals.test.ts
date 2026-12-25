// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Tables whose Worker refuses the work it is handed (`TablesWorker`), in every way a call can fail:
 * the work ends, the rows are those of tables without a Worker, and each group is refused once
 * for each of its versions
 */

import { byteColumnFromStrings } from '@sakuzu/tabane/columns';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPageBuilder,
  createTables,
  mergePages,
  type Page,
  type RowField,
  type TablesWorker,
} from '../index.js';
import { listPages, type PageData, type TableWorkBudget } from '../render.js';
import { pageWork } from './page-fills.js';
import type { TablesStore } from './tables-store.js';
import { versionWork } from './versions.js';

const COLUMNS = {
  geometry: 'shape',
  look: { type: 'value', dictionary: 'tables' },
  name: 'value',
} as const;
const FIELDS: readonly RowField[] = ['parent', 'key', 'geometry', 'look', 'name'];

const UNBOUNDED: TableWorkBudget = {
  canStep: () => true,
  step: (work) => work(Number.POSITIVE_INFINITY),
};

/** A budget of a number of steps */
function steps(count: number): TableWorkBudget {
  let left = count;
  return {
    canStep: () => left > 0,
    step: (work) => {
      left--;
      return work(Number.POSITIVE_INFINITY);
    },
  };
}

const point = (x: number) => ({ name: 'Point', depth: 0 as const, points: [x, x / 2] });
const keyOf = (i: number): string => `K${String(i).padStart(6, '0')}`;
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Every way a call of the Worker can fail */
const WAYS = {
  rejects: () => Promise.reject(new Error('refused')),
  throws: () => {
    throw new Error('refused');
  },
  'answers no promise and no pages': () => undefined,
  'answers something else than pages': () => Promise.resolve([null]),
  'answers no page': () => Promise.resolve([]),
} as const;
const EACH_WAY = Object.entries(WAYS).map(([name, fail]) => ({
  name,
  fail: fail as unknown as () => Promise<never>,
}));

const inlineRows = versionWork.inlineRows;
const { targetRows } = pageWork;
let reported: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  versionWork.inlineRows = 0;
  pageWork.targetRows = 20;
  reported = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  versionWork.inlineRows = inlineRows;
  pageWork.targetRows = targetRows;
  reported.mockRestore();
});

/** Tables with a Worker (or none), and what the tests write and read of them */
function tablesOf(worker?: TablesWorker) {
  const { tables, writer } = createTables({ columns: COLUMNS, ...(worker && { worker }) });
  const store = listPages(tables) as TablesStore;

  /** Writes rows `[id, place of the key]` */
  const write = (rows: ReadonlyArray<readonly [string, string]>, table = 't'): void => {
    writer.writeRows({
      rows: writer.allocateRowRefs(byteColumnFromStrings(rows.map(([id]) => id))),
      fields: new Map<RowField, unknown[]>([
        ['parent', rows.map(() => table)],
        ['key', rows.map(([, key]) => key)],
        ['geometry', rows.map((_, i) => point(i))],
        ['look', rows.map((_, i) => ({ width: i % 3 }))],
        ['name', rows.map(([id]) => id)],
      ]),
    });
  };

  /** Takes in pages of rows `r0`, `r1`..., the keys of even numbers */
  const addPages = (count: number, table = 't'): void => {
    const builder = createPageBuilder({ columns: COLUMNS, targetRows: pageWork.targetRows });
    for (let i = 0; i < count; i++) {
      builder.addRow({
        id: `${table}-r${i}`,
        key: keyOf(2 * i),
        values: { geometry: point(i), look: { width: i % 4 }, name: `r${i}` },
      });
    }
    writer.addPages(table, builder.finish());
  };

  /** Runs frames until no work is left: the number of frames */
  const run = async (most: number, budget: () => TableWorkBudget = () => UNBOUNDED) => {
    let frames = 0;
    for (; store.hasPendingWork && frames < most; frames++) {
      store.rebuild(budget());
      await settled();
      store.advanceQueuedBlocks(UNBOUNDED);
    }
    expect(store.hasPendingWork).toBe(false);
    return frames;
  };

  const read = (table = 't') => {
    const view = tables.get(table);
    const refs = view?.listRowRefs(0, view.rowCountWithDeleted) ?? new Int32Array(0);
    const { fields, deleted } = tables.readValues(refs, [...FIELDS, 'deleted']);
    return {
      ids: Array.from(refs, (ref) => tables.getRowId(ref)),
      fields: FIELDS.map((field) => fields.get(field)),
      deleted,
    };
  };

  /** The ids of the rows of each page of a table */
  const pages = (table = 't'): string[][] => {
    const rows = store.rowTable(table);
    return Array.from({ length: rows?.groupCount ?? 0 }, (_, g) =>
      Array.from(rows?.groupAt(g).data.rows ?? [], (ref) => tables.getRowId(ref) as string),
    );
  };

  return { tables, writer, store, write, addPages, run, read, pages };
}

/** A Worker that always fails a way, and the calls it was handed */
function failing(fail: () => Promise<never>) {
  const calls = { merge: 0, build: 0 };
  const worker: TablesWorker = {
    merge: () => {
      calls.merge++;
      return fail();
    },
    build: () => {
      calls.build++;
      return fail();
    },
  };
  return { worker, calls };
}

/** The groups whose merges were refused and not made since */
const refusedIn = (store: TablesStore): ReadonlySet<number> =>
  (store as unknown as { swaps: { versions: { refused: ReadonlySet<number> } } }).swaps.versions
    .refused;

/** The number of values the tables keep of the column `look` */
const looksIn = (store: TablesStore): number =>
  (store as unknown as { styles: { size: number } }).styles.size;

/** Pages of as many rows as given that the tables cannot take in: only their number of rows is right */
type Spoil = (page: PageData) => unknown;
const SPOILT: Record<string, Spoil> = {
  'nothing but their number of rows': ({ length }) => ({ length }),
  'no keys': (page) => ({ ...page, keys: undefined }),
  'no ids': (page) => ({ ...page, ids: undefined }),
  'no shapes': (page) => ({ ...page, shapes: [] }),
  'a value column missing': (page) => ({ ...page, wholes: page.wholes.slice(1) }),
  'fewer hashes than rows': (page) => ({ ...page, idHashes: page.idHashes.slice(1) }),
};

/** A Worker whose answers have their last page spoilt, those before it as they are */
function spoiling(spoil: Spoil): TablesWorker {
  const spoilt = (pages: Page[]) =>
    Promise.resolve([...pages.slice(0, -1), spoil(pages[pages.length - 1] as PageData)] as Page[]);
  return {
    merge: (merge) => spoilt(mergePages(merge)),
    build: (rows, { groups, targetRows }) => {
      const builder = createPageBuilder({ columns: COLUMNS, groups, targetRows });
      for (const row of rows) builder.addRow(row);
      return spoilt(builder.finish());
    },
  };
}

/** Merges ended by the main thread, the values of the rows written over and let go of */
async function endsMerges(worker: TablesWorker): Promise<void> {
  const tested = tablesOf(worker);
  const other = tablesOf();
  for (const made of [tested, other]) {
    made.addPages(200);
    await made.run(200);
    made.write(Array.from({ length: 50 }, (_, i) => [`x${i}`, keyOf(8 * i + 1)] as const));
    await made.run(200);
    // Values of their own, written over: each is let go of once no row uses it
    const refs = made.tables.get('t')?.listRowRefs(0, 250) as Int32Array;
    const looks = (of: (i: number) => number) =>
      new Map([['look', Array.from(refs, (_, i) => ({ width: of(i) }))]]);
    made.writer.writeRows({ rows: refs, fields: looks((i) => 100 + i) });
    made.write([['y', keyOf(3)]]);
    await made.run(200);
    made.writer.writeRows({ rows: refs, fields: looks(() => 7) });
    await made.run(200);
  }
  expect(reported).toHaveBeenCalled();
  expect(tested.read()).toEqual(other.read());
  expect(tested.pages()).toEqual(other.pages());
  expect(looksIn(tested.store)).toBe(looksIn(other.store));
}

describe.each(Object.entries(SPOILT))('a Worker that answers a page with %s', (_, spoil) => {
  const worker = spoiling(spoil);

  it('ends its merges and keeps no value of a page refused', () => endsMerges(worker));

  it('ends the new rows it builds', async () => {
    const tested = tablesOf(worker);
    const other = tablesOf();
    for (const made of [tested, other]) {
      made.write(Array.from({ length: 100 }, (_, i) => [`n${i}`, keyOf(i)] as const));
      await made.run(200);
    }
    expect(reported).toHaveBeenCalled();
    expect(tested.read()).toEqual(other.read());
    expect(tested.pages()).toEqual(other.pages());
    expect(looksIn(tested.store)).toBe(looksIn(other.store));
  });
});

describe('a Worker that merges a page that is found unreadable as its group is made', () => {
  it('ends its merges and keeps no value of the pages before it', () =>
    endsMerges(
      spoiling((page) => ({
        ...page,
        shapes: page.shapes.map(
          (shape) =>
            shape && {
              ...shape,
              children: shape.children.map((form) => ({ ...form, coords: undefined })),
            },
        ),
      })),
    ));
});

describe('a Worker that builds with other columns than the tables', () => {
  it.each([
    ['without a column', { geometry: 'shape', name: 'value' }],
    ['with the values the tables keep in its pages', { ...COLUMNS, look: 'value' }],
  ] as const)('%s leaves the new rows to the main thread', async (_, columns) => {
    const worker: TablesWorker = {
      merge: (merge) => Promise.resolve(mergePages(merge)),
      build: (rows, { groups, targetRows }) => {
        const builder = createPageBuilder({ columns, groups, targetRows });
        for (const row of rows) builder.addRow(row);
        return Promise.resolve(builder.finish());
      },
    };
    const tested = tablesOf(worker);
    const other = tablesOf();
    for (const made of [tested, other]) {
      made.write(Array.from({ length: 100 }, (_, i) => [`n${i}`, keyOf(i)] as const));
      await made.run(200);
    }
    expect(reported).toHaveBeenCalled();
    expect(tested.read()).toEqual(other.read());
    expect(tested.pages()).toEqual(other.pages());
  });
});

describe.each(EACH_WAY)('a Worker that $name', ({ fail }) => {
  it('leaves the merges to the main thread, each refused once', async () => {
    const { worker, calls } = failing(fail);
    const tested = tablesOf(worker);
    const other = tablesOf();
    for (const made of [tested, other]) {
      made.addPages(1000);
      await made.run(200);
      // A row within every page
      made.write(Array.from({ length: 50 }, (_, i) => [`x${i}`, keyOf(40 * i + 1)] as const));
    }
    const groups = tested.pages().length;
    expect(groups).toBeGreaterThanOrEqual(20);
    calls.merge = 0;
    reported.mockClear();
    const frames = await tested.run(400);
    await other.run(400);
    expect(calls.merge).toBeGreaterThanOrEqual(20);
    // The groups of the rows written, and the ones cut again after them
    expect(calls.merge).toBeLessThanOrEqual(2 * groups);
    expect(frames).toBeLessThan(100);
    expect(reported).toHaveBeenCalledTimes(calls.merge);
    expect(tested.read()).toEqual(other.read());
    expect(tested.pages()).toEqual(other.pages());
    expect(tested.store.deltaRowCount()).toBe(0);
  });

  it('leaves the new rows to the main thread, built as without a Worker', async () => {
    const { worker, calls } = failing(fail);
    const tested = tablesOf(worker);
    const other = tablesOf();
    const rows = Array.from({ length: 400 }, (_, i) => [`n${i}`, keyOf(i)] as const);
    for (const made of [tested, other]) made.write(rows);
    await tested.run(400);
    await other.run(400);
    expect(calls.build).toBeGreaterThan(1);
    expect(reported.mock.calls.length).toBe(calls.build + calls.merge);
    expect(tested.read()).toEqual(other.read());
    expect(tested.pages()).toEqual(other.pages());
  });

  it('ends the work of a table that has rows of its delta only, and of two tables', async () => {
    const { worker, calls } = failing(fail);
    const tested = tablesOf(worker);
    const other = tablesOf();
    for (const made of [tested, other]) {
      made.write([['a', keyOf(1)]]);
      made.write([['b', keyOf(2)]], 'u');
      made.addPages(60, 'v');
      made.write([['c', keyOf(3)]], 'v');
      await made.run(200);
    }
    expect(calls.merge).toBeGreaterThanOrEqual(3);
    for (const table of ['t', 'u', 'v']) {
      expect(tested.read(table)).toEqual(other.read(table));
      expect(tested.pages(table)).toEqual(other.pages(table));
    }
  });
});

describe('a Worker that refuses once', () => {
  /** A Worker whose answers are given when told to: refused, or as the tables merge */
  function held() {
    const answers: Array<(refuse: boolean) => void> = [];
    const worker: TablesWorker = {
      merge: (merge) =>
        new Promise((resolve, reject) => {
          answers.push((refuse) =>
            refuse ? reject(new Error('refused')) : resolve(mergePages(merge)),
          );
        }),
      build: () => Promise.reject(new Error('not built here')),
    };
    return { worker, answers };
  }

  /** Frames until the Worker is handed a merge */
  const untilHanded = (store: TablesStore, answers: readonly unknown[]): void => {
    for (let f = 0; f < 6 && answers.length === 0; f++) store.rebuild(UNBOUNDED);
    expect(answers).toHaveLength(1);
  };

  /** Tables of three settled pages, a row written in the first and handed to the Worker */
  const handed = () => {
    const { worker, answers } = held();
    const made = tablesOf(worker);
    made.addPages(60);
    // Counted and settled without the Worker
    versionWork.inlineRows = inlineRows;
    made.store.flushVersions();
    versionWork.inlineRows = 0;
    expect(made.store.hasPendingWork).toBe(false);
    made.write([['x', keyOf(1)]]);
    untilHanded(made.store, answers);
    return { ...made, answers };
  };

  it('is handed the version after the next one', async () => {
    const { answers, store, write, read } = handed();
    answers.shift()?.(true);
    await settled();
    for (let f = 0; f < 6 && store.hasPendingWork; f++) store.rebuild(UNBOUNDED);
    expect(answers).toHaveLength(0);
    expect(store.hasPendingWork).toBe(false);
    expect(read().ids.slice(0, 3)).toEqual(['t-r0', 'x', 't-r1']);
    write([['y', keyOf(3)]]);
    untilHanded(store, answers);
    answers.shift()?.(false);
    await settled();
    store.rebuild(UNBOUNDED);
    expect(read().ids.slice(0, 5)).toEqual(['t-r0', 'x', 't-r1', 'y', 't-r2']);
    expect(store.deltaRowCount()).toBe(0);
  });

  it('merges the group refused on the main thread though another group goes first', async () => {
    const { answers, store, write, pages, read } = handed();
    answers.shift()?.(true);
    await settled();
    const last = store.rowTable('t');
    const group = last?.groupAt(last.groupCount - 1).handle as number;
    write([['z', keyOf(117)]]);
    store.urgeVersions([group]);
    // One step a frame: the group urged is handed to the Worker, the one refused is not
    for (let f = 0; f < 10 && store.deltaRowCount() > 1; f++) store.rebuild(steps(1));
    expect(answers).toHaveLength(1);
    expect(pages()[0]).toContain('x');
    answers.shift()?.(false);
    await settled();
    for (let f = 0; f < 6 && store.hasPendingWork; f++) store.rebuild(UNBOUNDED);
    expect(answers).toHaveLength(0);
    expect(store.hasPendingWork).toBe(false);
    expect(read().ids).toHaveLength(62);
  });

  it('refusing after the tables were cleared leaves nothing behind', async () => {
    const { answers, store, writer, addPages, write } = handed();
    writer.clear();
    answers.shift()?.(true);
    await settled();
    expect(reported).toHaveBeenCalledTimes(1);
    expect(store.hasPendingWork).toBe(false);
    expect(refusedIn(store).size).toBe(0);
    addPages(60, 'w');
    versionWork.inlineRows = inlineRows;
    store.flushVersions();
    versionWork.inlineRows = 0;
    write([['x2', keyOf(1)]], 'w');
    // The Worker is handed the next merge
    untilHanded(store, answers);
  });

  it('forgets the groups refused once the tables are cleared', async () => {
    const { answers, store, writer } = handed();
    answers.shift()?.(true);
    await settled();
    expect(refusedIn(store).size).toBe(1);
    writer.clear();
    expect(refusedIn(store).size).toBe(0);
    expect(store.hasPendingWork).toBe(false);
  });

  it('refusing after a group of the table was given another key leaves the reorder to end', async () => {
    const { worker, answers } = held();
    const { store, writer, tables, write, run, read } = tablesOf(worker);
    versionWork.inlineRows = inlineRows;
    const ref = 1;
    writer.writeGroups({
      groups: Int32Array.of(ref),
      fields: new Map([
        ['id', ['g']],
        ['parent', ['t']],
        ['key', [keyOf(5)]],
      ]),
    });
    write([
      ['a', keyOf(1)],
      ['b', keyOf(9)],
    ]);
    write([['m', keyOf(1)]], 'g');
    store.flushVersions();
    versionWork.inlineRows = 0;
    expect(read().ids).toEqual(['a', 'm', 'b']);
    write([['c', keyOf(2)]]);
    untilHanded(store, answers);
    writer.writeGroups({ groups: Int32Array.of(ref), fields: new Map([['key', [keyOf(20)]]]) });
    answers.shift()?.(true);
    await settled();
    for (let f = 0; f < 100 && store.hasPendingWork; f++) {
      store.rebuild(UNBOUNDED);
      answers.shift()?.(true);
      await settled();
    }
    await run(1);
    expect(read().ids).toEqual(['a', 'c', 'b', 'm']);
    expect(tables.getGroupKey(ref)).toBe(keyOf(20));
  });

  it('keeps the rows written and deleted while it is asked', async () => {
    const { answers, store, writer, tables, read } = handed();
    const refs = Int32Array.from(['x', 't-r1', 't-r2'], (id) => tables.getRowRef(id) as number);
    writer.writeRows({ rows: refs.slice(0, 2), fields: new Map([['name', ['x!', 'r1!']]]) });
    writer.writeRows({ rows: refs.slice(2), deleted: Uint8Array.of(1), fields: new Map() });
    writer.writeRows({ rows: refs.slice(1, 2), fields: new Map([['key', [keyOf(100_000)]]]) });
    const before = read();
    answers.shift()?.(true);
    await settled();
    for (let f = 0; f < 200 && store.hasPendingWork; f++) {
      store.rebuild(UNBOUNDED);
      answers.shift()?.(true);
      await settled();
    }
    expect(store.hasPendingWork).toBe(false);
    const after = read();
    const live = (rows: typeof before) => rows.ids.filter((_, i) => !rows.deleted?.[i]);
    expect(live(after)).toEqual(live(before));
    expect(live(after)).not.toContain('t-r2');
    expect(live(after).slice(-1)[0]).toBe('t-r1');
    expect(tables.readValues(refs.slice(0, 2), ['name']).fields.get('name')).toEqual(['x!', 'r1!']);
  });
});

describe('a Worker that refuses new rows', () => {
  it('leaves each creation to a step of the budget, not to the delta', async () => {
    const { worker, calls } = failing(WAYS.rejects);
    const { store, write } = tablesOf(worker);
    write(Array.from({ length: 400 }, (_, i) => [`n${i}`, keyOf(i)] as const));
    for (let f = 0; f < 10 && calls.build === 0; f++) store.rebuild(steps(1));
    await settled();
    const built = calls.build;
    expect(built).toBeGreaterThan(3);
    const waiting = () =>
      (
        store as unknown as { newRows: { creations: ReadonlyArray<{ status: string }> } }
      ).newRows.creations.filter((creation) => creation.status === 'gathering').length;
    let before = waiting();
    expect(before).toBeGreaterThan(3);
    for (let f = 0; f < 100 && before > 0; f++) {
      store.rebuild(steps(1));
      await settled();
      expect(before - waiting()).toBeLessThanOrEqual(1);
      expect(store.deltaRowCount()).toBe(0);
      before = waiting();
    }
    expect(before).toBe(0);
    // The end of the run gathered on, and was handed once too
    expect(calls.build).toBeLessThanOrEqual(built + 1);
  });
});
