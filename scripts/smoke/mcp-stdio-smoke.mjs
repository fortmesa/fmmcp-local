// Speak real MCP over stdio to the real CLI, through a launch command, against
// a stub gateway on 127.0.0.1. Node built-ins only, so it runs on any machine
// with Node and the built CLI, including one where no dependency is installed.
//
//   node scripts/smoke/mcp-stdio-smoke.mjs --spec <root> [--space-dir] [--system-ca]
//   node scripts/smoke/mcp-stdio-smoke.mjs --direct <entry.js> [--space-dir]
//
// --spec    launch exactly what resolveLaunchSpec(processLaunchContext(root)) returns
// --system-ca  (--spec only) build the context with systemCa on and, on Windows,
//              the installed Node.js that findWindowsNode() picks; the report
//              says which runtime was chosen
// --direct  launch `node <entry>`
// --space-dir  first copy what the launch needs into a temporary directory whose
//              name holds a space and parentheses, and launch from there
// --summary <file>  append the timing table (Markdown) to <file>
import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startStubGateway, STUB_TOOLS } from './stub-gateway.mjs';

const ENV_NAME = 'smoke-local';
const EXIT_TIMEOUT_MS = 10_000;
const RESPONSE_TIMEOUT_MS = 20_000;
const TOOLS_LIST_WARN_MS = 1000;
const PROTOCOL_VERSION = '2025-06-18';

class SmokeFailure extends Error {}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Run one smoke. Throws a SmokeFailure (message says what broke) on any failed
 * assertion; returns the report otherwise.
 * @param {{ command: string, args?: string[], env?: Record<string,string>, cwd?: string, label?: string, stubOptions?: object, exitTimeoutMs?: number }} options
 */
