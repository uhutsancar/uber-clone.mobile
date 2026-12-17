import { FLEET_EVENT_TYPES, FLEET_TOPIC, LOCATION_GPS_TOPIC, RIDE_EVENT_TYPES, RIDES_TOPIC } from "@uber-clone/contracts";
import { createPool, loadDbConfig, scheduleRetention } from "@uber-clone/db";
import {
  createInboxConsumer,
  createKafkaFromEnv,
  createProducer,
  createStreamConsumer,
  describeError,
  type Producer,
} from "@uber-clone/kafka";
import {
  createInternalTokenSigner,
  createInternalTokenVerifier,
  createServiceClient,
  intFromEnv,
  originFromEnv,
  readSecret,
  redisOptionsFromEnv,
  requireSecret,
  startService,
} from "@uber-clone/service-kit";
import { Redis } from "ioredis";

import { loadMarketplaceConfig } from "./config.ts";
import { DISPATCH_RETENTION, createDispatchEventHandler } from "./dispatch/jobs.ts";
import { createDispatchWorker } from "./dispatch/worker.ts";
import { createFleetPresenceHandler, createGpsProjection, createRideHoldHandler } from "./location/consumers.ts";
import { createIngestion } from "./location/ingestion.ts";
import { shardOf } from "./location/keys.ts";
import { createLiveIndex } from "./location/live-index.ts";
import { createNearbySearch } from "./location/nearby.ts";
import { LOCATION_RETENTION } from "./location/repository.ts";
import { defineScripts } from "./location/scripts.ts";
import { createZoneWindowPublisher } from "./location/zone-windows.ts";
import { createZoneRegistry } from "./location/zones.ts";
import { buildMarketplaceApp } from "./presentation/http.ts";

const env = process.env;
const config = loadMarketplaceConfig(env);

/** Each domain connects with its own login (uber_location_svc / uber_dispatch_svc): no cross-schema access. */
function domainDbEnv(prefix: "LOCATION" | "DISPATCH") {
  return { ...env, DATABASE_URL: env[`${prefix}_DATABASE_URL`], DATABASE_URL_FILE: env[`${prefix}_DATABASE_URL_FILE`] };
}
const locationPool = createPool(loadDbConfig(domainDbEnv("LOCATION"), { applicationName: "marketplace-location", poolMax: 10 }));
const dispatchPool = createPool(loadDbConfig(domainDbEnv("DISPATCH"), { applicationName: "marketplace-dispatch", poolMax: 6 }));

// Fail fast instead of queueing: without Redis, nearby and dispatch answer 503 and consumers retry.
const redis = new Redis({
  ...redisOptionsFromEnv(env),
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 2_000,
  commandTimeout: 2_000,
});
redis.on("error", (error: Error & { code?: string }) => {
  console.error(JSON.stringify({ level: "error", service: "marketplace", msg: "redis error", code: error.code ?? error.name }));
});
defineScripts(redis);

const signerKey = readSecret(env, "MARKETPLACE_SERVICE_PRIVATE_JWK");
const realtimeKey = readSecret(env, "REALTIME_SERVICE_PUBLIC_JWK");
const adminKey = readSecret(env, "ADMIN_SERVICE_PUBLIC_JWK");
const sign = signerKey ? await createInternalTokenSigner(signerKey, "marketplace") : null;
const serviceTimeoutMs = intFromEnv(env, "SERVICE_TIMEOUT_MS", 3_000, 200, 10_000);

const kafka = createKafkaFromEnv(env, "marketplace");
const producer = createProducer(kafka, { messageTimeoutMs: config.gps.ackTimeoutMs });
let producerReady: Promise<Producer> | null = null;
/** Connects once, on first use; a failed connect is retried by the next call. */
function connectedProducer(): Promise<Producer> {
  producerReady ??= producer.connect().then(
    () => producer,
    (error: unknown) => {
      producerReady = null;
      throw error;
    },
  );
  return producerReady;
}

