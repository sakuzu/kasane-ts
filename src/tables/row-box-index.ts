// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The boxes of every row of a set of tables, in one spatial index (`RowBoxIndex`)
 *
 * A row is found where it is drawn by the box it covers: the box of its positions, or for a row
 * whose box comes from more than its points, the box the user of the tables gives for it
 * (`rowBBoxes`). Every row of the tables is in the one index, whatever
 * group, delta or set of new rows it is read from, so the rows a click or a box may meet are the
 * rows whose boxes meet it, and nothing else is looked at.
 *
 * The index is in two parts. When every row is to be read (the rows of a document opened, many
 * rows changed), it is built again as a packed tree of typed arrays: the boxes of the rows are
 * read, the rows are put in the order of the Hilbert curve of the centers of their boxes, and cut
 * into nodes of a few rows, the boxes of the nodes kept as numbers and the box of each row as four
 * 16-bit steps within the box of its node (rounded outwards, so a row is never missed; a row on
 * the edge of a box searched by less than a step has its box read again). Nothing is made per row
 * and the box of a row is not kept a second time. The build is done in slices while the page is
 * idle, so that the first search after an open does not wait for it; a search that comes before
 * it ends finishes it first, so it answers what the index answers once built. A small build is
 * left to the first search.
 *
 * The rows written afterwards are told to the index (`mark`); it reads their boxes when it is next
 * searched (a write costs nothing until then), takes them out of the packed tree and keeps them in
 * an rbush of their own, with the boxes they were put in with. Once they are many, the packed tree
 * is built again.
 */

import RBush from 'rbush';
import { HILBERT_SIDE, hilbertIndex } from '../hilbert.js';
import type { RowRef, ScheduleIdleWork } from './types.js';

/**
 * What the index reads of the tables
 *
 * @internal
 */
export interface RowBoxSource {
  /**
   * The box of a row as it is drawn now and the number of its table, or null for no row (deleted,
   * gone): written into `out` (minX, minY, maxX, maxY)
   *
   * @param inBuild Whether it is read in a build of every row (rather than as a row marked)
   */
  boxOf(handle: RowRef, out: Float64Array, inBuild: boolean): number | null;
  /**
   * The handles of every row of the tables, an array per table (to build the index again); the
   * arrays are not changed afterwards
   */
  rowLists(): readonly Int32Array[];
  /** About the number of rows of the tables, read often: whether a build is left to idle time */
  countRows(): number;
}

/**
 * How the index is built
 *
 * @internal
 */
export interface RowBoxIndexOptions {
  /**
   * Runs a slice of a build when the user of the tables lets it (none: every build is left to the
   * first search)
   */
  readonly scheduleIdleWork?: ScheduleIdleWork;
  /** The clock the deadlines of the slices are read with (`performance.now()` when omitted) */
  readonly now?: () => number;
  /**
   * The key the rows are put in order by, from the center of their boxes: that of the system of
   * the coordinates of the tables (`CoordinateSystem.getSortKey`; the Hilbert curve of the centers
   * over their extent when omitted)
   */
  readonly sortKey?: (centerX: number, centerY: number) => number;
}

/**
 * The clock of the deadlines given with the slices (`ScheduleIdleWork`)
 *
 * @internal
 */
export function clockNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** The bytes of a number, to read its bits */
const KEY_BITS = new DataView(new ArrayBuffer(8));

/**
 * The upper 32 bits of a number made to sort as the number does: the bits of a key sorted as
 * unsigned integers are in the order of the keys (two keys that differ in their lower bits only
 * may come in either order, which changes no row the index finds)
 *
 * @internal
 */
export function orderedKeyBits(key: number): number {
  KEY_BITS.setFloat64(0, key);
  const high = KEY_BITS.getUint32(0);
  // A negative number has its bits flipped, a positive one its sign bit set
  return (high & 0x80000000 ? ~high : high | 0x80000000) >>> 0;
}

/** From how many rows marked the index is built again rather than written row by row */
const REBUILD_FROM = 4096;

/** From how many rows a build is done while the page is idle rather than by the first search */
export const IDLE_BUILD_FROM = 16384;

