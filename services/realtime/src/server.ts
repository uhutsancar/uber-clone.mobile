import { createHash } from "node:crypto";
import type { Server as HttpServer } from "node:http";

import { metrics } from "@opentelemetry/api";
import {
  EventEnvelopeSchema,
  GpsTelemetrySchema,
  LocationBatchResultSchema,
  LocationBatchSchema,
  RideSubscribeSchema,
  SOCKET_EVENTS,
  type EventEnvelope,
  type GpsTelemetry,
} from "@uber-clone/contracts";
import type { StreamMessage, StreamRejection } from "@uber-clone/kafka";
import { ParticipantViewSchema, ServiceCallError, type InternalTokenVerifier, type ServiceClient } from "@uber-clone/service-kit";
import type { FastifyBaseLogger } from "fastify";
import type { Redis } from "ioredis";
import { Server, type Socket } from "socket.io";

import { createThrottle, paymentEmissions, rideEmissions, type Emission, type StateChange } from "./fanout.ts";
import { driverRoom, keys, rideRoom, userRoom } from "./rooms.ts";

export interface RealtimeConfig {
  /** A socket must present a fresh ticket (auth.refresh) within this lifetime. */
  sessionSec: number;
  maxSocketsPerUser: number;
  maxRideRoomsPerSocket: number;
  /** Packets waiting for a client before it counts as too slow and is disconnected. */
  maxWriteBuffer: number;
  gpsMinIntervalMs: number;
  /** A trip without a fix for this long gets location.stale.v1 (driver offline, app killed). */
  staleAfterSec: number;
  /** An ended ride's room stays open this long: its payment settles after the ride (capture, release, refund). */
  endedRideRoomSec: number;
}

/**
 * socket.data: plain values only. Connection state recovery persists it in
 * Redis (msgpack) when a socket drops, so timers and sets live in SocketState.
 */
interface SocketData {
  userId: string;
  driverId: string | null;
  expiresAt: number;
}

/** Per-socket runtime state of this replica (not persisted). */
interface SocketState {
  bucket: { tokens: number; at: number };
  violations: number;
  timers: NodeJS.Timeout[];
}

type Ack = (response: Record<string, unknown>) => void;

const CAPACITY = 20;
const REFILL_PER_SEC = 4;

/** Token bucket of client events per socket; repeated abuse disconnects. */
function allow(state: SocketState, cost: number, nowMs: number): boolean {
  const bucket = state.bucket;
  bucket.tokens = Math.min(CAPACITY, bucket.tokens + ((nowMs - bucket.at) / 1000) * REFILL_PER_SEC);
  bucket.at = nowMs;
  if (bucket.tokens < cost) return false;
  bucket.tokens -= cost;
  return true;
}

const ackOf = (value: unknown): Ack => (typeof value === "function" ? (value as Ack) : () => undefined);

/**
 * Socket.IO for both apps. A connection needs a gateway-issued ticket
 * (audience realtime, 30 s, single use); the user and driver ids come from it.
 * Rooms: user:<id> and driver:<id> on connect; ride:<id> only after the ride
 * service confirms the participant. Server -> client data comes from Kafka
 * through the fanout handlers; the Redis Streams adapter carries every
 * emission to the replica holding the socket.
 */
