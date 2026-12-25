// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

// Checks the length of the files of the implementation: a file of src/ (its tests and the
// support of the tests left out) holds at most LIMIT lines of code, its blank lines and its
// comments not counted. The files longer now are listed in scripts/size-baseline.json with their
// lengths: such a file fails once its length is not the one listed (longer: it is to be made as
// long as listed again; shorter: the length listed is to be lowered to its length), and a file
// listed fails once it is not longer than the limit any more (the list only shrinks). Prints each
// file that fails and exits 1 when there is one.
//
// Usage: node scripts/check-size.mjs [--print]
//   --print  prints the length of every file longer than the limit, as the list holds them

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const ROOT = new URL('..', import.meta.url).pathname;
const BASELINE = 'scripts/size-baseline.json';
const LIMIT = 800;

/** Whether a file of src/ is a file of the implementation */
function isImplementation(path) {
  return (
    path.endsWith('.ts') &&
    !path.endsWith('.test.ts') &&
    !path.endsWith('.d.ts') &&
    !path.startsWith('src/test-support/')
  );
}

/** The files under a directory, as paths from the root */
function filesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

/**
 * The lines of a file that hold code: the lines a token of it is on (a comment is no token, and a
 * blank line holds none)
 */
function codeLines(path) {
  const text = readFileSync(join(ROOT, path), 'utf8');
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const lines = new Set();
  const visit = (node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) {
      return;
    }
    const children = node.getChildren(source);
    if (children.length > 0) {
      for (const child of children) visit(child);
      return;
    }
    const start = node.getStart(source);
    const end = node.getEnd();
    if (end <= start) return;
    const first = source.getLineAndCharacterOfPosition(start).line;
    const last = source.getLineAndCharacterOfPosition(end - 1).line;
    for (let line = first; line <= last; line++) lines.add(line);
  };
  visit(source);
  return lines.size;
}

const lengths = new Map();
for (const path of filesUnder('src').filter(isImplementation).sort()) {
  const length = codeLines(path);
  if (length > LIMIT) lengths.set(path, length);
}

if (process.argv.includes('--print')) {
  console.log(JSON.stringify(Object.fromEntries(lengths), null, 2));
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(join(ROOT, BASELINE), 'utf8'));
const failures = [];
for (const [path, length] of lengths) {
  const listed = baseline[path];
  if (listed === undefined) {
    failures.push(`${path}: ${length} lines of code, more than ${LIMIT}`);
  } else if (length > listed) {
    failures.push(
      `${path}: ${length} lines of code, more than the ${listed} listed in ${BASELINE}`,
    );
  } else if (length < listed) {
    failures.push(
      `${path}: ${length} lines of code, fewer than the ${listed} listed in ${BASELINE}: list ${length}`,
    );
  }
}
for (const [path, listed] of Object.entries(baseline)) {
  if (!lengths.has(path)) {
    failures.push(
      `${path}: listed in ${BASELINE} with ${listed} lines, and not longer than ${LIMIT} any more: take it out of the list`,
    );
  }
}
for (const failure of failures) console.error(failure);
if (failures.length > 0) {
  console.error(`${failures.length} file(s) fail the check of their length`);
  process.exit(1);
}
