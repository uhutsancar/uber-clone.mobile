import { createOutboxAdmin, createPool, loadDbConfig, scheduleRetention } from "@uber-clone/db";
import { createKafkaFromEnv, createOutboxRelay } from "@uber-clone/kafka";
import { createInternalTokenVerifier, intFromEnv, readSecret, redisOptionsFromEnv, requireSecret, startService } from "@uber-clone/service-kit";
import { Redis } from "ioredis";

import { createQuoteService } from "./application/quotes.ts";
import { createElementBudget } from "./domain/route.ts";
import { createGoogleRouteMatrixProvider } from "./infrastructure/google-route-matrix.ts";
import { createGoogleRoutesProvider } from "./infrastructure/google-routes.ts";
import { QUOTE_RETENTION, personalData } from "./infrastructure/quote-repository.ts";
import { createSurgeReader } from "./infrastructure/surge-reader.ts";
import { buildRoutingPricingApp } from "./presentation/http.ts";

const env = process.env;
const pool = createPool(loadDbConfig(env, { applicationName: "routing-pricing", poolMax: 10 }));
// Server-only Routes key, separate from the mobile Maps key. Without it new quotes fail closed (503).
const routesKey = readSecret(env, "GOOGLE_ROUTES_API_KEY");
const routesTimeoutMs = intFromEnv(env, "ROUTES_TIMEOUT_MS", 3_000, 500, 10_000);
const marketplaceKey = readSecret(env, "MARKETPLACE_SERVICE_PUBLIC_JWK");
const adminKey = readSecret(env, "ADMIN_SERVICE_PUBLIC_JWK");
// Surge multipliers of the analytics worker. Without Redis every quote uses the base policy (x1.0).
const redis = readSecret(env, "REDIS_PASSWORD")
  ? new Redis({
      ...redisOptionsFromEnv(env),
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      connectTimeout: 2_000,
      // Inside the quote's internal budget: a slow Redis means base price, not a slow quote.
      commandTimeout: intFromEnv(env, "SURGE_READ_TIMEOUT_MS", 150, 20, 2_000),
    })
  : null;
redis?.on("error", () => undefined);
const surge = createSurgeReader({ redis });
const matrixBudget = createElementBudget(intFromEnv(env, "ROUTE_MATRIX_ELEMENTS_PER_MINUTE", 300, 1, 100_000));

const app = buildRoutingPricingApp({
  createQuotes: (log) =>
    createQuoteService({
      pool,
      routes: routesKey
        ? createGoogleRoutesProvider({ apiKey: routesKey, timeoutMs: routesTimeoutMs, log })
        : null,
      surge,
      ttlSeconds: intFromEnv(env, "QUOTE_TTL_SECONDS", 120, 30, 900),
    }),
  verifyInternal: await createInternalTokenVerifier(requireSecret(env, "INTERNAL_TOKEN_PUBLIC_JWK"), "routing-pricing"),
  createMatrix: (log) =>
    routesKey ? createGoogleRouteMatrixProvider({ apiKey: routesKey, timeoutMs: intFromEnv(env, "ROUTE_MATRIX_TIMEOUT_MS", 1_500, 300, 5_000), log }) : null,
  takeMatrixBudget: (elements) => matrixBudget.take(elements),
  verifyMarketplace: marketplaceKey ? await createInternalTokenVerifier(marketplaceKey, "routing-pricing", "marketplace") : null,
  admin: {
    verifyAdmin: adminKey ? await createInternalTokenVerifier(adminKey, "routing-pricing", "admin") : null,
    personalData: (userId) => personalData(pool, userId),
    outbox: createOutboxAdmin(pool, "pricing"),
  },
  ready: async () => {
    // Not ready until the quote detail columns exist.
    const { rows } = await pool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = 'pricing' AND table_name = 'fare_quotes' AND column_name = 'provider_source'",
    );
    if (rows.length === 0) throw new Error("pricing schema is not migrated");
  },
  logLevel: env.LOG_LEVEL,
});
if (!redis) app.log.warn("REDIS_PASSWORD is not set: surge is disabled, every quote uses the base policy");
if (!routesKey) app.log.warn("GOOGLE_ROUTES_API_KEY is not set: POST /v1/quotes and the route matrix answer 503");

const relay = createOutboxRelay({ kafka: createKafkaFromEnv(env, "routing-pricing"), pool, schema: "pricing", log: app.log });
relay.start();
const stopRetention = scheduleRetention({ pool, schema: "pricing", tasks: QUOTE_RETENTION, log: app.log });

await startService(app, intFromEnv(env, "PORT", 8083, 1, 65535), async () => {
  stopRetention();
  await relay.stop();
  redis?.disconnect();
  await pool.end();
});
