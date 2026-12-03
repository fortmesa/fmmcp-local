// Specs for src/registry/launch-spec.ts: how the local MCP server is started on
// each operating system.
//
// The whole module is pure (a context in, a spec out), so the Windows rows run
// here on Linux: the context carries `platform: 'win32'` and Windows-shaped
// paths, and the module joins them with `path.win32`, never with the host's
// separator.
//
// Run against the BUILT output: `yarn build && yarn node --test test/registry/launch-spec.test.mjs`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { processLaunchContext, resolveLaunchSpec } from '../../dist/registry/launch-spec.js';

const WIN_EXT = 'C:\\Users\\Ada Lovelace\\.vscode\\extensions\\fortmesa.saferoom-1.2.3';
const WIN_CODE = 'C:\\Users\\Ada Lovelace\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe';
const WIN_NODE = 'C:\\Program Files\\nodejs\\node.exe';

function win(overrides = {}) {
  return { platform: 'win32', root: WIN_EXT, execPath: WIN_CODE, electron: true, bundled: true, ...overrides };
}

// ── POSIX: unchanged ────────────────────────────────────────────────────────

for (const platform of ['linux', 'darwin', 'freebsd']) {
  test(`${platform}: the spec is launch-mcp.sh under the root, no args, no launch environment`, () => {
    const spec = resolveLaunchSpec({
      platform,
      root: '/home/ada/.vscode/extensions/fortmesa.saferoom-1.2.3',
      execPath: '/usr/share/code/code',
      electron: true,
      bundled: true,
    });
    // deepEqual on the whole object: a new key here would change what every
    // projector writes on Linux and macOS.
    assert.deepEqual(spec, {
      command: '/home/ada/.vscode/extensions/fortmesa.saferoom-1.2.3/launch-mcp.sh',
      args: [],
    });
  });
}

test('posix: identical to what the callers built before this module existed (join(root, "launch-mcp.sh"))', () => {
  const root = '/opt/some where/fmmcp-local';
  const spec = resolveLaunchSpec({
    platform: 'linux',
    root,
    execPath: '/usr/bin/node',
    electron: false,
    bundled: false,
  });
  assert.equal(spec.command, join(root, 'launch-mcp.sh'));
  assert.deepEqual(spec.args, []);
  assert.equal('launchEnv' in spec, false);
});

// ── Windows: no shell script, no `node` on PATH ─────────────────────────────

test('win32: the command is never a shell script', () => {
  for (const ctx of [win(), win({ bundled: false }), win({ electron: false, execPath: WIN_NODE })]) {
    const spec = resolveLaunchSpec(ctx);
    assert.doesNotMatch(spec.command, /\.(sh|cmd|bat|ps1)$/i);
    for (const arg of spec.args) assert.doesNotMatch(arg, /\.(sh|cmd|bat|ps1)$/i);
  }
});

test("win32 in the editor: the editor's own runtime runs the bundled CLI, as Node", () => {
  assert.deepEqual(resolveLaunchSpec(win()), {
    command: WIN_CODE,
    args: [`${WIN_EXT}\\dist-ext\\cli.cjs`],
    launchEnv: { ELECTRON_RUN_AS_NODE: '1' },
  });
});

test('win32: the command is the absolute runtime path, so nothing is looked up on PATH', () => {
  const spec = resolveLaunchSpec(win());
  assert.equal(spec.command, WIN_CODE);
  assert.notEqual(spec.command, 'node');
  assert.match(spec.command, /^[A-Za-z]:\\/);
});

test('win32 under plain Node (the CLI): no launch environment is needed', () => {
  const spec = resolveLaunchSpec(win({ execPath: WIN_NODE, electron: false }));
  assert.deepEqual(spec, { command: WIN_NODE, args: [`${WIN_EXT}\\dist-ext\\cli.cjs`] });
  assert.equal('launchEnv' in spec, false);
});

test('win32 without the bundle (an npm install): the tsc build is the entry', () => {
  const root = 'C:\\Users\\ada\\AppData\\Roaming\\npm\\node_modules\\saferoom';
  const spec = resolveLaunchSpec(win({ root, execPath: WIN_NODE, electron: false, bundled: false }));
  assert.deepEqual(spec, { command: WIN_NODE, args: [`${root}\\dist\\local-mcp\\cli.js`] });
});

