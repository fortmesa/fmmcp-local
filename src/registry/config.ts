import { watch as watchFile } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { DEFAULT_ENV, ENVIRONMENTS, gatewayDefaults, isSelectableEnv } from './environments.js';
import {
  isCustomEntry,
  isSelectableServer,
  normalizeCustomServer,
  unavailableEnvironments,
  type CustomServerInput,
} from './custom-servers.js';
import { DEFAULT_DOCUMENTS_MODE } from './documents-mode.js';

/**
 * The canonical `~/.fmcode/config.json` registry (VSIX-PLAN.md §3.2).
 *
 * This is the sync backbone between the CLI, the Saferoom VSIX, and every
 * running proxy instance: active environment, scope lock, per-env gateway
 * overrides, per-IDE sync opt-outs, and log level. It is deliberately kept
 * free of `vscode` imports — the extension and the CLI both consume it.
 *
 * Precedence at proxy startup (see `resolveEffectiveStartup`): explicit CLI
 * flags > config.json > built-in defaults.
 */

const scopeLockModeSchema = z.enum(['single', 'multi', 'unlocked']);

const scopeLockSchema = z.object({
  mode: scopeLockModeSchema,
  scopes: z.array(z.string()),
});

const environmentEntrySchema = z.object({
  gateway: z.string().min(1),
  /**
   * Set on servers the user added through Settings. The three fields are all
   * optional so every config.json written before this feature still loads.
   *
   * `custom` is not decorative. A prod-only build ships prod alone and must
   * keep refusing a `next` entry left over from a dev install, while allowing
   * a server the user deliberately added. Without the marker the two are the
   * same thing: a name and a gateway URL.
   */
  api: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
  custom: z.boolean().optional(),
});

const ideSyncSchema = z.object({
  claude: z.boolean(),
  vscode: z.boolean(),
  cursor: z.boolean(),
  codex: z.boolean(),
  antigravity: z.boolean(),
  /**
   * `.default(true)` — a config.json written before this target existed has no
   * `copilot` key, and a required field would fail schema validation and make
   * the whole file unloadable. Every NEW ideSync target must be added this way,
   * for the same reason `disabledTools` below carries a default.
   */
  copilot: z.boolean().default(true),
});

/**
 * The default for `systemCertificates`: on for Windows, off elsewhere (PO ruling D1, 3 Dec 2026, FMDEV-1106).
 * Windows networks that inspect TLS put their certificate authority in the Windows store, and VS Code and
 * browsers already trust it; without this, sign-in fails there before the user can find the setting.
 */
export function defaultSystemCertificates(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32';
}

/** {@link defaultSystemCertificates} for this machine. */
export const DEFAULT_SYSTEM_CERTIFICATES = defaultSystemCertificates();

/** The default for `mcpConfiguration`. */
export const DEFAULT_MCP_CONFIGURATION = 'auto';

const logLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);

const configSchema = z.object({
  version: z.literal(1),
  activeEnv: z.string().min(1),
  scopeLock: scopeLockSchema,
  environments: z.record(z.string(), environmentEntrySchema),
  ideSync: ideSyncSchema,
  logLevel: logLevelSchema,
  /**
   * Tool names hidden from `tools/list` and rejected on direct call
   * (UX-ROUND-2-PLAN.md W3, D-U4): global for this prototype (not
   * per-environment). `.default([])` — every tool enabled — so a
   * config.json written before this field existed keeps loading rather than
   * failing schema validation.
   */
  disabledTools: z.array(z.string()).default([]),
  /**
   * Which implementation of the `grc_documents_*` tools is exposed to agents
   * (`documents-mode.ts`): `local` = this extension's path-based file I/O,
   * `network` = the gateway's URL-based presigned-link tools. `.default()`
   * for the same reason as `disabledTools` above — a config.json written
   * before this field existed must keep loading — and the default is `local`,
   * which is the behaviour every release before 0.7.9 hard-coded.
   */
  documentsMode: z.enum(['local', 'network']).default(DEFAULT_DOCUMENTS_MODE),
  /**
   * Trust the certificates in the operating system's store when the local
   * MCP server connects (`launch-spec.ts`): for networks that inspect TLS.
   * `.default()` so a config.json written before this field existed keeps
   * loading, and is not rewritten just because the key is missing.
   */
  systemCertificates: z.boolean().default(DEFAULT_SYSTEM_CERTIFICATES),
  /**
   * Whether Saferoom writes client MCP configuration files at all
   * (`sync.ts`): `auto` writes and updates the `fortmesa` entry in each
   * client it finds; `manual` never writes or changes any of them, and the
   * user copies the entry by hand. `.default()` for the same reason as the
   * fields above.
   */
  mcpConfiguration: z.enum(['auto', 'manual']).default(DEFAULT_MCP_CONFIGURATION),
});

