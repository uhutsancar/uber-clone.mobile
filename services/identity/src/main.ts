import { createPool, loadDbConfig } from "@uber-clone/db";
import { createKafka, createOutboxRelay, kafkaBrokersFromEnv } from "@uber-clone/kafka";
import { createInternalTokenVerifier, intFromEnv, readSecret, requireSecret, startService } from "@uber-clone/service-kit";

import { createUserService } from "./application/users.ts";
import { buildIdentityApp } from "./presentation/http.ts";

const env = process.env;
const pool = createPool(loadDbConfig(env, { applicationName: "identity-service", poolMax: 10 }));

const app = buildIdentityApp({
  users: createUserService(pool),
  verifyInternal: await createInternalTokenVerifier(requireSecret(env, "INTERNAL_TOKEN_PUBLIC_JWK"), "identity"),
  webhookSigningSecret: readSecret(env, "CLERK_WEBHOOK_SIGNING_SECRET") ?? null,
  ready: async () => {
    await pool.query("SELECT 1");
  },
  logLevel: env.LOG_LEVEL,
});

if (!readSecret(env, "CLERK_WEBHOOK_SIGNING_SECRET")) {
  app.log.warn("CLERK_WEBHOOK_SIGNING_SECRET is not set: /v1/webhooks/clerk answers 503");
}

const relay = createOutboxRelay({ kafka: createKafka(kafkaBrokersFromEnv(env), "identity-service"), pool, schema: "identity", log: app.log });
relay.start();

await startService(app, intFromEnv(env, "PORT", 8081, 1, 65535), async () => {
  await relay.stop();
  await pool.end();
});
