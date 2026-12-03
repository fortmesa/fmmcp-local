// FMDEV-1106, PO ruling D1 (3 Dec 2026): System certificates is on by default
// for Windows and off elsewhere. package.json declares no default (null), so
// the OS-dependent default lives in one place, config.ts.
//
// Run against the BUILT output (dist/), like the other settings-sync specs.

import { register } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

register('./vscode-stub-loader.mjs', import.meta.url);

const { defaultSystemCertificates, DEFAULT_SYSTEM_CERTIFICATES } = await import('../../dist/registry/config.js');
const { snapshotFromSettings } = await import('../../dist/extension/settings-sync.js');

/** A WorkspaceConfiguration stand-in: returns the stored value or, when unset, the caller's default. */
function settings(values) {
  return { get: (key, dflt) => (key in values ? values[key] : dflt) };
}

test('defaultSystemCertificates: on for Windows, off for Linux and macOS', () => {
  assert.equal(defaultSystemCertificates('win32'), true);
  assert.equal(defaultSystemCertificates('linux'), false);
  assert.equal(defaultSystemCertificates('darwin'), false);
  assert.equal(DEFAULT_SYSTEM_CERTIFICATES, defaultSystemCertificates(process.platform));
});

test('package.json declares no default for systemCertificates, so the OS default applies', async () => {
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const sections = [pkg.contributes.configuration].flat();
  const prop = sections.find((c) => c.properties?.['fortmesa.systemCertificates'])?.properties[
    'fortmesa.systemCertificates'
  ];
  assert.ok(prop, 'fortmesa.systemCertificates is contributed');
  assert.equal(prop.default, null);
  assert.deepEqual(prop.type, ['boolean', 'null']);
});

test('snapshotFromSettings: unset (VS Code returns the null default) means the OS default', () => {
  assert.equal(
    snapshotFromSettings(settings({ systemCertificates: null })).systemCertificates,
    DEFAULT_SYSTEM_CERTIFICATES,
  );
  assert.equal(snapshotFromSettings(settings({})).systemCertificates, DEFAULT_SYSTEM_CERTIFICATES);
});

test('snapshotFromSettings: an explicit value wins on every OS', () => {
  assert.equal(snapshotFromSettings(settings({ systemCertificates: false })).systemCertificates, false);
  assert.equal(snapshotFromSettings(settings({ systemCertificates: true })).systemCertificates, true);
});