export type Config = z.infer<typeof configSchema>;

const DEFAULT_CONFIG: Config = {
  version: 1,
  activeEnv: DEFAULT_ENV,
  scopeLock: { mode: 'unlocked', scopes: [] },
  environments: gatewayDefaults(),
  ideSync: { claude: true, vscode: true, cursor: true, codex: true, antigravity: true, copilot: true },
  logLevel: 'info',
  disabledTools: [],
  documentsMode: DEFAULT_DOCUMENTS_MODE,
  systemCertificates: DEFAULT_SYSTEM_CERTIFICATES,
  mcpConfiguration: DEFAULT_MCP_CONFIGURATION,
};

/**
 * Resolve the config directory. `FMCODE_DIR` overrides `~/.fmcode` so tests
 * can point at a temp directory — computed fresh on every call (not cached
 * at module load) so a test can set the env var before its first call.
 */
function configDir(): string {
  return process.env.FMCODE_DIR ?? join(homedir(), '.fmcode');
}

/** Absolute path to config.json under the (possibly overridden) config dir. */
export function getConfigPath(): string {
  return join(configDir(), 'config.json');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNodeErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A short, log-safe rendering of an offending value for a warning line. */
function describeValue(value: unknown): string {
  if (value === undefined) return 'missing';
  const rendered = JSON.stringify(value);
  return rendered.length > 60 ? `${rendered.slice(0, 57)}...` : rendered;
}

/**
 * `scopeLock.mode` values that some earlier writer left on disk, mapped by the
 * same rule as an unknown value. The schema enum has been
 * `single|multi|unlocked` since the registry was created (ce3e385), but the UI
 * called a restricted set "locked" until ee6f0f7, and a real config.json from
 * 27 Oct carried `mode: "locked"` (FMDEV-879). Listed so the warning can say
 * "legacy" rather than "invalid".
 */
const LEGACY_SCOPE_LOCK_MODES: ReadonlySet<string> = new Set(['locked']);

/**
 * Salvage `scopeLock` field by field. The scope lock is a guard, so every
 * fallback fails CLOSED: an unreadable mode becomes `single` (one listed
 * scope) or `multi` (zero or several), and an unreadable scope list becomes
 * empty, which `resolveEffectiveStartup` turns into "every scope refused".
 * The result is `unlocked` only when the file itself said `unlocked`.
 */
function salvageScopeLock(raw: unknown, warnings: string[]): Config['scopeLock'] {
  if (!isRecord(raw)) {
    warnings.push(
      `scopeLock: ${describeValue(raw)} is not a scope lock; no scope is accessible until you choose scopes again`,
    );
    return { mode: 'multi', scopes: [] };
  }

  const modeResult = scopeLockModeSchema.safeParse(raw.mode);
  const scopesResult = z.array(z.string()).safeParse(raw.scopes);
  const scopes = scopesResult.success ? scopesResult.data : [];
  if (!scopesResult.success && !(modeResult.success && modeResult.data === 'unlocked')) {
    warnings.push(
      `scopeLock.scopes: ${describeValue(raw.scopes)} is not a list of scope names; ` +
        'no scope is accessible until you choose scopes again',
    );
  }
  if (modeResult.success) return { mode: modeResult.data, scopes };

  const mode = scopes.length === 1 ? 'single' : 'multi';
  const legacy = typeof raw.mode === 'string' && LEGACY_SCOPE_LOCK_MODES.has(raw.mode);
  warnings.push(
    legacy
      ? `scopeLock.mode: legacy value ${describeValue(raw.mode)} read as "${mode}"; it is saved as "${mode}" on the next settings change`
      : `scopeLock.mode: ${describeValue(raw.mode)} is not one of single|multi|unlocked; read as "${mode}", ` +
          'so only the listed scopes are accessible',
  );
  return { mode, scopes };
}

/** Salvage `environments` entry by entry: an invalid entry is dropped, the rest survive. */
function salvageEnvironments(raw: unknown, warnings: string[]): Config['environments'] {
  if (!isRecord(raw)) {
    warnings.push(`environments: ${describeValue(raw)} is not a server list; the built-in servers are used`);
    return gatewayDefaults();
  }
  const environments: Config['environments'] = {};
  for (const [name, entry] of Object.entries(raw)) {
    const result = environmentEntrySchema.safeParse(entry);
    if (result.success) {
      environments[name] = result.data;
    } else {
      warnings.push(`environments.${name}: ${describeValue(entry)} is not a valid server entry; it is ignored`);
    }
  }
  if (Object.keys(environments).length === 0) {
    warnings.push('environments: no valid server entry is left; the built-in servers are used');
    return gatewayDefaults();
  }
  return environments;
}

/** Salvage `ideSync` flag by flag: an invalid flag takes its default, the others keep their values. */
function salvageIdeSync(raw: unknown, warnings: string[]): Config['ideSync'] {
  if (!isRecord(raw)) {
    warnings.push(`ideSync: ${describeValue(raw)} is not a set of IDE flags; every IDE is synced`);
    return { ...DEFAULT_CONFIG.ideSync };
  }
  const ideSync = { ...DEFAULT_CONFIG.ideSync };
  for (const key of Object.keys(ideSyncSchema.shape) as (keyof Config['ideSync'])[]) {
    const result = ideSyncSchema.shape[key].safeParse(raw[key]);
    if (result.success) {
      ideSync[key] = result.data;
    } else {
      warnings.push(`ideSync.${key}: ${describeValue(raw[key])} is not true or false; using ${String(ideSync[key])}`);
    }
  }
  return ideSync;
}

/** Parse one top-level field with its own schema, or take its default and say so. */
function salvageField<
  K extends 'activeEnv' | 'logLevel' | 'disabledTools' | 'documentsMode' | 'systemCertificates' | 'mcpConfiguration',
>(key: K, raw: Record<string, unknown>, warnings: string[]): Config[K] {
  const result = configSchema.shape[key].safeParse(raw[key]);
  if (result.success) return result.data as Config[K];
  const fallback = DEFAULT_CONFIG[key];
  warnings.push(`${key}: ${describeValue(raw[key])} is not valid; using the default ${describeValue(fallback)}`);
  return fallback;
}

/**
 * Parse config.json text, tolerating invalid fields (FMDEV-879).
 *
 * A file that validates is returned as-is with no warnings. Otherwise each
 * field is checked on its own and an invalid one falls back to its default
 * with a warning, so one bad field (a legacy enum value, a hand-edit typo)
 * no longer makes the whole config unloadable: that failure showed as "Not
 * signed in" and a GRC tree stuck on "loading…". The repaired config lives in
 * memory and reaches disk on the next `saveConfig`; a load never writes.
 *
 * Still throws when nothing can be salvaged safely: text that is not JSON, a
 * JSON value that is not an object, or a `version` other than 1, since a
 * different version means a different file format, not a bad field.
 */
function parseConfig(raw: string, path: string): ConfigLoadResult {
  const parsed: unknown = JSON.parse(raw);
  const result = configSchema.safeParse(parsed);
  if (result.success) return { config: result.data, warnings: [] };

  if (!isRecord(parsed) || parsed.version !== 1) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid config file at ${path}: ${issues}`);
  }

  const warnings: string[] = [];
  const salvaged: Config = {
    version: 1,
    activeEnv: salvageField('activeEnv', parsed, warnings),
    scopeLock: salvageScopeLock(parsed.scopeLock, warnings),
    environments: salvageEnvironments(parsed.environments, warnings),
    ideSync: salvageIdeSync(parsed.ideSync, warnings),
    logLevel: salvageField('logLevel', parsed, warnings),
    disabledTools: salvageField('disabledTools', parsed, warnings),
    documentsMode: salvageField('documentsMode', parsed, warnings),
    systemCertificates: salvageField('systemCertificates', parsed, warnings),
    mcpConfiguration: salvageField('mcpConfiguration', parsed, warnings),
  };
  return { config: configSchema.parse(salvaged), warnings };
}

/** A loaded config plus one line per field that was invalid and fell back. Empty when the file was clean. */
export interface ConfigLoadResult {
  readonly config: Config;
  readonly warnings: readonly string[];
}

export type ConfigWarningListener = (warnings: readonly string[]) => void;

const warningListeners = new Set<ConfigWarningListener>();

/**
 * Hear about fallbacks from every tolerant load (`loadConfig`,
 * `loadConfigWithWarnings`, `watchConfig`). This is how a fallback stays
 * visible: the extension shows it to the user, the CLI logs it. A listener
 * that throws is ignored so it can never break a load.
 */
export function onConfigWarnings(listener: ConfigWarningListener): { dispose(): void } {
  warningListeners.add(listener);
  return {
    dispose(): void {
      warningListeners.delete(listener);
    },
  };
}

function readConfigText(raw: string, path: string): ConfigLoadResult {
  const result = parseConfig(raw, path);
  if (result.warnings.length > 0) {
    for (const listener of warningListeners) {
      try {
        listener(result.warnings);
      } catch {
        // A broken listener must not turn a salvaged load back into a failure.
      }
    }
  }
  return result;
}

/**
 * Load config.json, creating it with defaults if missing.
 *
 * Invalid fields fall back to their defaults (see `parseConfig`); the
 * warnings go to `onConfigWarnings` listeners. Throws only when the file
 * cannot be salvaged.
 */
export async function loadConfig(): Promise<Config> {
  return (await loadConfigWithWarnings()).config;
}

/** `loadConfig`, also returning the fallback warnings for callers that show them directly. */
export async function loadConfigWithWarnings(): Promise<ConfigLoadResult> {
  const path = getConfigPath();

  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (error) {
    if (isNodeErrnoException(error) && error.code === 'ENOENT') {
      await saveConfig(DEFAULT_CONFIG);
      return { config: DEFAULT_CONFIG, warnings: [] };
    }
    throw error;
  }

  return readConfigText(raw, path);
}

/**
 * Validate and atomically write config.json (write to `<path>.tmp` then
 * rename, so a concurrent watcher never observes a half-written file).
 *
 * Throws on invalid input — never writes invalid data.
 */
export async function saveConfig(config: Config): Promise<void> {
  const result = configSchema.safeParse(config);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Refusing to save invalid config: ${issues}`);
  }

  const path = getConfigPath();
  await mkdir(dirname(path), { recursive: true });

  const tmpPath = `${path}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(result.data, null, 2)}\n`, 'utf-8');
  await rename(tmpPath, path);
}

