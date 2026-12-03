// Specs for the "MCP configuration" setting (Auto | Manual) in
// src/registry/sync.ts, one per mode, plus the manual entries.
//
// Every spec points ALL client homes and FMCODE_DIR at temp directories and
// sets PATH to a temp directory holding only fake `codex` / `claude` CLIs
// that record each invocation, so nothing outside the temp tree is touched.
//
// Run against the BUILT output: `yarn build && yarn node --test test/registry/sync-mcp-configuration.test.mjs`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { manualEntries, syncAllTargets, formatManualEntries } from '../../dist/registry/sync.js';

const HOME_VARS = [
  'CLAUDE_HOME_DIR',
  'CURSOR_HOME_DIR',
  'CODEX_HOME_DIR',
  'GEMINI_HOME_DIR',
  'COPILOT_USER_DIR',
  'FMCODE_DIR',
];

const WIN_ROOT = 'C:\\Users\\Ada Lovelace\\.vscode\\extensions\\fortmesa.saferoom-1.2.3';
const WIN_CODE = 'C:\\Users\\Ada Lovelace\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe';
const WIN_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const WIN_ENTRY = `${WIN_ROOT}\\dist-ext\\cli.cjs`;

function winContext(overrides = {}) {
  return {
    platform: 'win32',
    root: WIN_ROOT,
    execPath: WIN_CODE,
    electron: true,
    bundled: true,
    runtimeVersion: '22.15.1',
    ...overrides,
  };
}

function config(overrides = {}) {
  return {
    version: 1,
    activeEnv: 'sandbox',
    scopeLock: { mode: 'unlocked', scopes: [] },
    environments: { sandbox: { gateway: 'http://localhost:3020/mcp' } },
    ideSync: { claude: true, vscode: true, cursor: true, codex: true, antigravity: true, copilot: true },
    logLevel: 'info',
    disabledTools: [],
    documentsMode: 'local',
    systemCertificates: false,
    mcpConfiguration: 'auto',
    ...overrides,
  };
}

/** Temp homes for every client, PATH = a dir of recording fake CLIs. Restores the environment afterwards. */
async function withIsolatedHomes(fn) {
  const base = await mkdtemp(join(tmpdir(), 'fortmesa-mcpconf-'));
  const saved = Object.fromEntries([...HOME_VARS, 'PATH'].map((k) => [k, process.env[k]]));
  const homes = {};
  for (const name of HOME_VARS) {
    homes[name] = join(base, name.toLowerCase());
    await mkdir(homes[name], { recursive: true });
    process.env[name] = homes[name];
  }
  const binDir = join(base, 'bin');
  const callLog = join(base, 'cli-calls.log');
  await mkdir(binDir);
  for (const cli of ['codex', 'claude']) {
    const path = join(binDir, cli);
    await writeFile(path, `#!/bin/sh\necho "${cli} $*" >> '${callLog}'\nexit 0\n`);
    await chmod(path, 0o755);
  }
  process.env.PATH = binDir;
  try {
    await fn({ base, homes, binDir, callLog });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(base, { recursive: true, force: true });
  }
}

async function snapshotTree(root) {
  const out = {};
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const info = await stat(full);
      if (entry.isDirectory()) {
        out[`${relative(root, full)}/`] = 'dir';
        await walk(full);
      } else {
        out[relative(root, full)] = `${String(info.mtimeMs)}:${(await readFile(full)).toString('base64')}`;
      }
    }
  }
  await walk(root);
  return out;
}

