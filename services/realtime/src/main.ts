import { createAdapter } from "@socket.io/redis-streams-adapter";
import { IDENTITY_TOPIC, LOCATION_GPS_TOPIC, PAYMENTS_TOPIC, RIDES_TOPIC } from "@uber-clone/contracts";
import { createKafka, createStreamConsumer, describeError, kafkaBrokersFromEnv, type StreamMessage, type StreamRejection } from "@uber-clone/kafka";
import {
  createInternalTokenSigner,
  createInternalTokenVerifier,
  createServiceApp,
  createServiceClient,
  intFromEnv,
  originFromEnv,
  requireSecret,
  startService,
} from "@uber-clone/service-kit";
import { Redis, type RedisOptions } from "ioredis";

import { createRealtimeServer } from "./server.ts";

const env = process.env;
const redisOptions: RedisOptions = {
  host: env.REDIS_HOST?.trim() || "redis",
  port: intFromEnv(env, "REDIS_PORT", 6379, 1, 65535),
  username: env.REDIS_USERNAME?.trim() || "app",
  password: requireSecret(env, "REDIS_PASSWORD"),
  connectTimeout: 2_000,
};
// State and tickets: fail fast. The adapter gets its own connection (it blocks on XREAD).
const redis = new Redis({ ...redisOptions, enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 2_000 });
const adapterRedis = new Redis(redisOptions);
for (const client of [redis, adapterRedis]) {
  client.on("error", (error: Error & { code?: string }) => {
    console.error(JSON.stringify({ level: "error", service: "realtime", msg: "redis error", code: error.code ?? error.name }));
  });
}

const sign = await createInternalTokenSigner(requireSecret(env, "REALTIME_SERVICE_PRIVATE_JWK"), "realtime");
const timeoutMs = intFromEnv(env, "SERVICE_TIMEOUT_MS", 3_000, 200, 10_000);
const app = createServiceApp({
  name: "realtime",
  logLevel: env.LOG_LEVEL,
  readiness: async () => {
    await redis.ping();
  },
});

const realtime = createRealtimeServer({
  httpServer: app.server,
  redis,
  adapter: createAdapter(adapterRedis, { streamName: "rt:socket.io", maxLen: 10_000 }),
  // Tickets are minted by the gateway for audience "realtime".
  verifyTicket: await createInternalTokenVerifier(requireSecret(env, "INTERNAL_TOKEN_PUBLIC_JWK"), "realtime"),
  ride: createServiceClient({ origin: originFromEnv(env, "RIDE_URL"), audience: "ride", sign, caller: "realtime", timeoutMs }),
  marketplace: createServiceClient({ origin: originFromEnv(env, "MARKETPLACE_URL"), audience: "marketplace", sign, caller: "realtime", timeoutMs }),
  config: {
    sessionSec: intFromEnv(env, "SOCKET_SESSION_SECONDS", 900, 120, 3_600),
    maxSocketsPerUser: intFromEnv(env, "SOCKETS_PER_USER", 3, 1, 20),
    maxRideRoomsPerSocket: 4,
    maxWriteBuffer: intFromEnv(env, "SOCKET_MAX_WRITE_BUFFER", 500, 50, 10_000),
    gpsMinIntervalMs: intFromEnv(env, "TRIP_LOCATION_MIN_INTERVAL_MS", 1_000, 300, 5_000),
    staleAfterSec: intFromEnv(env, "TRIP_LOCATION_STALE_SECONDS", 30, 10, 300),
    endedRideRoomSec: intFromEnv(env, "ENDED_RIDE_ROOM_SECONDS", 600, 30, 3_600),
  },
  log: app.log,
});

const kafka = createKafka(kafkaBrokersFromEnv(env), "realtime");
// Shared groups: each event is fanned out once; the adapter delivers it to every replica's sockets.
const consumer = (groupId: string, topic: string, handleBatch: (messages: StreamMessage[]) => Promise<StreamRejection[]>, parallel = 1) =>
  createStreamConsumer({ kafka, groupId, topic, fromBeginning: false, partitionsConsumedConcurrently: parallel, handleBatch, log: app.log });
const consumers = [
  consumer("realtime.rides", RIDES_TOPIC, (messages) => realtime.handleRides(messages), 3),
  consumer("realtime.payments", PAYMENTS_TOPIC, (messages) => realtime.handlePayments(messages), 2),
  consumer("realtime.identity", IDENTITY_TOPIC, (messages) => realtime.handleIdentity(messages)),
  consumer("realtime.trip-location", LOCATION_GPS_TOPIC, (messages) => realtime.handleGps(messages), 4),
];
for (const stream of consumers) {
  void stream.start().catch((error: unknown) => {
    app.log.fatal({ err: describeError(error) }, "realtime consumer stopped");
    process.exit(1);
  });
}

let staleBusy = false;
const staleTimer = setInterval(() => {
  if (staleBusy) return;
  staleBusy = true;
  realtime
    .announceStale()
    .catch((error: unknown) => app.log.warn({ err: describeError(error) }, "stale location scan failed"))
    .finally(() => (staleBusy = false));
}, 5_000);

await startService(app, intFromEnv(env, "PORT", 8090, 1, 65535), async () => {
  clearInterval(staleTimer);
  await Promise.all(consumers.map((stream) => stream.stop()));
  await realtime.close();
  redis.disconnect();
  adapterRedis.disconnect();
});
