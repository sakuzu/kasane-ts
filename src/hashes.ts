// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The hash of bytes the tables and the row groups look up their ids, styles and values by
 */

import type { ByteColumn } from '@sakuzu/tabane/columns';

/** The offset basis of the 32 bit FNV-1a hash */
const FNV_OFFSET = 0x811c9dc5;
/** The prime of the 32 bit FNV-1a hash */
const FNV_PRIME = 0x01000193;

/**
 * The 32 bit FNV-1a hash of a run of bytes (an unsigned integer)
 *
 * @internal
 */
export function hashByteRun(bytes: Uint8Array, start: number, end: number): number {
  let hash = FNV_OFFSET;
  for (let k = start; k < end; k++) {
    hash ^= bytes[k];
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

/**
 * The hash of entry `index` of a column (the one a table of ids is keyed by)
 *
 * @internal
 */
export function hashUtf8(column: ByteColumn, index: number): number {
  return hashByteRun(column.bytes, column.offsets[index], column.offsets[index + 1]);
}