/**
 * Watch config.json for changes and re-emit a validated `Config` on each
 * settled write.
 *
 * Watches the PARENT DIRECTORY rather than the file itself — editors and our
 * own `saveConfig` save atomically via rename, which `fs.watch` on the file
 * itself can miss (the watched inode goes away on rename). Events are
 * filtered to the config.json basename and debounced (~150ms) so a burst of
 * rename events collapses into one reload.
 *
 * An invalid field falls back to its default as in `loadConfig`, and each
 * fallback is reported via `log()`. Errors that cannot be salvaged (e.g. a
 * reader catching a half-written file despite the atomic rename) are
 * reported via `log()` and do NOT crash the process or invoke `onChange` —
 * only a validated `Config` reaches the caller.
 */
export function watchConfig(onChange: (config: Config) => void, log: (msg: string) => void): { close(): void } {
  const path = getConfigPath();
  const dir = dirname(path);
  const filename = basename(path);

  let debounceHandle: ReturnType<typeof setTimeout> | undefined;

  const reload = async (): Promise<void> => {
    let raw: string;
    try {
      raw = await readFile(path, 'utf-8');
    } catch (error) {
      log(`config.json watch: could not read config after change, skipping reload: ${errorMessage(error)}`);
      return;
    }

    let config: Config;
    try {
      const result = readConfigText(raw, path);
      for (const warning of result.warnings) log(`config.json watch: ${warning}`);
      config = result.config;
    } catch (error) {
      log(`config.json watch: transient parse/validation error, skipping reload: ${errorMessage(error)}`);
      return;
    }

    onChange(config);
  };

  const watcher = watchFile(dir, (_eventType, changedFilename) => {
    if (changedFilename !== filename) return;

    if (debounceHandle !== undefined) {
      clearTimeout(debounceHandle);
    }
    debounceHandle = setTimeout(() => {
      debounceHandle = undefined;
      void reload();
    }, 150);
  });

  // `fs.watch()` handles are ref'd by default, which would keep the Node
  // event loop — and therefore the whole proxy process — alive forever on
  // their own, on top of whatever else is (or isn't) still open. Unref'ing
  // here means this watcher can never itself be a reason the process fails to
  // exit; callers that want deterministic cleanup (clearing any in-flight
  // debounce timer, releasing the OS watch) should still call the returned
  // `close()` — see cli.ts's stdio-pipe-close shutdown handler, which does.
  watcher.unref();

  return {
    close(): void {
      if (debounceHandle !== undefined) {
        clearTimeout(debounceHandle);
        debounceHandle = undefined;
      }
      watcher.close();
    },
  };
}

