/**
 * Migration job: `check` (read-only smoke), `status` (read-only), `migrate`,
 * `logins` (creates/updates the per-service login users from their URLs).
 * Run it once per deploy (compose `migration` service), never on service start.
 * Exit codes: 0 ok, 1 failure, 2 configuration, 3 blocked by a missing extension.
 */
import { fileURLToPath } from "node:url";

import { DbConfigError, describeTarget, loadDbConfig, readSecret } from "./config.ts";
import { SERVICE_LOGINS, provisionServiceLogin, type ServiceName } from "./logins.ts";
import { MigrationBlockedError, loadMigrations, migrate, migrationStatus } from "./migrator.ts";
import { createPool } from "./pool.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

const print = (event: Record<string, unknown>) => console.log(JSON.stringify(event));

async function check(client: import("pg").ClientBase) {
  const { rows } = await client.query(`
    SELECT current_database() AS database,
           current_user AS "user",
           current_setting('server_version') AS server_version,
           coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS tls_in_use,
           (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
           (SELECT rolcreaterole FROM pg_roles WHERE rolname = current_user) AS can_create_role,
           has_database_privilege(current_database(), 'CREATE') AS can_create_schema,
           current_setting('max_connections')::int AS max_connections,
           (SELECT count(*)::int FROM pg_stat_activity) AS connections_in_use,
           EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'postgis') AS postgis_available,
           (SELECT extversion FROM pg_extension WHERE extname = 'postgis') AS postgis_installed,
           EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_stat_statements') AS pg_stat_statements_available`);
  const result = rows[0];
  print({
    msg: "connection check",
    ...result,
    // Pool budget guidance: services + migration/admin must stay under ~70%.
    pool_budget_70pct: Math.floor(result.max_connections * 0.7),
  });
}

async function main(): Promise<number> {
  const command = process.argv[2] ?? "status";
  if (!["check", "status", "migrate", "logins"].includes(command)) {
    console.error(`Unknown command ${command}; use check, status, migrate or logins`);
    return 2;
  }

  const config = loadDbConfig(process.env, {
    applicationName: "uber-clone-migration",
    poolMax: 1,
    // DDL can take longer than request queries; still bounded.
    statementTimeoutMs: 15 * 60_000,
  });
  print({ msg: "target", command, ...describeTarget(config) });

  const pool = createPool(config);
  const client = await pool.connect();
  try {
    if (command === "check") {
      await check(client);
      return 0;
    }
    if (command === "logins") {
      // Must cover replicas (and the surge of a rolling update) times DB_POOL_MAX of one service.
      const connectionLimit = Number(process.env.DB_LOGIN_CONNECTION_LIMIT ?? "20");
      if (!Number.isInteger(connectionLimit) || connectionLimit < 5 || connectionLimit > 500) {
        throw new DbConfigError("DB_LOGIN_CONNECTION_LIMIT must be an integer between 5 and 500");
      }
      let provisioned = 0;
      for (const service of Object.keys(SERVICE_LOGINS) as ServiceName[]) {
        const serviceUrl = readSecret(process.env, SERVICE_LOGINS[service].envName);
        if (!serviceUrl) continue;
        const login = await provisionServiceLogin(client, service, serviceUrl, connectionLimit);
        print({ msg: "service login ready", service, login, domainRole: SERVICE_LOGINS[service].domainRole });
        provisioned++;
      }
      if (provisioned === 0) throw new DbConfigError("No service database URL is set; nothing to provision");
      return 0;
    }
    const migrations = loadMigrations(MIGRATIONS_DIR);
    if (command === "migrate") {
      const { applied } = await migrate(client, migrations, print);
      print({ msg: "migrate finished", applied: applied.length });
    }
    const status = await migrationStatus(client, migrations);
    for (const row of status) print({ msg: "migration", version: row.version, name: row.name, state: row.state });
    const pending = status.filter((row) => row.state !== "applied").length;
    print({ msg: "status", total: status.length, not_applied: pending });
    return 0;
  } finally {
    client.release();
    await pool.end();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: Error & { code?: string }) => {
    if (error instanceof DbConfigError) {
      console.error(JSON.stringify({ level: "error", msg: error.message }));
      process.exitCode = 2;
    } else if (error instanceof MigrationBlockedError) {
      console.error(JSON.stringify({ level: "error", status: "BLOCKED", msg: error.message }));
      process.exitCode = 3;
    } else {
      // pg errors carry SQLSTATE codes; connection errors carry errno codes. No URL is printed.
      console.error(JSON.stringify({ level: "error", name: error.name, code: error.code, msg: error.message }));
      process.exitCode = 1;
    }
  });
