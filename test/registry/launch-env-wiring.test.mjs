// Specs for carrying the Windows launch spec (command, args and launchEnv)
// through every client: the five file projectors, the Codex Windows rules
// and the editor's MCP definition.
//
// Windows is simulated on Linux: the projectors only see a spec, and the
// platform-dependent pieces take the platform as an argument.
//
// Run against the BUILT output: `yarn build && yarn node --test test/registry/launch-env-wiring.test.mjs`.

import { register } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';

register('./vscode-stub-loader.mjs', import.meta.url);

const claude = await import('../../dist/registry/projectors/claude.js');
const cursor = await import('../../dist/registry/projectors/cursor.js');
const codex = await import('../../dist/registry/projectors/codex.js');
const copilot = await import('../../dist/registry/projectors/copilot.js');
const antigravity = await import('../../dist/registry/projectors/antigravity.js');
const { resolveServerSpec } = await import('../../dist/extension/extension.js');
const { buildStdioDefinition } = await import('../../dist/extension/mcp-provider.js');

const WIN_SPEC = {
  command: 'C:\\Users\\Ada Lovelace\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe',
  args: ['C:\\Users\\Ada Lovelace\\.vscode\\extensions\\fortmesa.saferoom-1.2.3\\dist-ext\\cli.cjs'],
  launchEnv: { ELECTRON_RUN_AS_NODE: '1' },
};
const PLAIN_SPEC = { command: '/opt/fortmesa/launch-mcp.sh', args: [] };