/** Explicit startup overrides — mirrors the CLI's `--env`/`--gateway`/`--scope-lock` flags. */
export interface StartupFlags {
  readonly env?: string;
  readonly gateway?: string;
  /**
   * `undefined` = flag absent, defer to config.json's scope lock.
   * `[]` (or any array) = flag present, explicit lock (or explicit unlock if empty).
   */
  readonly scopeLockNames?: string[];
}

export interface EffectiveStartup {
  readonly env: string;
  readonly gatewayUrl: string;
  readonly scopeLockNames: string[];
  /**
   * Whether a scope lock is CONFIGURED — deliberately independent of
   * `scopeLockNames.length`.
   *
   * `mode` and `scopes` are two independent settings, so `mode: "single"` with
   * `scopes: []` is reachable (edit either one alone, in the settings UI or by
   * hand). Inferring lockedness from the array length made that state permit
   * every scope while the UI read "single (no scopes selected)" — a lock that
   * silently allows everything. Carrying the bit explicitly is what lets the
   * caller fail CLOSED on it.
   */
  readonly scopeLocked: boolean;
}

/**
 * Resolve the effective startup parameters from explicit flags + config.json,
 * per the precedence rule in VSIX-PLAN.md §3.2: flags > config.json > defaults
 * (defaults are baked into `config.json` itself via `loadConfig`, so by the
 * time a `Config` reaches here there is no further built-in fallback layer).
 *
 * `log` is used only for a non-fatal warning when `scopeLock.mode` is
 * "single" but `scopes` doesn't have exactly one entry — a malformed config
 * should never crash startup, just surface a warning.
 */
