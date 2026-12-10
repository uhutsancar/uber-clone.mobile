import { createPool, loadDbConfig } from "@uber-clone/db";
import { createKafka, createOutboxRelay, kafkaBrokersFromEnv } from "@uber-clone/kafka";
import { createInternalTokenVerifier, intFromEnv, readSecret, requireSecret, startService } from "@uber-clone/service-kit";

import { createQuoteService } from "./application/quotes.ts";
import { createGoogleRoutesProvider } from "./infrastructure/google-routes.ts";
import { buildRoutingPricingApp } from "./presentation/http.ts";

const env = process.env;
const pool = createPool(loadDbConfig(env, { applicationName: "routing-pricing", poolMax: 10 }));
// Server-only Routes key, separate from the mobile Maps key. Without it new quotes fail closed (503).
const routesKey = readSecret(env, "GOOGLE_ROUTES_API_KEY");

const app = buildRoutingPricingApp({
  createQuotes: (log) =>
    createQuoteService({
      pool,
      routes: routesKey
        ? createGoogleRoutesProvider({ apiKey: routesKey, timeoutMs: intFromEnv(env, "ROUTES_TIMEOUT_MS", 3_000, 500, 10_000), log })
        : null,
      ttlSeconds: intFromEnv(env, "QUOTE_TTL_SECONDS", 120, 30, 900),
    }),
  verifyInternal: await createInternalTokenVerifier(requireSecret(env, "INTERNAL_TOKEN_PUBLIC_JWK"), "routing-pricing"),
  ready: async () => {
    // Not ready until migration 0008 (quote details) is applied.
    const { rows } = await pool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = 'pricing' AND table_name = 'fare_quotes' AND column_name = 'provider_source'",
    );
    if (rows.length === 0) throw new Error("pricing schema is not migrated");
  },
  logLevel: env.LOG_LEVEL,
});
if (!routesKey) app.log.warn("GOOGLE_ROUTES_API_KEY is not set: POST /v1/quotes answers 503");

const relay = createOutboxRelay({ kafka: createKafka(kafkaBrokersFromEnv(env), "routing-pricing"), pool, schema: "pricing", log: app.log });
relay.start();

await startService(app, intFromEnv(env, "PORT", 8083, 1, 65535), async () => {
  await relay.stop();
  await pool.end();
});