async function withEnv(vars, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'fortmesa-launch-env-'));
  const saved = {};
  const all = { PATH: '', ...vars(dir) };
  for (const [key, value] of Object.entries(all)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    await fn(dir);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

const JSON_TARGETS = [
  {
    name: 'claude',
    mod: claude,
    vars: (d) => ({ CLAUDE_HOME_DIR: d }),
    file: (d) => join(d, '.claude.json'),
    pick: (o) => o.mcpServers?.fortmesa,
  },
  {
    name: 'cursor',
    mod: cursor,
    vars: (d) => ({ CURSOR_HOME_DIR: d }),
    file: (d) => join(d, 'mcp.json'),
    pick: (o) => o.mcpServers?.fortmesa,
  },
  {
    name: 'copilot',
    mod: copilot,
    vars: (d) => ({ COPILOT_USER_DIR: d }),
    file: (d) => join(d, 'mcp.json'),
    pick: (o) => o.servers?.fortmesa,
  },
  {
    name: 'antigravity',
    mod: antigravity,
    vars: (d) => ({ GEMINI_HOME_DIR: d }),
    file: (d) => join(d, 'config', 'mcp_config.json'),
    pick: (o) => o.mcpServers?.fortmesa,
  },
];

for (const target of JSON_TARGETS) {
  test(`${target.name}: a Windows spec round-trips command, args and env, then is unchanged`, async () => {
    await withEnv(target.vars, async (dir) => {
      const first = await target.mod.project(WIN_SPEC, true);
      assert.equal(first.action, 'added');
      const entry = target.pick(JSON.parse(await readFile(target.file(dir), 'utf-8')));
      assert.equal(entry.command, WIN_SPEC.command);
      assert.deepEqual(entry.args, WIN_SPEC.args);
      assert.deepEqual(entry.env, WIN_SPEC.launchEnv);
      assert.equal((await target.mod.project(WIN_SPEC, true)).action, 'unchanged');
    });
  });

  test(`${target.name}: an entry without the env is rewritten once when launchEnv appears`, async () => {
    await withEnv(target.vars, async () => {
      await target.mod.project({ command: WIN_SPEC.command, args: WIN_SPEC.args }, true);
      assert.equal((await target.mod.project(WIN_SPEC, true)).action, 'updated');
      assert.equal((await target.mod.project(WIN_SPEC, true)).action, 'unchanged');
      assert.equal(
        (await target.mod.project({ ...WIN_SPEC, launchEnv: { ELECTRON_RUN_AS_NODE: '0' } }, true)).action,
        'updated',
      );
    });
  });

  test(`${target.name}: project(spec, false) still opts the Windows entry out`, async () => {
    await withEnv(target.vars, async (dir) => {
      await target.mod.project(WIN_SPEC, true);
      const result = await target.mod.project(WIN_SPEC, false);
      assert.equal(result.action, 'updated');
      const entry = target.pick(JSON.parse(await readFile(target.file(dir), 'utf-8')));
      if (target.name === 'antigravity') assert.equal(entry.disabled, true);
      else assert.equal(entry, undefined);
    });
  });

  test(`${target.name}: a spec without launchEnv writes no env it did not write before`, async () => {
    await withEnv(target.vars, async (dir) => {
      await target.mod.project(PLAIN_SPEC, true);
      const entry = target.pick(JSON.parse(await readFile(target.file(dir), 'utf-8')));
      if (target.name === 'claude')
        assert.deepEqual(entry, { type: 'stdio', command: PLAIN_SPEC.command, args: [], env: {} });
      else assert.deepEqual(entry, { command: PLAIN_SPEC.command, args: [] });
    });
  });
}

const codexVars = (d) => ({ CODEX_HOME_DIR: d });

test('codex (file): a Windows spec round-trips through TOML with an env table, then is unchanged', async () => {
  await withEnv(codexVars, async (dir) => {
    assert.equal((await codex.project(WIN_SPEC, true)).action, 'added');
    const entry = parse(await readFile(join(dir, 'config.toml'), 'utf-8')).mcp_servers.fortmesa;
    assert.equal(entry.command, WIN_SPEC.command);
    assert.deepEqual(entry.args, WIN_SPEC.args);
    assert.deepEqual({ ...entry.env }, WIN_SPEC.launchEnv);
    assert.equal((await codex.project(WIN_SPEC, true)).action, 'unchanged');
    assert.equal((await codex.project(WIN_SPEC, false)).action, 'updated');
    const after = parse(await readFile(join(dir, 'config.toml'), 'utf-8'));
    assert.equal(after.mcp_servers.fortmesa, undefined);
  });
});

test('codex (file): a spec without launchEnv writes no env table', async () => {
  await withEnv(codexVars, async (dir) => {
    await codex.project(PLAIN_SPEC, true);
    const entry = parse(await readFile(join(dir, 'config.toml'), 'utf-8')).mcp_servers.fortmesa;
    assert.deepEqual({ ...entry }, { command: PLAIN_SPEC.command, args: [], enabled: true });
  });
});

/** A fake `codex` on PATH that records its argv, one JSON line per call. */
async function fakeCodex(dir) {
  const bin = join(dir, 'bin');
  await (await import('node:fs/promises')).mkdir(bin);
  const script = join(bin, 'codex');
  await writeFile(
    script,
    `#!/bin/sh\n"${process.execPath}" -e 'require("fs").appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2))+"\\n")' "${join(dir, 'calls.log')}" "$@"\n`,
  );
  await chmod(script, 0o755);
  return bin;
}

test('codex (CLI, linux): --env flags come before --, and no flags without launchEnv', async () => {
  await withEnv(codexVars, async (dir) => {
    process.env.PATH = `${await fakeCodex(dir)}:${(await import('node:path')).dirname(process.execPath)}`;
    await codex.projectOnPlatform(WIN_SPEC, true, 'linux');
    await codex.projectOnPlatform(PLAIN_SPEC, true, 'linux');
    const calls = (await readFile(join(dir, 'calls.log'), 'utf-8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.deepEqual(calls[0], [
      'mcp',
      'add',
      'fortmesa',
      '--env',
      'ELECTRON_RUN_AS_NODE=1',
      '--',
      WIN_SPEC.command,
      ...WIN_SPEC.args,
    ]);
    assert.deepEqual(calls[1], ['mcp', 'add', 'fortmesa', '--', PLAIN_SPEC.command]);
  });
});

test('codex (win32): never runs the CLI, even with codex on PATH; writes the TOML instead', async () => {
  await withEnv(codexVars, async (dir) => {
    const bin = await fakeCodex(dir);
    // A Windows-named shim too, so the win32 probe does find a CLI on PATH.
    // One directory only: win32 splits PATH on ';', Linux on ':'.
    await writeFile(join(bin, 'codex.cmd'), '');
    process.env.PATH = bin;
    const result = await codex.projectOnPlatform(WIN_SPEC, true, 'win32');
    assert.equal(result.action, 'added');
    await assert.rejects(readFile(join(dir, 'calls.log'), 'utf-8'));
    const entry = parse(await readFile(join(dir, 'config.toml'), 'utf-8')).mcp_servers.fortmesa;
    assert.deepEqual({ ...entry.env }, WIN_SPEC.launchEnv);
  });
});

test('codex: candidate names follow PATHEXT on win32 and stay bare elsewhere', () => {
  assert.deepEqual(codex.codexCandidateNames('linux', '.EXE'), ['codex']);
  assert.deepEqual(codex.codexCandidateNames('darwin', undefined), ['codex']);
  assert.deepEqual(codex.codexCandidateNames('win32', undefined), ['codex.com', 'codex.exe', 'codex.bat', 'codex.cmd']);
  assert.deepEqual(codex.codexCandidateNames('win32', '.Exe;.CMD;;.exe'), ['codex.exe', 'codex.cmd']);
});

test('codex (win32): detect finds codex.cmd with no execute bit', async () => {
  await withEnv(
    (d) => ({ CODEX_HOME_DIR: join(d, 'nohome'), PATHEXT: '.EXE;.CMD' }),
    async (dir) => {
      process.env.PATH = dir;
      await writeFile(join(dir, 'codex.cmd'), '');
      assert.equal(await codex.detectOnPlatform('win32'), true);
      assert.equal(await codex.detectOnPlatform('linux'), false);
    },
  );
});

test('extension: resolveServerSpec gives the editor executable on win32, the script elsewhere', () => {
  const base = { root: 'C:\\ext', execPath: 'C:\\VS Code\\Code.exe', electron: true, bundled: true };
  assert.deepEqual(resolveServerSpec('C:\\ext', { ...base, platform: 'win32' }), {
    command: 'C:\\VS Code\\Code.exe',
    args: ['C:\\ext\\dist-ext\\cli.cjs'],
    launchEnv: { ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.deepEqual(resolveServerSpec('/ext', { ...base, root: '/ext', platform: 'linux' }), {
    command: '/ext/launch-mcp.sh',
    args: [],
  });
});

test('mcp provider: env is the 4th constructor argument only when launchEnv is present', () => {
  class Recorder {
    constructor(...args) {
      this.args = args;
    }
  }
  assert.deepEqual(buildStdioDefinition(Recorder, { command: '/x/launch-mcp.sh', args: [] }).args, [
    'FortMesa',
    '/x/launch-mcp.sh',
    [],
  ]);
  assert.deepEqual(buildStdioDefinition(Recorder, WIN_SPEC).args, [
    'FortMesa',
    WIN_SPEC.command,
    WIN_SPEC.args,
    { ELECTRON_RUN_AS_NODE: '1' },
  ]);
});
