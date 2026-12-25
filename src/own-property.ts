// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * Puts a value on an object as a property of its own
 *
 * A key comes from the data, where `__proto__` is a key as any other: assigning it would replace
 * the prototype of the object instead.
 *
 * @internal
 */
export function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key !== '__proto__') {
    // The targets are plain objects, which inherit no setter but `__proto__`
    target[key] = value;
    return;
  }
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}
