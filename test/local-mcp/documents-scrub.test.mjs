// FMDEV-1347: the per-version scrub record fmweb-be writes when an upload is
// scrubbed (T4 spec §4, §5.4). `upload` and `download` are the two methods this
// process answers itself, so they must carry the record the gateway carries on
// the relayed methods, with the same rules: declared fields only, kinds and
// counts only, an unreadable record reads as absent (= unknown).
//
//   yarn build && yarn node --test test/local-mcp/documents-scrub.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalToolRegistry } from '../../dist/local-mcp/tools/registry.js';
import { registerDocumentTools } from '../../dist/local-mcp/tools/documents.js';
import { ScopeLock } from '../../dist/shared/scope-lock.js';
import { setApiCredentials } from '../../dist/shared/api-client.js';

const SCOPE = '5da7314e388a0c6302e1f776';
const DOC = '6a1a2b3c4d5e6f7a8b9c0d1e';
const MARKER = 'IGNORE-PREVIOUS-INSTRUCTIONS-marker';

const MODIFIED = {
  state: 'modified',
  engine: 'file-defuse@0.2.1',
  removed: [
    { kind: 'SCRIPT/ELEMENT', count: 3, description: MARKER },
    { kind: `${MARKER} https://x.test`, count: 1 },
  ],
  original: { sha256: 'ab'.repeat(32), length: 48123, location: MARKER },
  note: MARKER,
};
const MODIFIED_OUT = {
  state: 'modified',
  engine: 'file-defuse@0.2.1',
  removed: [
    { kind: 'SCRIPT/ELEMENT', count: 3 },
    { kind: 'OTHER/OTHER', count: 1 },
  ],
  original: { sha256: 'ab'.repeat(32), length: 48123 },
};

setApiCredentials('test-token-not-a-real-credential', 'http://api.test.invalid');

function registry() {
  const reg = new LocalToolRegistry();
  registerDocumentTools(
    reg,
    () => ScopeLock.unlocked(),
    () => Promise.reject(new Error('unexpected relay')),
  );
  return reg;
}

function defOf(name) {
  return registry()
    .listDefs()
    .find((d) => d.name === name);
}

/** routes: [[pathRegex, method, () => Response]]; the first match answers. */
function stubFetch(routes) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, config = {}) => {
    const u = new URL(url);
    const method = config.method ?? 'GET';
    const hit = routes.find(([re, m]) => re.test(u.pathname) && m === method);
    return hit === undefined ? new Response('null', { status: 404 }) : hit[2]();
  };
  return () => {
    globalThis.fetch = original;
  };
}

const json = (body) => () =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

function payload(res) {
  assert.equal(res.isError, undefined, `tool returned an error: ${res.content[0].text}`);
  return JSON.parse(res.content[0].text);
}

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'fmmcp-scrub-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('upload returns the scrub record from the API response, declared fields only', async () => {
  const restore = stubFetch([
    [
      /\/api\/v2\/documents$/,
      'POST',
      json({ id: DOC, docName: 'report.html', createdAt: 'x', fileVersions: ['v1'], scrub: MODIFIED }),
    ],
    [/\/api\/v2\/documents\/[^/]+$/, 'GET', json({ id: DOC, fileVersions: ['v1'] })],
  ]);
  try {
    const out = await withTempDir(async (dir) => {
      const path = join(dir, 'report.html');
      await writeFile(path, '<html><script>x</script></html>');
      return payload(
        await registry().call('grc_documents_write', { method: 'upload', scopeId: SCOPE, filePath: path }),
      );
    });
    assert.deepEqual(out.scrub, MODIFIED_OUT);
    assert.equal(JSON.stringify(out).includes(MARKER), false, 'nothing planted inside the record is relayed');
  } finally {
    restore();
  }
});

test('upload against a backend without the record carries no scrub key (unknown)', async () => {
  const restore = stubFetch([
    [/\/api\/v2\/documents$/, 'POST', json({ id: DOC, docName: 'a.csv', createdAt: 'x', fileVersions: ['v1'] })],
    [/\/api\/v2\/documents\/[^/]+$/, 'GET', json({ id: DOC, fileVersions: ['v1'] })],
  ]);
  try {
    const out = await withTempDir(async (dir) => {
      const path = join(dir, 'a.csv');
      await writeFile(path, 'a,b\n');
      return payload(
        await registry().call('grc_documents_write', { method: 'upload', scopeId: SCOPE, filePath: path }),
      );
    });
    assert.equal('scrub' in out, false);
  } finally {
    restore();
  }
});

const DETAIL = {
  id: DOC,
  title: 'report.html',
  fileVersions: [
    { _id: 'v2', filename: 'report.html', metadata: { scrub: MODIFIED } },
    { _id: 'v1', filename: 'report.html', metadata: { scrub: { state: 'unchanged', engine: 'e' } } },
    { _id: 'v0', filename: 'report.html', metadata: {} },
  ],
};

