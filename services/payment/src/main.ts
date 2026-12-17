import { metrics } from "@opentelemetry/api";
import { PAYMENTS_TOPIC, RIDES_TOPIC } from "@uber-clone/contracts";
import { createPool, loadDbConfig, scheduleRetention } from "@uber-clone/db";
import { createInboxConsumer, createKafkaFromEnv, createOutboxRelay, type Logger } from "@uber-clone/kafka";
import { createInternalTokenVerifier, intFromEnv, readSecret, requireSecret, startService } from "@uber-clone/service-kit";

import { createPaymentJobs } from "./application/jobs.ts";
import { createOperationWorker } from "./application/operations.ts";
import { createCardService } from "./application/cards.ts";
import { createPaymentService } from "./application/payments.ts";
import { RIDE_EVENTS_ACCEPTED, handleRideEvent } from "./application/saga.ts";
import { createWebhookIngest, createWebhookWorker } from "./application/webhooks.ts";
import { loadStripeConfig } from "./config.ts";
import { PAYMENT_RETENTION } from "./infrastructure/admin-queries.ts";
import { createStripeProvider } from "./infrastructure/stripe-provider.ts";
import { buildPaymentApp } from "./presentation/http.ts";

const env = process.env;
const stripe = loadStripeConfig(env);
const adminKey = readSecret(env, "ADMIN_SERVICE_PUBLIC_JWK");
const pool = createPool(loadDbConfig(env, { applicationName: "payment-service", poolMax: 10 }));
const provider = stripe.secretKey
  ? createStripeProvider({ secretKey: stripe.secretKey, webhookSecret: stripe.webhookSecret, timeoutMs: stripe.timeoutMs })
  : null;

// Until the saga tables exist the service is up but not ready and starts no worker.
let migrated = false;
async function storeReady() {
  if (!migrated) {
    const { rows } = await pool.query<{ ok: boolean }>("SELECT to_regclass('payments.ledger_transactions') IS NOT NULL AS ok");
    migrated = rows[0]?.ok === true;
  }
  return migrated;
}

let jobs: ReturnType<typeof createPaymentJobs> | null = null;
// The service logs through the app's logger, which exists once the app is built.
const log: Logger = {
  info: (details, message) => app.log.info(details, message),
  warn: (details, message) => app.log.warn(details, message),
  error: (details, message) => app.log.error(details, message),
};
const payments = createPaymentService({ pool, provider, log });
const app = buildPaymentApp({
  payments,
  cards: createCardService({ pool, provider }),
  ingestWebhook: provider && stripe.webhookSecret ? createWebhookIngest({ pool, provider }) : null,
  verifyInternal: await createInternalTokenVerifier(requireSecret(env, "INTERNAL_TOKEN_PUBLIC_JWK"), "payment"),
  admin: { pool, verifyAdmin: adminKey ? await createInternalTokenVerifier(adminKey, "payment", "admin") : null },
  storeReady,
  onWebhookQueued: () => jobs?.poke(),
  ready: async () => {
    if (!(await storeReady())) throw new Error("payments schema is not migrated");
  },
  logLevel: env.LOG_LEVEL,
});

if (!provider) app.log.warn("STRIPE_SECRET_KEY is not set: payment sessions answer 503 and no provider operation runs");
if (!stripe.webhookSecret) app.log.warn("STRIPE_WEBHOOK_SECRET is not set: the Stripe webhook route answers 503");

const kafka = createKafkaFromEnv(env, "payment-service");
const relay = createOutboxRelay({ kafka, pool, schema: "payments", log: app.log });
const consumer = createInboxConsumer({
  kafka,
  pool,
  schema: "payments",
  consumerName: "payments.ride-saga",
  topic: RIDES_TOPIC,
  dlqTopic: `${RIDES_TOPIC}.dlq`,
  accepts: RIDE_EVENTS_ACCEPTED,
  handle: handleRideEvent,
  log: app.log,
});

let stopped = false;
let stopRetention = () => {};

/**
 * Money operations nobody has settled: UNKNOWN (the provider result is
 * uncertain) and REQUIRES_REVIEW counts and the oldest UNKNOWN age, one query
 * per 30 s. Alert: an UNKNOWN older than 5 minutes.
 */
let operationState = { unknown: 0, review: 0, oldestUnknownSec: 0 };
function watchOperations() {
  const meter = metrics.getMeter("payment");
  meter.createObservableGauge("payment.operations.unknown", { description: "Operations with an uncertain provider result" }).addCallback((r) => r.observe(operationState.unknown));
  meter.createObservableGauge("payment.operations.review", { description: "Operations waiting for an operator" }).addCallback((r) => r.observe(operationState.review));
  meter
    .createObservableGauge("payment.operations.unknown_oldest", { unit: "s", description: "Age of the oldest UNKNOWN operation" })
    .addCallback((r) => r.observe(operationState.oldestUnknownSec));
  const refresh = () =>
    pool
      .query(
        `SELECT count(*) FILTER (WHERE state = 'UNKNOWN')::int AS unknown,
                count(*) FILTER (WHERE state = 'REQUIRES_REVIEW')::int AS review,
                COALESCE(EXTRACT(EPOCH FROM now() - min(created_at) FILTER (WHERE state = 'UNKNOWN')), 0)::float8 AS oldest
         FROM payments.payment_operations WHERE state IN ('UNKNOWN', 'REQUIRES_REVIEW')`,
      )
      .then(({ rows }) => (operationState = { unknown: rows[0].unknown, review: rows[0].review, oldestUnknownSec: rows[0].oldest }))
      .catch(() => undefined);
  void refresh();
  setInterval(refresh, 30_000).unref();
}

async function startWhenMigrated() {
  while (!stopped && !(await storeReady().catch(() => false))) {
    app.log.warn("payments schema is not migrated; workers wait");
    await new Promise((resolve) => setTimeout(resolve, 30_000).unref());
  }
  if (stopped) return;
  relay.start();
  watchOperations();
  stopRetention = scheduleRetention({ pool, schema: "payments", tasks: PAYMENT_RETENTION, log: app.log });
  void consumer.start().catch((error: unknown) => app.log.error({ err: String(error) }, "ride saga consumer stopped"));
  if (provider) {
    const operations = createOperationWorker({ pool, provider, log: app.log });
    const webhooks = createWebhookWorker({ pool, provider, log: app.log });
    jobs = createPaymentJobs({
      runOperations: () => operations.runDue(),
      runWebhooks: () => webhooks.runDue(),
      reconcile: () => payments.reconcileDue(),
      log: app.log,
    });
    jobs.start();
  }
}

await startService(app, intFromEnv(env, "PORT", 8086, 1, 65535), async () => {
  stopped = true;
  stopRetention();
  await jobs?.stop();
  await consumer.stop();
  await relay.stop();
  await pool.end();
});
void startWhenMigrated();
