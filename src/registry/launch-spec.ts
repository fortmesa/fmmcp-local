import { existsSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import type { FortmesaServerSpec } from '../shared/types.js';
import { supportsUseSystemCa } from './windows-node.js';

/**
 * How the local MCP server is started, per operating system.
 *
 * Every MCP client (the editor's own MCP registration, and each IDE config
 * file the sync engine writes) is handed one `{ command, args }` pair and
 * spawns it directly, with no shell in between.
 *
 * - **Linux and macOS**: `launch-mcp.sh` next to the build output, exactly as
 *   before this module existed. The script picks the bundled CLI when it is
 *   there and falls back to the repo build, and it runs `node` from `PATH`.
 * - **Windows**: a shell script cannot be spawned at all (there is no shebang
 *   support), and `node` is usually not on `PATH`: the editor ships a Node.js
 *   runtime but does not expose it as a command. So the spec names the runtime
 *   that is running this code (`process.execPath`) and passes the CLI entry
 *   as its one argument. Inside the editor that runtime is the editor's own
 *   executable, which runs a script as Node.js when `ELECTRON_RUN_AS_NODE` is
 *   set, so the spec carries that variable; the VS Code API documents
 *   `process.execPath` for this purpose (`McpStdioServerDefinition.command`).
 *   Under plain Node.js (the `sync` subcommand) no variable is needed.
 *
 * The Windows entry mirrors the script's own two modes: the bundled CLI when
 * `dist-ext/cli.cjs` is present (the packaged extension), otherwise the
 * compiled CLI under `dist/` (an npm install).
 *
 * On Windows a real Node.js found on `PATH` (`node`) is preferred over the
 * editor's runtime; the editor's runtime is the fallback, so nothing has to
 * be installed.
 *
 * `systemCa` asks the server to trust the operating system's certificate
 * store. An installed or plain Node gets `--use-system-ca` only when its
 * version is known to accept it (an unknown flag makes Node exit). The
 * editor's runtime never gets the flag; it gets `NODE_USE_SYSTEM_CA=1`
 * instead, as does `launch-mcp.sh` on Linux and macOS: a Node that does not
 * know the variable ignores it.
 *
 * Pure, and joined with `path.win32` / `path.posix` by the context's platform
 * rather than the host's, so the Windows rows are covered by specs that run
 * on any OS. Deliberately free of `vscode` imports: shared by the CLI and the
 * extension.
 */

/** Everything the launch spec depends on. Built from the live process by {@link processLaunchContext}. */
export interface LaunchContext {
  /** `process.platform` of the machine that will spawn the server. */
  readonly platform: NodeJS.Platform;
  /** The directory holding `launch-mcp.sh` and the build output: the extension's install path, or the package root. */
  readonly root: string;
  /** `process.execPath`: the editor's runtime inside the extension host, `node` in the CLI. */
  readonly execPath: string;
  /** True when {@link execPath} is an Electron executable, which needs `ELECTRON_RUN_AS_NODE` to behave as Node.js. */
  readonly electron: boolean;
  /** True when the bundled CLI (`dist-ext/cli.cjs`) sits under {@link root}. */
  readonly bundled: boolean;
  /** A usable Node.js found on `PATH` (Windows only). Preferred over {@link execPath} when present. */
  readonly node?: { readonly path: string; readonly version: string } | undefined;
  /** `process.versions.node` of {@link execPath}; undefined when unknown. */
  readonly runtimeVersion?: string | undefined;
  /** Trust the operating system's certificate store. Default false. */
  readonly systemCa?: boolean | undefined;
}

/** The variable that makes an Electron executable run a script as plain Node.js. */
const RUN_AS_NODE = { ELECTRON_RUN_AS_NODE: '1' } as const;

/** The variable that makes Node.js (22.19.0 and 24.6.0 onwards) trust the operating system's certificate store. */
const SYSTEM_CA_ENV = { NODE_USE_SYSTEM_CA: '1' } as const;

function systemCaFlag(systemCa: boolean, version: string | undefined): string[] {
  return systemCa && version !== undefined && supportsUseSystemCa(version) ? ['--use-system-ca'] : [];
}

/** Resolve the server spec for the given context. See the module comment for the per-OS rules. */
export function resolveLaunchSpec(context: LaunchContext): FortmesaServerSpec {
  const systemCa = context.systemCa === true;
  if (context.platform !== 'win32') {
    return {
      command: posix.join(context.root, 'launch-mcp.sh'),
      args: [],
      ...(systemCa ? { launchEnv: { ...SYSTEM_CA_ENV } } : {}),
    };
  }

  const entry = context.bundled
    ? win32.join(context.root, 'dist-ext', 'cli.cjs')
    : win32.join(context.root, 'dist', 'local-mcp', 'cli.js');

  if (context.node !== undefined) {
    return { command: context.node.path, args: [...systemCaFlag(systemCa, context.node.version), entry] };
  }
  if (!context.electron) {
    return { command: context.execPath, args: [...systemCaFlag(systemCa, context.runtimeVersion), entry] };
  }
  return {
    command: context.execPath,
    args: [entry],
    launchEnv: { ...RUN_AS_NODE, ...(systemCa ? SYSTEM_CA_ENV : {}) },
  };
}

/**
 * The launch context of the running process. `fileExists` is injectable so a
 * spec can decide whether the bundle is "there" without touching the disk.
 */
export function processLaunchContext(
  root: string,
  fileExists: (path: string) => boolean = existsSync,
  extras: { readonly node?: { path: string; version: string } | undefined; readonly systemCa?: boolean } = {},
): LaunchContext {
  return {
    ...(extras.node !== undefined ? { node: extras.node } : {}),
    runtimeVersion: process.versions.node,
    systemCa: extras.systemCa === true,
    platform: process.platform,
    root,
    execPath: process.execPath,
    electron: process.versions.electron !== undefined,
    bundled: fileExists(join(root, 'dist-ext', 'cli.cjs')),
  };
}