export function resolveEffectiveStartup(
  flags: StartupFlags,
  config: Config,
  log: (msg: string) => void,
): EffectiveStartup {
  const env = flags.env ?? config.activeEnv;

  // A prod-only build ships prod alone. A config.json carried over from an
  // earlier install can still name next/latest, and --env accepts anything,
  // so refuse here rather than quietly proxying to a gateway this build is
  // not supposed to be able to reach.
  // A user-added server is selectable in every build, including prod-only.
  // A leftover next/latest entry from an earlier dev install is not, which is
  // what this gate has always been for.
  if (!isSelectableServer(env, config.environments, isSelectableEnv)) {
    const shipped = Object.keys(ENVIRONMENTS).join(', ');
    const added = Object.keys(config.environments).filter((name) => isCustomEntry(config.environments[name]));
    const available = added.length > 0 ? `${shipped}, ${added.join(', ')}` : shipped;
    throw new Error(
      `Environment "${env}" is not available in this build. Available: [${available}]. ` +
        `Add it under Data region in Settings if you meant to reach a different server.`,
    );
  }

  const gatewayUrl = flags.gateway ?? config.environments[env]?.gateway;
  if (gatewayUrl === undefined) {
    const available = Object.keys(config.environments).join(', ');
    throw new Error(
      `No gateway configured for env "${env}": pass --gateway explicitly or add "${env}" to ` +
        `config.json's "environments" (available: [${available}]).`,
    );
  }

  const scopeLockNames = flags.scopeLockNames ?? deriveScopeLockNames(config.scopeLock, log);
  // Flag present => the flag decides (an empty flag array is an explicit
  // unlock, per StartupFlags' contract). Flag absent => the config's MODE
  // decides, never the length of its scopes array.
  const scopeLocked =
    flags.scopeLockNames === undefined ? config.scopeLock.mode !== 'unlocked' : scopeLockNames.length > 0;

  return { env, gatewayUrl, scopeLockNames, scopeLocked };
}

