import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type pg from "pg";

import { runInTransaction } from "./pool.ts";

export interface Migration {
  version: string;
  name: string;
  sql: string;
  checksum: string;
  /** From `-- requires-extension: <name>` header lines. */
  requiredExtensions: string[];
}

export interface AppliedMigration {
  version: string;
  name: string;
  checksum: string;
  appliedAt: Date;
}

export type MigrationState = "applied" | "pending" | "checksum-mismatch" | "unknown-to-this-build";

/** A required extension is not installable on the target; nothing after it ran. */
export class MigrationBlockedError extends Error {
  override name = "MigrationBlockedError";
}

/** History and files disagree; refusing to run on top of an unknown state. */
export class MigrationIntegrityError extends Error {
  override name = "MigrationIntegrityError";
}

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;
// Session-level lock: a second runner waits instead of applying the same DDL.
const ADVISORY_LOCK_KEY = 72_120_260_002;

const HISTORY_DDL = `
CREATE SCHEMA IF NOT EXISTS platform;
CREATE TABLE IF NOT EXISTS platform.schema_migrations (
  version      text PRIMARY KEY,
  name         text NOT NULL,
  checksum     text NOT NULL,
  applied_at   timestamptz NOT NULL DEFAULT now(),
  applied_by   text NOT NULL DEFAULT current_user,
  execution_ms integer NOT NULL
);`;

export function loadMigrations(dir: string): Migration[] {
  const migrations = readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => {
      const match = FILE_PATTERN.exec(file);
      if (!match) {
        throw new MigrationIntegrityError(`Migration file name ${file} must look like 0001_name.sql`);
      }
      const sql = readFileSync(join(dir, file), "utf8");
      const requiredExtensions = [...sql.matchAll(/^--\s*requires-extension:\s*([a-z0-9_]+)\s*$/gm)].map((m) => m[1]!);
      return {
        version: match[1]!,
        name: match[2]!,
        sql,
        checksum: createHash("sha256").update(sql).digest("hex"),
        requiredExtensions,
      };
    });

  const seen = new Set<string>();
  for (const migration of migrations) {
    if (seen.has(migration.version)) {
      throw new MigrationIntegrityError(`Duplicate migration version ${migration.version}`);
    }
    seen.add(migration.version);
  }
  return migrations;
}

async function readApplied(client: pg.ClientBase): Promise<AppliedMigration[]> {
  const exists = await client.query<{ exists: boolean }>(
    "SELECT to_regclass('platform.schema_migrations') IS NOT NULL AS exists",
  );
  if (!exists.rows[0]?.exists) return [];
  const { rows } = await client.query<{ version: string; name: string; checksum: string; applied_at: Date }>(
    "SELECT version, name, checksum, applied_at FROM platform.schema_migrations ORDER BY version",
  );
  return rows.map((row) => ({ version: row.version, name: row.name, checksum: row.checksum, appliedAt: row.applied_at }));
}

export interface MigrationStatusRow {
  version: string;
  name: string;
  state: MigrationState;
  appliedAt?: Date;
}

/** Read-only: compares the history table with the migration files. */
export async function migrationStatus(client: pg.ClientBase, migrations: Migration[]): Promise<MigrationStatusRow[]> {
  const applied = new Map((await readApplied(client)).map((row) => [row.version, row]));
  const rows: MigrationStatusRow[] = migrations.map((migration) => {
    const row = applied.get(migration.version);
    if (!row) return { version: migration.version, name: migration.name, state: "pending" };
    return {
      version: migration.version,
      name: migration.name,
      state: row.checksum === migration.checksum ? "applied" : "checksum-mismatch",
      appliedAt: row.appliedAt,
    };
  });
  const known = new Set(migrations.map((migration) => migration.version));
  for (const row of applied.values()) {
    if (!known.has(row.version)) {
      rows.push({ version: row.version, name: row.name, state: "unknown-to-this-build", appliedAt: row.appliedAt });
    }
  }
  return rows;
}

async function assertExtensionsAvailable(client: pg.ClientBase, migration: Migration): Promise<void> {
  for (const extension of migration.requiredExtensions) {
    const { rows } = await client.query("SELECT 1 FROM pg_available_extensions WHERE name = $1", [extension]);
    if (rows.length === 0) {
      throw new MigrationBlockedError(
        `${migration.version}_${migration.name} needs the ${extension} extension, which is not installed on this PostgreSQL server`,
      );
    }
  }
}

export interface MigrateResult {
  applied: string[];
}

/**
 * Applies pending migrations in order, each in its own transaction, under a
 * session advisory lock. Applied files must not change (checksum check).
 */
export async function migrate(
  client: pg.ClientBase,
  migrations: Migration[],
  log: (event: Record<string, unknown>) => void = () => undefined,
): Promise<MigrateResult> {
  await client.query("SELECT pg_advisory_lock($1)", [ADVISORY_LOCK_KEY]);
  try {
    await client.query(HISTORY_DDL);
    const status = await migrationStatus(client, migrations);
    const broken = status.filter((row) => row.state === "checksum-mismatch" || row.state === "unknown-to-this-build");
    if (broken.length > 0) {
      throw new MigrationIntegrityError(
        `Migration history does not match this build: ${broken.map((row) => `${row.version} ${row.state}`).join(", ")}`,
      );
    }

    const pending = new Set(status.filter((row) => row.state === "pending").map((row) => row.version));
    const applied: string[] = [];
    for (const migration of migrations) {
      if (!pending.has(migration.version)) continue;
      await assertExtensionsAvailable(client, migration);
      const started = performance.now();
      await runInTransaction(client, async () => {
        await client.query(migration.sql);
        await client.query(
          "INSERT INTO platform.schema_migrations (version, name, checksum, execution_ms) VALUES ($1, $2, $3, $4)",
          [migration.version, migration.name, migration.checksum, Math.round(performance.now() - started)],
        );
      });
      applied.push(migration.version);
      log({ msg: "migration applied", version: migration.version, name: migration.name });
    }
    return { applied };
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY]);
  }
}
