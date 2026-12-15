// Settings parity (PO, 4 Dec 2026): every setting is on BOTH surfaces, VS Code's
// Settings (package.json contributes.configuration) and Saferoom's own Settings
// screen. "MCP configuration" shipped in VS Code Settings only; this spec is what
// stops the next one. The rule is in AGENTS.md ("Settings parity").
//
// The screen's module imports `vscode`, which this rig cannot load, so the spec
// reads its source: the static section markup is a template literal there.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SETTINGS_SURFACE, VSCODE_SETTINGS_QUERY } from '../../dist/registry/settings-surface.js';
import { SETTINGS_SECTIONS } from '../../dist/registry/settings-sections.js';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const properties = pkg.contributes.configuration.properties;
const screen = readFileSync(new URL('../../src/extension/saferoom-settings.ts', import.meta.url), 'utf8');

/** The markup of one `<section data-section="id">` on the screen, or undefined. */
function sectionMarkup(id) {
  const start = screen.indexOf(`<section data-section="${id}">`);
  if (start === -1) return undefined;
  const end = screen.indexOf('</section>', start);
  return end === -1 ? undefined : screen.slice(start, end);
}

/** The command link a setting's VS Code description carries to its screen section. */
function screenLink(section) {
  return `command:fortmesa.openSaferoomSettings?${encodeURIComponent(JSON.stringify({ section }))}`;
}

test('every VS Code setting is on the Saferoom Settings screen', () => {
  const missing = Object.keys(properties).filter((key) => !(key in SETTINGS_SURFACE));
  assert.deepEqual(
    missing,
    [],
    `on VS Code Settings only; add each to the screen and to SETTINGS_SURFACE: ${missing.join(', ')}`,
  );
});

test('every setting on the Saferoom Settings screen is a VS Code setting', () => {
  const missing = Object.keys(SETTINGS_SURFACE).filter((key) => !(key in properties));
  assert.deepEqual(
    missing,
    [],
    `on the screen only; add each to package.json contributes.configuration: ${missing.join(', ')}`,
  );
});

test("each setting's control is inside its section's markup on the screen", () => {
  const known = new Set(SETTINGS_SECTIONS.map((section) => section.id));
  for (const [key, surface] of Object.entries(SETTINGS_SURFACE)) {
    assert.ok(known.has(surface.section), `${key}: section "${surface.section}" is not in SETTINGS_SECTIONS`);
    const markup = sectionMarkup(surface.section);
    assert.ok(markup !== undefined, `${key}: the screen has no <section data-section="${surface.section}">`);
    assert.ok(
      markup.includes(`id="${surface.control}"`),
      `${key}: no element id="${surface.control}" in the "${surface.section}" section`,
    );
  }
});

test('every screen section in SETTINGS_SECTIONS has its markup', () => {
  for (const section of SETTINGS_SECTIONS) {
    assert.ok(sectionMarkup(section.id) !== undefined, `no <section data-section="${section.id}"> on the screen`);
  }
});

test("each VS Code setting's description links to its section of the Saferoom Settings screen", () => {
  for (const [key, surface] of Object.entries(SETTINGS_SURFACE)) {
    const property = properties[key];
    if (property === undefined) continue; // reported by the test above
    assert.equal(
      typeof property.markdownDescription,
      'string',
      `${key}: needs a markdownDescription (the link needs Markdown)`,
    );
    assert.equal(
      property.description,
      undefined,
      `${key}: VS Code shows markdownDescription; drop the plain description`,
    );
    assert.ok(
      property.markdownDescription.includes(screenLink(surface.section)),
      `${key}: markdownDescription must link to ${screenLink(surface.section)}`,
    );
  }
});

test('the screen links back to VS Code Settings, filtered to this extension', () => {
  assert.equal(VSCODE_SETTINGS_QUERY, `@ext:${pkg.publisher}.${pkg.name}`);
  assert.ok(screen.includes('id="openVscodeSettings"'), 'the screen needs its "Open in VS Code Settings" link');
});

test('the screen offers the same choices, in the same words, as VS Code Settings', async () => {
  const { MCP_CONFIGURATION_OPTIONS, LOG_LEVEL_OPTIONS } = await import('../../dist/registry/settings-surface.js');
  for (const [key, options] of [
    ['fortmesa.mcpConfiguration', MCP_CONFIGURATION_OPTIONS],
    ['fortmesa.logLevel', LOG_LEVEL_OPTIONS],
  ]) {
    assert.deepEqual(
      options.map((option) => option.id),
      properties[key].enum,
      `${key}: choices differ`,
    );
    assert.deepEqual(
      options.map((option) => option.description),
      properties[key].enumDescriptions,
      `${key}: the screen and VS Code Settings describe the choices differently`,
    );
  }
});