let migrated = false;
async function storeReady() {
  if (!migrated) {
    const location = await locationPool.query<{ ok: boolean }>("SELECT to_regclass('location.driver_ride_holds') IS NOT NULL AS ok");
    const dispatch = await dispatchPool.query<{ ok: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'dispatch' AND table_name = 'dispatch_jobs' AND column_name = 'tried_driver_ids') AS ok",
    );
    migrated = location.rows[0]?.ok === true && dispatch.rows[0]?.ok === true;
  }
  return migrated;
}

// The app's logger is needed by the zone registry, so the registry is created lazily below.
let zonesRef: ReturnType<typeof createZoneRegistry> | null = null;
const zones = () => zonesRef?.current() ?? [];
const index = createLiveIndex({ redis, pool: locationPool, config });
const search = createNearbySearch({ redis, index, zones, config });

const app = buildMarketplaceApp({
  ingestion: createIngestion({ pool: locationPool, redis, producer: connectedProducer, zones, config }),
  search,
  config,
  verifyGateway: await createInternalTokenVerifier(requireSecret(env, "INTERNAL_TOKEN_PUBLIC_JWK"), "marketplace"),
  verifyRealtime: realtimeKey ? await createInternalTokenVerifier(realtimeKey, "marketplace", "realtime") : null,
  admin: {
    redis,
    pool: locationPool,
    zones,
    verifyAdmin: adminKey ? await createInternalTokenVerifier(adminKey, "marketplace", "admin") : null,
  },
  ready: async () => {
    if (!(await storeReady())) throw new Error("location/dispatch schemas are not migrated");
    if (zones().length === 0) throw new Error("no service zone is loaded");
    await redis.ping();
  },
  logLevel: env.LOG_LEVEL,
});
const zoneRegistry = createZoneRegistry({ pool: locationPool, log: app.log });
zonesRef = zoneRegistry;

const gps = createStreamConsumer({
  kafka,
  groupId: "location.live-projection",
  topic: LOCATION_GPS_TOPIC,
  fromBeginning: false,
  dlqTopic: `${LOCATION_GPS_TOPIC}.dlq`,
  partitionsConsumedConcurrently: intFromEnv(env, "GPS_PARTITIONS_IN_PARALLEL", 4, 1, 12),
  handleBatch: createGpsProjection({ pool: locationPool, index }),
  log: app.log,
});
const fleetPresence = createInboxConsumer({
  kafka,
  pool: locationPool,
  schema: "location",
  consumerName: "location.fleet-presence",
  topic: FLEET_TOPIC,
  dlqTopic: `${FLEET_TOPIC}.dlq`,
  accepts: Object.fromEntries(FLEET_EVENT_TYPES.map((type) => [type, [1]])),
  handle: createFleetPresenceHandler({ index }),
  log: app.log,
});
const allRideEvents = Object.fromEntries(RIDE_EVENT_TYPES.map((type) => [type, [1]]));
const rideHolds = createInboxConsumer({
  kafka,
  pool: locationPool,
  schema: "location",
  consumerName: "location.ride-presence",
  topic: RIDES_TOPIC,
  dlqTopic: `${RIDES_TOPIC}.dlq`,
  accepts: allRideEvents,
  handle: createRideHoldHandler({ index }),
  log: app.log,
});
const dispatchRequests = createInboxConsumer({
  kafka,
  pool: dispatchPool,
  schema: "dispatch",
  consumerName: "dispatch.ride-requests",
  topic: RIDES_TOPIC,
  dlqTopic: `${RIDES_TOPIC}.dlq`,
  accepts: allRideEvents,
  handle: createDispatchEventHandler({ searchDeadlineSec: config.dispatch.searchDeadlineSec }),
  log: app.log,
});

