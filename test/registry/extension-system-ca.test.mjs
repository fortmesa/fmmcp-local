// Specs for the extension's systemCertificates wiring (src/extension/extension.ts):
// the MCP provider's spec follows the CURRENT config, and a systemCertificates
// change triggers an IDE sync pass. Pure exports; see
// extension-ide-sync-changed.test.mjs for why the vscode stub loader is needed.
//
// Run against the BUILT output: `yarn build && yarn node --test test/registry/extension-system-ca.test.mjs`.

import { register } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';

register('./vscode-stub-loader.mjs', import.meta.url);

const { mcpProviderSpec, syncPassNeeded } = await import('../../dist/extension/extension.js');

const ideSync = { claude: true, vscode: true, cursor: true, codex: true, antigravity: true, copilot: true };
const linux = { platform: 'linux', root: '/ext', execPath: '/usr/bin/code', electron: true, bundled: true };
const winEditor = {
  platform: 'win32',
  root: 'C:\\ext',
  execPath: 'C:\\Code\\Code.exe',
  electron: true,
  bundled: true,
  runtimeVersion: '22.15.1',
};
const winNode = { ...winEditor, node: { path: 'C:\\Program Files\\nodejs\\node.exe', version: '22.15.1' } };

function config(overrides = {}) {
  return { ideSync, systemCertificates: false, mcpConfiguration: 'auto', ...overrides };
}

test('mcpProviderSpec: no config yet, or ideSync.vscode off, serves nothing', () => {
  assert.equal(mcpProviderSpec(undefined, '/ext', linux), undefined);
  assert.equal(mcpProviderSpec(config({ ideSync: { ...ideSync, vscode: false } }), '/ext', linux), undefined);
});

test('mcpProviderSpec: Linux follows the current systemCertificates value', () => {
  assert.deepEqual(mcpProviderSpec(config(), '/ext', linux), { command: '/ext/launch-mcp.sh', args: [] });
  assert.deepEqual(mcpProviderSpec(config({ systemCertificates: true }), '/ext', linux), {
    command: '/ext/launch-mcp.sh',
    args: [],
    launchEnv: { NODE_USE_SYSTEM_CA: '1' },
  });
});

test('mcpProviderSpec: Windows installed Node gets the flag only when the option is on', () => {
  const entry = 'C:\\ext\\dist-ext\\cli.cjs';
  assert.deepEqual(mcpProviderSpec(config(), 'C:\\ext', winNode), { command: winNode.node.path, args: [entry] });
  assert.deepEqual(mcpProviderSpec(config({ systemCertificates: true }), 'C:\\ext', winNode), {
    command: winNode.node.path,
    args: ['--use-system-ca', entry],
  });
});

test('mcpProviderSpec: Windows editor runtime gets the variable, never the flag', () => {
  assert.deepEqual(mcpProviderSpec(config({ systemCertificates: true }), 'C:\\ext', winEditor), {
    command: winEditor.execPath,
    args: ['C:\\ext\\dist-ext\\cli.cjs'],
    launchEnv: { ELECTRON_RUN_AS_NODE: '1', NODE_USE_SYSTEM_CA: '1' },
  });
});

test('syncPassNeeded: first call, an ideSync flag change, or a systemCertificates change', () => {
  assert.equal(syncPassNeeded(undefined, config()), true);
  assert.equal(syncPassNeeded(config(), config()), false);
  assert.equal(syncPassNeeded(config(), config({ ideSync: { ...ideSync, codex: false } })), true);
  assert.equal(syncPassNeeded(config(), config({ systemCertificates: true })), true);
  assert.equal(syncPassNeeded(config({ systemCertificates: true }), config({ systemCertificates: true })), false);
});

test('syncPassNeeded: Manual to Auto triggers a pass; Auto to Manual does not', () => {
  assert.equal(syncPassNeeded(config({ mcpConfiguration: 'manual' }), config({ mcpConfiguration: 'auto' })), true);
  assert.equal(syncPassNeeded(config(), config({ mcpConfiguration: 'manual' })), false);
  assert.equal(syncPassNeeded(config({ mcpConfiguration: 'manual' }), config({ mcpConfiguration: 'manual' })), false);
});