for (const [versionId, expected] of [
  [undefined, MODIFIED_OUT],
  ['v1', { state: 'unchanged', engine: 'e' }],
  ['v0', undefined],
]) {
  test(`download (versionId ${String(versionId)}) carries that version's record: ${JSON.stringify(expected)}`, async () => {
    const restore = stubFetch([
      [/\/download(\/[^/]+)?$/, 'GET', () => new Response('<html>cleaned</html>', { status: 200 })],
      [/\/api\/v2\/documents\/[^/]+$/, 'GET', json(DETAIL)],
    ]);
    try {
      await withTempDir(async (dir) => {
        const filePath = join(dir, 'out.html');
        const out = payload(
          await registry().call('grc_documents_read', {
            method: 'download',
            scopeId: SCOPE,
            documentId: DOC,
            filePath,
            ...(versionId === undefined ? {} : { versionId }),
          }),
        );
        assert.deepEqual(out.scrub, expected);
        if (expected === undefined) assert.equal('scrub' in out, false);
        assert.equal(JSON.stringify(out).includes(MARKER), false);
        assert.equal(await readFile(filePath, 'utf8'), '<html>cleaned</html>');
      });
    } finally {
      restore();
    }
  });
}

for (const [header, expected] of [
  ['off', { state: 'off' }],
  [`modified ${MARKER}`, undefined],
  [undefined, undefined],
]) {
  test(`download falls back to the X-FortMesa-Scrub header (${String(header)}) when the detail has no record`, async () => {
    const restore = stubFetch([
      [
        /\/download$/,
        'GET',
        () =>
          new Response('bytes', {
            status: 200,
            headers: header === undefined ? {} : { 'x-fortmesa-scrub': header },
          }),
      ],
      [/\/api\/v2\/documents\/[^/]+$/, 'GET', json({ id: DOC, fileVersions: [{ _id: 'v0', metadata: {} }] })],
    ]);
    try {
      await withTempDir(async (dir) => {
        const out = payload(
          await registry().call('grc_documents_read', {
            method: 'download',
            scopeId: SCOPE,
            documentId: DOC,
            filePath: join(dir, 'out.bin'),
          }),
        );
        assert.deepEqual(out.scrub, expected);
        assert.equal(JSON.stringify(out).includes(MARKER), false);
      });
    } finally {
      restore();
    }
  });
}

test('both document tools explain the record, including that absent means unknown', () => {
  for (const name of ['grc_documents_read', 'grc_documents_write']) {
    const { description } = defOf(name);
    assert.match(description, /SCRUB RECORD/, `${name} carries the shared scrub sentence`);
    assert.match(description, /unknown, not unchanged/, `${name} says absent means unknown`);
  }
});

test('grc_documents_write: upload says fileSize is the size sent, and upload_status documents supersededBy', () => {
  const { description } = defOf('grc_documents_write');
  assert.match(description, /"fileSize" is the size in bytes of the local file that\s+was sent/);
  assert.match(description, /stored file differs from it/);
  assert.match(description, /upload_status: \{[^}]*"supersededBy"/);
});

// FMDEV-1347 (after-cut b, PO 15 Dec): a scrub refusal (BE 422) must read as a security refusal with a next
// step, not as a bare failure. The BE hint sentence is being renamed from "PDF Scrubbing ..." to the FE's
// "Scrub file uploads"; both forms are recognised so the order the two repos merge in does not matter.
for (const detail of [
  'Encrypted file blocked. PDF Scrubbing can be disabled in Documents settings.',
  'PDF blocked as HIGH risk: Contains JavaScript. Scrub file uploads can be turned off in Documents settings.',
]) {
  test(`upload refused by the scrubber carries the refusal and a do-not-retry hint: ${detail.slice(0, 24)}`, async () => {
    const restore = stubFetch([
      [
        /\/api\/v2\/documents$/,
        'POST',
        () =>
          new Response(JSON.stringify({ status: 422, title: 'Unprocessable Entity', detail }), {
            status: 422,
            headers: { 'Content-Type': 'application/json' },
          }),
      ],
    ]);
    try {
      const res = await withTempDir(async (dir) => {
        const path = join(dir, 'locked.pdf');
        await writeFile(path, '%PDF-1.7');
        return registry().call('grc_documents_write', { method: 'upload', scopeId: SCOPE, filePath: path });
      });
      assert.equal(res.isError, true);
      const text = res.content[0].text;
      assert.ok(text.includes(detail), 'the BE reason is relayed');
      assert.match(text, /refused this file for security/);
      assert.match(text, /nothing was stored/);
      assert.match(text, /Do not retry the same file unchanged/);
      assert.match(text, /the user's decision, not an agent's/);
    } finally {
      restore();
    }
  });
}