// Dispatch needs this service's signing key (ride reserve, route matrix). Without it no job is
// worked: the ride service then refuses bookings, or its backstop ends searches as
// NO_DRIVER_FOUND, which releases the card hold.
const worker = sign
  ? createDispatchWorker({
      pool: dispatchPool,
      redis,
      search,
      ride: createServiceClient({ origin: originFromEnv(env, "RIDE_URL"), audience: "ride", sign, caller: "marketplace", timeoutMs: serviceTimeoutMs }),
      routing: createServiceClient({
        origin: originFromEnv(env, "ROUTING_PRICING_URL"),
        audience: "routing-pricing",
        sign,
        caller: "marketplace",
        timeoutMs: serviceTimeoutMs,
      }),
      config,
      log: app.log,
    })
  : null;
if (!sign) app.log.warn("MARKETPLACE_SERVICE_PRIVATE_JWK is not set: dispatch is disabled");

const publishWindows = createZoneWindowPublisher({ redis, producer: connectedProducer, regions: () => zoneRegistry.regions() });

let stopped = false;
let stopRetention = () => {};
const timers: NodeJS.Timeout[] = [];
/** One run at a time per timer (no overlap when a run is slow). */
function every(ms: number, name: string, task: () => Promise<unknown>) {
  let busy = false;
  const tick = () => {
    if (busy || stopped) return;
    busy = true;
    task()
      .catch((error: unknown) => app.log.warn({ err: describeError(error) }, `${name} failed`))
      .finally(() => (busy = false));
  };
  timers.push(setInterval(tick, ms));
  tick();
}
const perRegion = (task: (regionId: string) => Promise<unknown>) => () => Promise.all(zoneRegistry.regions().map(task));
const consumerStopped = (name: string) => (error: unknown) => {
  // A consumer that cannot run must not leave a half-working service: exit and let it restart.
  app.log.fatal({ err: describeError(error), consumer: name }, "consumer stopped");
  process.exit(1);
};

async function startWhenMigrated() {
  while (!stopped && !(await storeReady().catch(() => false))) {
    await new Promise((resolve) => setTimeout(resolve, 30_000).unref());
  }
  if (stopped) return;
  await zoneRegistry.refresh().catch((error: unknown) => app.log.error({ err: describeError(error) }, "service zones not loaded"));
  const retention = [
    scheduleRetention({ pool: locationPool, schema: "location", tasks: LOCATION_RETENTION, log: app.log }),
    scheduleRetention({ pool: dispatchPool, schema: "dispatch", tasks: DISPATCH_RETENTION, log: app.log }),
  ];
  stopRetention = () => retention.forEach((stop) => stop());
  every(60_000, "zone refresh", () => zoneRegistry.refresh());
  // Fail closed until each shard is rebuilt from PostgreSQL (after a Redis loss as well).
  every(2_000, "live index rebuild", perRegion(async (regionId) => {
    const outcome = await index.ensureReady(regionId);
    if (outcome === "rebuilt") app.log.info({ shard: shardOf(regionId) }, "live index rebuilt");
  }));
  every(5_000, "live index janitor", perRegion((regionId) => index.janitor(shardOf(regionId))));
  every(60_000, "supply reconcile", perRegion((regionId) => index.reconcileSupply(shardOf(regionId))));
  every(10_000, "zone windows", () => publishWindows());
  void gps.start().catch(consumerStopped("location.live-projection"));
  void fleetPresence.start().catch(consumerStopped("location.fleet-presence"));
  void rideHolds.start().catch(consumerStopped("location.ride-presence"));
  void dispatchRequests.start().catch(consumerStopped("dispatch.ride-requests"));
  worker?.start();
}

await startService(app, intFromEnv(env, "PORT", 8085, 1, 65535), async () => {
  stopped = true;
  for (const timer of timers) clearInterval(timer);
  stopRetention();
  await worker?.stop();
  await Promise.all([gps.stop(), fleetPresence.stop(), rideHolds.stop(), dispatchRequests.stop()]);
  if (producerReady) await producer.disconnect();
  redis.disconnect();
  await Promise.all([locationPool.end(), dispatchPool.end()]);
});
void startWhenMigrated();
