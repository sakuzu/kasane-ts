// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

// Checks that the core of the repository holds none of the words of scripts/neutral-terms.json:
// the core knows nothing of the meaning of coordinates, of the earth, of a product or of a
// device. Each file of the core is cut into tokens as the list says (its cases are checked
// first); a word of `words` is looked for in every token, a word of `proseWords` in the tokens of
// a Markdown file and of the comments of code, and a string of `substrings` in the text as it is.
// Prints each hit as file:line:word and their number, and exits 1 when there is one.
//
// Usage: node scripts/check-neutral.mjs

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const LIST = 'scripts/neutral-terms.json';

/**
 * Lists kept outside the repository: the names of the products and libraries that use the core,
 * which a list in the repository would itself name. A maintainer links them into this directory,
 * which git ignores. The check adds the `words`, `proseWords` and `substrings` of every file to
 * the list, and leaves the other keys of a file to the checks of other repositories
 */
const LOCAL = 'scripts/terms.local';

/**
 * The core: each entry is a repository (its directory, the prefix its paths are printed with)
 * and the paths of the core in it, a directory ending with a slash
 */
const SCOPE = [
  {
    dir: ROOT,
    prefix: '',
    paths: [
      'src/',
      'scripts/',
      'docs/',
      'README.md',
      'README.ja.md',
      'CHANGELOG.md',
      'CONTRIBUTING.md',
      'SECURITY.md',
      'package.json',
      'typedoc.json',
    ],
  },
];

/** Files that are never part of the core: what a tool writes */
const LOCKS = new Set(['package-lock.json', 'go.sum', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock']);
const CODE = /\.(ts|mts|cts|js|mjs|cjs|go)$/;
const MARKDOWN = /\.md$/;

const isLower = (c) => c >= 'a' && c <= 'z';
const isUpper = (c) => c >= 'A' && c <= 'Z';
const isDigit = (c) => c >= '0' && c <= '9';
const isLetter = (c) => isLower(c) || isUpper(c);

/** Whether a token ends before the character at i of a run of ASCII letters and digits */
function cutsBefore(run, i) {
  const a = run[i - 1];
  const b = run[i];
  const c = i + 1 < run.length ? run[i + 1] : '';
  return (
    (isLower(a) && isUpper(b)) ||
    (isUpper(a) && isUpper(b) && isLower(c)) ||
    (isLetter(a) && isDigit(b)) ||
    (isDigit(a) && isLetter(b))
  );
}

/** The tokens of a text, lower-cased */
export function tokens(text) {
  const out = [];
  for (const run of text.split(/[^A-Za-z0-9]+/)) {
    if (run === '') continue;
    let start = 0;
    for (let i = 1; i < run.length; i++) {
      if (cutsBefore(run, i)) {
        out.push(run.slice(start, i).toLowerCase());
        start = i;
      }
    }
    out.push(run.slice(start).toLowerCase());
  }
  return out;
}

/**
 * The text of the comments of a source file, with every other character but the line breaks
 * made a space, so that its lines are the lines of the file. Strings are skipped so that a
 * slash in one does not start a comment; a backquoted string of Go has no escapes.
 */
export function commentText(text, go) {
  const out = [];
  let i = 0;
  const n = text.length;
  const keep = (from, to) => out.push(text.slice(from, to));
  const blank = (from, to) => out.push(text.slice(from, to).replace(/[^\n]/g, ' '));
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') {
      let j = text.indexOf('\n', i);
      if (j < 0) j = n;
      keep(i, j);
      i = j;
    } else if (c === '/' && d === '*') {
      let j = text.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      keep(i, j);
      i = j;
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      const escapes = !(go && c === '`');
      while (j < n && text[j] !== c) {
        if (c !== '`' && text[j] === '\n') break;
        if (escapes && text[j] === '\\') j++;
        j++;
      }
      j = Math.min(j + 1, n);
      blank(i, j);
      i = j;
    } else {
      blank(i, i + 1);
      i++;
    }
  }
  return out.join('');
}

/** The hits of one file: {line, word} in the order of the lines */
export function hitsOf(path, text, terms) {
  const words = new Set(terms.words);
  const proseWords = new Set(terms.proseWords);
  const lines = text.split('\n');
  const comments = CODE.test(path) ? commentText(text, path.endsWith('.go')).split('\n') : null;
  const prose = MARKDOWN.test(path);
  const hits = [];
  lines.forEach((line, k) => {
    const found = [];
    for (const t of tokens(line)) {
      if (words.has(t) || (prose && proseWords.has(t))) found.push(t);
    }
    if (comments) {
      for (const t of tokens(comments[k] ?? '')) if (proseWords.has(t)) found.push(t);
    }
    for (const s of terms.substrings) {
      for (let at = line.indexOf(s); at >= 0; at = line.indexOf(s, at + s.length)) found.push(s);
    }
    for (const word of found) hits.push({ line: k + 1, word });
  });
  return hits;
}

/** The files of the core: [the path to print, the path to read] */
function coreFiles() {
  const out = [];
  for (const repo of SCOPE) {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: repo.dir,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((f) => f !== '')
      .filter((f) => repo.paths.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p)))
      .filter((f) => !(repo.dir === ROOT && (f === LIST || f.startsWith(`${LOCAL}/`))))
      .filter((f) => !f.split('/').some((part) => part === 'node_modules' || part === 'dist'))
      .filter((f) => !LOCKS.has(basename(f)) && !f.endsWith('.lock'))
      .sort();
    // A file deleted and not yet committed is listed by git but no longer part of the core
    for (const f of files) {
      if (existsSync(join(repo.dir, f))) out.push([`${repo.prefix}${f}`, join(repo.dir, f)]);
    }
  }
  return out;
}

/** The lists linked into scripts/terms.local/: [the name of the file, the list] */
function linkedLists() {
  const dir = join(ROOT, LOCAL);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => [f, JSON.parse(readFileSync(join(dir, f), 'utf8'))]);
}

function main() {
  const terms = JSON.parse(readFileSync(join(ROOT, LIST), 'utf8'));
  const linked = linkedLists();
  for (const [, list] of linked) {
    for (const key of ['words', 'proseWords', 'substrings']) {
      terms[key] = [...(terms[key] ?? []), ...(list[key] ?? [])];
    }
  }
  let wrong = 0;
  for (const c of terms.cases) {
    const got = tokens(c.text);
    if (JSON.stringify(got) !== JSON.stringify(c.tokens)) {
      console.error(
        `neutral: the cut of ${JSON.stringify(c.text)} is ${JSON.stringify(got)}, expected ${JSON.stringify(c.tokens)}`,
      );
      wrong++;
    }
  }
  if (wrong > 0) process.exit(1);

  let count = 0;
  let files = 0;
  const all = coreFiles();
  for (const [shown, path] of all) {
    const text = readFileSync(path, 'utf8');
    if (text.includes('\0')) continue;
    const hits = hitsOf(shown, text, terms);
    if (hits.length > 0) files++;
    for (const h of hits) console.log(`${shown}:${h.line}:${h.word}`);
    count += hits.length;
  }
  if (count > 0) {
    console.error(`neutral: ${count} hits in ${files} of ${all.length} files`);
    process.exit(1);
  }
  const lists =
    linked.length === 0 ? 'no linked lists' : `linked: ${linked.map(([f]) => f).join(', ')}`;
  console.log(`neutral: ok (${all.length} files, ${lists})`);
}

main();