export function createRealtimeServer(deps: {
  httpServer: HttpServer;
  redis: Redis;
  adapter?: Parameters<Server["adapter"]>[0];
  verifyTicket: InternalTokenVerifier;
  ride: ServiceClient;
  marketplace: ServiceClient;
  config: RealtimeConfig;
  log: FastifyBaseLogger;
  now?: () => number;
}) {
  const { redis, config, log } = deps;
  const now = deps.now ?? Date.now;
  const io = new Server(deps.httpServer, {
    serveClient: false,
    transports: ["websocket"],
    pingInterval: 20_000,
    pingTimeout: 20_000,
    maxHttpBufferSize: 64 * 1024,
    perMessageDeflate: false,
    cors: { origin: false },
    // A short reconnect replays missed packets and rooms (Redis Streams); the ticket is still checked.
    connectionStateRecovery: { maxDisconnectionDuration: 2 * 60_000, skipMiddlewares: false },
    ...(deps.adapter ? { adapter: deps.adapter } : {}),
  });
  metrics
    .getMeter("realtime")
    .createObservableGauge("realtime.sockets", { description: "Connected sockets on this replica" })
    .addCallback((result) => result.observe(io.engine.clientsCount));

  async function claimTicket(ticket: unknown) {
    if (typeof ticket !== "string" || ticket.length > 4_096) return null;
    const claims = await deps.verifyTicket(ticket);
    if (!claims || claims.scope !== "realtime:connect" || !claims.userId) return null;
    const hash = createHash("sha256").update(ticket).digest("base64url");
    // Single use: a leaked ticket cannot open a second socket.
    if ((await redis.set(keys.ticket(hash), "1", "EX", 120, "NX")) !== "OK") return null;
    return { userId: claims.userId, driverId: claims.driverId ?? null };
  }

  const states = new WeakMap<Socket, SocketState>();

  function armSession(socket: Socket, state: SocketState) {
    const data = socket.data as SocketData;
    for (const timer of state.timers) clearTimeout(timer);
    const left = data.expiresAt - now();
    state.timers = [
      setTimeout(() => socket.emit(SOCKET_EVENTS.sessionExpiring, { expiresAt: new Date(data.expiresAt).toISOString() }), Math.max(0, left - 60_000)),
      setTimeout(() => socket.disconnect(true), Math.max(0, left)),
    ];
  }

  io.use(async (socket, next) => {
    try {
      const identity = await claimTicket(socket.handshake.auth?.ticket);
      if (!identity) return next(Object.assign(new Error("unauthorized"), { data: { code: "invalid_ticket" } }));
      const data: SocketData = { ...identity, expiresAt: now() + config.sessionSec * 1000 };
      socket.data = data;
      next();
    } catch (error) {
      log.warn({ err: (error as Error).message }, "socket handshake failed");
      next(Object.assign(new Error("unavailable"), { data: { code: "realtime_unavailable" } }));
    }
  });

  io.on("connection", (socket) => {
    const data = socket.data as SocketData;
    // Oldest sockets of this user on this replica make room (a phone that reconnected leaves a zombie behind).
    const own = io.sockets.adapter.rooms.get(userRoom(data.userId));
    if (own && own.size >= config.maxSocketsPerUser) {
      const oldest = [...own].slice(0, own.size - config.maxSocketsPerUser + 1);
      for (const id of oldest) io.sockets.sockets.get(id)?.disconnect(true);
    }
    const state: SocketState = {
      bucket: { tokens: CAPACITY, at: now() },
      violations: 0,
      timers: [],
    };
    states.set(socket, state);
    void socket.join(userRoom(data.userId));
    if (data.driverId) void socket.join(driverRoom(data.driverId));
    armSession(socket, state);

    const guard = (cost: number, ack: Ack) => {
      if (allow(state, cost, now())) return true;
      ack({ ok: false, code: "rate_limited" });
      if (++state.violations > 50) socket.disconnect(true);
      return false;
    };

    socket.on(SOCKET_EVENTS.rideSubscribe, async (body: unknown, callback: unknown) => {
      const ack = ackOf(callback);
      if (!guard(1, ack)) return;
      const parsed = RideSubscribeSchema.safeParse(body);
      if (!parsed.success) return ack({ ok: false, code: "validation_failed" });
      const { rideId } = parsed.data;
      // Counted from the socket's real rooms: a recovered socket gets them back from the adapter, an ended ride's room is left by the server.
      const joined = [...socket.rooms].filter((room) => room.startsWith("ride:")).length;
      if (!socket.rooms.has(rideRoom(rideId)) && joined >= config.maxRideRoomsPerSocket) return ack({ ok: false, code: "too_many_rides" });
      try {
        const view = await deps.ride("GET", `/internal/v1/rides/${rideId}/participant`, "rides:participant", ParticipantViewSchema, {
          requestId: `rt-${socket.id}-${now()}`,
          userId: data.userId,
          driverId: data.driverId ?? undefined,
        });
        await socket.join(rideRoom(rideId));
        // The snapshot closes any gap: the client drops events older than rideVersion.
        ack({ ok: true, snapshot: { rideId, state: view.state, rideVersion: view.version, role: view.role, serverTime: new Date(now()).toISOString() } });
      } catch (error) {
        if (error instanceof ServiceCallError && (error.status === 404 || error.status === 403)) return ack({ ok: false, code: "ride_not_found" });
        log.warn({ err: (error as Error).message }, "ride subscribe failed");
        ack({ ok: false, code: "realtime_unavailable" });
      }
    });

    socket.on(SOCKET_EVENTS.rideUnsubscribe, async (body: unknown, callback: unknown) => {
      const ack = ackOf(callback);
      const parsed = RideSubscribeSchema.safeParse(body);
      if (!parsed.success) return ack({ ok: false, code: "validation_failed" });
      await socket.leave(rideRoom(parsed.data.rideId));
      ack({ ok: true });
    });

    socket.on(SOCKET_EVENTS.authRefresh, async (body: unknown, callback: unknown) => {
      const ack = ackOf(callback);
      if (!guard(1, ack)) return;
      const identity = await claimTicket((body as { ticket?: unknown } | null)?.ticket).catch(() => null);
      if (!identity || identity.userId !== data.userId || identity.driverId !== data.driverId) return ack({ ok: false, code: "invalid_ticket" });
      data.expiresAt = now() + config.sessionSec * 1000;
      armSession(socket, state);
      ack({ ok: true, expiresAt: new Date(data.expiresAt).toISOString() });
    });

    // Driver GPS over the socket: same ingestion, session and sequence rules as the HTTP batch.
    socket.on(SOCKET_EVENTS.driverLocation, async (body: unknown, callback: unknown) => {
      const ack = ackOf(callback);
      if (!data.driverId) return ack({ ok: false, code: "not_a_driver" });
      if (!guard(2, ack)) return;
      const parsed = LocationBatchSchema.safeParse(body);
      if (!parsed.success) return ack({ ok: false, code: "validation_failed" });
      try {
        const result = await deps.marketplace("POST", "/v1/driver/location/batch", "location:ingest", LocationBatchResultSchema, {
          body: parsed.data,
          requestId: `rt-${socket.id}-${now()}`,
          userId: data.userId,
          driverId: data.driverId,
        });
        ack({ ok: true, result });
      } catch (error) {
        const failure = error as ServiceCallError;
        ack({ ok: false, code: failure.code ?? "telemetry_unavailable" });
      }
    });

    socket.on("disconnect", () => {
      for (const timer of state.timers) clearTimeout(timer);
      states.delete(socket);
    });
  });

  /** Slow consumers (a full write buffer) are cut off; they reconnect and resubscribe for a snapshot. */
  const slowCheck = setInterval(() => {
    for (const socket of io.sockets.sockets.values()) {
      const buffered = (socket.conn as unknown as { writeBuffer?: unknown[] }).writeBuffer?.length ?? 0;
      if (buffered > config.maxWriteBuffer) {
        log.warn({ buffered }, "slow socket disconnected");
        socket.disconnect(true);
      }
    }
  }, 5_000);

  /** Pending closes of ended rides' rooms (cleared on shutdown; a lost one only leaves members until they unsubscribe or disconnect). */
  const roomCloses = new Set<NodeJS.Timeout>();

  function emit(emission: Emission) {
    const target = io.to(emission.room);
    (emission.volatile ? target.volatile : target).emit(emission.event, emission.payload);
  }

  async function applyChanges(changes: StateChange[]) {
    for (const change of changes) {
      if (change.kind === "offer-open") {
        await redis.set(keys.offerDriver(change.rideId), change.driverId, "EX", 600);
      } else if (change.kind === "assign") {
        await redis
          .multi()
          .del(keys.offerDriver(change.rideId))
          .set(keys.rideOfDriver(change.driverId), change.rideId, "EX", 6 * 3600)
          .set(keys.driverOfRide(change.rideId), change.driverId, "EX", 6 * 3600)
          .zadd(keys.lastFix, now(), change.rideId)
          .exec();
      } else {
        const driverId = await redis.get(keys.driverOfRide(change.rideId));
        const transaction = redis.multi().del(keys.offerDriver(change.rideId), keys.driverOfRide(change.rideId)).zrem(keys.lastFix, change.rideId);
        await transaction.exec();
        // Only this ride's mapping: a driver already on a newer ride keeps it.
        if (driverId) await redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0", 1, keys.rideOfDriver(driverId), change.rideId);
        // The ride is over, but its payment settles afterwards (capture after completion, release or refund after a
        // cancel): the room stays open for that, then nobody keeps receiving the ride's events.
        const room = rideRoom(change.rideId);
        const close = setTimeout(() => {
          roomCloses.delete(close);
          io.in(room).socketsLeave(room);
        }, config.endedRideRoomSec * 1000);
        close.unref();
        roomCloses.add(close);
      }
    }
  }

  function envelopes(messages: StreamMessage[], rejections: StreamRejection[]): EventEnvelope[] {
    const events: EventEnvelope[] = [];
    for (const message of messages) {
      try {
        const parsed = EventEnvelopeSchema.safeParse(JSON.parse(message.value?.toString("utf8") ?? "null"));
        if (parsed.success) events.push(parsed.data);
        else rejections.push({ message, reason: "invalid_envelope" });
      } catch {
        rejections.push({ message, reason: "invalid_json" });
      }
    }
    return events;
  }

  const throttle = createThrottle(config.gpsMinIntervalMs);

  return {
    io,

    async handleRides(messages: StreamMessage[]): Promise<StreamRejection[]> {
      const rejections: StreamRejection[] = [];
      for (const event of envelopes(messages, rejections)) {
        const terminal = event.eventType === "RideCancelled" || event.eventType === "NoDriverFound";
        const offerDriver = terminal ? await redis.get(keys.offerDriver(event.aggregateId)) : null;
        const { emissions, changes } = rideEmissions(event, new Date(now()).toISOString(), offerDriver);
        // Emit before membership changes, so the final state still reaches the ride room.
        for (const emission of emissions) emit(emission);
        await applyChanges(changes);
      }
      return rejections;
    },

    async handlePayments(messages: StreamMessage[]): Promise<StreamRejection[]> {
      const rejections: StreamRejection[] = [];
      for (const event of envelopes(messages, rejections)) for (const emission of paymentEmissions(event, new Date(now()).toISOString())) emit(emission);
      return rejections;
    },

    async handleIdentity(messages: StreamMessage[]): Promise<StreamRejection[]> {
      const rejections: StreamRejection[] = [];
      for (const event of envelopes(messages, rejections)) {
        if (event.eventType === "UserDisabled") io.in(userRoom(event.aggregateId)).disconnectSockets(true);
      }
      return rejections;
    },

    /** Trip location: only drivers with an assigned ride, at most one emission per interval each. */
    async handleGps(messages: StreamMessage[]): Promise<StreamRejection[]> {
      const rejections: StreamRejection[] = [];
      const newest = new Map<string, GpsTelemetry>();
      for (const message of messages) {
        try {
          const parsed = GpsTelemetrySchema.safeParse(JSON.parse(message.value?.toString("utf8") ?? "null"));
          if (!parsed.success) {
            rejections.push({ message, reason: "invalid_telemetry" });
            continue;
          }
          const previous = newest.get(parsed.data.driverId);
          if (!previous || parsed.data.sessionGeneration > previous.sessionGeneration || (parsed.data.sessionGeneration === previous.sessionGeneration && parsed.data.sequence > previous.sequence)) {
            newest.set(parsed.data.driverId, parsed.data);
          }
        } catch {
          rejections.push({ message, reason: "invalid_json" });
        }
      }
      if (newest.size === 0) return rejections;
      const fixes = [...newest.values()];
      const rides = await redis.mget(fixes.map((fix) => keys.rideOfDriver(fix.driverId)));
      const nowMs = now();
      const touched: (string | number)[] = [];
      fixes.forEach((fix, index) => {
        const rideId = rides[index];
        if (!rideId || !throttle(fix.driverId, nowMs)) return;
        emit({
          room: rideRoom(rideId),
          event: SOCKET_EVENTS.driverLocation,
          volatile: true,
          payload: {
            rideId,
            lat: fix.latitude,
            lon: fix.longitude,
            headingDeg: fix.headingDeg,
            accuracyM: fix.accuracyM,
            sessionGeneration: fix.sessionGeneration,
            sequence: fix.sequence,
            observedAt: fix.observedAt,
            serverTime: new Date(nowMs).toISOString(),
          },
        });
        touched.push(Date.parse(fix.receivedAt), rideId);
      });
      // XX: only rides that are still tracked (an ended ride is not re-added).
      if (touched.length > 0) await redis.zadd(keys.lastFix, "XX", ...touched);
      return rejections;
    },

    /** One replica per tick tells riders whose driver stopped sending (no fake position is shown meanwhile). */
    async announceStale(): Promise<number> {
      if ((await redis.set(keys.staleLock, String(process.pid), "PX", 4_000, "NX")) !== "OK") return 0;
      const cutoff = now() - config.staleAfterSec * 1000;
      const stale = await redis.zrangebyscore(keys.lastFix, "-inf", cutoff, "WITHSCORES", "LIMIT", 0, 200);
      for (let index = 0; index < stale.length; index += 2) {
        const rideId = stale[index]!;
        const lastMs = Number(stale[index + 1]);
        emit({
          room: rideRoom(rideId),
          event: SOCKET_EVENTS.locationStale,
          payload: { rideId, lastObservedAt: new Date(lastMs).toISOString(), serverTime: new Date(now()).toISOString() },
        });
        // Announced once per gap: the next fix puts it back.
        await redis.zadd(keys.lastFix, "XX", "GT", Number.MAX_SAFE_INTEGER, rideId);
      }
      return stale.length / 2;
    },

    /**
     * Disconnects this replica's sockets and stops the adapter (its stream
     * polling and heartbeat); the HTTP server itself is closed by its owner (Fastify).
     */
    async close() {
      clearInterval(slowCheck);
      for (const timer of roomCloses) clearTimeout(timer);
      roomCloses.clear();
      for (const socket of io.sockets.sockets.values()) for (const timer of states.get(socket)?.timers ?? []) clearTimeout(timer);
      io.local.disconnectSockets(true);
      io.engine.close();
      await io.of("/").adapter.close();
    },
  };
}

export type RealtimeServer = ReturnType<typeof createRealtimeServer>;
