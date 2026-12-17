import { createPool, loadDbConfig, scheduleRetention } from "@uber-clone/db";
import { createKafkaFromEnv, createOutboxRelay } from "@uber-clone/kafka";
import { createInternalTokenVerifier, intFromEnv, readSecret, requireSecret, startService } from "@uber-clone/service-kit";

import { createUserService } from "./application/users.ts";
import { IDENTITY_RETENTION } from "./infrastructure/user-repository.ts";
import { buildIdentityApp } from "./presentation/http.ts";

const env = process.env;
const pool = createPool(loadDbConfig(env, { applicationName: "identity-service", poolMax: 10 }));
const adminKey = readSecret(env, "ADMIN_SERVICE_PUBLIC_JWK");
const webhookSigningSecret = readSecret(env, "CLERK_WEBHOOK_SIGNING_SECRET") ?? null;

const app = buildIdentityApp({
  users: createUserService(pool),
  verifyInternal: await createInternalTokenVerifier(requireSecret(env, "INTERNAL_TOKEN_PUBLIC_JWK"), "identity"),
  admin: { pool, verifyAdmin: adminKey ? await createInternalTokenVerifier(adminKey, "identity", "admin") : null },
  webhookSigningSecret,
  ready: async () => {
    await pool.query("SELECT 1");
  },
  logLevel: env.LOG_LEVEL,
});

if (!webhookSigningSecret) app.log.warn("CLERK_WEBHOOK_SIGNING_SECRET is not set: /v1/webhooks/clerk answers 503");

const relay = createOutboxRelay({ kafka: createKafkaFromEnv(env, "identity-service"), pool, schema: "identity", log: app.log });
relay.start();
const stopRetention = scheduleRetention({ pool, schema: "identity", tasks: IDENTITY_RETENTION, log: app.log });

await startService(app, intFromEnv(env, "PORT", 8081, 1, 65535), async () => {
  stopRetention();
  await relay.stop();
  await pool.end();
});