function deriveScopeLockNames(scopeLock: Config['scopeLock'], log: (msg: string) => void): string[] {
  if (scopeLock.mode === 'unlocked') {
    return [];
  }

  if (scopeLock.scopes.length === 0) {
    log(
      `config.json scopeLock.mode is "${scopeLock.mode}" but no scopes are selected — NO scope is ` +
        `accessible, so every scope is refused until one is selected (previously this state silently ` +
        `permitted all scopes).`,
    );
    return [];
  }

  if (scopeLock.mode === 'single' && scopeLock.scopes.length !== 1) {
    log(
      `config.json scopeLock.mode is "single" but scopes has ${String(scopeLock.scopes.length)} ` +
        `entrie(s) (expected exactly 1); using scopes as-is: [${scopeLock.scopes.join(', ')}]`,
    );
  }

  return scopeLock.scopes;
}

/**
 * Add a server the user typed in, and return the key it was stored under.
 *
 * Writes `config.json` only. The API base, when the user supplied one, is
 * recorded on the entry so a later token paste has a base to default to;
 * `credentials.json` is still written by the token flow, because that is where
 * the token and its base belong.
 *
 * Does NOT switch to the new server. Saving a credential is what adopts a
 * region (`region-identity.ts`), and adding one you cannot yet authenticate
 * against would leave every panel reading an environment with no token, which
 * is the defect that module exists for.
 */
export async function addCustomServer(input: CustomServerInput): Promise<string> {
  const config = await loadConfig();
  const { key, entry } = normalizeCustomServer(
    input,
    Object.keys(config.environments),
    unavailableEnvironments(config.environments, isSelectableEnv),
  );
  await saveConfig({ ...config, environments: { ...config.environments, [key]: entry } });
  return key;
}

/**
 * Remove a server the user added. Returns false if there is nothing to remove.
 *
 * Refuses to remove a built-in, and refuses to remove the active one: leaving
 * `activeEnv` pointing at an environment that no longer exists makes the next
 * startup throw, and silently switching the user somewhere else is worse.
 */
export async function removeCustomServer(key: string): Promise<boolean> {
  const config = await loadConfig();
  const entry = config.environments[key];
  if (entry === undefined || !isCustomEntry(entry)) return false;
  if (key === config.activeEnv) {
    throw new Error(`"${key}" is the active data region. Switch to another one first, then remove it.`);
  }
  const remaining = Object.fromEntries(Object.entries(config.environments).filter(([name]) => name !== key));
  await saveConfig({ ...config, environments: remaining });
  return true;
}