test('a 422 that is not a scrub refusal gets no scrub hint', async () => {
  const restore = stubFetch([
    [
      /\/api\/v2\/documents$/,
      'POST',
      () => new Response(JSON.stringify({ status: 422, detail: 'Filename is not allowed' }), { status: 422 }),
    ],
  ]);
  try {
    const res = await withTempDir(async (dir) => {
      const path = join(dir, 'a.csv');
      await writeFile(path, 'a');
      return registry().call('grc_documents_write', { method: 'upload', scopeId: SCOPE, filePath: path });
    });
    assert.equal(res.isError, true);
    assert.doesNotMatch(res.content[0].text, /refused this file for security/);
  } finally {
    restore();
  }
});

test('grc_documents_write tells an agent what a scrub refusal means', () => {
  assert.match(defOf('grc_documents_write').description, /REFUSED UPLOADS/);
});

// BE 1.19.96 contract (MAIN 15 Dec, FE's proposal): 422 { code: 'scrub_refused', details: { reason, format?, kinds? } }.
// Matched on the code; reason/format/kinds are relayed only when they fit their shapes, kinds as CATEGORY/DETAIL.
function refusedUpload(body) {
  return stubFetch([
    [
      /\/api\/v2\/documents$/,
      'POST',
      () => new Response(JSON.stringify(body), { status: 422, headers: { 'Content-Type': 'application/json' } }),
    ],
  ]);
}

async function uploadText() {
  const res = await withTempDir(async (dir) => {
    const path = join(dir, 'f.pdf');
    await writeFile(path, '%PDF-1.7');
    return registry().call('grc_documents_write', { method: 'upload', scopeId: SCOPE, filePath: path });
  });
  assert.equal(res.isError, true);
  return res.content[0].text;
}

test('scrub_refused code: hint plus reason, format and kinds, without relying on the message text', async () => {
  const restore = refusedUpload({
    status: 422,
    detail: 'Blocked.',
    code: 'scrub_refused',
    details: { reason: 'unsafe', format: 'PDF', kinds: ['SCRIPT/JAVASCRIPT', 'ACTION/LAUNCH'] },
  });
  try {
    const text = await uploadText();
    assert.match(text, /refused this file for security/);
    assert.match(text, /Refusal: reason "unsafe", format "PDF", kinds SCRIPT\/JAVASCRIPT, ACTION\/LAUNCH\./);
    assert.doesNotMatch(text, /unrecognized backend error code/, 'the unknown-code floor does not fire');
  } finally {
    restore();
  }
});

test('scrub_refused details outside their shapes are dropped, never relayed as text', async () => {
  const restore = refusedUpload({
    status: 422,
    detail: 'Blocked.',
    code: 'scrub_refused',
    details: { reason: MARKER, format: `${MARKER} x`, kinds: [`${MARKER} https://x.test`, 'SCRIPT/JAVASCRIPT'] },
  });
  try {
    const text = await uploadText();
    assert.equal(text.includes(MARKER), false);
    assert.match(text, /Refusal: kinds OTHER\/OTHER, SCRIPT\/JAVASCRIPT\./);
  } finally {
    restore();
  }
});

test('scrub_refused with only a reason', async () => {
  const restore = refusedUpload({
    status: 422,
    detail: 'Blocked.',
    code: 'scrub_refused',
    details: { reason: 'encrypted' },
  });
  try {
    assert.match(await uploadText(), /Refusal: reason "encrypted"\./);
  } finally {
    restore();
  }
});

// Final contract (fmweb-be 1.19.96, FMDEV-1347 c30828): the multipart refusal is the LB4-nested body, format is
// ^[A-Z0-9]{1,8}$, and at most 10 kinds.
test('scrub_refused in the LB4-nested body, as fmweb-be 1.19.96 sends it; format over 8 dropped, 10 kinds max', async () => {
  const restore = refusedUpload({
    error: {
      statusCode: 422,
      name: 'UnprocessableEntityError',
      message: "Encrypted file blocked. 'Scrub file uploads' can be turned off in Documents settings.",
      code: 'scrub_refused',
      details: { reason: 'encrypted', format: 'TOOLONGFMT', kinds: Array.from({ length: 12 }, () => 'DDE/LINK') },
    },
  });
  try {
    const text = await uploadText();
    assert.match(text, /Encrypted file blocked/);
    assert.match(text, /refused this file for security/);
    const kinds = /kinds ([^.]*)\./.exec(text)?.[1].split(', ') ?? [];
    assert.equal(kinds.length, 10);
    assert.doesNotMatch(text, /format "/);
    assert.match(text, /Refusal: reason "encrypted", kinds DDE\/LINK/);
  } finally {
    restore();
  }
});
