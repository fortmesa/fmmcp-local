/**
 * Settings parity (PO, 4 Dec 2026): every setting is on BOTH surfaces, VS Code's
 * Settings (`package.json` `contributes.configuration`) and Saferoom's own
 * Settings screen (`src/extension/saferoom-settings.ts`). The "MCP configuration"
 * setting shipped on the first surface only, which is how the rule came about.
 *
 * This table is where the two meet. Each entry names the screen section and the
 * element id of the control that shows the setting.
 * `test/registry/settings-parity.test.mjs` fails when:
 *   - a setting is in `package.json` and not here (it is missing from the screen),
 *   - an entry here is not in `package.json` (it is missing from VS Code Settings),
 *   - the control id is not inside that section's markup on the screen.
 *
 * Things on the screen that are not settings (a pasted access token, the
 * sections' open or closed state) are not in either list, on purpose.
 *
 * `vscode`-free on purpose (VSIX-PLAN.md §3.1), so the spec can load it.
 */

import type { Config } from './config.js';
import type { SettingsSectionId } from './settings-sections.js';

export interface SettingSurface {
  /** The screen section the setting is shown in. */
  readonly section: SettingsSectionId;
  /** The `id` of the element on the screen that shows the setting. */
  readonly control: string;
}

export const SETTINGS_SURFACE: Readonly<Record<string, SettingSurface>> = {
  'fortmesa.mcpConfiguration': { section: 'agents', control: 'mcpConfiguration' },
  'fortmesa.ideSync.claude': { section: 'agents', control: 'agents' },
  'fortmesa.ideSync.vscode': { section: 'agents', control: 'agents' },
  'fortmesa.ideSync.cursor': { section: 'agents', control: 'agents' },
  'fortmesa.ideSync.codex': { section: 'agents', control: 'agents' },
  'fortmesa.ideSync.antigravity': { section: 'agents', control: 'agents' },
  'fortmesa.ideSync.copilot': { section: 'agents', control: 'agents' },
  'fortmesa.disabledTools': { section: 'tools', control: 'tools' },
  'fortmesa.documentsMode': { section: 'tools', control: 'documentsMode' },
  'fortmesa.activeEnv': { section: 'dataRegion', control: 'envSelect' },
  'fortmesa.environments': { section: 'dataRegion', control: 'regionList' },
  'fortmesa.scopeLock.mode': { section: 'scope', control: 'scopeSummary' },
  'fortmesa.scopeLock.scopes': { section: 'scope', control: 'scopeSummary' },
  'fortmesa.systemCertificates': { section: 'advanced', control: 'systemCertificates' },
  'fortmesa.logLevel': { section: 'advanced', control: 'logLevel' },
};

/** The VS Code Settings search that lists exactly this extension's settings. */
export const VSCODE_SETTINGS_QUERY = '@ext:fortmesa.saferoom';

export interface SettingOption<T extends string = string> {
  readonly id: T;
  readonly label: string;
  /** The same words as the option's `enumDescriptions` entry in package.json, so both surfaces say the same thing. */
  readonly description: string;
}

/** `fortmesa.mcpConfiguration` on the screen. The spec holds these to package.json's enum and enumDescriptions. */
export const MCP_CONFIGURATION_OPTIONS: readonly SettingOption<Config['mcpConfiguration']>[] = [
  { id: 'auto', label: 'Auto', description: 'Saferoom writes and updates the fortmesa entry in each client it finds.' },
  {
    id: 'manual',
    label: 'Manual',
    description: "Saferoom never writes or changes any client's MCP configuration. You copy the entry yourself.",
  },
];

/** `fortmesa.logLevel` on the screen. The spec holds these to package.json's enum and enumDescriptions. */
export const LOG_LEVEL_OPTIONS: readonly SettingOption<Config['logLevel']>[] = [
  { id: 'debug', label: 'Debug', description: 'The most detail. Use it when troubleshooting.' },
  { id: 'info', label: 'Info', description: 'Normal operation.' },
  { id: 'warn', label: 'Warning', description: 'Warnings and errors only.' },
  { id: 'error', label: 'Error', description: 'Errors only.' },
];

/** What the screen says about the System certificates default on this operating system. */
export function systemCertificatesNote(platform: NodeJS.Platform, defaultValue: boolean): string {
  const os = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : 'this operating system';
  return (
    'Needed if your network inspects TLS traffic; otherwise sign-in or the MCP server fails with a certificate error. ' +
    `Default on ${os}: ${defaultValue ? 'on' : 'off'}.`
  );
}
