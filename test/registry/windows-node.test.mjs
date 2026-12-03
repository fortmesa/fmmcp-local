// Specs for src/registry/windows-node.ts: finding an installed Node.js on
// Windows and which versions accept the system-certificate options. Pure,
// with injected I/O, so it runs on any OS.
//
// Run against the BUILT output: `yarn build && yarn node --test test/registry/windows-node.test.mjs`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_NODE_VERSION,
  findWindowsNode,
  isUsableNode,
  nodeCandidates,
  parseNodeVersion,
  supportsSystemCaEnv,
  supportsUseSystemCa,
} from '../../dist/registry/windows-node.js';

test('nodeCandidates: splits on ;, strips quotes, skips empties, keeps spaces, only node.exe', () => {
  assert.deepEqual(nodeCandidates('"C:\\Program Files\\nodejs";;C:\\tools\;C:\\bin;'), [
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\tools\\node.exe',
    'C:\\bin\\node.exe',
  ]);
  assert.deepEqual(nodeCandidates(undefined), []);
  assert.deepEqual(nodeCandidates(''), []);
  assert.ok(nodeCandidates('C:\\a;C:\\b').every((p) => p.endsWith('node.exe')));
});

test('parseNodeVersion: node --version output parses; garbage does not', () => {
  assert.deepEqual(parseNodeVersion('v22.15.1\r\n'), [22, 15, 1]);
  assert.deepEqual(parseNodeVersion('v24.6.0'), [24, 6, 0]);
  for (const bad of ['', 'node', 'v22', 'v22.15', 'v22.15.1-pre', 'error: x']) {
    assert.equal(parseNodeVersion(bad), undefined, bad);
  }
});

test('isUsableNode: at least MIN_NODE_VERSION', () => {
  assert.deepEqual(MIN_NODE_VERSION, [22, 15, 0]);
  assert.equal(isUsableNode('22.14.9'), false);
  assert.equal(isUsableNode('22.15.0'), true);
  assert.equal(isUsableNode([24, 0, 0]), true);
  assert.equal(isUsableNode('20.18.0'), false);
});

const BOUNDARIES = [
  // version, --use-system-ca, NODE_USE_SYSTEM_CA
  ['22.14.9', false, false],
  ['22.15.0', true, false],
  ['22.19.0', true, true],
  ['23.0.0', false, false],
  ['23.7.9', false, false],
  ['23.8.0', true, false],
  ['24.5.9', true, false],
  ['24.6.0', true, true],
  ['30.0.0', true, true],
];
for (const [version, flag, env] of BOUNDARIES) {
  test(`supports*: ${version} flag=${String(flag)} env=${String(env)}`, () => {
    assert.equal(supportsUseSystemCa(version), flag);
    assert.equal(supportsUseSystemCa(parseNodeVersion(version)), flag);
    assert.equal(supportsSystemCaEnv(version), env);
    assert.equal(supportsSystemCaEnv(parseNodeVersion(version)), env);
  });
}

test('supports*: an unparseable version supports nothing', () => {
  assert.equal(supportsUseSystemCa('unknown'), false);
  assert.equal(supportsSystemCaEnv('unknown'), false);
});

const PATH_ENV = 'C:\\old;C:\\missing;C:\\broken;C:\\slow;C:\\good;C:\\later';
function fakes(versions) {
  const calls = [];
  return {
    calls,
    deps: {
      pathEnv: PATH_ENV,
      exists: (p) => !p.startsWith('C:\\missing'),
      runVersion: async (p) => {
        calls.push(p);
        const v = versions[p];
        if (v instanceof Error) throw v;
        if (v === undefined) throw new Error('ENOENT');
        return v;
      },
    },
  };
}

test('findWindowsNode: skips too-old, missing, throwing and timed-out candidates; first usable wins', async () => {
  const { deps, calls } = fakes({
    'C:\\old\\node.exe': 'v20.11.0\r\n',
    'C:\\broken\\node.exe': new Error('spawn failed'),
    'C:\\slow\\node.exe': Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }),
    'C:\\good\\node.exe': 'v22.15.1\r\n',
    'C:\\later\\node.exe': 'v24.6.0\r\n',
  });
  assert.deepEqual(await findWindowsNode(deps), { path: 'C:\\good\\node.exe', version: '22.15.1' });
  assert.ok(!calls.includes('C:\\missing\\node.exe'));
  assert.ok(!calls.includes('C:\\later\\node.exe'));
});

test('findWindowsNode: nothing usable -> undefined, never throws', async () => {
  const { deps } = fakes({ 'C:\\old\\node.exe': 'garbage' });
  assert.equal(await findWindowsNode(deps), undefined);
  assert.equal(await findWindowsNode({ pathEnv: undefined }), undefined);
  assert.equal(
    await findWindowsNode({
      pathEnv: 'C:\\x',
      exists: () => {
        throw new Error('boom');
      },
    }),
    undefined,
  );
});
