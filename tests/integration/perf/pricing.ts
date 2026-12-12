// Perf profile only: the routing-pricing service exactly as services/routing-pricing/src/main.ts
// wires it (quote service, surge reader on Redis, outbox relay, internal auth), except the
// route provider, which is the labelled straight-line fixture: Google is never load tested
// (docs/spec/06 §16.3). Reads the perf run's login and key files (seed.ts).
import { createPool, loadDbConfig } from "@uber-clone/db";
import { createKafka, createOutboxRelay, kafkaBrokersFromEnv } from "@uber-clone/kafka";
import { createInternalTokenVerifier, intFromEnv, requireSecret, startService } from "@uber-clone/service-kit";
import { Redis } from "ioredis";

import { createQuoteService } from "../../../services/routing-pricing/src/application/quotes.ts";
import { createSurgeReader } from "../../../services/routing-pricing/src/infrastructure/surge-reader.ts";
import { buildRoutingPricingApp } from "../../../services/routing-pricing/src/presentation/http.ts";
import { straightLineRoutes } from "../test/straight-line-route.ts";

const env = process.env;
if (!env.DATABASE_URL_FILE?.startsWith("/perf/")) throw new Error("perf pricing runs only with the perf profile's database (seed.ts)");
const pool = createPool(loadDbConfig(env, { applicationName: "routing-pricing", poolMax: 10 }));
const redis = new Redis({
  host: env.REDIS_HOST ?? "test-redis",
  username: env.REDIS_USERNAME ?? "default",
  password: requireSecret(env, "REDIS_PASSWORD"),
  enableOfflineQueue: false,
  maxRetriesPerRequest: 0,
  connectTimeout: 2_000,
  commandTimeout: intFromEnv(env, "SURGE_READ_TIMEOUT_MS", 150, 20, 2_000),
});
redis.on("error", () => undefined);
const surge = createSurgeReader({ redis });

const app = buildRoutingPricingApp({
  createQuotes: () => createQuoteService({ pool, routes: straightLineRoutes, surge, ttlSeconds: 120 }),
  verifyInternal: await createInternalTokenVerifier(requireSecret(env, "INTERNAL_TOKEN_PUBLIC_JWK"), "routing-pricing"),
  createMatrix: () => null,
  takeMatrixBudget: () => true,
  verifyMarketplace: null,
  logLevel: env.LOG_LEVEL ?? "warn",
});
const relay = createOutboxRelay({ kafka: createKafka(kafkaBrokersFromEnv(env), "routing-pricing"), pool, schema: "pricing", log: app.log });
relay.start();

await startService(app, intFromEnv(env, "PORT", 8083, 1, 65535), async () => {
  await relay.stop();
  redis.disconnect();
  await pool.end();
});
