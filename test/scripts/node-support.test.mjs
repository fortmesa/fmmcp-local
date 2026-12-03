// FMDEV-1106 (D3): one Node.js floor, stated once and held everywhere.
//
// The floor is `engines.node` in package.json. Five other places repeat it or
// depend on it, and nothing but these checks stops them drifting apart:
//
//   - scripts/build-mcpb.mjs turns `engines.node` into the Claude Desktop
//     bundle's `compatibility.runtimes.node`;
//   - src/registry/windows-node.ts accepts an installed Node.js on Windows
//     from MIN_NODE_VERSION up;
//   - the two esbuild bundles are built for a `--target`;
//   - eslint-plugin-n reads `engines.node` and fails lint on a built-in the
//     floor lacks (eslint.config.mjs);
//   - README.md tells users the number.
//
// The floor also has a ceiling. The extension, and on Windows without an
// installed Node.js the MCP server too, run on the editor's own runtime, so
// the floor can never be above what the oldest editor `engines.vscode` admits
// ships. VS Code 1.102.0 ships Node.js 22.15.1 (microsoft/vscode tag 1.102.0,
// cgmanifest.json and remote/.npmrc, read 3 Dec 2026).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MIN_NODE_VERSION, supportsUseSystemCa } from '../../dist/registry/windows-node.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFile(join(repoRoot, rel), 'utf8');
const pkg = JSON.parse(await read('package.json'));

/** The oldest editor `engines.vscode` admits, and the Node.js it ships. */
const OLDEST_EDITOR = { engines: '^1.102.0', node: [22, 15, 1] };

function floor() {
  const match = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(pkg.engines.node);
  assert.ok(match !== null, `engines.node is "${pkg.engines.node}", not a single ">=x.y.z"`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

test('engines.node is one ">=x.y.z" floor, the only form build-mcpb.mjs can put in the bundle manifest', async () => {
  floor();
  // build-mcpb.mjs strips a leading ">=" and puts one back. A range with "||"
  // or "^" would come out as a constraint no host can read.
  const builder = await read('scripts/build-mcpb.mjs');
  assert.match(builder, /runtimes: \{ node: `>=\$\{String\(pkg\.engines\.node\)\.replace\(\/\^>=\/, ''\)\}` \}/);
});

test('the floor is the Node.js the Windows launcher accepts (MIN_NODE_VERSION)', () => {
  assert.deepEqual(floor(), [...MIN_NODE_VERSION]);
});

test('the floor is not above the runtime of the oldest supported editor', () => {
  assert.equal(
    pkg.engines.vscode,
    OLDEST_EDITOR.engines,
    'engines.vscode changed: look up the Node.js that editor ships and update OLDEST_EDITOR',
  );
  assert.ok(
    compare(floor(), OLDEST_EDITOR.node) <= 0,
    `engines.node ${pkg.engines.node} is above Node.js ${OLDEST_EDITOR.node.join('.')}, which the oldest supported editor runs this code on`,
  );
});

test('both shipped bundles are built for the floor', () => {
  const [major, minor] = floor();
  for (const script of ['build:ext', 'build:cli']) {
    assert.ok(
      pkg.scripts[script].split(' ').includes(`--target=node${String(major)}.${String(minor)}`),
      `${script} does not pass --target=node${String(major)}.${String(minor)}`,
    );
  }
});

test('the floor accepts --use-system-ca, so "System certificates" works on every supported installed Node.js', () => {
  assert.equal(supportsUseSystemCa(floor()), true);
});

test('README Requirements states the floor, and no other Node.js minimum', async () => {
  const [major, minor] = floor();
  const readme = await read('README.md');
  const start = readme.indexOf('\n## Requirements\n');
  assert.ok(start >= 0, 'README has no Requirements section');
  const end = readme.indexOf('\n## ', start + 1);
  const section = readme.slice(start, end === -1 ? undefined : end);
  assert.ok(section.includes(`Node.js **≥ ${String(major)}.${String(minor)}**`), 'the floor is not stated');
  const stated = [...section.matchAll(/Node\.js(?: \*\*≥)? (\d+(?:\.\d+)?)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(stated)], [`${String(major)}.${String(minor)}`]);
});