/** The longest a slice of a build works (ms), whatever time the idle period leaves */
const SLICE_MS = 8;

/** The rows read, or keyed, or moved by a pass of the sort, between two looks at the clock */
const READ_STEP = 512;
const PASS_STEP = 16384;

/** Up to how many rows are sorted at once rather than by passes of a radix sort */
const SMALL_SORT = 4096;

/** The bits of the keys sorted by one pass (two passes sort the 32 bits of a key) */
const RADIX_BITS = 16;
const RADIX = 1 << RADIX_BITS;

/** The number of entries of a node of the packed tree */
const NODE_SIZE = 16;

/** The steps of the box of a row within the box of its node (16 bits a side) */
const STEPS = 0xffff;

/** The bit of the table of a handle (`#tables`) kept in the rbush of the rows written */
const WRITTEN = 0x40000000;

/** Where a build is: reading the boxes of the rows */
const READ = 0;
/** Working out the key of each row (the Hilbert curve, or the key of the system of the coordinates) */
const KEY = 1;
/** Counting the keys of a pass of the sort */
const COUNT = 2;
/** Moving the rows to their places of a pass of the sort */
const MOVE = 3;
/** Making the nodes of the packed tree, and the boxes of the rows within them */
const PACK = 4;

/** A build of the index from every row, done in slices */
interface Build {
  phase: number;
  /** The handles of every row, an array per table, and where the reading is */
  readonly lists: readonly Int32Array[];
  list: number;
  at: number;
  /** The rows read with a box, `count` of them, and their boxes (only while the build goes on) */
  handles: Int32Array;
  boxes: Float64Array;
  count: number;
  /** The extent of the centers of their boxes */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /**
   * The rows read in the order of the sort (as their places among those read), the key of each,
   * and the arrays of a pass of the sort
   */
  order: Int32Array;
  keys: Uint32Array;
  sortedOrder: Int32Array;
  sortedKeys: Uint32Array;
  counts: Uint32Array;
  pass: number;
  /** The packed tree being made */
  tree: PackedRows | null;
  /** Where the current step of the phase is */
  i: number;
}

/**
 * The rows of a build as a packed tree: the handles in the order of the curve, cut into nodes of
 * `NODE_SIZE`, and the nodes of each level above them, cut into nodes of `NODE_SIZE` again
 *
 * A place below `count` is a row; the places from `count` on are the nodes, level by level.
 */
interface PackedRows {
  readonly count: number;
  /** The handle of each row */
  readonly handles: Int32Array;
  /**
   * The box of each row as steps (`STEPS` a side) within the box of its node: minX, minY, maxX,
   * maxY, the low rounded down and the high up
   */
  readonly steps: Uint16Array;
  /** The box of each node (minX, minY, maxX, maxY), from place `count` on */
  readonly boxes: Float64Array;
  /** The place of the first entry of each node, from place `count` on */
  readonly firsts: Int32Array;
  /** The place each level ends at, the rows first */
  readonly levels: Int32Array;
}

/** A row written after the packed tree was built, kept in the rbush with the box it is put in with */
interface WrittenRow {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  readonly handle: RowRef;
}

/**
 * The boxes of every row of a set of tables, in a packed tree and an rbush of the rows written
 *
 * @internal
 */
export class RowBoxIndex {
  readonly #source: RowBoxSource;
  readonly #whenIdle: ScheduleIdleWork | undefined;
  readonly #now: () => number;
  readonly #sortKey: ((centerX: number, centerY: number) => number) | undefined;
  /**
   * The table each handle is indexed in (-1 for a handle not indexed), with `WRITTEN` for a row in
   * the rbush of the rows written
   */
  #tables = new Int32Array(0);
  /** The rows read by the last build */
  #packed: PackedRows | null = null;
  /** The rows written since, each as it was put in */
  readonly #written = new RBush<WrittenRow>();
  readonly #writtenRows = new Map<RowRef, WrittenRow>();
  /** The handles to look at again */
  #marked = new Set<RowRef>();
  /** Whether every row is to be read again */
  #all = true;
  /** The build going on (the index holds part of the rows) */
  #build: Build | null = null;
  /** Cancels the slice of a build waiting for an idle period */
  #cancelIdle: (() => void) | null = null;
  #count = 0;
  readonly #scratch = new Float64Array(4);

