// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The buffers of pages, for `postMessage` with transfer
 *
 * A pure module, so it runs in a Worker as well.
 */

import { blockTransferList } from './row-group-builder.js';
import type { Page, PageData } from './row-group-types.js';

/**
 * Every buffer of pages a builder or a merge made, for `postMessage` with transfer (each one
 * once, a `SharedArrayBuffer` left out). After the transfer the arrays are empty on the sending
 * side.
 *
 * @param blocks The pages
 * @returns The buffers to pass as the transfer list
 *
 * @example
 * ```ts
 * const rowBlocks = builder.finish();
 * self.postMessage(rowBlocks, { transfer: transferList(rowBlocks) });
 * ```
 */
export function transferList(blocks: readonly Page[]): ArrayBuffer[] {
  return blockTransferList(blocks as readonly PageData[]);
}
