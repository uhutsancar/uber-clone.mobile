import { PAYMENT_EVENT_TYPES, PAYMENTS_TOPIC } from "@uber-clone/contracts";
import { createPool, loadDbConfig } from "@uber-clone/db";
import { createInboxConsumer, createKafka, createOutboxRelay, describeError, kafkaBrokersFromEnv } from "@uber-clone/kafka";
import { createInternalTokenVerifier, intFromEnv, originFromEnv, requireSecret, startService } from "@uber-clone/service-kit";

import { createRideService } from "./application/rides.ts";
import { createPricingClient } from "./infrastructure/pricing-client.ts";
import { buildRideApp } from "./presentation/http.ts";

const env = process.env;
const pool = createPool(loadDbConfig(env, { applicationName: "ride-service", poolMax: 10 }));

const paymentWindowSeconds = intFromEnv(env, "PAYMENT_WINDOW_SECONDS", 900, 60, 3_600);

// rides.rides needs PostGIS (migration 0011); until it exists the service stays up but not ready.
let migrated = false;
async function storeReady() {
  if (!migrated) {
    const { rows } = await pool.query<{ ok: boolean }>(
      "SELECT to_regclass('rides.rides') IS NOT NULL AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'rides' AND table_name = 'rides' AND column_name = 'payment_state') AS ok",
    );
    migrated = rows[0]?.ok === true;
  }
  return migrated;
}

const rides = createRideService({
  pool,
  pricing: createPricingClient({
    origin: originFromEnv(env, "ROUTING_PRICING_URL"),
    timeoutMs: intFromEnv(env, "PRICING_TIMEOUT_MS", 3_000, 100, 10_000),
  }),
  // No dispatcher exists before the Faz 5 marketplace: booking fails closed (503) before any card hold.
  dispatchAvailable: false,
});

const app = buildRideApp({
  rides,
  verifyInternal: await createInternalTokenVerifier(requireSecret(env, "INTERNAL_TOKEN_PUBLIC_JWK"), "ride"),
  storeReady,
  ready: async () => {
    if (!(await storeReady())) throw new Error("rides schema is not migrated");
  },
  logLevel: env.LOG_LEVEL,
});

const kafka = createKafka(kafkaBrokersFromEnv(env), "ride-service");
const relay = createOutboxRelay({ kafka, pool, schema: "rides", log: app.log });
const paymentEvents = createInboxConsumer({
  kafka,
  pool,
  schema: "rides",
  consumerName: "rides.payment-projection",
  topic: PAYMENTS_TOPIC,
  dlqTopic: `${PAYMENTS_TOPIC}.dlq`,
  accepts: Object.fromEntries(PAYMENT_EVENT_TYPES.map((type) => [type, [1]])),
  handle: (client, event) => rides.applyPaymentEvent(client, event),
  log: app.log,
});

let stopped = false;
let sweeper: NodeJS.Timeout | null = null;
async function startWhenMigrated() {
  while (!stopped && !(await storeReady().catch(() => false))) {
    await new Promise((resolve) => setTimeout(resolve, 30_000).unref());
  }
  if (stopped) return;
  relay.start();
  void paymentEvents.start().catch((error: unknown) => app.log.error({ err: describeError(error) }, "payment event consumer stopped"));
  sweeper = setInterval(() => {
    rides.expireUnpaid(paymentWindowSeconds).then(
      (count) => count > 0 && app.log.info({ count }, "unpaid rides cancelled after the payment window"),
      (error: unknown) => app.log.warn({ err: describeError(error) }, "payment window sweep failed"),
    );
  }, 30_000);
}

await startService(app, intFromEnv(env, "PORT", 8084, 1, 65535), async () => {
  stopped = true;
  if (sweeper) clearInterval(sweeper);
  await paymentEvents.stop();
  await relay.stop();
  await pool.end();
});
void startWhenMigrated();
