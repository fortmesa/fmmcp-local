// Real MCP over stdio against the compiled CLI (dist/local-mcp/cli.js) and a
// stub gateway on 127.0.0.1. The negative cases prove the smoke can fail the
// ways the product could: a missing gateway tool, stdout noise, and a process
// that ignores stdin EOF.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runSmoke } from '../../scripts/smoke/mcp-stdio-smoke.mjs';
import { STUB_TOOLS } from '../../scripts/smoke/stub-gateway.mjs';

const CLI = resolve('dist/local-mcp/cli.js');
const scratch = mkdtempSync(join(tmpdir(), 'smoke-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A wrapper entry that runs `prelude` and then the real CLI. */
function wrapper(name, prelude) {
  const file = join(scratch, name);
  writeFileSync(file, `${prelude}\nawait import(${JSON.stringify(pathToFileURL(CLI).href)});\n`);
  return file;
}

describe('MCP stdio smoke', { timeout: 60_000 }, () => {
  it('the compiled CLI serves initialize, tools/list and tools/call, and exits on stdin EOF', async () => {
    const report = await runSmoke({ command: process.execPath, args: [CLI], label: 'test' });
    assert.ok(report.toolCount >= STUB_TOOLS.length + 1);
    assert.equal(report.exitCode, 0);
  });

  it('fails when the gateway does not serve a tool', async () => {
    await assert.rejects(
      runSmoke({ command: process.execPath, args: [CLI], stubOptions: { tools: STUB_TOOLS.slice(0, 1) } }),
      /lacks the gateway tools: smoke_ping/,
    );
  });

  it('fails when anything but JSON-RPC reaches stdout', async () => {
    const noisy = wrapper('noisy.mjs', "process.stdout.write('starting up\\n');");
    await assert.rejects(runSmoke({ command: process.execPath, args: [noisy] }), /non-JSON-RPC output/);
  });

  it('fails when the process ignores stdin EOF', async () => {
    const stuck = wrapper('stuck.mjs', 'setInterval(() => {}, 1000);');
    await assert.rejects(
      runSmoke({ command: process.execPath, args: [stuck], exitTimeoutMs: 1500 }),
      /did not exit within 1500 ms of stdin EOF/,
    );
  });
});
