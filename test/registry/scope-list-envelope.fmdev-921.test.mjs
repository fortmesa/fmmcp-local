// FMDEV-921: fmmcp-gw 0.7.2+ answers `grc_scopes list` as `{ items, pagination }`, which broke
// `--scope-lock <name>`, `scopes list` and the Saferoom scope switcher on a cold scope cache, and let a
// scope-locked session's own `grc_scopes list` pass through unfiltered.
//
// The fixture test/fixtures/grc-scopes-list.fmmcp-gw-0.7.9.json is the CallToolResult fmmcp-gw 0.7.9's own
// grc_scopes handler produces for three scopes (upstream stubbed, generated from its dist).
//
// Run against the BUILT output: `yarn build && yarn node --test test/registry/scope-list-envelope.fmdev-921.test.mjs`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listAndCacheScopes, resolveAndCacheScopeMap } from '../../dist/registry/scope-resolve.js';
import { filterScopesResult } from '../../dist/local-mcp/proxy.js';

const recorded = JSON.parse(
  await readFile(new URL('../fixtures/grc-scopes-list.fmmcp-gw-0.7.9.json', import.meta.url), 'utf-8'),
);
const FMLAB = '6b05f3c0b569959a702d71b9';

async function withIsolatedFmcodeDir(fn) {
  const tmpDir = await mkdtemp(join(tmpdir(), 'fortmesa-scope-envelope-test-'));
  const previous = process.env.FMCODE_DIR;
  process.env.FMCODE_DIR = tmpDir;
  try {
    await writeFile(
      join(tmpDir, 'credentials.json'),
      `${JSON.stringify({ environments: { sandbox: { fortmesa_api_token: 'x', fortmesa_api_base: 'https://api.example.test' } } }, null, 2)}\n`,
      'utf-8',
    );
    return await fn(tmpDir);
  } finally {
    if (previous === undefined) delete process.env.FMCODE_DIR;
    else process.env.FMCODE_DIR = previous;
    await rm(tmpDir, { recursive: true, force: true });
  }
}

const clientReturning = (result) => ({ callTool: async () => result });

test('listAndCacheScopes reads the recorded gateway envelope and caches every scope', async () => {
  await withIsolatedFmcodeDir(async (dir) => {
    const entries = await listAndCacheScopes('sandbox', clientReturning(recorded));
    assert.deepEqual(
      entries.map((e) => e.name),
      ['fmlab', 'Alpha Scope', 'Beta Scope'],
    );
    const creds = JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf-8'));
    assert.equal(creds.environments.sandbox.scopeMap.fmlab, FMLAB);
  });
});

test('resolveAndCacheScopeMap (the --scope-lock cold path) resolves a name from the envelope', async () => {
  await withIsolatedFmcodeDir(async () => {
    const map = await resolveAndCacheScopeMap(['fmlab'], 'sandbox', clientReturning(recorded));
    assert.deepEqual(
      map.map((s) => s.scopeId),
      [FMLAB],
    );
  });
});

test('an older gateway bare array still works', async () => {
  await withIsolatedFmcodeDir(async () => {
    const bare = { content: [{ type: 'text', text: JSON.stringify([{ id: FMLAB, name: 'fmlab' }]) }] };
    const entries = await listAndCacheScopes('sandbox', clientReturning(bare));
    assert.deepEqual(entries, [{ id: FMLAB, name: 'fmlab' }]);
  });
});

test('a shape that is neither still fails with a message naming both accepted shapes', async () => {
  await withIsolatedFmcodeDir(async () => {
    const odd = { content: [{ type: 'text', text: JSON.stringify({ scopes: [] }) }] };
    await assert.rejects(
      listAndCacheScopes('sandbox', clientReturning(odd)),
      /\{ items: \[\.\.\.\] \} or a JSON array/,
    );
  });
});

const lock = { isLocked: true, authorizedIds: new Set([FMLAB]) };

test('scope lock filters the envelope: only locked scopes, total recounted', () => {
  const logs = [];
  const out = filterScopesResult(recorded, lock, (m) => logs.push(m));
  assert.equal(out.isError, undefined);
  const body = JSON.parse(out.content[0].text);
  assert.deepEqual(
    body.items.map((s) => s.id),
    [FMLAB],
  );
  assert.equal(body.pagination.total, 1);
  assert.equal(body.pagination.skip, 0);
  assert.equal(body.pagination.limit, null);
  assert.deepEqual(logs, []);
});

test('scope lock still filters an older bare array', () => {
  const bare = {
    content: [
      {
        type: 'text',
        text: JSON.stringify([
          { id: FMLAB, name: 'fmlab' },
          { id: 'other', name: 'x' },
        ]),
      },
    ],
  };
  const body = JSON.parse(filterScopesResult(bare, lock, () => {}).content[0].text);
  assert.deepEqual(body, [{ id: FMLAB, name: 'fmlab' }]);
});

test('scope lock fails closed on a shape it cannot filter, instead of passing every scope through', () => {
  for (const text of ['{"scopes":[{"id":"other"}]}', 'not json']) {
    const logs = [];
    const out = filterScopesResult({ content: [{ type: 'text', text }] }, lock, (m) => logs.push(m));
    assert.equal(out.isError, true);
    assert.doesNotMatch(out.content[0].text, /other/);
    assert.equal(logs.length, 1);
  }
});

test('an upstream error result is relayed unchanged', () => {
  const err = { isError: true, content: [{ type: 'text', text: 'Scope list failed: x' }] };
  assert.equal(
    filterScopesResult(err, lock, () => {}),
    err,
  );
});
