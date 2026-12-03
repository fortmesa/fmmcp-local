import { processLaunchContext, resolveLaunchSpec, type LaunchContext } from './launch-spec.js';
import { agentName } from './agent-status.js';
import { findWindowsNode } from './windows-node.js';
import type { Config } from './config.js';
import * as claude from './projectors/claude.js';
import * as cursor from './projectors/cursor.js';
import * as codex from './projectors/codex.js';
import * as antigravity from './projectors/antigravity.js';
import * as copilot from './projectors/copilot.js';
import type { FortmesaServerSpec, ManualEntry, ProjectorResult } from '../shared/types.js';

export type { FortmesaServerSpec, ProjectorResult };

/**
 * IDE projection / sync engine (VSIX-PLAN.md §3.3 "Sync engine
 * responsibilities").
 *
 * Drives the four FILE-BASED projectors (Claude Code, Cursor, Codex,
 * Antigravity) uniformly. VS Code is deliberately NOT one of these targets —
 * it is registered live via the `vscode.lm` MCP API from inside the
 * extension host (Phase P2), not through a config-file projector, so it has
 * no place in a `vscode`-import-free module like this one.
 *
 * Every projector module (`./projectors/*.ts`) independently implements the
 * exact same `detect()`/`project()` contract via structural typing (no
 * shared runtime base — see each module's own doc comment); this file is the
 * one place that type is treated as common, borrowed here from `./claude.js`
 * and re-exported so callers (the CLI, and later the extension) have a
 * single import path for it.
 *
 * Deliberately free of `vscode` imports — shared by the CLI and the
 * extension (mirrors src/registry/config.ts and src/registry/scope-resolve.ts).
 */

/** The subset of `Config['ideSync']` keys that correspond to a file-based projector (i.e. everything except `vscode`). */
type FileSyncTarget = 'claude' | 'cursor' | 'codex' | 'antigravity' | 'copilot';

/** The `detect`/`project` pair every file-based projector module exports. */
interface FileProjectorModule {
  detect(): Promise<boolean>;
  project(spec: FortmesaServerSpec, enabled: boolean): Promise<ProjectorResult>;
  manualEntry(spec: FortmesaServerSpec): ManualEntry;
}

interface FileProjectorEntry {
  readonly target: FileSyncTarget;
  readonly module: FileProjectorModule;
}

/** All file-based targets, driven uniformly. Order here is preserved in the returned/reported results. */
const FILE_PROJECTORS: readonly FileProjectorEntry[] = [
  { target: 'claude', module: claude },
  { target: 'cursor', module: cursor },
  { target: 'codex', module: codex },
  { target: 'antigravity', module: antigravity },
  { target: 'copilot', module: copilot },
];

/** Result shape for the "target was never installed on this machine" case, built here rather than by any one projector module. */
function notDetectedResult(target: FileSyncTarget): ProjectorResult {
  return {
    target,
    action: 'skipped',
    detail: `skipped: ${target} not detected on this machine (no CLI/config found) — nothing was written`,
    restartNote: 'not applicable — nothing was changed',
  };
}

/** Result shape for an unexpected throw from a projector's `detect`/`project` that its own internal error handling didn't already catch. */
function unexpectedErrorResult(target: FileSyncTarget, error: unknown): ProjectorResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    target,
    action: 'error',
    detail: `unexpected error while syncing ${target}: ${message}`,
    restartNote: 'not applicable — an unexpected error occurred, see detail',
  };
}

/**
 * Run one target's opt-out/detect/project decision tree (VSIX-PLAN.md §3.3):
 *
 * - `ideSync.<target>` is `false` (opt-out): call `project(spec, false)`
 *   unconditionally — this actively retracts a previous sync, it never just
 *   silently skips (a user turning sync off for a target expects any earlier
 *   `fortmesa` entry to disappear from that target's config).
 * - `ideSync.<target>` is `true`: call `detect()` first, and only call
 *   `project(spec, true)` if the target is actually detected on this
 *   machine — never write into a config file for a target that clearly
 *   isn't installed.
 *
 * Never rejects: every branch is wrapped so a single target's failure can't
 * take down `Promise.all` for the others (the individual projector modules
 * already catch internally, but this is a second, defensive layer in case a
 * `detect()`/`project()` implementation ever throws unexpectedly).
 */
async function runOneTarget(
  entry: FileProjectorEntry,
  spec: FortmesaServerSpec,
  config: Config,
): Promise<ProjectorResult> {
  const enabled = config.ideSync[entry.target];

  try {
    if (!enabled) {
      return await entry.module.project(spec, false);
    }

    const detected = await entry.module.detect();
    if (!detected) {
      return notDetectedResult(entry.target);
    }

    return await entry.module.project(spec, true);
  } catch (error) {
    return unexpectedErrorResult(entry.target, error);
  }
}

