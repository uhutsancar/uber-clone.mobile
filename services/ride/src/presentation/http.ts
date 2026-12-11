import {
  CancelRideSchema,
  CreateRideSchema,
  DriverOfferSchema,
  DriverRideCommandSchema,
  DriverRideSchema,
  OfferResponseSchema,
  RideDetailsSchema,
  RideHistoryQuerySchema,
  RideStatsQuerySchema,
} from "@uber-clone/contracts";
import {
  DELEGATED_TOKEN_HEADER,
  DispatchContextSchema,
  HttpError,
  ParticipantViewSchema,
  ReserveCommandSchema,
  ReserveResultSchema,
  SearchExhaustedCommandSchema,
  createServiceApp,
  parseBody,
  requireDriver,
  requireInternalAuth,
  requireUser,
  type InternalTokenVerifier,
} from "@uber-clone/service-kit";
import type { FastifyRequest } from "fastify";
import { z } from "zod";

import { RideFailure, type RideFailureCode, type RideService } from "../application/rides.ts";
import type { RideRecord } from "../infrastructure/ride-repository.ts";

export interface RideAppDeps {
  rides: RideService;
  verifyInternal: InternalTokenVerifier;
  /** Marketplace (dispatch) service tokens; null: the dispatch commands answer 401. */
  verifyDispatch?: InternalTokenVerifier | null;
  /** Realtime gateway service tokens (ride room checks); null: 401. */
  verifyRealtime?: InternalTokenVerifier | null;
  /** false while the rides schema is not migrated: public routes answer 503 instead of failing on SQL. */
  storeReady: () => Promise<boolean>;
  ready?: () => Promise<void>;
  logLevel?: string;
}

const FAILURES: Record<RideFailureCode, [number, string]> = {
  quote_not_found: [404, "Quote not found"],
  ride_not_found: [404, "Ride not found"],
  quote_expired: [409, "The quote has expired; request a new one"],
  quote_already_used: [409, "This quote has already been booked"],
  active_ride_exists: [409, "You already have a ride in progress"],
  invalid_transition: [409, "The ride cannot do that in its current state"],
  version_conflict: [409, "The ride changed; reload and retry"],
  request_in_progress: [409, "The same request is still being processed"],
  driver_unavailable: [409, "The driver is already held for another ride"],
  driver_not_available: [409, "The driver is offline or not approved to drive"],
  offer_not_current: [409, "The offer is no longer current"],
  offer_expired: [409, "The offer has expired"],
  forbidden: [403, "Not allowed"],
  idempotency_key_reused: [422, "This Idempotency-Key was used for a different request"],
  invalid_cursor: [422, "The cursor is invalid"],
  invalid_time_zone: [422, "The time zone is not recognized"],
  pricing_unavailable: [503, "Pricing is temporarily unavailable"],
  dispatch_unavailable: [503, "No drivers can be dispatched right now; you have not been charged"],
  payment_not_authorized: [409, "The ride's payment is not authorized"],
  stale_fencing_token: [409, "This offer was replaced by a newer one"],
};

const DRIVER_ACTIONS = { arriving: "DRIVER_ARRIVING", arrived: "DRIVER_ARRIVED", start: "START", complete: "COMPLETE" } as const;

const toDriverRide = (ride: RideRecord) =>
  DriverRideSchema.parse({
    rideId: ride.id,
    state: ride.state,
    version: ride.version,
    category: ride.category,
    pickup: ride.pickup,
    dropoff: ride.dropoff,
    amountMinor: ride.amountMinor,
    currency: ride.currency,
    paymentState: ride.payment?.state ?? null,
    createdAt: ride.createdAt.toISOString(),
    updatedAt: ride.updatedAt.toISOString(),
    completedAt: ride.completedAt?.toISOString() ?? null,
  });

const NO_CREDENTIALS = () => new HttpError(401, "unauthenticated", "Missing or invalid service credentials");

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/;
const isUuid = (value: string) => z.uuid().safeParse(value).success;

function idempotencyKey(request: FastifyRequest): string {
  const value = request.headers["idempotency-key"];
  if (typeof value === "string" && IDEMPOTENCY_KEY.test(value)) return value;
  throw new HttpError(422, "validation_failed", "An Idempotency-Key header is required", {
    fieldErrors: { "Idempotency-Key": ["8-128 characters: letters, digits, _ or -"] },
  });
}

const toDetails = (ride: RideRecord) =>
  RideDetailsSchema.parse({
    rideId: ride.id,
    state: ride.state,
    version: ride.version,
    quoteId: ride.quoteId,
    category: ride.category,
    regionId: ride.regionId,
    pickup: ride.pickup,
    dropoff: ride.dropoff,
    amountMinor: ride.amountMinor,
    currency: ride.currency,
    createdAt: ride.createdAt.toISOString(),
    updatedAt: ride.updatedAt.toISOString(),
    completedAt: ride.completedAt?.toISOString() ?? null,
    payment: ride.payment
      ? { state: ride.payment.state, authorizedUntil: ride.payment.authorizedUntil?.toISOString() ?? null }
      : null,
  });