  constructor(source: RowBoxSource, options: RowBoxIndexOptions = {}) {
    this.#source = source;
    this.#whenIdle = options.scheduleIdleWork;
    this.#now = options.now ?? clockNow;
    this.#sortKey = options.sortKey;
  }

  /** The number of rows indexed */
  get size(): number {
    return this.#count;
  }

  /** Whether a build is going on or waits for an idle period */
  get building(): boolean {
    return this.#build !== null || this.#cancelIdle !== null;
  }

  /** Tells that the boxes of rows may have changed (they are read when the index is searched) */
  mark(handles: Iterable<RowRef>): void {
    if (this.#all) {
      this.#scheduleBuild();
      return;
    }
    for (const handle of handles) this.#marked.add(handle);
    if (this.#tooManyMarked()) this.#scheduleBuild();
  }

  /** Tells that the box of a row may have changed */
  markOne(handle: RowRef): void {
    if (this.#all) return;
    this.#marked.add(handle);
    if (this.#tooManyMarked()) this.#scheduleBuild();
  }

  /** Tells that every row is to be read again */
  markAll(): void {
    this.#all = true;
    this.#build = null;
    this.#marked.clear();
    this.#scheduleBuild();
  }

  /**
   * The rows of a table whose boxes meet a box (in no particular order)
   *
   * @param table The number of the table (`RowBoxSource.boxOf`)
   */
  search(table: number, minX: number, minY: number, maxX: number, maxY: number): RowRef[] {
    this.#flush();
    const out: RowRef[] = [];
    const packed = this.#packed;
    if (packed && packed.count > 0) this.#searchPacked(packed, table, minX, minY, maxX, maxY, out);
    if (this.#writtenRows.size > 0) {
      const tables = this.#tables;
      const tag = table | WRITTEN;
      for (const row of this.#written.search({ minX, minY, maxX, maxY })) {
        if (tables[row.handle] === tag) out.push(row.handle);
      }
    }
    return out;
  }

  /** The bytes the index holds about (the arrays by handle, the packed tree and the rows written) */
  get bytes(): number {
    const packed = this.#packed;
    const tree = packed
      ? packed.handles.byteLength +
        packed.steps.byteLength +
        packed.boxes.byteLength +
        packed.firsts.byteLength
      : 0;
    // A row written is an object in a node of the rbush: about 100 bytes
    return this.#tables.byteLength + tree + this.#writtenRows.size * 100;
  }

  /**
   * Works on the build going on until a deadline (at most `SLICE_MS` from now)
   *
   * @param deadline The time the slice ends by (`RowBoxIndexOptions.now`)
   * @returns Whether the build goes on
   */
  advance(deadline: number): boolean {
    if (this.#all || this.#tooManyMarked()) this.#startBuild();
    const build = this.#build;
    if (!build) return false;
    const end = Math.min(deadline, this.#now() + SLICE_MS);
    while (this.#build === build && this.#now() < end) this.#step(build, false);
    return this.#build !== null;
  }

  /** Whether the rows marked are many enough to build the index again */
  #tooManyMarked(): boolean {
    return this.#marked.size > Math.max(REBUILD_FROM, this.#count / 4);
  }

  /** Whether the rows written since the last build are many enough to build the index again */
  #tooManyWritten(): boolean {
    return this.#writtenRows.size > Math.max(REBUILD_FROM, this.#count / 4);
  }

  /**
   * Asks for an idle period for the next slice of a build, unless the build is small or there are
   * no idle periods (the build is left to the first search then)
   */
  #scheduleBuild(): void {
    const whenIdle = this.#whenIdle;
    if (!whenIdle || this.#cancelIdle) return;
    if (!this.#build && this.#source.countRows() < IDLE_BUILD_FROM) return;
    this.#cancelIdle = whenIdle((deadline) => {
      this.#cancelIdle = null;
      if (this.advance(deadline)) this.#scheduleBuild();
    });
  }

  /** Reads the rows marked, or every row, the build going on finished first */
  #flush(): void {
    if (this.#all || this.#tooManyMarked()) this.#startBuild();
    const build = this.#build;
    if (build) {
      while (this.#build === build) this.#step(build, true);
    }
    if (this.#tooManyMarked()) {
      // Rows marked while the build went on, many enough to build it again
      this.#startBuild();
      const again = this.#build as Build | null;
      while (again && this.#build === again) this.#step(again, true);
    }
    if (this.#marked.size === 0) return;
    const marked = this.#marked;
    this.#marked = new Set();
    try {
      this.#readMarked(marked);
    } catch (error) {
      // The box of a row could not be read (what the user of the tables gives threw): the rows not
      // read yet, that one included, stay marked for the next search
      for (const handle of marked) this.#marked.add(handle);
      throw error;
    }
    if (this.#tooManyWritten()) {
      // Built again from every row at the next search, or while the page is idle before
      this.#all = true;
      this.#scheduleBuild();
    }
  }

  /** Reads the boxes of the rows marked, each taken out of the set once it is read */
  #readMarked(marked: Set<RowRef>): void {
    const box = this.#scratch;
    for (const handle of marked) {
      // A row is taken out of the rbush with the box it was put in with; a row of the packed tree
      // is left there and not read from it any more
      if (handle < this.#tables.length && this.#tables[handle] >= 0) {
        const written = this.#writtenRows.get(handle);
        if (written) {
          this.#written.remove(written);
          this.#writtenRows.delete(handle);
        }
        this.#tables[handle] = -1;
        this.#count--;
      }
      const table = this.#source.boxOf(handle, box, false);
      marked.delete(handle);
      if (table === null) continue;
      this.#reserve(handle + 1);
      const row: WrittenRow = { minX: box[0], minY: box[1], maxX: box[2], maxY: box[3], handle };
      this.#written.insert(row);
      this.#writtenRows.set(handle, row);
      this.#tables[handle] = table | WRITTEN;
      this.#count++;
    }
  }

  /** Starts a build from every row: the index is emptied, the rows are read afresh */
  #startBuild(): void {
    this.#all = false;
    this.#marked.clear();
    this.#packed = null;
    this.#written.clear();
    this.#writtenRows.clear();
    this.#tables.fill(-1);
    this.#count = 0;
    const lists = this.#source.rowLists();
    let total = 0;
    let top = -1;
    for (const list of lists) {
      total += list.length;
      for (let i = 0; i < list.length; i++) if (list[i] > top) top = list[i];
    }
    // The arrays by handle grown once rather than as the rows are read
    this.#reserve(top + 1);
    this.#build = {
      phase: READ,
      lists,
      list: 0,
      at: 0,
      handles: new Int32Array(total),
      boxes: new Float64Array(total * 4),
      count: 0,
      minX: Number.POSITIVE_INFINITY,
      minY: Number.POSITIVE_INFINITY,
      maxX: Number.NEGATIVE_INFINITY,
      maxY: Number.NEGATIVE_INFINITY,
      order: new Int32Array(0),
      keys: new Uint32Array(0),
      sortedOrder: new Int32Array(0),
      sortedKeys: new Uint32Array(0),
      counts: new Uint32Array(0),
      pass: 0,
      tree: null,
      i: 0,
    };
  }

  /**
   * Does a step of a build: a few rows read, keyed, moved or packed
   *
   * @param all Whether the step does the whole of its phase (a search waits for the build)
   */
  #step(build: Build, all: boolean): void {
    switch (build.phase) {
      case READ:
        this.#read(build, all ? Number.POSITIVE_INFINITY : READ_STEP);
        return;
      case KEY:
        this.#key(build, all ? build.count : PASS_STEP);
        return;
      case COUNT:
        this.#countKeys(build, all ? build.count : PASS_STEP);
        return;
      case MOVE:
        this.#move(build, all ? build.count : PASS_STEP);
        return;
      case PACK:
        this.#pack(build, all ? Number.POSITIVE_INFINITY : PASS_STEP);
        return;
    }
  }

  /** Reads the boxes of up to `n` rows */
  #read(build: Build, n: number): void {
    const box = this.#scratch;
    let left = n;
    while (left > 0 && build.list < build.lists.length) {
      const list = build.lists[build.list];
      const end = Math.min(list.length, build.at + left);
      for (let i = build.at; i < end; i++) {
        const handle = list[i];
        const table = this.#source.boxOf(handle, box, true);
        if (table === null) continue;
        this.#reserve(handle + 1);
        if (this.#tables[handle] >= 0) continue;
        this.#tables[handle] = table;
        const at = build.count * 4;
        build.boxes[at] = box[0];
        build.boxes[at + 1] = box[1];
        build.boxes[at + 2] = box[2];
        build.boxes[at + 3] = box[3];
        build.handles[build.count++] = handle;
        const cx = (box[0] + box[2]) / 2;
        const cy = (box[1] + box[3]) / 2;
        if (cx < build.minX) build.minX = cx;
        if (cy < build.minY) build.minY = cy;
        if (cx > build.maxX) build.maxX = cx;
        if (cy > build.maxY) build.maxY = cy;
      }
      left -= end - build.at;
      build.at = end;
      if (build.at >= list.length) {
        build.list++;
        build.at = 0;
      }
    }
    if (build.list < build.lists.length) return;
    this.#count = build.count;
    build.i = 0;
    build.order = new Int32Array(build.count);
    for (let i = 0; i < build.count; i++) build.order[i] = i;
    if (build.count <= NODE_SIZE) {
      // One node: the order does not matter
      build.phase = PACK;
      return;
    }
    build.keys = new Uint32Array(build.count);
    build.phase = KEY;
  }

  /**
   * Works out the keys of up to `n` rows from the centers of their boxes: the key of the system of
   * the coordinates, or the Hilbert curve of the centers
   */
  #key(build: Build, n: number): void {
    const boxes = build.boxes;
    const width = build.maxX - build.minX || 1;
    const height = build.maxY - build.minY || 1;
    const scale = HILBERT_SIDE - 1;
    const sortKey = this.#sortKey;
    const end = Math.min(build.count, build.i + n);
    for (let i = build.i; i < end; i++) {
      const at = i * 4;
      const cx = (boxes[at] + boxes[at + 2]) / 2;
      const cy = (boxes[at + 1] + boxes[at + 3]) / 2;
      if (sortKey) {
        build.keys[i] = orderedKeyBits(sortKey(cx, cy));
        continue;
      }
      const x = Math.floor((scale * (cx - build.minX)) / width);
      const y = Math.floor((scale * (cy - build.minY)) / height);
      build.keys[i] = hilbertIndex(x, y);
    }
    build.i = end;
    if (end < build.count) return;
    build.i = 0;
    if (build.count <= SMALL_SORT) {
      // Few enough to sort at once
      const keys = build.keys;
      build.order.sort((a, b) => keys[a] - keys[b]);
      build.keys = new Uint32Array(0);
      build.phase = PACK;
      return;
    }
    build.sortedOrder = new Int32Array(build.count);
    build.sortedKeys = new Uint32Array(build.count);
    build.counts = new Uint32Array(RADIX + 1);
    build.pass = 0;
    build.phase = COUNT;
  }

  /** Counts the digits of the pass of up to `n` keys (a radix sort, the low digits first) */
  #countKeys(build: Build, n: number): void {
    const shift = build.pass * RADIX_BITS;
    const counts = build.counts;
    const end = Math.min(build.count, build.i + n);
    for (let i = build.i; i < end; i++) counts[((build.keys[i] >>> shift) & (RADIX - 1)) + 1]++;
    build.i = end;
    if (end < build.count) return;
    // The place of the first row of each digit
    for (let d = 1; d <= RADIX; d++) counts[d] += counts[d - 1];
    build.i = 0;
    build.phase = MOVE;
  }

