// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** A heap of the sources of a merge (`MergeHeap`): the source whose row comes first on top */

/**
 * A heap of the sources of a merge, the one whose row comes first on top
 */
export class MergeHeap {
  private readonly items: number[] = [];

  /** @param before Whether the row of a source comes before the row of another */
  constructor(private readonly before: (a: number, b: number) => boolean) {}

  get size(): number {
    return this.items.length;
  }

  /** The source whose row comes first */
  get top(): number {
    return this.items[0];
  }

  push(source: number): void {
    const items = this.items;
    let i = items.length;
    items.push(source);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.before(items[i], items[parent])) break;
      [items[i], items[parent]] = [items[parent], items[i]];
      i = parent;
    }
  }

  /** Puts the source on top in its place again (its row was read: its next row is its row now) */
  replaceTop(source: number): void {
    this.items[0] = source;
    this.down();
  }

  pop(): void {
    const last = this.items.pop() as number;
    if (this.items.length === 0) return;
    this.items[0] = last;
    this.down();
  }

  private down(): void {
    const items = this.items;
    const n = items.length;
    let i = 0;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let first = i;
      if (left < n && this.before(items[left], items[first])) first = left;
      if (right < n && this.before(items[right], items[first])) first = right;
      if (first === i) return;
      [items[i], items[first]] = [items[first], items[i]];
      i = first;
    }
  }
}
