import {
  CancelRideSchema,
  CreateRideSchema,
  CurrentOfferSchema,
  DriverAvailabilityCommandSchema,
  DriverCurrentRideSchema,
  DriverProfileSchema,
  DriverRideCommandSchema,
  DriverRideHistoryPageSchema,
  DriverRideSchema,
  LocationBatchResultSchema,
  LocationBatchSchema,
  MeSchema,
  NearbyDriversSchema,
  NearbyQuerySchema,
  OfferResponseSchema,
  PaymentPreparingSchema,
  PaymentSessionRequestSchema,
  PaymentSessionSchema,
  PaymentStatusSchema,
  QuoteRequestSchema,
  QuoteSchema,
  RealtimeTicketSchema,
  RideDetailsSchema,
  RideHistoryPageSchema,
  RideHistoryQuerySchema,
  CardSetupSchema,
  RideStatsQuerySchema,
  RideStatsSchema,
  SavedCardListSchema,
} from "@uber-clone/contracts";
import type { InternalScope, ServiceAudience } from "@uber-clone/service-kit";
import { z } from "zod";

/** Services the gateway proxies HTTP to (realtime is reached by socket with a gateway ticket). */
export type HttpUpstream = Exclude<ServiceAudience, "realtime">;

export interface GatewayRoute {
  method: "GET" | "POST";
  /** `:name` segments are UUIDs; anything else is a 404 before any upstream call. */
  path: string;
  /** Path parameters that are not UUIDs (e.g. Stripe ids): checked against this pattern and passed upstream unchanged. */
  params?: Record<string, RegExp>;
  /** "gateway": answered by the gateway itself (realtime ticket). */
  upstream: HttpUpstream | "gateway";
  /** user: Clerk session + active local user. webhook: no JWT; the owner service verifies the provider signature. */
  auth: "user" | "webhook";
  /** driver: the gateway resolves the user's fleet driver id and signs it in (403 for non-drivers). */
  actor?: "driver";
  summary: string;
  request?: z.ZodType;
  /** Query keys passed upstream (the owner service validates them); others are dropped. */
  query?: z.ZodObject;
  response: z.ZodType;
  /** Success status (default 200). */
  status?: 200 | 201;
  /** A 202 answer the route may give instead (work still in progress; retry after Retry-After). */
  accepted?: z.ZodType;
  /** Request body limit in bytes when it differs from the gateway default (64 KiB). */
  bodyLimit?: number;
  /** Client headers passed upstream; everything else (incl. any X-User-Id) is dropped. */
  forwardHeaders?: readonly string[];
  /** A second token for one downstream call the upstream makes for this user (x-delegated-token). */
  delegate?: { audience: ServiceAudience; scope: InternalScope };
}

/**
 * The only public routes, used both for routing and for the OpenAPI document,
 * so the published list is exactly what runs. Future rows of the spec's route
 * table are added with their owner service, never as placeholders.
 */
/** Stripe PaymentMethod ids (PaymentMethodIdSchema), for path validation before any upstream call. */
const PAYMENT_METHOD_ID = /^pm_[A-Za-z0-9]{8,64}$/;