  /** Moves up to `n` rows to their places of the pass (the order of equal digits kept) */
  #move(build: Build, n: number): void {
    const shift = build.pass * RADIX_BITS;
    const counts = build.counts;
    const end = Math.min(build.count, build.i + n);
    for (let i = build.i; i < end; i++) {
      const key = build.keys[i];
      const to = counts[(key >>> shift) & (RADIX - 1)]++;
      build.sortedOrder[to] = build.order[i];
      build.sortedKeys[to] = key;
    }
    build.i = end;
    if (end < build.count) return;
    // The sorted rows are read by the next pass
    [build.order, build.sortedOrder] = [build.sortedOrder, build.order];
    [build.keys, build.sortedKeys] = [build.sortedKeys, build.keys];
    build.i = 0;
    build.pass++;
    if (build.pass * RADIX_BITS < 32) {
      build.counts.fill(0);
      build.phase = COUNT;
      return;
    }
    build.keys = new Uint32Array(0);
    build.sortedKeys = new Uint32Array(0);
    build.sortedOrder = new Int32Array(0);
    build.counts = new Uint32Array(0);
    build.phase = PACK;
  }

  /**
   * Makes the packed tree of the rows in their order: the rows of up to `n` nodes of the lowest
   * level with their steps, then the levels above at once (a node in `NODE_SIZE` rows)
   */
  #pack(build: Build, n: number): void {
    const count = build.count;
    if (!build.tree) build.tree = packedRowsOf(count);
    const tree = build.tree;
    const nodes = Math.ceil(count / NODE_SIZE);
    const end = Math.min(nodes, build.i + Math.max(1, Math.ceil(n / NODE_SIZE)));
    for (let node = build.i; node < end; node++) packNode(build, tree, node);
    build.i = end;
    if (end < nodes) return;
    packLevels(tree);
    this.#packed = tree;
    this.#build = null;
    // A slice asked for (the build was finished by a search) has nothing left to do
    this.#cancelIdle?.();
    this.#cancelIdle = null;
  }

  /** Finds the rows of the packed tree whose boxes meet a box */
  #searchPacked(
    tree: PackedRows,
    table: number,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    out: RowRef[],
  ): void {
    const { boxes, firsts, levels, count, handles, steps } = tree;
    const tables = this.#tables;
    const box = this.#scratch;
    const stack: number[] = [levels[levels.length - 1] - 1];
    while (stack.length > 0) {
      const node = stack.pop() as number;
      const first = firsts[node - count];
      if (first < count) {
        // A node of rows: the box of each row, as steps within the box of the node
        const at = (node - count) * 4;
        const nodeMinX = boxes[at];
        const nodeMinY = boxes[at + 1];
        const stepX = (boxes[at + 2] - nodeMinX) / STEPS;
        const stepY = (boxes[at + 3] - nodeMinY) / STEPS;
        const last = Math.min(first + NODE_SIZE, count);
        for (let row = first; row < last; row++) {
          const handle = handles[row];
          if (tables[handle] !== table) continue;
          const s = row * 4;
          // Where the box of the row is at least (a step in from its steps) and at most (a step out)
          const outMinX = nodeMinX + (steps[s] - 1) * stepX;
          const outMinY = nodeMinY + (steps[s + 1] - 1) * stepY;
          const outMaxX = nodeMinX + (steps[s + 2] + 1) * stepX;
          const outMaxY = nodeMinY + (steps[s + 3] + 1) * stepY;
          if (maxX < outMinX || maxY < outMinY || minX > outMaxX || minY > outMaxY) continue;
          const inMinX = nodeMinX + (steps[s] + 1) * stepX;
          const inMinY = nodeMinY + (steps[s + 1] + 1) * stepY;
          const inMaxX = nodeMinX + (steps[s + 2] - 1) * stepX;
          const inMaxY = nodeMinY + (steps[s + 3] - 1) * stepY;
          if (maxX >= inMinX && maxY >= inMinY && minX <= inMaxX && minY <= inMaxY) {
            out.push(handle);
            continue;
          }
          // On the edge of the box by less than a step: the box of the row read again
          if (this.#source.boxOf(handle, box, false) === null) continue;
          if (maxX < box[0] || maxY < box[1] || minX > box[2] || minY > box[3]) continue;
          out.push(handle);
        }
        continue;
      }
      const last = Math.min(first + NODE_SIZE, levelEndOf(levels, first));
      for (let child = first; child < last; child++) {
        const at = (child - count) * 4;
        if (
          maxX < boxes[at] ||
          maxY < boxes[at + 1] ||
          minX > boxes[at + 2] ||
          minY > boxes[at + 3]
        )
          continue;
        stack.push(child);
      }
    }
  }

  /** Makes the arrays by handle hold `n` handles at least */
  #reserve(n: number): void {
    if (this.#tables.length >= n) return;
    const size = Math.max(n, this.#tables.length * 2, 64);
    const tables = new Int32Array(size).fill(-1);
    tables.set(this.#tables);
    this.#tables = tables;
  }
}

/** The arrays of a packed tree of `count` rows, its levels worked out */
function packedRowsOf(count: number): PackedRows {
  const levels: number[] = [count];
  let total = count;
  let n = count;
  do {
    n = Math.max(1, Math.ceil(n / NODE_SIZE));
    total += n;
    levels.push(total);
  } while (n !== 1);
  const nodes = total - count;
  return {
    count,
    handles: new Int32Array(count),
    steps: new Uint16Array(count * 4),
    boxes: new Float64Array(nodes * 4),
    firsts: new Int32Array(nodes),
    levels: Int32Array.from(levels),
  };
}

/** Makes a node of the lowest level: the box of its rows, and the box of each as steps in it */
function packNode(build: Build, tree: PackedRows, node: number): void {
  const first = node * NODE_SIZE;
  const last = Math.min(first + NODE_SIZE, build.count);
  const { order, boxes: read, handles: readHandles } = build;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let row = first; row < last; row++) {
    const at = order[row] * 4;
    if (read[at] < minX) minX = read[at];
    if (read[at + 1] < minY) minY = read[at + 1];
    if (read[at + 2] > maxX) maxX = read[at + 2];
    if (read[at + 3] > maxY) maxY = read[at + 3];
  }
  const to = node * 4;
  tree.boxes[to] = minX;
  tree.boxes[to + 1] = minY;
  tree.boxes[to + 2] = maxX;
  tree.boxes[to + 3] = maxY;
  tree.firsts[node] = first;
  const toStepsX = maxX > minX ? STEPS / (maxX - minX) : 0;
  const toStepsY = maxY > minY ? STEPS / (maxY - minY) : 0;
  const steps = tree.steps;
  for (let row = first; row < last; row++) {
    const from = order[row];
    tree.handles[row] = readHandles[from];
    const at = from * 4;
    const s = row * 4;
    steps[s] = stepDown((read[at] - minX) * toStepsX);
    steps[s + 1] = stepDown((read[at + 1] - minY) * toStepsY);
    steps[s + 2] = stepUp((read[at + 2] - minX) * toStepsX);
    steps[s + 3] = stepUp((read[at + 3] - minY) * toStepsY);
  }
}

/** A place within a node as a step, rounded down */
function stepDown(place: number): number {
  return Math.min(STEPS, Math.max(0, Math.floor(place)));
}

/** A place within a node as a step, rounded up */
function stepUp(place: number): number {
  return Math.min(STEPS, Math.max(0, Math.ceil(place)));
}

/** Makes the levels of the packed tree above its lowest one */
function packLevels(tree: PackedRows): void {
  const { boxes, firsts, levels, count } = tree;
  for (let level = 1; level < levels.length - 1; level++) {
    const from = levels[level - 1];
    const end = levels[level];
    let write = end;
    for (let first = from; first < end; first += NODE_SIZE) {
      const last = Math.min(first + NODE_SIZE, end);
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (let child = first; child < last; child++) {
        const at = (child - count) * 4;
        if (boxes[at] < minX) minX = boxes[at];
        if (boxes[at + 1] < minY) minY = boxes[at + 1];
        if (boxes[at + 2] > maxX) maxX = boxes[at + 2];
        if (boxes[at + 3] > maxY) maxY = boxes[at + 3];
      }
      const at = (write - count) * 4;
      boxes[at] = minX;
      boxes[at + 1] = minY;
      boxes[at + 2] = maxX;
      boxes[at + 3] = maxY;
      firsts[write - count] = first;
      write++;
    }
  }
}

/** The end of the level a place of the packed tree is in */
function levelEndOf(levels: Int32Array, place: number): number {
  let level = 0;
  while (levels[level] <= place) level++;
  return levels[level];
}
