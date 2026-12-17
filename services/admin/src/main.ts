import { createClerkVerifier } from "@uber-clone/clerk-auth";
import { createPool, loadDbConfig } from "@uber-clone/db";
import { createInternalTokenSigner, createServiceClient, requireSecret, startService, type ServiceAudience } from "@uber-clone/service-kit";

import { createUpstreams, type UpstreamClients } from "./application/upstreams.ts";
import { loadAdminConfig } from "./config.ts";
import { buildAdminApp } from "./presentation/http.ts";

const env = process.env;
const config = loadAdminConfig(env);
const pool = createPool(loadDbConfig(env, { applicationName: "admin-service", poolMax: 5 }));
const sign = await createInternalTokenSigner(requireSecret(env, "ADMIN_SERVICE_PRIVATE_JWK"), "admin");

const clients = Object.fromEntries(
  Object.entries(config.upstreams).map(([name, origin]) => [
    name,
    createServiceClient({ origin, audience: name as ServiceAudience, sign, caller: "admin", timeoutMs: config.upstreamTimeoutMs }),
  ]),
) as unknown as UpstreamClients;

const app = buildAdminApp({
  pool,
  upstreams: createUpstreams(clients),
  verifyClerk: config.clerk ? createClerkVerifier(config.clerk) : null,
  clerkIssuer: config.clerk ? new URL(config.clerk.issuer).origin : null,
  requireMfa: config.requireMfa,
  health: config.health,
  ready: async () => {
    const { rows } = await pool.query<{ ok: boolean }>("SELECT to_regclass('admin.audit_log') IS NOT NULL AS ok");
    if (!rows[0]?.ok) throw new Error("admin schema is not migrated");
  },
  logLevel: config.logLevel,
});

if (!config.clerk) app.log.warn("No Clerk key configured: the console answers 503");
if (!config.requireMfa) app.log.warn("ADMIN_REQUIRE_MFA=false: operators can sign in without a second factor");

await startService(app, config.port, () => pool.end());
