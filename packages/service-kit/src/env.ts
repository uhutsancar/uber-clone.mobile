import { readFileSync } from "node:fs";

export type Env = Record<string, string | undefined>;

/** Messages name the variable, never its value. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/**
 * Reads NAME, or the file named by NAME_FILE (Docker secrets). Compose does not
 * mount a secret whose source is empty, so a missing file means "not set";
 * requireSecret still fails for mandatory values. Other read errors throw.
 */
export function readSecret(env: Env, name: string): string | undefined {
  const direct = env[name]?.trim();
  const file = env[`${name}_FILE`]?.trim();
  if (direct && file) throw new ConfigError(`Set either ${name} or ${name}_FILE, not both`);
  if (!file) return direct || undefined;
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw new ConfigError(`${name}_FILE cannot be read`);
  }
}

export function requireSecret(env: Env, name: string): string {
  const value = readSecret(env, name);
  if (!value) throw new ConfigError(`${name} (or ${name}_FILE) is not set`);
  return value;
}

export function intFromEnv(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** An http(s) origin of a private upstream, without a trailing slash. */
export function originFromEnv(env: Env, name: string): string {
  const raw = env[name]?.trim();
  if (!raw) throw new ConfigError(`${name} is not set`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${name} is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new ConfigError(`${name} must be http(s)`);
  return url.origin;
}