export async function runSmoke({
  command,
  args = [],
  env = {},
  cwd,
  label = 'smoke',
  stubOptions,
  exitTimeoutMs = EXIT_TIMEOUT_MS,
} = {}) {
  const stub = await startStubGateway(stubOptions);
  const fmcodeDir = mkdtempSync(join(tmpdir(), 'fmcode-smoke-'));
  // Marked custom so a prod-only build accepts the name too. Never the real ~/.fmcode.
  writeFileSync(
    join(fmcodeDir, 'config.json'),
    JSON.stringify({
      version: 1,
      activeEnv: ENV_NAME,
      scopeLock: { mode: 'unlocked', scopes: [] },
      environments: { [ENV_NAME]: { gateway: stub.url, api: stub.origin, label: 'Smoke', custom: true } },
      ideSync: { claude: false, vscode: false, cursor: false, codex: false, antigravity: false, copilot: false },
    }),
  );

  const fullArgs = [...args, '--env', ENV_NAME, '--gateway', stub.url];
  const childEnv = {
    ...process.env,
    FMCODE_DIR: fmcodeDir,
    FORTMESA_API_TOKEN: 'smoke-test-not-a-real-token',
    FORTMESA_API_BASE: stub.origin,
    FORTMESA_DATA_REGION: '',
    FMCODE_NO_BROWSER: 'true',
    ...env,
  };

  const t0 = performance.now();
  const child = spawn(command, fullArgs, { cwd, env: childEnv, stdio: 'pipe', shell: false, windowsHide: true });
  let stderr = '';
  const badLines = [];
  const pending = new Map();
  let buffer = '';
  let exited = false;
  let exitInfo;
  const exitPromise = new Promise((resolveExit) => {
    child.on('exit', (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
      for (const { reject } of pending.values())
        reject(new SmokeFailure(`process exited (${String(code)}/${String(signal)}) before answering`));
      pending.clear();
      resolveExit(exitInfo);
    });
  });
  const spawnError = new Promise((_, reject) =>
    child.on('error', (error) => reject(new SmokeFailure(`spawn failed: ${error.message}`))),
  );
  spawnError.catch(() => {});
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (line === '') continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        message = undefined;
      }
      if (message === null || typeof message !== 'object' || message.jsonrpc !== '2.0') {
        badLines.push(line);
        continue;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id).resolve(message);
        pending.delete(message.id);
      }
    }
  });

  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  let nextId = 1;
  const request = (method, params) => {
    const id = nextId++;
    const response = new Promise((resolveResponse, reject) => {
      pending.set(id, { resolve: resolveResponse, reject });
      setTimeout(() => {
        if (pending.delete(id))
          reject(new SmokeFailure(`no answer to ${method} within ${String(RESPONSE_TIMEOUT_MS)} ms`));
      }, RESPONSE_TIMEOUT_MS).unref();
    });
    send({ jsonrpc: '2.0', id, method, params });
    return Promise.race([response, spawnError]);
  };

  const tail = () => `\n--- child stderr (last 2000 chars) ---\n${stderr.slice(-2000)}`;
  const report = {
    label,
    command,
    args: fullArgs,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
  };
  try {
    const init = await request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'mcp-stdio-smoke', version: '0' },
    });
    report.initializeMs = Math.round(performance.now() - t0);
    if (init.error !== undefined || init.result?.protocolVersion === undefined)
      throw new SmokeFailure(`initialize failed: ${JSON.stringify(init.error ?? init)}`);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const listStart = performance.now();
    const list = await request('tools/list', {});
    report.toolsListMs = Math.round(performance.now() - listStart);
    report.spawnToToolsListMs = Math.round(performance.now() - t0);
    const names = (list.result?.tools ?? []).map((tool) => tool.name);
    report.toolCount = names.length;
    const missing = STUB_TOOLS.map((tool) => tool.name).filter((name) => !names.includes(name));
    if (missing.length > 0)
      throw new SmokeFailure(`tools/list lacks the gateway tools: ${missing.join(', ')} (got ${names.join(', ')})`);
    if (!names.some((name) => name.startsWith('grc_documents_')))
      throw new SmokeFailure(`tools/list lacks the local grc_documents_* tools (got ${names.join(', ')})`);

    const call = await request('tools/call', { name: 'smoke_echo', arguments: { text: 'hello' } });
    const text = call.result?.content?.[0]?.text ?? '';
    let echoed;
    try {
      echoed = JSON.parse(text);
    } catch {
      echoed = undefined;
    }
    if (echoed?.echo !== 'smoke_echo' || echoed?.arguments?.text !== 'hello')
      throw new SmokeFailure(`tools/call did not round-trip the stub's echo: ${JSON.stringify(call)}`);

    const bearer = stub.requests.some((r) => r.authorization === 'Bearer smoke-test-not-a-real-token');
    if (!bearer) throw new SmokeFailure('the bearer token never reached the gateway');

    child.stdin.end();
    const timer = new Promise((resolveTimer) => setTimeout(resolveTimer, exitTimeoutMs, 'timeout').unref());
    if ((await Promise.race([exitPromise, timer])) === 'timeout') {
      throw new SmokeFailure(`the process did not exit within ${String(exitTimeoutMs)} ms of stdin EOF`);
    }
    report.exitCode = exitInfo.code;
    if (badLines.length > 0)
      throw new SmokeFailure(`stdout carried non-JSON-RPC output: ${JSON.stringify(badLines.slice(0, 5))}`);
    if (buffer.trim() !== '')
      throw new SmokeFailure(`stdout ended with a partial line: ${JSON.stringify(buffer.slice(0, 200))}`);
    if (isAlive(child.pid)) throw new SmokeFailure(`process ${String(child.pid)} is still alive after exit`);
    return report;
  } catch (error) {
    if (error instanceof SmokeFailure) error.message += tail();
    throw error;
  } finally {
    if (!exited) child.kill();
    await stub.close();
    rmSync(fmcodeDir, { recursive: true, force: true });
  }
}

/** Format a report as a Markdown table. */
export function formatReport(report) {
  const warn = report.spawnToToolsListMs > TOOLS_LIST_WARN_MS ? ' WARN: over 1000 ms' : '';
  const rows = [
    ['label', report.label],
    ['command', report.command],
    ['args', JSON.stringify(report.args)],
    ['node', report.node],
    ['platform', report.platform],
    ['spawn to initialize response (ms)', String(report.initializeMs)],
    ['tools/list request to response (ms)', String(report.toolsListMs)],
    ['spawn to tools/list response (ms)', `${String(report.spawnToToolsListMs)}${warn}`],
    ['tool count', String(report.toolCount)],
    ['exit code on stdin EOF', String(report.exitCode)],
  ];
  return [
    '| item | value |',
    '| --- | --- |',
    ...rows.map(([k, v]) => `| ${k} | \`${v.replace(/\|/g, '\\|')}\` |`),
  ].join('\n');
}

