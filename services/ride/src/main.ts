import { createPool, loadDbConfig } from "@uber-clone/db";
import { createKafka, createOutboxRelay, kafkaBrokersFromEnv } from "@uber-clone/kafka";
import { createInternalTokenVerifier, intFromEnv, originFromEnv, requireSecret, startService } from "@uber-clone/service-kit";

import { createRideService } from "./application/rides.ts";
import { createPricingClient } from "./infrastructure/pricing-client.ts";
import { buildRideApp } from "./presentation/http.ts";

const env = process.env;
const pool = createPool(loadDbConfig(env, { applicationName: "ride-service", poolMax: 10 }));

// rides.rides needs PostGIS (migration 0011); until it exists the service stays up but not ready.
let migrated = false;
async function storeReady() {
  if (!migrated) {
    const { rows } = await pool.query<{ ok: boolean }>("SELECT to_regclass('rides.rides') IS NOT NULL AS ok");
    migrated = rows[0]?.ok === true;
  }
  return migrated;
}

const app = buildRideApp({
  rides: createRideService({
    pool,
    pricing: createPricingClient({
      origin: originFromEnv(env, "ROUTING_PRICING_URL"),
      timeoutMs: intFromEnv(env, "PRICING_TIMEOUT_MS", 3_000, 100, 10_000),
    }),
  }),
  verifyInternal: await createInternalTokenVerifier(requireSecret(env, "INTERNAL_TOKEN_PUBLIC_JWK"), "ride"),
  storeReady,
  ready: async () => {
    if (!(await storeReady())) throw new Error("rides schema is not migrated");
  },
  logLevel: env.LOG_LEVEL,
});

const relay = createOutboxRelay({ kafka: createKafka(kafkaBrokersFromEnv(env), "ride-service"), pool, schema: "rides", log: app.log });
relay.start();

await startService(app, intFromEnv(env, "PORT", 8084, 1, 65535), async () => {
  await relay.stop();
  await pool.end();
});