/** The tail of a summary line: the module's own pick-up guidance for a real outcome, or the `detail` when there's nothing to pick up (skipped/error). */
function noteOrDetail(result: ProjectorResult): string {
  if (result.action === 'skipped' || result.action === 'error') return result.detail;
  return result.restartNote;
}

/**
 * Sync the canonical `fortmesa` MCP server entry into all four file-based IDE
 * targets, honoring each one's `config.ideSync.<target>` opt-out.
 *
 * `repoRoot` is supplied by the caller rather than guessed here (the CLI
 * passes its own package root; a future extension caller passes its install
 * directory or a configured path) — this module has no opinion on where it
 * is running from. The launch spec itself (`launch-mcp.sh` on Linux and
 * macOS, the runtime plus the CLI entry on Windows) comes from
 * `./launch-spec.ts`.
 *
 * The four targets touch entirely disjoint files, so they run concurrently
 * via `Promise.all`; each one's outcome (including a caught error) is always
 * represented as a `ProjectorResult`, so this function itself never rejects
 * because of a single target's failure.
 */
export async function syncAllTargets(
  config: Config,
  repoRoot: string,
  log: (msg: string) => void,
  launchContext?: LaunchContext,
): Promise<ProjectorResult[]> {
  // Manual MCP configuration: no projector runs at all. No detect(), no
  // project(), no opt-out removal, no CLI call, no Node probe.
  let results: ProjectorResult[];
  if (config.mcpConfiguration === 'manual') {
    results = FILE_PROJECTORS.map((entry) => manualSkippedResult(entry.target));
  } else {
    const spec = await specFor(config, repoRoot, launchContext);
    results = await Promise.all(FILE_PROJECTORS.map((entry) => runOneTarget(entry, spec, config)));
  }

  for (const result of results) {
    log(`${result.target}: ${result.action} — ${noteOrDetail(result)}`);
  }

  return results;
}

/**
 * The launch spec a sync pass writes. `launchContext` lets a spec (or a
 * caller that already probed) supply the context; `systemCertificates` from
 * the config always wins over the context's own `systemCa`.
 */
async function specFor(config: Config, repoRoot: string, launchContext?: LaunchContext): Promise<FortmesaServerSpec> {
  if (launchContext !== undefined) {
    return resolveLaunchSpec({ ...launchContext, systemCa: config.systemCertificates });
  }
  // Windows prefers an installed Node.js; no probe runs anywhere else.
  const node = process.platform === 'win32' ? await findWindowsNode() : undefined;
  return resolveLaunchSpec(processLaunchContext(repoRoot, undefined, { node, systemCa: config.systemCertificates }));
}

/** The user-facing name of the command that shows the entries to paste by hand. */
export const SHOW_MCP_CONFIGURATION_TITLE = 'FortMesa: Show MCP Configuration';

function manualSkippedResult(target: FileSyncTarget): ProjectorResult {
  return {
    target,
    action: 'skipped',
    detail: `manual MCP configuration: nothing was written. Run "${SHOW_MCP_CONFIGURATION_TITLE}" to copy the entry for this client.`,
    restartNote: 'not applicable — nothing was changed',
  };
}

/** One client's entry to paste by hand. */
export interface ManualTargetEntry extends ManualEntry {
  readonly target: FileSyncTarget;
  readonly label: string;
}

/**
 * The entry each client would get, for manual MCP configuration: the same
 * spec {@link syncAllTargets} would write (same launch context, Windows Node
 * probe and `systemCertificates`), built by each projector's own entry code.
 * Never writes. Same order as the sync report.
 */
export async function manualEntries(
  config: Config,
  repoRoot: string,
  launchContext?: LaunchContext,
): Promise<ManualTargetEntry[]> {
  const spec = await specFor(config, repoRoot, launchContext);
  return FILE_PROJECTORS.map((entry) => ({
    target: entry.target,
    label: agentName(entry.target),
    ...entry.module.manualEntry(spec),
  }));
}

/** Every entry as one plain-text document: each under a heading line naming the client and its file. */
export function formatManualEntries(entries: readonly ManualTargetEntry[]): string {
  return entries.map((entry) => `# ${entry.label}: ${entry.file}\n\n${entry.text.trimEnd()}\n`).join('\n');
}

/**
 * Render a human-readable, multi-line post-sync report — one line per
 * target — reused by both the CLI's `sync` subcommand output and, later, the
 * extension's Saferoom UI.
 */
export function summarizeSyncReport(results: ProjectorResult[]): string {
  return results.map((result) => `${result.target}: ${result.action} (${noteOrDetail(result)})`).join('\n');
}