/** Copy what a launch needs into a directory with a space and parentheses in its name. */
function copyToSpaceDir(root, files) {
  const base = mkdtempSync(join(tmpdir(), 'smoke-'));
  const target = join(base, 'Saferoom Smoke (x86)');
  for (const file of files) {
    mkdirSync(dirname(join(target, file)), { recursive: true });
    copyFileSync(join(root, file), join(target, file));
  }
  if (process.platform !== 'win32' && files.includes('launch-mcp.sh')) chmodSync(join(target, 'launch-mcp.sh'), 0o755);
  return { base, target };
}

async function main(argv) {
  const flag = (name) => {
    const index = argv.indexOf(name);
    return index === -1 ? undefined : argv[index + 1];
  };
  const specRoot = flag('--spec');
  const directEntry = flag('--direct');
  const summary = flag('--summary');
  const spaceDir = argv.includes('--space-dir');
  const systemCa = argv.includes('--system-ca');
  if ((specRoot === undefined) === (directEntry === undefined)) {
    console.error(
      'usage: mcp-stdio-smoke.mjs (--spec <root> [--system-ca] | --direct <entry.js>) [--space-dir] [--summary <file>]',
    );
    return 2;
  }

  let cleanup;
  let launch;
  if (specRoot !== undefined) {
    let root = resolve(specRoot);
    if (spaceDir) {
      const copied = copyToSpaceDir(root, [
        'dist-ext/cli.cjs',
        'package.json',
        'launch-mcp.sh',
        'dist/registry/launch-spec.js',
        'dist/registry/windows-node.js',
      ]);
      cleanup = copied.base;
      root = copied.target;
    }
    const { processLaunchContext, resolveLaunchSpec } = await import(
      pathToFileURL(join(root, 'dist', 'registry', 'launch-spec.js')).href
    );
    let extras = {};
    let runtime = 'launch-mcp.sh';
    if (systemCa) {
      const { findWindowsNode } = await import(pathToFileURL(join(root, 'dist', 'registry', 'windows-node.js')).href);
      const node = process.platform === 'win32' ? await findWindowsNode() : undefined;
      extras = { node, systemCa: true };
    }
    const context = processLaunchContext(root, undefined, extras);
    if (context.platform === 'win32') {
      runtime =
        context.node !== undefined
          ? `installed Node.js ${context.node.version}`
          : `fallback: this runtime (${process.execPath}, Node ${process.versions.node})`;
    }
    const spec = resolveLaunchSpec(context);
    const env = spec.launchEnv ?? {};
    console.log(`runtime: ${runtime}`);
    console.log(`command line: ${[spec.command, ...spec.args].map((a) => JSON.stringify(a)).join(' ')}`);
    console.log(`launch environment: ${JSON.stringify(env)}`);
    launch = {
      command: spec.command,
      args: spec.args,
      env,
      label: `spec${spaceDir ? ' (space dir)' : ''}${systemCa ? ` (system CA; runtime: ${runtime})` : ''}`,
    };
  } else {
    let entry = resolve(directEntry);
    if (spaceDir) {
      // Only a single-file bundle can be copied alone. Keep <entry dir>/../package.json,
      // which src/shared/version.ts reads at load.
      if (!entry.endsWith('.cjs')) {
        console.error('--direct --space-dir needs a single-file bundle such as dist-ext/cli.cjs');
        return 2;
      }
      const entryDir = dirname(entry);
      const root = dirname(entryDir);
      const rel = [entry.slice(root.length + 1), 'package.json'];
      const copied = copyToSpaceDir(root, rel);
      cleanup = copied.base;
      entry = join(copied.target, rel[0]);
    }
    if (systemCa) {
      console.error('--system-ca applies to --spec only');
      return 2;
    }
    launch = { command: process.execPath, args: [entry], env: {}, label: `direct${spaceDir ? ' (space dir)' : ''}` };
  }

  try {
    const report = await runSmoke(launch);
    const table = formatReport(report);
    console.log(table);
    if (report.spawnToToolsListMs > TOOLS_LIST_WARN_MS)
      console.log(
        `WARN: spawn to tools/list took ${String(report.spawnToToolsListMs)} ms (some clients wait about 1000 ms)`,
      );
    console.log('SMOKE OK');
    if (summary !== undefined) appendFileSync(summary, `### MCP stdio smoke: ${report.label}\n\n${table}\n\n`);
    return 0;
  } catch (error) {
    console.error(`SMOKE FAIL (${launch.label}): ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    if (cleanup !== undefined) rmSync(cleanup, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
