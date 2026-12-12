import { FLEET_TOPIC, LOCATION_GPS_TOPIC, RIDES_TOPIC } from "@uber-clone/contracts";
import { createKafka, createStreamConsumer, describeError, kafkaBrokersFromEnv, type StreamConsumer } from "@uber-clone/kafka";
import { createServiceApp, intFromEnv, requireSecret, startService } from "@uber-clone/service-kit";
import { Redis } from "ioredis";

import { loadAnalyticsConfig } from "./config.ts";
import { createFleetHandler, createGpsHandler, createRideHandler, type HandlerDeps } from "./consumers.ts";
import { createLagMonitor } from "./lag.ts";
import { createAnalyticsMetrics } from "./metrics.ts";
import { createRebuild } from "./rebuild.ts";
import { defineAnalyticsScripts } from "./store.ts";
import { createWindowJob } from "./window-job.ts";

/*
 * Analytics worker (docs/spec/06 §7.3, §12): Kafka -> event-time H3 windows
 * -> Redis supply/demand aggregates and bounded surge multipliers for the
 * pricing service. No public HTTP API: only health probes. Any number of
 * replicas share the partitions; one replica closes each window.
 */
const env = process.env;
const config = loadAnalyticsConfig(env);
const redis = new Redis({
  host: env.REDIS_HOST?.trim() || "redis",
  port: intFromEnv(env, "REDIS_PORT", 6379, 1, 65535),
  username: env.REDIS_USERNAME?.trim() || "app",
  password: requireSecret(env, "REDIS_PASSWORD"),
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 2_000,
  commandTimeout: 5_000,
});
defineAnalyticsScripts(redis);
const kafka = createKafka(kafkaBrokersFromEnv(env), "analytics");
const metrics = createAnalyticsMetrics();

const app = createServiceApp({
  name: "analytics",
  logLevel: env.LOG_LEVEL,
  readiness: async () => {
    await redis.ping();
    if (!started) throw new Error("consumers are not running");
  },
});
redis.on("error", (error: Error & { code?: string }) => app.log.error({ code: error.code ?? error.name }, "redis error"));

const groups = [
  { groupId: "analytics.gps", topic: LOCATION_GPS_TOPIC, create: createGpsHandler },
  { groupId: "analytics.rides", topic: RIDES_TOPIC, create: createRideHandler },
  { groupId: "analytics.fleet", topic: FLEET_TOPIC, create: createFleetHandler },
] as const;
const lag = createLagMonitor({ kafka, groups: groups.map(({ groupId, topic }) => ({ groupId, topic })), maxLag: config.maxLag, log: app.log });
const rebuild = createRebuild({ redis, lag, log: app.log });
const windows = createWindowJob({ redis, config, metrics, isHealthy: () => lag.isHealthy() });

let closedUntil = 0;
const deps: HandlerDeps = { redis, metrics, closedUntil: () => closedUntil };
const consumers: StreamConsumer[] = [];
const timers: NodeJS.Timeout[] = [];
let started = false;
let stopping = false;

/** Redis may come up after the worker: wait (bounded backoff), never crash-loop. */
async function waitForRedis() {
  for (let attempt = 1; !stopping; attempt++) {
    try {
      await redis.ping();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, Math.min(10_000, 500 * attempt)));
    }
  }
}

async function start() {
  await waitForRedis();
  if (stopping) return;
  // No epoch = the Redis state is new, was lost or an earlier rebuild did not finish: replay the
  // recent stream. The epoch is written only after the replay is applied and committed.
  const rebuilding = await rebuild.needed();
  const from = Date.now() - config.rebuildHorizonMs;
  if (rebuilding) app.log.warn({ horizonSeconds: config.rebuildHorizonMs / 1000 }, "analytics state is empty: rebuilding from Kafka");
  for (const group of groups) {
    const startAt = rebuilding ? await rebuild.plan(group.groupId, group.topic, from) : undefined;
    const handler = group.create(deps);
    const consumer = createStreamConsumer({
      kafka,
      groupId: group.groupId,
      topic: group.topic,
      fromBeginning: false,
      dlqTopic: `${group.topic}.dlq`,
      partitionsConsumedConcurrently: 3,
      handleBatch: rebuilding ? rebuild.track(group.groupId, handler) : handler,
      log: app.log,
      startAt,
    });
    consumers.push(consumer);
    void consumer.start().catch((error) => app.log.error({ group: group.groupId, err: describeError(error) }, "consumer stopped"));
  }
  started = true;
  closedUntil = await windows.closedUntil();
  timers.push(
    setInterval(() => {
      void lag.check().then((current) => metrics.health(lag.isHealthy(), current));
    }, 5_000),
    setInterval(() => {
      void windows
        .closeDue()
        .then(async (result) => {
          if (result === "closed" || result === "not_due") closedUntil = await windows.closedUntil();
        })
        .catch((error) => app.log.warn({ err: describeError(error) }, "window close failed"));
    }, 1_000),
  );
  if (rebuilding) {
    const check = setInterval(() => {
      void rebuild
        .complete()
        .then((complete) => complete && clearInterval(check))
        .catch((error) => app.log.warn({ err: describeError(error) }, "rebuild check failed"));
    }, 5_000);
    timers.push(check);
  }
  await lag.check();
}

void start().catch((error) => {
  app.log.error({ err: describeError(error) }, "analytics start failed");
  process.exit(1);
});

await startService(app, intFromEnv(env, "PORT", 8087, 1, 65535), async () => {
  stopping = true;
  for (const timer of timers) clearInterval(timer);
  await Promise.all(consumers.map((consumer) => consumer.stop()));
  await lag.stop();
  redis.disconnect();
});