async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof RideFailure)) throw error;
    const [status, message] = FAILURES[error.code];
    const retryAfter = error.code === "dispatch_unavailable" ? "60" : "5";
    throw new HttpError(status, error.code, message, status === 503 ? { headers: { "retry-after": retryAfter } } : {});
  }
}

export function buildRideApp(deps: RideAppDeps) {
  const app = createServiceApp({ name: "ride", logLevel: deps.logLevel, readiness: deps.ready });

  app.addHook("onRequest", async (request) => {
    if ((request.url.startsWith("/v1/") || request.url.startsWith("/internal/")) && !(await deps.storeReady())) {
      throw new HttpError(503, "rides_unavailable", "Rides are temporarily unavailable", { headers: { "retry-after": "30" } });
    }
  });

  app.post("/v1/rides", async (request, reply) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const key = idempotencyKey(request);
    const body = parseBody(CreateRideSchema, request.body ?? {});
    const delegated = request.headers[DELEGATED_TOKEN_HEADER];
    if (typeof delegated !== "string") throw new HttpError(401, "unauthenticated", "Missing or invalid service credentials");
    const result = await run(() =>
      deps.rides.create(userId, { quoteId: body.quoteId, idempotencyKey: key, delegatedToken: delegated, correlationId: request.id }),
    );
    if (result.replayed) reply.header("idempotent-replayed", "true");
    return reply.code(201).send(toDetails(result.ride));
  });

  app.get<{ Params: { rideId: string } }>("/v1/rides/:rideId", async (request) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const ride = isUuid(request.params.rideId) ? await deps.rides.get(userId, request.params.rideId) : null;
    if (!ride) throw new HttpError(404, "ride_not_found", "Ride not found");
    return toDetails(ride);
  });

  app.post<{ Params: { rideId: string } }>("/v1/rides/:rideId/cancel", async (request, reply) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    if (!isUuid(request.params.rideId)) throw new HttpError(404, "ride_not_found", "Ride not found");
    const key = idempotencyKey(request);
    const body = parseBody(CancelRideSchema, request.body ?? {});
    const result = await run(() =>
      deps.rides.cancel(userId, request.params.rideId, { ...body, idempotencyKey: key, correlationId: request.id }),
    );
    if (result.replayed) reply.header("idempotent-replayed", "true");
    return toDetails(result.ride);
  });

  app.get("/v1/me/ride-stats", async (request, reply) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const query = parseBody(RideStatsQuerySchema, request.query ?? {});
    reply.header("cache-control", "no-store");
    return run(() => deps.rides.stats(userId, query.months, query.tz));
  });

  app.get("/v1/me/rides", async (request) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const query = parseBody(RideHistoryQuerySchema, request.query ?? {});
    const page = await run(() => deps.rides.history(userId, query.limit, query.cursor));
    return { items: page.items.map(toDetails), nextCursor: page.nextCursor };
  });

  // --- Driver routes (gateway token with the resolved driver id) ---

  app.get("/v1/driver/offers/current", async (request) => {
    const { driverId } = await requireDriver(request, deps.verifyInternal);
    const current = await deps.rides.currentOffer(driverId);
    if (!current) return { offer: null };
    return {
      offer: DriverOfferSchema.parse({
        offerId: current.offer.id,
        rideId: current.ride.id,
        rideVersion: current.ride.version,
        fencingToken: current.fencingToken,
        expiresAt: current.offer.expiresAt.toISOString(),
        serverTime: new Date().toISOString(),
        category: current.ride.category,
        pickup: current.ride.pickup,
        dropoff: current.ride.dropoff,
        amountMinor: current.ride.amountMinor,
        currency: current.ride.currency,
        pickupEtaSec: current.offer.pickupEtaSec,
        pickupDistanceM: current.offer.pickupDistanceM,
      }),
    };
  });

  app.post<{ Params: { offerId: string; action: string } }>("/v1/driver/offers/:offerId/:action", async (request) => {
    const { driverId } = await requireDriver(request, deps.verifyInternal);
    const { offerId, action } = request.params;
    if (!isUuid(offerId) || (action !== "accept" && action !== "reject")) throw new HttpError(404, "not_found", "Route not found");
    const { fencingToken } = parseBody(OfferResponseSchema, request.body ?? {});
    const ride = await run(() =>
      action === "accept"
        ? deps.rides.acceptOffer(offerId, driverId, request.id, fencingToken)
        : deps.rides.releaseOffer(offerId, { kind: "DECLINED", driverId, fencingToken }, request.id),
    );
    return toDriverRide(ride);
  });

  app.get("/v1/driver/rides/current", async (request) => {
    const { driverId } = await requireDriver(request, deps.verifyInternal);
    const ride = await deps.rides.currentRide(driverId);
    return { ride: ride ? toDriverRide(ride) : null };
  });

  app.get("/v1/driver/rides", async (request) => {
    const { driverId } = await requireDriver(request, deps.verifyInternal);
    const query = parseBody(RideHistoryQuerySchema, request.query ?? {});
    const page = await run(() => deps.rides.driverHistory(driverId, query.limit, query.cursor));
    return { items: page.items.map(toDriverRide), nextCursor: page.nextCursor };
  });

  app.post<{ Params: { rideId: string; action: string } }>("/v1/driver/rides/:rideId/:action", async (request) => {
    const { driverId } = await requireDriver(request, deps.verifyInternal);
    const command = DRIVER_ACTIONS[request.params.action as keyof typeof DRIVER_ACTIONS];
    if (!isUuid(request.params.rideId) || !command) throw new HttpError(404, "not_found", "Route not found");
    const { expectedVersion } = parseBody(DriverRideCommandSchema, request.body ?? {});
    const ride = await run(() => deps.rides.advance(request.params.rideId, driverId, command, expectedVersion, request.id));
    return toDriverRide(ride);
  });

  // --- Internal: dispatch (marketplace) and realtime room checks ---

  async function requireService(request: FastifyRequest, verify: InternalTokenVerifier | null | undefined, scope: "rides:dispatch" | "rides:participant") {
    if (!verify) throw NO_CREDENTIALS();
    return requireInternalAuth(request, verify, scope);
  }

  app.get<{ Params: { rideId: string } }>("/internal/v1/rides/:rideId/dispatch-context", async (request) => {
    await requireService(request, deps.verifyDispatch, "rides:dispatch");
    const ride = isUuid(request.params.rideId) ? await deps.rides.dispatchContext(request.params.rideId) : null;
    if (!ride) throw new HttpError(404, "ride_not_found", "Ride not found");
    return DispatchContextSchema.parse({
      rideId: ride.id,
      state: ride.state,
      version: ride.version,
      regionId: ride.regionId,
      category: ride.category,
      pickup: { lat: ride.pickup.lat, lon: ride.pickup.lon },
      searchStartedAt: ride.searchStartedAt?.toISOString() ?? null,
    });
  });

  app.post<{ Params: { rideId: string } }>("/internal/v1/rides/:rideId/reserve", async (request, reply) => {
    await requireService(request, deps.verifyDispatch, "rides:dispatch");
    if (!isUuid(request.params.rideId)) throw new HttpError(404, "ride_not_found", "Ride not found");
    const command = parseBody(ReserveCommandSchema, request.body ?? {});
    const estimate = { pickupEtaSec: command.pickupEtaSec, pickupDistanceM: command.pickupDistanceM };
    const result = await run(() => deps.rides.reserve(request.params.rideId, command.driverId, request.id, command.commandKey, estimate));
    return reply.code(201).send(
      ReserveResultSchema.parse({
        offerId: result.offerId,
        expiresAt: result.expiresAt.toISOString(),
        rideVersion: result.ride.version,
        fencingToken: Math.max(0, result.fencingToken),
      }),
    );
  });

  app.post<{ Params: { rideId: string } }>("/internal/v1/rides/:rideId/no-driver", async (request) => {
    await requireService(request, deps.verifyDispatch, "rides:dispatch");
    if (!isUuid(request.params.rideId)) throw new HttpError(404, "ride_not_found", "Ride not found");
    const { reason } = parseBody(SearchExhaustedCommandSchema, request.body ?? {});
    const ride = await run(() => deps.rides.exhaustSearch(request.params.rideId, reason, request.id));
    return { rideId: ride.id, state: ride.state, version: ride.version };
  });

  app.get<{ Params: { rideId: string } }>("/internal/v1/rides/:rideId/participant", async (request) => {
    // The socket's user and driver ids travel in the realtime service's signed token, not in the URL.
    const claims = await requireService(request, deps.verifyRealtime, "rides:participant");
    const view = isUuid(request.params.rideId) ? await deps.rides.participant(request.params.rideId, claims.userId, claims.driverId) : null;
    if (!view) throw new HttpError(404, "ride_not_found", "Ride not found");
    return ParticipantViewSchema.parse({
      role: view.role,
      rideId: view.ride.id,
      state: view.ride.state,
      version: view.ride.version,
      assignedDriverId: view.ride.assignedDriverId,
      updatedAt: view.ride.updatedAt.toISOString(),
    });
  });

  return app;
}
