import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

/**
 * Finding an installed Node.js on Windows, and which Node versions understand
 * the options that make Node trust the operating system's certificate store.
 *
 * Windows only: callers run {@link findWindowsNode} only when
 * `process.platform === 'win32'`. Everything here except that one function is
 * pure, so the rules are covered by specs that run on any OS.
 */

/** A Node.js version as `[major, minor, patch]`. */
export type NodeVersion = readonly [number, number, number];

/**
 * The lowest Node.js accepted as the server's runtime. It is the Node version
 * the oldest supported editor itself ships, and the bundled CLI and its
 * dependencies were checked to run on it, so an installed Node is never
 * worse than the editor's own runtime it replaces.
 */
export const MIN_NODE_VERSION: NodeVersion = [22, 15, 0];

/** Each `PATH` directory joined with `node.exe`. Only `node.exe`: a `.cmd` or `.bat` shim needs a shell. */
export function nodeCandidates(pathEnv: string | undefined): string[] {
  if (pathEnv === undefined) return [];
  const candidates: string[] = [];
  for (const raw of pathEnv.split(';')) {
    let dir = raw.trim();
    if (dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) dir = dir.slice(1, -1);
    if (dir === '') continue;
    candidates.push(win32.join(dir, 'node.exe'));
  }
  return candidates;
}

/** Parse `node --version` output (`"v22.15.1\r\n"`); undefined when it is not a version. */
export function parseNodeVersion(text: string): NodeVersion | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function toVersion(version: NodeVersion | string): NodeVersion | undefined {
  return typeof version === 'string' ? parseNodeVersion(version) : version;
}

function compare(a: NodeVersion, b: NodeVersion): number {
  const [a0, a1, a2] = a;
  const [b0, b1, b2] = b;
  if (a0 !== b0) return a0 - b0;
  if (a1 !== b1) return a1 - b1;
  return a2 - b2;
}

function inRanges(version: NodeVersion | string, ranges: readonly (readonly [NodeVersion, NodeVersion])[]): boolean {
  const v = toVersion(version);
  if (v === undefined) return false;
  return ranges.some(([low, high]) => compare(v, low) >= 0 && compare(v, high) < 0);
}

const NO_LIMIT: NodeVersion = [Number.MAX_SAFE_INTEGER, 0, 0];

/** True when the version is at least {@link MIN_NODE_VERSION}. */
export function isUsableNode(version: NodeVersion | string): boolean {
  return inRanges(version, [[MIN_NODE_VERSION, NO_LIMIT]]);
}

/** True when Node accepts the `--use-system-ca` flag (22.15.0 on the 22 line, 23.8.0 onwards). An unknown flag makes Node exit. */
export function supportsUseSystemCa(version: NodeVersion | string): boolean {
  return inRanges(version, [
    [
      [22, 15, 0],
      [23, 0, 0],
    ],
    [[23, 8, 0], NO_LIMIT],
  ]);
}

/** True when Node reads `NODE_USE_SYSTEM_CA=1` (22.19.0 on the 22 line, 24.6.0 onwards). Older versions ignore it. */
export function supportsSystemCaEnv(version: NodeVersion | string): boolean {
  return inRanges(version, [
    [
      [22, 19, 0],
      [23, 0, 0],
    ],
    [[24, 6, 0], NO_LIMIT],
  ]);
}

/** I/O used by {@link findWindowsNode}; injectable for specs. */
export interface FindWindowsNodeDeps {
  readonly pathEnv?: string | undefined;
  readonly exists?: (path: string) => boolean;
  readonly runVersion?: (path: string) => Promise<string>;
}

function defaultRunVersion(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(path, ['--version'], { timeout: 5000, windowsHide: true }, (error, stdout) => {
      if (error !== null) {
        reject(new Error(error.message));
        return;
      }
      resolve(stdout);
    });
  });
}

/**
 * The first `node.exe` on `PATH` that exists and reports a usable version.
 * Never throws and never uses a shell; undefined when none qualifies.
 */
export async function findWindowsNode(
  deps: FindWindowsNodeDeps = {},
): Promise<{ path: string; version: string } | undefined> {
  const pathEnv = 'pathEnv' in deps ? deps.pathEnv : (process.env.PATH ?? process.env.Path);
  const exists = deps.exists ?? existsSync;
  const runVersion = deps.runVersion ?? defaultRunVersion;
  for (const candidate of nodeCandidates(pathEnv)) {
    try {
      if (!exists(candidate)) continue;
      const version = parseNodeVersion(await runVersion(candidate));
      if (version !== undefined && isUsableNode(version)) {
        return { path: candidate, version: version.join('.') };
      }
    } catch {
      // A candidate that cannot run is skipped.
    }
  }
  return undefined;
}
