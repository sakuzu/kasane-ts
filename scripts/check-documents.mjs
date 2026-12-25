// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

// Checks the types of the code of the documents and runs it: the pieces of TypeScript of each
// document, one after the other, are one program that uses the package built. A piece whose first
// line is `// file: <name>.ts` is a file of its own next to the program (a Worker). A line that
// says what it prints (`console.log(...); // 3`) is checked when what it says is a number, a
// string, true, false or undefined.
//
// Usage: npm run build && node scripts/check-documents.mjs [document...]

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WORK = join(ROOT, '.documents');
const ALL = [
  'README.md',
  'README.ja.md',
  'docs/usage.md',
  'docs/usage.ja.md',
  'docs/render.md',
  'docs/render.ja.md',
];
// The documents named, or all of them
const DOCUMENTS = process.argv.length > 2 ? process.argv.slice(2) : ALL;
const SAID = /^(\s*)console\.log\((.*)\); \/\/ (-?[\d.]+|'[^']*'|true|false|undefined)(?=$|[: ])/;

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK);
let checks = 0;
const programs = DOCUMENTS.map((path, k) => {
  const text = readFileSync(join(ROOT, path), 'utf8');
  const pieces = [...text.matchAll(/^```ts\n(.*?)^```$/gms)].map((piece) => piece[1]);
  const file = join(WORK, String(k), 'document.ts');
  mkdirSync(dirname(file));
  const code = [];
  for (const piece of pieces) {
    const name = /^\/\/ file: (\S+)\n/.exec(piece)?.[1];
    if (name) writeFileSync(join(dirname(file), name), piece);
    else code.push(piece);
  }
  if (code.length === 0) throw new Error(`${path} has no code`);
  const lines = code.join('').split('\n');
  const checked = lines.map((line) => {
    const said = SAID.exec(line);
    if (!said) return line;
    checks++;
    return `${said[1]}says(${JSON.stringify(line.trim())}, ${said[2]}, ${said[3]});`;
  });
  const says =
    'function says(line: string, got: unknown, said: unknown) {\n' +
    '  if (!Object.is(got, said)) throw new Error(line + " prints " + String(got));\n}\n';
  writeFileSync(file, `${checked.join('\n')}\n${says}`);
  return { path, file };
});
const options =
  '--ignoreConfig --strict --module nodenext --target es2023 --lib es2023,dom --types node --rootDir .';
execFileSync(
  process.execPath,
  [
    join(ROOT, 'node_modules/typescript/bin/tsc'),
    ...options.split(' '),
    ...programs.map((p) => p.file),
    ...programs.flatMap((p) => {
      const worker = join(dirname(p.file), 'worker.ts');
      return existsSync(worker) ? [worker] : [];
    }),
  ],
  { cwd: ROOT, stdio: 'inherit' },
);
for (const { path, file } of programs) {
  execFileSync(process.execPath, [file.replace(/ts$/, 'js')], { stdio: ['ignore', 'pipe', 2] });
  console.log(`documents: ${path} runs`);
}
console.log(`documents: ${checks} lines print what they say`);
rmSync(WORK, { recursive: true });