async function readCalls(callLog) {
  try {
    return (await readFile(callLog, 'utf8')).trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

// ── Mode 1: Auto writes the Windows-correct shape ───────────────────────────

/** Read back the fortmesa entry each client file now holds. */
async function writtenEntries(files) {
  const codex = parseToml(await readFile(files.codex, 'utf8')).mcp_servers.fortmesa;
  const json = async (f) => JSON.parse(await readFile(f, 'utf8'));
  return {
    codex,
    claude: (await json(files.claude)).mcpServers.fortmesa,
    cursor: (await json(files.cursor)).mcpServers.fortmesa,
    antigravity: (await json(files.antigravity)).mcpServers.fortmesa,
    copilot: (await json(files.copilot)).servers.fortmesa,
  };
}

async function autoWindowsRun(ctx, conf) {
  let entries;
  await withIsolatedHomes(async ({ callLog }) => {
    // Empty PATH so Claude and Codex take their file paths (codex never uses its CLI on win32 anyway).
    process.env.PATH = '';
    const manual = await manualEntries(conf, WIN_ROOT, ctx);
    const files = Object.fromEntries(manual.map((m) => [m.target, m.file]));
    // Make every client "detected": its config file exists.
    for (const m of manual) {
      await mkdir(join(m.file, '..'), { recursive: true });
      await writeFile(m.file, m.format === 'toml' ? '' : '{}\n');
    }
    const results = await syncAllTargets(conf, WIN_ROOT, () => {}, ctx);
    assert.deepEqual(
      results.map((r) => r.action),
      ['added', 'added', 'added', 'added', 'added'],
      JSON.stringify(results),
    );
    entries = await writtenEntries(files);
    assert.deepEqual(await readCalls(callLog), []);
  });
  return entries;
}

function assertExecutable(entry, name) {
  assert.match(entry.command, /\.exe$/i, `${name}: command is an executable`);
  assert.doesNotMatch(entry.command, /\.(sh|cmd|bat)$/i, name);
  assert.equal(entry.args.at(-1), WIN_ENTRY, `${name}: args end with the CLI entry`);
}

const envKeys = (entry) => Object.keys(entry.env ?? {}).sort();

test('auto, win32, installed Node, system CA on: node.exe + --use-system-ca + entry, no env, in every client', async () => {
  const written = await autoWindowsRun(
    winContext({ node: { path: WIN_NODE, version: '22.15.1' } }),
    config({ systemCertificates: true }),
  );
  for (const [name, entry] of Object.entries(written)) {
    assertExecutable(entry, name);
    assert.equal(entry.command, WIN_NODE, name);
    assert.deepEqual(entry.args, ['--use-system-ca', WIN_ENTRY], name);
    assert.deepEqual(envKeys(entry), [], name);
  }
});

test('auto, win32, installed Node, system CA off: no flag, no env', async () => {
  const written = await autoWindowsRun(winContext({ node: { path: WIN_NODE, version: '22.15.1' } }), config());
  for (const [name, entry] of Object.entries(written)) {
    assertExecutable(entry, name);
    assert.deepEqual(entry.args, [WIN_ENTRY], name);
    assert.deepEqual(envKeys(entry), [], name);
  }
});

test('auto, win32, installed Node too old for the flag, system CA on: no flag', async () => {
  const written = await autoWindowsRun(
    winContext({ node: { path: WIN_NODE, version: '23.7.0' } }),
    config({ systemCertificates: true }),
  );
  for (const [name, entry] of Object.entries(written)) assert.deepEqual(entry.args, [WIN_ENTRY], name);
});

test('auto, win32, editor-runtime fallback, system CA on: no flag, env block with both variables', async () => {
  const written = await autoWindowsRun(winContext(), config({ systemCertificates: true }));
  for (const [name, entry] of Object.entries(written)) {
    assertExecutable(entry, name);
    assert.equal(entry.command, WIN_CODE, name);
    assert.deepEqual(entry.args, [WIN_ENTRY], name);
    assert.deepEqual({ ...entry.env }, { ELECTRON_RUN_AS_NODE: '1', NODE_USE_SYSTEM_CA: '1' }, name);
  }
});

// ── Mode 2: Manual makes ZERO writes ────────────────────────────────────────

async function populate(homes) {
  const files = {
    claude: [
      join(homes.CLAUDE_HOME_DIR, '.claude.json'),
      { mcpServers: { fortmesa: { type: 'stdio', command: '/old/launch-mcp.sh', args: [], env: {} } }, other: 1 },
    ],
    cursor: [
      join(homes.CURSOR_HOME_DIR, 'mcp.json'),
      { mcpServers: { fortmesa: { command: 'C:\\custom\\node.exe', args: ['--inspect', 'my.js', 'extra'] } } },
    ],
    antigravity: [
      join(homes.GEMINI_HOME_DIR, 'config', 'mcp_config.json'),
      { mcpServers: { fortmesa: { command: '/x', args: [], disabled: true } } },
    ],
    copilot: [join(homes.COPILOT_USER_DIR, 'mcp.json'), { servers: { fortmesa: { command: '/stale', args: ['a'] } } }],
  };
  for (const [path, body] of Object.values(files)) {
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, `${JSON.stringify(body, null, 2)}\n`);
  }
  await writeFile(
    join(homes.CODEX_HOME_DIR, 'config.toml'),
    '[mcp_servers.fortmesa]\ncommand = "/hand/edited"\nargs = ["x"]\nenabled = false\n',
  );
  await writeFile(join(homes.FMCODE_DIR, 'config.json'), '{"version":1}\n');
}

for (const ideSyncValue of [true, false]) {
  test(`manual, every ideSync.* ${String(ideSyncValue)}: zero writes, zero CLI calls, five skipped results`, async () => {
    await withIsolatedHomes(async ({ base, homes, callLog }) => {
      await populate(homes);
      const before = await snapshotTree(base);
      const ideSync = {
        claude: ideSyncValue,
        vscode: ideSyncValue,
        cursor: ideSyncValue,
        codex: ideSyncValue,
        antigravity: ideSyncValue,
        copilot: ideSyncValue,
      };
      const results = await syncAllTargets(config({ mcpConfiguration: 'manual', ideSync }), '/repo', () => {});
      assert.deepEqual(
        results.map((r) => r.target),
        ['claude', 'cursor', 'codex', 'antigravity', 'copilot'],
      );
      for (const r of results) {
        assert.equal(r.action, 'skipped');
        assert.match(r.detail, /Show MCP Configuration/);
      }
      assert.deepEqual(await readCalls(callLog), []);
      assert.deepEqual(await snapshotTree(base), before);
    });
  });
}

// ── manualEntries ───────────────────────────────────────────────────────────

test('manualEntries: each entry parses to exactly the spec (Windows, backslashes and spaces)', async () => {
  await withIsolatedHomes(async ({ base, homes, callLog }) => {
    const before = await snapshotTree(base);
    const ctx = winContext();
    const entries = await manualEntries(config({ systemCertificates: true }), WIN_ROOT, ctx);
    assert.deepEqual(
      entries.map((e) => e.target),
      ['claude', 'cursor', 'codex', 'antigravity', 'copilot'],
    );
    const env = { ELECTRON_RUN_AS_NODE: '1', NODE_USE_SYSTEM_CA: '1' };
    for (const e of entries) {
      const parsed = e.format === 'toml' ? parseToml(e.text) : JSON.parse(e.text);
      const entry =
        e.target === 'codex'
          ? parsed.mcp_servers.fortmesa
          : e.target === 'copilot'
            ? parsed.servers.fortmesa
            : parsed.mcpServers.fortmesa;
      assert.equal(entry.command, WIN_CODE, e.target);
      assert.deepEqual([...entry.args], [WIN_ENTRY], e.target);
      assert.deepEqual({ ...entry.env }, env, e.target);
      assert.ok(e.label.length > 0);
    }
    const codex = entries.find((e) => e.target === 'codex');
    assert.equal(codex.format, 'toml');
    assert.match(codex.text, /\[mcp_servers\.fortmesa\]/);
    assert.doesNotMatch(codex.text, /launch-mcp\.sh/);
    assert.equal(codex.file, join(homes.CODEX_HOME_DIR, 'config.toml'));
    assert.equal(entries.find((e) => e.target === 'cursor').file, join(homes.CURSOR_HOME_DIR, 'mcp.json'));
    // Shows only: nothing written, no CLI run.
    assert.deepEqual(await snapshotTree(base), before);
    assert.deepEqual(await readCalls(callLog), []);
  });
});

test('manualEntries: Linux has no env block; formatManualEntries heads each entry with its file', async () => {
  await withIsolatedHomes(async () => {
    const ctx = { platform: 'linux', root: '/r', execPath: '/usr/bin/node', electron: false, bundled: true };
    const entries = await manualEntries(config(), '/r', ctx);
    for (const e of entries) {
      const parsed = e.format === 'toml' ? parseToml(e.text) : JSON.parse(e.text);
      const entry = parsed.mcp_servers?.fortmesa ?? parsed.servers?.fortmesa ?? parsed.mcpServers.fortmesa;
      assert.equal(entry.command, '/r/launch-mcp.sh');
      assert.deepEqual(entry.args, []);
      assert.deepEqual(Object.keys(entry.env ?? {}), []);
    }
    const doc = formatManualEntries(entries);
    for (const e of entries) assert.ok(doc.includes(`# ${e.label}: ${e.file}`));
  });
});