test('win32: paths with spaces stay one argument each (no quoting, no splitting)', () => {
  const spec = resolveLaunchSpec(win());
  assert.equal(spec.args.length, 1);
  assert.ok(spec.command.includes(' '));
  assert.ok(spec.args[0].includes(' '));
  assert.doesNotMatch(spec.command, /"/);
  assert.doesNotMatch(spec.args[0], /"/);
});

test('win32: joins with backslashes whatever the host OS is, and tolerates a trailing separator or forward slashes in the root', () => {
  assert.deepEqual(resolveLaunchSpec(win({ root: `${WIN_EXT}\\` })).args, [`${WIN_EXT}\\dist-ext\\cli.cjs`]);
  assert.deepEqual(resolveLaunchSpec(win({ root: 'C:/ext/saferoom' })).args, ['C:\\ext\\saferoom\\dist-ext\\cli.cjs']);
});

test('win32: a UNC root is kept as a UNC path', () => {
  const spec = resolveLaunchSpec(win({ root: '\\\\fileserver\\profiles\\ada\\.vscode\\extensions\\saferoom' }));
  assert.deepEqual(spec.args, ['\\\\fileserver\\profiles\\ada\\.vscode\\extensions\\saferoom\\dist-ext\\cli.cjs']);
});

// ── The live context ────────────────────────────────────────────────────────

test('processLaunchContext: reads this process, and probes for the bundle with the given check', () => {
  const seen = [];
  const ctx = processLaunchContext('/some/root', (path) => {
    seen.push(path);
    return true;
  });
  assert.equal(ctx.platform, process.platform);
  assert.equal(ctx.root, '/some/root');
  assert.equal(ctx.execPath, process.execPath);
  assert.equal(ctx.electron, process.versions.electron !== undefined);
  assert.equal(ctx.bundled, true);
  assert.deepEqual(seen, [join('/some/root', 'dist-ext', 'cli.cjs')]);
  assert.equal(processLaunchContext('/some/root', () => false).bundled, false);
});

test('on this host (not Windows) the live spec is still launch-mcp.sh', { skip: process.platform === 'win32' }, () => {
  const spec = resolveLaunchSpec(processLaunchContext('/some/root', () => true));
  assert.deepEqual(spec, { command: '/some/root/launch-mcp.sh', args: [] });
});

// ── FMDEV-1106 rows: installed Node on Windows, and the system-CA option ─────

const WIN_ENTRY = `${WIN_EXT}\\dist-ext\\cli.cjs`;
const INSTALLED = { path: WIN_NODE, version: '22.15.1' };

test('win32: an installed Node is preferred over the editor runtime, with no launch environment', () => {
  assert.deepEqual(resolveLaunchSpec(win({ node: INSTALLED })), { command: WIN_NODE, args: [WIN_ENTRY] });
});

test('win32: installed Node gets --use-system-ca only when the option is on and its version supports it', () => {
  assert.deepEqual(resolveLaunchSpec(win({ node: INSTALLED, systemCa: true })), {
    command: WIN_NODE,
    args: ['--use-system-ca', WIN_ENTRY],
  });
  assert.deepEqual(resolveLaunchSpec(win({ node: { path: WIN_NODE, version: '23.7.0' }, systemCa: true })), {
    command: WIN_NODE,
    args: [WIN_ENTRY],
  });
  assert.deepEqual(resolveLaunchSpec(win({ node: INSTALLED, systemCa: false })), {
    command: WIN_NODE,
    args: [WIN_ENTRY],
  });
});

test('win32: the editor runtime never gets the flag; it gets NODE_USE_SYSTEM_CA instead', () => {
  assert.deepEqual(resolveLaunchSpec(win({ systemCa: true, runtimeVersion: '22.15.1' })), {
    command: WIN_CODE,
    args: [WIN_ENTRY],
    launchEnv: { ELECTRON_RUN_AS_NODE: '1', NODE_USE_SYSTEM_CA: '1' },
  });
  assert.deepEqual(resolveLaunchSpec(win({ systemCa: false, runtimeVersion: '22.15.1' })), {
    command: WIN_CODE,
    args: [WIN_ENTRY],
    launchEnv: { ELECTRON_RUN_AS_NODE: '1' },
  });
});

test('win32 plain Node runtime: the flag follows runtimeVersion; unknown version gets no flag', () => {
  const base = { execPath: WIN_NODE, electron: false, systemCa: true };
  assert.deepEqual(resolveLaunchSpec(win({ ...base, runtimeVersion: '24.6.0' })), {
    command: WIN_NODE,
    args: ['--use-system-ca', WIN_ENTRY],
  });
  assert.deepEqual(resolveLaunchSpec(win(base)), { command: WIN_NODE, args: [WIN_ENTRY] });
  assert.deepEqual(resolveLaunchSpec(win({ ...base, runtimeVersion: '22.14.0' })), {
    command: WIN_NODE,
    args: [WIN_ENTRY],
  });
});

for (const platform of ['linux', 'darwin']) {
  test(`${platform}: systemCa on adds NODE_USE_SYSTEM_CA only; off or absent is unchanged`, () => {
    const ctx = { platform, root: '/r', execPath: '/usr/bin/node', electron: false, bundled: true };
    assert.deepEqual(resolveLaunchSpec({ ...ctx, systemCa: true }), {
      command: '/r/launch-mcp.sh',
      args: [],
      launchEnv: { NODE_USE_SYSTEM_CA: '1' },
    });
    assert.deepEqual(resolveLaunchSpec({ ...ctx, systemCa: false }), { command: '/r/launch-mcp.sh', args: [] });
  });
}

test('processLaunchContext: fills runtimeVersion and passes node/systemCa through', () => {
  const ctx = processLaunchContext('/some/root', () => false, { node: INSTALLED, systemCa: true });
  assert.equal(ctx.runtimeVersion, process.versions.node);
  assert.deepEqual(ctx.node, INSTALLED);
  assert.equal(ctx.systemCa, true);
  assert.equal(processLaunchContext('/some/root', () => false).systemCa, false);
});