export const ROUTES: readonly GatewayRoute[] = [
  {
    method: "GET",
    path: "/v1/me",
    upstream: "identity",
    auth: "user",
    summary: "Current user's profile. The first call registers the Clerk user with the identity service.",
    response: MeSchema,
  },
  {
    method: "POST",
    path: "/v1/webhooks/clerk",
    upstream: "identity",
    auth: "webhook",
    summary: "Clerk user events (Svix signature verified by the identity service).",
    response: z.object({ received: z.literal(true) }),
    forwardHeaders: ["svix-id", "svix-timestamp", "svix-signature"],
  },
  {
    method: "GET",
    path: "/v1/driver/me",
    upstream: "driver",
    auth: "user",
    summary: "Driver profile, eligibility and online intent (403 for non-drivers).",
    response: DriverProfileSchema,
  },
  {
    method: "POST",
    path: "/v1/driver/online",
    upstream: "driver",
    auth: "user",
    summary: "Go online: approved driver with an active vehicle; optional expectedVersion; idempotent.",
    request: DriverAvailabilityCommandSchema,
    response: DriverProfileSchema,
  },
  {
    method: "POST",
    path: "/v1/driver/offline",
    upstream: "driver",
    auth: "user",
    summary: "Go offline; optional expectedVersion; idempotent.",
    request: DriverAvailabilityCommandSchema,
    response: DriverProfileSchema,
  },
  {
    method: "POST",
    path: "/v1/driver/location/batch",
    upstream: "marketplace",
    auth: "user",
    actor: "driver",
    summary:
      "Driver GPS fallback upload (1-50 fixes of the current online session). Answered after Kafka acknowledged the fixes; 503 keeps them on the device.",
    request: LocationBatchSchema,
    response: LocationBatchResultSchema,
    bodyLimit: 32 * 1024,
  },
  {
    method: "GET",
    path: "/v1/driver/offers/current",
    upstream: "ride",
    auth: "user",
    actor: "driver",
    summary: "The driver's pending offer (null when none): ride, fare, pickup estimate, fencing token and expiry.",
    response: CurrentOfferSchema,
  },
  ...(["accept", "reject"] as const).map(
    (action): GatewayRoute => ({
      method: "POST",
      path: `/v1/driver/offers/:offerId/${action}`,
      upstream: "ride",
      auth: "user",
      actor: "driver",
      summary: `${action === "accept" ? "Accept" : "Reject"} an own pending offer with its fencing token (409 when it expired or was replaced).`,
      request: OfferResponseSchema,
      response: DriverRideSchema,
    }),
  ),
  {
    method: "GET",
    path: "/v1/driver/rides/current",
    upstream: "ride",
    auth: "user",
    actor: "driver",
    summary: "The driver's accepted trip (assigned .. in progress), or null.",
    response: DriverCurrentRideSchema,
  },
  {
    method: "GET",
    path: "/v1/driver/rides",
    upstream: "ride",
    auth: "user",
    actor: "driver",
    summary: "The driver's trips and fares, newest first (keyset cursor, limit <= 50).",
    query: RideHistoryQuerySchema,
    response: DriverRideHistoryPageSchema,
  },
  ...(["arriving", "arrived", "start", "complete"] as const).map(
    (action): GatewayRoute => ({
      method: "POST",
      path: `/v1/driver/rides/:rideId/${action}`,
      upstream: "ride",
      auth: "user",
      actor: "driver",
      summary: `Trip step "${action}" by the assigned driver (versioned; start needs an authorized payment).`,
      request: DriverRideCommandSchema,
      response: DriverRideSchema,
    }),
  ),
  {
    method: "GET",
    path: "/v1/nearby-drivers",
    upstream: "marketplace",
    auth: "user",
    summary: "Fresh available drivers near a point for the map: at most 20 anonymous, ~50 m quantized markers (503 while the index rebuilds).",
    query: NearbyQuerySchema,
    response: NearbyDriversSchema,
  },
  {
    method: "POST",
    path: "/v1/realtime/ticket",
    upstream: "gateway",
    auth: "user",
    summary: "Single-use 30 s ticket for the realtime socket handshake (never the Clerk token).",
    response: RealtimeTicketSchema,
    status: 201,
  },
  {
    method: "POST",
    path: "/v1/quotes",
    upstream: "routing-pricing",
    auth: "user",
    summary: "Immutable fare quote for a real route (server-side price, expires; 503 when routing is unavailable).",
    request: QuoteRequestSchema,
    response: QuoteSchema,
    status: 201,
  },
  {
    method: "POST",
    path: "/v1/rides",
    upstream: "ride",
    auth: "user",
    summary: "Book an own, unexpired quote (Idempotency-Key required): ride in AWAITING_PAYMENT.",
    request: CreateRideSchema,
    response: RideDetailsSchema,
    status: 201,
    forwardHeaders: ["idempotency-key"],
    delegate: { audience: "routing-pricing", scope: "quotes:read" },
  },
  {
    method: "GET",
    path: "/v1/rides/:rideId",
    upstream: "ride",
    auth: "user",
    summary: "One of the caller's rides (404 for anyone else's).",
    response: RideDetailsSchema,
  },
  {
    method: "POST",
    path: "/v1/rides/:rideId/cancel",
    upstream: "ride",
    auth: "user",
    summary: "Cancel an own ride before the trip starts (Idempotency-Key required; optional expectedVersion).",
    request: CancelRideSchema,
    response: RideDetailsSchema,
    forwardHeaders: ["idempotency-key"],
  },
  {
    method: "GET",
    path: "/v1/me/rides",
    upstream: "ride",
    auth: "user",
    summary: "The caller's ride history, newest first (keyset cursor, limit <= 50).",
    query: RideHistoryQuerySchema,
    response: RideHistoryPageSchema,
  },
  {
    method: "POST",
    path: "/v1/rides/:rideId/payment-session",
    upstream: "payment",
    auth: "user",
    summary:
      "PaymentSheet parameters for an own ride: the ride's single manual-capture PaymentIntent (same one on every retry). 202 while it is being created.",
    request: PaymentSessionRequestSchema,
    response: PaymentSessionSchema,
    accepted: PaymentPreparingSchema,
  },
  {
    method: "GET",
    path: "/v1/rides/:rideId/payment-status",
    upstream: "payment",
    auth: "user",
    summary: "Server-owned payment state of an own ride (authorization is a hold; money moves only at capture).",
    response: PaymentStatusSchema,
  },
  {
    method: "GET",
    path: "/v1/payment-methods",
    upstream: "payment",
    auth: "user",
    summary: "The caller's saved cards (brand, last four, expiry; Stripe holds the card), default first.",
    response: SavedCardListSchema,
  },
  {
    method: "POST",
    path: "/v1/payment-methods/setup",
    upstream: "payment",
    auth: "user",
    summary: "A SetupIntent client secret to save a card with PaymentSheet (setup mode); the card attaches to the caller's customer.",
    request: z.strictObject({}),
    response: CardSetupSchema,
  },
  {
    method: "POST",
    path: "/v1/payment-methods/:paymentMethodId/detach",
    params: { paymentMethodId: PAYMENT_METHOD_ID },
    upstream: "payment",
    auth: "user",
    summary: "Remove an own saved card (404 for a card of another customer); answers the remaining cards.",
    request: z.strictObject({}),
    response: SavedCardListSchema,
  },
  {
    method: "POST",
    path: "/v1/payment-methods/:paymentMethodId/default",
    params: { paymentMethodId: PAYMENT_METHOD_ID },
    upstream: "payment",
    auth: "user",
    summary: "Make an own saved card the default for new bookings; answers the updated cards.",
    request: z.strictObject({}),
    response: SavedCardListSchema,
  },
  {
    method: "GET",
    path: "/v1/me/ride-stats",
    upstream: "ride",
    auth: "user",
    summary: "The caller's trips and charged amounts per month (1-12 months, in the given IANA time zone).",
    query: RideStatsQuerySchema,
    response: RideStatsSchema,
  },
  {
    method: "POST",
    path: "/v1/webhooks/stripe",
    upstream: "payment",
    auth: "webhook",
    summary: "Stripe events (raw body, Stripe-Signature verified by the payment service; 2xx only after durable storage).",
    response: z.object({ received: z.literal(true) }),
    forwardHeaders: ["stripe-signature"],
    bodyLimit: 256 * 1024,
  },
];
