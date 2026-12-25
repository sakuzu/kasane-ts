// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The error of the tables of rows, and an error of Tabane held as its cause; the package throws
 * no other error of its own
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TabaneError } from '@sakuzu/tabane';
import { describe, expect, it } from 'vitest';
import { KasaneError, kasaneErrorOf } from './kasane-error.js';

describe('KasaneError', () => {
  it('holds its code, its message and the error it is thrown for', () => {
    const cause = new Error('below');
    const error = new KasaneError('notFound', 'no such row', { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('KasaneError');
    expect(error.code).toBe('notFound');
    expect(error.message).toBe('no such row');
    expect(error.cause).toBe(cause);
    expect(new KasaneError('invalidState', 'x').cause).toBeUndefined();
  });

  it('holds an error of Tabane as the cause of one of the same code, and leaves any other', () => {
    const tabane = new TabaneError('unsupportedFormat', 'Tabane: the bytes end early');
    const wrapped = kasaneErrorOf(tabane) as KasaneError;
    expect(wrapped).toBeInstanceOf(KasaneError);
    expect(wrapped.code).toBe('unsupportedFormat');
    expect(wrapped.message).toBe('Tabane: the bytes end early');
    expect(wrapped.cause).toBe(tabane);
    const own = new KasaneError('invalidInput', 'x');
    expect(kasaneErrorOf(own)).toBe(own);
    const other = new RangeError('x');
    expect(kasaneErrorOf(other)).toBe(other);
  });

  it('is the only error the files of the package throw', () => {
    const src = dirname(fileURLToPath(import.meta.url));
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .filter((name) => !name.startsWith('test-support'))
      .map((name) => join(src, name));
    expect(files.length).toBeGreaterThan(30);
    const plain = files.filter((file) => /new Error\(/.test(readFileSync(file, 'utf8')));
    expect(plain.map((file) => relative(src, file))).toEqual([]);
  });
});
