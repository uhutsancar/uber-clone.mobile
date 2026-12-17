import { FLEET_EVENT_TYPES, FLEET_TOPIC, IDENTITY_TOPIC, PAYMENT_EVENT_TYPES, PAYMENTS_TOPIC } from "@uber-clone/contracts";
import { createPool, loadDbConfig, scheduleRetention } from "@uber-clone/db";
import { createInboxConsumer, createKafkaFromEnv, createOutboxRelay, describeError } from "@uber-clone/kafka";
import { createInternalTokenVerifier, intFromEnv, originFromEnv, readSecret, requireSecret, startService } from "@uber-clone/service-kit";

import { createRideService } from "./application/rides.ts";
import { RIDE_RETENTION } from "./infrastructure/admin-queries.ts";
import { createPricingClient } from "./infrastructure/pricing-client.ts";
import { buildRideApp } from "./presentation/http.ts";

const env = process.env;
const pool = createPool(loadDbConfig(env, { applicationName: "ride-service", poolMax: 10 }));

const paymentWindowSeconds = intFromEnv(env, "PAYMENT_WINDOW_SECONDS", 900, 60, 3_600);
// Backstop only: the marketplace dispatcher ends a search at its own deadline first.
const searchDeadlineSeconds = intFromEnv(env, "SEARCH_DEADLINE_SECONDS", 150, 30, 900);
const marketplaceKey = readSecret(env, "MARKETPLACE_SERVICE_PUBLIC_JWK");
const realtimeKey = readSecret(env, "REALTIME_SERVICE_PUBLIC_JWK");
const adminKey = readSecret(env, "ADMIN_SERVICE_PUBLIC_JWK");

// Until every migration this service needs is applied it stays up but not ready.
let migrated = false;
async function storeReady() {
  if (!migrated) {
    const { rows } = await pool.query<{ ok: boolean }>(
      "SELECT to_regclass('rides.erasure_requests') IS NOT NULL AS ok",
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
  // The marketplace dispatches paid rides. Without it booking fails closed with 503 before any card hold.
  dispatchAvailable: (env.DISPATCH_ENABLED ?? "true") === "true" && Boolean(marketplaceKey),
  offerTtlSeconds: intFromEnv(env, "OFFER_TTL_SECONDS", 15, 10, 60),
});

const app = buildRideApp({
  rides,
  verifyInternal: await createInternalTokenVerifier(requireSecret(env, "INTERNAL_TOKEN_PUBLIC_JWK"), "ride"),
  verifyDispatch: marketplaceKey ? await createInternalTokenVerifier(marketplaceKey, "ride", "marketplace") : null,
  verifyRealtime: realtimeKey ? await createInternalTokenVerifier(realtimeKey, "ride", "realtime") : null,
  admin: { pool, verifyAdmin: adminKey ? await createInternalTokenVerifier(adminKey, "ride", "admin") : null },
  storeReady,
  ready: async () => {
    if (!(await storeReady())) throw new Error("rides schema is not migrated");
  },
  logLevel: env.LOG_LEVEL,
});

const kafka = createKafkaFromEnv(env, "ride-service");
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

// Driver availability (offline, suspended): withdraws a pending offer and guards accept.
const fleetEvents = createInboxConsumer({
  kafka,
  pool,
  schema: "rides",
  consumerName: "rides.fleet-availability",
  topic: FLEET_TOPIC,
  dlqTopic: `${FLEET_TOPIC}.dlq`,
  accepts: Object.fromEntries(FLEET_EVENT_TYPES.map((type) => [type, [1]])),
  handle: (client, event) => rides.applyFleetEvent(client, event),
  log: app.log,
});

// A deleted account: the exact locations of that rider's ended rides are erased.
const identityEvents = createInboxConsumer({
  kafka,
  pool,
  schema: "rides",
  consumerName: "rides.account-erasure",
  topic: IDENTITY_TOPIC,
  dlqTopic: `${IDENTITY_TOPIC}.dlq`,
  accepts: { UserSynced: [1], UserDisabled: [1] },
  handle: (client, event) => rides.applyIdentityEvent(client, event),
  log: app.log,
});

let stopped = false;
let stopRetention = () => {};
const sweepers: NodeJS.Timeout[] = [];
/** Runs one sweep at a time per timer (no overlap when a sweep is slow). */
function every(ms: number, name: string, sweep: () => Promise<number>) {
  let busy = false;
  sweepers.push(
    setInterval(() => {
      if (busy) return;
      busy = true;
      sweep()
        .then((count) => count > 0 && app.log.info({ count }, `${name} sweep`))
        .catch((error: unknown) => app.log.warn({ err: describeError(error) }, `${name} sweep failed`))
        .finally(() => (busy = false));
    }, ms),
  );
}
async function startWhenMigrated() {
  while (!stopped && !(await storeReady().catch(() => false))) {
    await new Promise((resolve) => setTimeout(resolve, 30_000).unref());
  }
  if (stopped) return;
  relay.start();
  void paymentEvents.start().catch((error: unknown) => app.log.error({ err: describeError(error) }, "payment event consumer stopped"));
  void fleetEvents.start().catch((error: unknown) => app.log.error({ err: describeError(error) }, "fleet event consumer stopped"));
  void identityEvents.start().catch((error: unknown) => app.log.error({ err: describeError(error) }, "identity event consumer stopped"));
  stopRetention = scheduleRetention({ pool, schema: "rides", tasks: RIDE_RETENTION, log: app.log });
  every(30_000, "payment window", () => rides.expireUnpaid(paymentWindowSeconds));
  // Offer expiry is durable (expires_at in the database); this only decides how soon it is applied.
  every(1_000, "offer expiry", () => rides.expireDueOffers());
  every(10_000, "search deadline", () => rides.sweepOverdueSearches(searchDeadlineSeconds));
}

await startService(app, intFromEnv(env, "PORT", 8084, 1, 65535), async () => {
  stopped = true;
  for (const timer of sweepers) clearInterval(timer);
  stopRetention();
  await paymentEvents.stop();
  await fleetEvents.stop();
  await identityEvents.stop();
  await relay.stop();
  await pool.end();
});
void startWhenMigrated();
