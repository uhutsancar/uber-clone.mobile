import { readFileSync } from "node:fs";

export type SslMode = "verify-full" | "disable";

export type DbSsl = false | { ca: string; rejectUnauthorized: true };

export interface DbConfig {
  /** Contains credentials: never log it. Use describeTarget() for logs. */
  connectionString: string;
  host: string;
  port: number;
  database: string;
  sslMode: SslMode;
  ssl: DbSsl;
  applicationName: string;
  poolMax: number;
  connectionTimeoutMs: number;
  idleTimeoutMs: number;
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
}

export interface DbConfigDefaults {
  applicationName: string;
  poolMax?: number;
  statementTimeoutMs?: number;
}

export class DbConfigError extends Error {
  override name = "DbConfigError";
}

type Env = Record<string, string | undefined>;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

// TLS is configured only through DB_SSL_MODE / DB_CA_FILE. pg lets URL
// parameters override the ssl object, so a URL carrying them is refused.
const URL_TLS_PARAMS = ["ssl", "sslmode", "sslrootcert", "sslcert", "sslkey", "sslpassword", "uselibpqcompat"];

/** Reads NAME, or the file named by NAME_FILE (Docker secrets). */
export function readSecret(env: Env, name: string): string | undefined {
  const direct = env[name]?.trim();
  const file = env[`${name}_FILE`]?.trim();
  if (direct && file) {
    throw new DbConfigError(`Set either ${name} or ${name}_FILE, not both`);
  }
  if (file) {
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      throw new DbConfigError(`${name}_FILE cannot be read`);
    }
    return content.trim() || undefined;
  }
  return direct || undefined;
}

function intFromEnv(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new DbConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function loadDbConfig(env: Env, defaults: DbConfigDefaults): DbConfig {
  const raw = readSecret(env, "DATABASE_URL");
  if (!raw) {
    throw new DbConfigError("DATABASE_URL (or DATABASE_URL_FILE) is not set");
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // The message must not echo the value: it holds a password.
    throw new DbConfigError("DATABASE_URL is not a valid URL");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new DbConfigError("DATABASE_URL must use the postgresql:// scheme");
  }
  const tlsParams = URL_TLS_PARAMS.filter((param) => url.searchParams.has(param));
  if (tlsParams.length > 0) {
    throw new DbConfigError(
      `Remove ${tlsParams.join(", ")} from DATABASE_URL; configure TLS with DB_SSL_MODE and DB_CA_FILE`,
    );
  }

  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!database) {
    throw new DbConfigError("DATABASE_URL has no database name");
  }

  const alias = env.DB_LOCALHOST_ALIAS?.trim();
  if (alias && LOOPBACK_HOSTS.has(url.hostname)) {
    url.hostname = alias;
  }
  const host = url.hostname;

  const sslMode = (env.DB_SSL_MODE?.trim() || "verify-full") as SslMode;
  let ssl: DbSsl;
  if (sslMode === "verify-full") {
    const caFile = env.DB_CA_FILE?.trim();
    if (!caFile) {
      throw new DbConfigError("DB_SSL_MODE=verify-full needs DB_CA_FILE (the server CA certificate)");
    }
    let ca: string;
    try {
      ca = readFileSync(caFile, "utf8");
    } catch {
      throw new DbConfigError("DB_CA_FILE cannot be read");
    }
    // Node verifies the chain and the hostname; there is no bypass option here.
    ssl = { ca, rejectUnauthorized: true };
  } else if (sslMode === "disable") {
    const allowed = new Set(LOOPBACK_HOSTS);
    if (alias) allowed.add(alias);
    for (const extra of (env.DB_PLAINTEXT_HOSTS ?? "").split(",")) {
      if (extra.trim()) allowed.add(extra.trim());
    }
    if (!allowed.has(host)) {
      throw new DbConfigError(
        `DB_SSL_MODE=disable is only allowed for a local database; ${host} needs DB_SSL_MODE=verify-full`,
      );
    }
    ssl = false;
  } else {
    throw new DbConfigError("DB_SSL_MODE must be verify-full or disable");
  }

  return {
    connectionString: url.toString(),
    host,
    port: Number(url.port || 5432),
    database,
    sslMode,
    ssl,
    applicationName: env.DB_APPLICATION_NAME?.trim() || defaults.applicationName,
    poolMax: intFromEnv(env, "DB_POOL_MAX", defaults.poolMax ?? 10, 1, 100),
    connectionTimeoutMs: intFromEnv(env, "DB_CONNECT_TIMEOUT_MS", 5_000, 500, 60_000),
    idleTimeoutMs: intFromEnv(env, "DB_IDLE_TIMEOUT_MS", 30_000, 1_000, 600_000),
    statementTimeoutMs: intFromEnv(env, "DB_STATEMENT_TIMEOUT_MS", defaults.statementTimeoutMs ?? 5_000, 100, 3_600_000),
    lockTimeoutMs: intFromEnv(env, "DB_LOCK_TIMEOUT_MS", 3_000, 100, 600_000),
    idleInTransactionTimeoutMs: intFromEnv(env, "DB_IDLE_IN_TX_TIMEOUT_MS", 10_000, 1_000, 600_000),
  };
}

/** Log-safe description of the target: no user name, no password. */
export function describeTarget(config: DbConfig) {
  return { host: config.host, port: config.port, database: config.database, sslMode: config.sslMode };
}
