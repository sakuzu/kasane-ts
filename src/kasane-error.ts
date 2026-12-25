// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The error the tables of rows throw ({@link KasaneError})
 *
 * The tables throw only this error: an error of `@sakuzu/tabane` thrown while they write or read
 * values is held as the cause of one of the same reason ({@link kasaneErrorOf}). What a function
 * given to them throws (a system of coordinates, the box of a row, a listener) is not theirs,
 * and goes through as it is.
 *
 * A pure module: it depends on nothing but `@sakuzu/tabane`, so the parts that run in a Worker
 * throw it as well.
 */

import { TabaneError } from '@sakuzu/tabane';

/**
 * Why a {@link KasaneError} was thrown
 *
 * - `invalidInput`: an input of the wrong shape or value
 * - `notFound`: something named that is not there
 * - `alreadyExists`: something that is already there
 * - `invalidState`: a call that is not possible in the current situation
 * - `unsupportedFormat`: bytes that cannot be read
 */
export type KasaneErrorCode =
  | 'invalidInput'
  | 'notFound'
  | 'alreadyExists'
  | 'invalidState'
  | 'unsupportedFormat';

/**
 * The error of the tables of rows
 */
export class KasaneError extends Error {
  /** Why it was thrown */
  readonly code: KasaneErrorCode;
  /** The error it was thrown for (an error of `@sakuzu/tabane`), when there is one */
  readonly cause?: unknown;

  /**
   * Creates the error
   *
   * @param code - Why it is thrown
   * @param message - A description in English, for logs
   * @param options - The error it is thrown for
   */
  constructor(code: KasaneErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message);
    this.name = 'KasaneError';
    this.code = code;
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

/**
 * An error of `@sakuzu/tabane` as a {@link KasaneError} of the same reason, with it as the cause;
 * any other error as it is
 */
export function kasaneErrorOf(error: unknown): unknown {
  if (error instanceof TabaneError) {
    return new KasaneError(error.code, error.message, {
      cause: error,
    });
  }
  return error;
}
