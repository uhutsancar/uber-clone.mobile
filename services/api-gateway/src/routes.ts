import {
  CancelRideSchema,
  CreateRideSchema,
  DriverAvailabilityCommandSchema,
  DriverProfileSchema,
  MeSchema,
  PaymentPreparingSchema,
  PaymentSessionRequestSchema,
  PaymentSessionSchema,
  PaymentStatusSchema,
  QuoteRequestSchema,
  QuoteSchema,
  RideDetailsSchema,
  RideHistoryPageSchema,
  RideHistoryQuerySchema,
} from "@uber-clone/contracts";
import type { InternalScope, ServiceAudience } from "@uber-clone/service-kit";
import { z } from "zod";

export interface GatewayRoute {
  method: "GET" | "POST";
  /** `:name` segments are UUIDs; anything else is a 404 before any upstream call. */
  path: string;
  upstream: ServiceAudience;
  /** user: Clerk session + active local user. webhook: no JWT; the owner service verifies the provider signature. */
  auth: "user" | "webhook";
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
