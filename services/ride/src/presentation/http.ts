import {
  CancelRideSchema,
  CreateRideSchema,
  RideDetailsSchema,
  RideHistoryQuerySchema,
} from "@uber-clone/contracts";
import {
  DELEGATED_TOKEN_HEADER,
  HttpError,
  createServiceApp,
  parseBody,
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
  offer_not_current: [409, "The offer is no longer current"],
  offer_expired: [409, "The offer has expired"],
  forbidden: [403, "Not allowed"],
  idempotency_key_reused: [422, "This Idempotency-Key was used for a different request"],
  invalid_cursor: [422, "The cursor is invalid"],
  pricing_unavailable: [503, "Pricing is temporarily unavailable"],
  dispatch_unavailable: [503, "No drivers can be dispatched right now; you have not been charged"],
  payment_not_authorized: [409, "The ride's payment is not authorized"],
};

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
    if (request.url.startsWith("/v1/") && !(await deps.storeReady())) {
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

  app.get("/v1/me/rides", async (request) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const query = parseBody(RideHistoryQuerySchema, request.query ?? {});
    const page = await run(() => deps.rides.history(userId, query.limit, query.cursor));
    return { items: page.items.map(toDetails), nextCursor: page.nextCursor };
  });

  return app;
}
