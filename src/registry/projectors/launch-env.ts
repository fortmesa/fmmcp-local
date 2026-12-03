import type { FortmesaServerSpec } from '../../shared/types.js';

/**
 * Shared handling of `FortmesaServerSpec.launchEnv` for the file projectors.
 *
 * The launch environment is only set on Windows (see `../launch-spec.ts`).
 * When it is absent or empty, every projector writes exactly what it wrote
 * before this field existed: no `env` key is added and the "already matches"
 * check ignores whatever `env` an existing entry carries.
 */

/** The spec's launch environment, or `undefined` when there is none to write. */
export function launchEnvOf(spec: FortmesaServerSpec): Readonly<Record<string, string>> | undefined {
  const env = spec.launchEnv;
  if (env === undefined || Object.keys(env).length === 0) return undefined;
  return env;
}

/**
 * Does an existing entry's `env` value carry exactly the desired variables?
 * Always true when nothing is desired, so entries projected without a launch
 * environment compare the same way they always have.
 */
export function envMatches(existing: unknown, desired: Readonly<Record<string, string>> | undefined): boolean {
  if (desired === undefined) return true;
  if (typeof existing !== 'object' || existing === null || Array.isArray(existing)) return false;
  const actual = existing as Record<string, unknown>;
  const actualKeys = Object.keys(actual).sort();
  const desiredKeys = Object.keys(desired).sort();
  if (actualKeys.length !== desiredKeys.length) return false;
  return desiredKeys.every((key, index) => key === actualKeys[index] && actual[key] === desired[key]);
}
