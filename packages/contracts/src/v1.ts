import { z } from "zod";

/*
 * Public API v1 (gateway `/v1/*`) and the Kafka event envelope. Shared by the
 * owner services, the gateway's OpenAPI document and the mobile client, so it
 * must stay free of server-only dependencies.
 */

/** Every non-2xx JSON body (docs/spec/03 §10.1). */
export const ApiErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  requestId: z.string().optional(),
  fieldErrors: z.record(z.string(), z.array(z.string())).optional(),
});

export const UserStateSchema = z.enum(["ACTIVE", "SUSPENDED", "DELETED"]);

/** GET /v1/me */
export const MeSchema = z.object({
  id: z.uuid(),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  state: UserStateSchema,
});

export const DriverEligibilitySchema = z.enum(["PENDING", "ELIGIBLE", "SUSPENDED", "REJECTED"]);

/** GET /v1/driver/me and the result of POST /v1/driver/online|offline. */
export const DriverProfileSchema = z.object({
  driverId: z.uuid(),
  eligibility: DriverEligibilitySchema,
  online: z.boolean(),
  version: z.number().int().nonnegative(),
  vehicle: z.object({ category: z.string(), seats: z.number().int() }).nullable(),
  /** The current online session (null while offline): GPS is accepted only for it. */
  session: z.object({ sessionId: z.uuid(), generation: z.number().int().positive() }).nullable(),
});

/**
 * Body of POST /v1/driver/online|offline. Strict: any other field (for example
 * `eligibility`) is rejected, so a driver cannot assign server-owned state.
 */
export const DriverAvailabilityCommandSchema = z.strictObject({
  expectedVersion: z.number().int().nonnegative().optional(),
});

/** Integer minor units (cents for USD); never a binary float amount (docs/spec/03 §7.2). */
export const AmountMinorSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const CurrencySchema = z.string().regex(/^[A-Z]{3}$/);

export const RideCategorySchema = z.enum(["STANDARD"]);

const PlaceSchema = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  address: z.string().trim().min(1).max(500).optional(),
});

/** Body of POST /v1/quotes. The price, currency and route are always computed by the server. */
export const QuoteRequestSchema = z.strictObject({
  pickup: PlaceSchema,
  dropoff: PlaceSchema,
  category: RideCategorySchema.default("STANDARD"),
});

export const FareLineSchema = z.object({
  code: z.enum(["BASE", "DISTANCE", "TIME", "MINIMUM_FARE_ADJUSTMENT", "SURGE"]),
  amountMinor: AmountMinorSchema,
  /** SURGE only: the multiplier in thousandths (1250 = x1.25) that priced the line. */
  multiplierMilli: z.number().int().min(1001).max(10_000).optional(),
});

/** POST /v1/quotes: immutable, expires; booking needs its quoteId. The polyline is for display only. */
export const QuoteSchema = z.object({
  quoteId: z.uuid(),
  category: RideCategorySchema,
  regionId: z.string(),
  amountMinor: AmountMinorSchema,
  currency: CurrencySchema,
  breakdown: z.array(FareLineSchema),
  distanceM: z.number().int().nonnegative(),
  durationSec: z.number().int().nonnegative(),
  pricingVersion: z.string(),
  surgeVersion: z.string().nullable(),
  /** Shown to the rider with the total: 1 when the base policy priced the trip. */
  surgeMultiplier: z.number().min(1).max(10),
  expiresAt: z.iso.datetime(),
  route: z.object({ source: z.literal("google_routes"), polyline: z.string().nullable() }),
});

export const RideStateSchema = z.enum([
  "AWAITING_PAYMENT",
  "SEARCHING",
  "OFFERED",
  "DRIVER_ASSIGNED",
  "DRIVER_ARRIVING",
  "DRIVER_ARRIVED",
  "IN_PROGRESS",
  "COMPLETED",
  "CANCELLED",
  "NO_DRIVER_FOUND",
]);

const RidePlaceSchema = z.object({ lat: z.number(), lon: z.number(), address: z.string().nullable() });

/**
 * Payment states (docs/spec/04 §8.3), owned by the payment service. AUTHORIZED
 * is a card hold, not a charge: money moves only at CAPTURED. There is no
 * client-settable "paid" field anywhere.
 */
export const PaymentStateSchema = z.enum([
  "CREATED",
  "REQUIRES_ACTION",
  "AUTHORIZATION_PENDING",
  "AUTHORIZED",
  "CAPTURE_PENDING",
  "CAPTURED",
  "CANCEL_PENDING",
  "CANCELLED",
  "REFUND_PENDING",
  "PARTIALLY_REFUNDED",
  "REFUNDED",
  "FAILED",
  "UNKNOWN_RECONCILE",
]);

/** A ride as its rider sees it (GET /v1/rides/:rideId, history items, command results). */
export const RideDetailsSchema = z.object({
  rideId: z.uuid(),
  state: RideStateSchema,
  version: z.number().int().nonnegative(),
  quoteId: z.uuid(),
  category: z.string(),
  regionId: z.string(),
  pickup: RidePlaceSchema,
  dropoff: RidePlaceSchema,
  amountMinor: AmountMinorSchema,
  currency: CurrencySchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
  /** The ride's projection of its payment (null until the payment service reports one). */
  payment: z.object({ state: PaymentStateSchema, authorizedUntil: z.iso.datetime().nullable() }).nullable(),
});

/** Body of POST /v1/rides (with an Idempotency-Key header). Everything else comes from the quote. */
export const CreateRideSchema = z.strictObject({ quoteId: z.uuid() });

/** Body of POST /v1/rides/:rideId/cancel (with an Idempotency-Key header). */
export const CancelRideSchema = z.strictObject({
  expectedVersion: z.number().int().nonnegative().optional(),
  reason: z.string().trim().min(1).max(200).optional(),
});

/** Query of GET /v1/me/rides: keyset pagination with an opaque cursor. */
export const RideHistoryQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(10),
  cursor: z.string().min(1).max(200).optional(),
});

export const RideHistoryPageSchema = z.object({
  items: z.array(RideDetailsSchema),
  nextCursor: z.string().nullable(),
});

/** Body of POST /v1/rides/:rideId/payment-session: nothing; amount, currency and customer are server-owned. */
export const PaymentSessionRequestSchema = z.strictObject({});

/**
 * 200 of POST /v1/rides/:rideId/payment-session: the ride's single, stable
 * PaymentIntent. clientSecret feeds PaymentSheet and is null once there is
 * nothing left for the rider to confirm (already authorized, or closed).
 */
export const PaymentSessionSchema = z.object({
  paymentId: z.uuid(),
  rideId: z.uuid(),
  state: PaymentStateSchema,
  amountMinor: AmountMinorSchema,
  currency: CurrencySchema,
  clientSecret: z.string().min(1).nullable(),
});

/** 202 of the same route: the intent is still being created; retry after Retry-After seconds. */
export const PaymentPreparingSchema = z.object({ rideId: z.uuid(), status: z.literal("preparing") });

/** GET /v1/rides/:rideId/payment-status: server state only. */
export const PaymentStatusSchema = z.object({
  paymentId: z.uuid(),
  rideId: z.uuid(),
  state: PaymentStateSchema,
  amountMinor: AmountMinorSchema,
  currency: CurrencySchema,
  authorizedMinor: AmountMinorSchema,
  capturedMinor: AmountMinorSchema,
  refundedMinor: AmountMinorSchema,
  /** Provider decline code of the last failed attempt (e.g. card_declined); the rider may retry. */
  lastErrorCode: z.string().nullable(),
  authorizationExpiresAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime(),
});

/** A Stripe PaymentMethod id; route parameter of the saved-card routes. */
export const PaymentMethodIdSchema = z.string().regex(/^pm_[A-Za-z0-9]{8,64}$/);

/**
 * A saved card as the rider sees it. Stripe holds the card; the service
 * returns only brand, last four and expiry, never a number or fingerprint.
 */
export const SavedCardSchema = z.object({
  id: PaymentMethodIdSchema,
  brand: z.string().min(1).max(32),
  last4: z.string().regex(/^\d{4}$/),
  expMonth: z.number().int().min(1).max(12),
  expYear: z.number().int().min(2000).max(2100),
  isDefault: z.boolean(),
});

/** GET /v1/payment-methods: the rider's saved cards, default first. */
export const SavedCardListSchema = z.object({ items: z.array(SavedCardSchema) });

/** 200 of POST /v1/payment-methods/setup: a SetupIntent for PaymentSheet in setup mode. */
export const CardSetupSchema = z.object({ setupIntentClientSecret: z.string().min(1) });

/** Query of GET /v1/me/ride-stats: months back from the current one, in the rider's time zone. */
export const RideStatsQuerySchema = z.strictObject({
  months: z.coerce.number().int().min(1).max(12).default(6),
  tz: z.string().regex(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/).max(64).default("UTC"),
});

/** GET /v1/me/ride-stats: one row per month, oldest first, including empty months. */
export const RideStatsSchema = z.object({
  months: z.array(
    z.object({
      month: z.string().regex(/^\d{4}-\d{2}$/),
      trips: z.number().int().nonnegative(),
      completed: z.number().int().nonnegative(),
      /** Captured (charged) amounts per currency. */
      spent: z.array(z.object({ currency: CurrencySchema, amountMinor: AmountMinorSchema })),
    }),
  ),
});

/** Outbox/Kafka event envelope (docs/spec/03 §9.2). */
export const EventEnvelopeSchema = z.object({
  eventId: z.uuid(),
  eventType: z.string().min(1),
  schemaVersion: z.number().int().positive(),
  aggregateType: z.string().min(1),
  aggregateId: z.uuid(),
  aggregateVersion: z.number().int().nonnegative(),
  occurredAt: z.iso.datetime(),
  producer: z.string().min(1),
  correlationId: z.string().min(1),
  causationId: z.string().nullable(),
  regionId: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
});

export type ApiErrorBody = z.infer<typeof ApiErrorSchema>;
export type UserState = z.infer<typeof UserStateSchema>;
export type Me = z.infer<typeof MeSchema>;
export type DriverEligibility = z.infer<typeof DriverEligibilitySchema>;
export type DriverProfile = z.infer<typeof DriverProfileSchema>;
export type DriverAvailabilityCommand = z.infer<typeof DriverAvailabilityCommandSchema>;
export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;
export type RideCategory = z.infer<typeof RideCategorySchema>;
export type QuoteRequest = z.infer<typeof QuoteRequestSchema>;
export type FareLine = z.infer<typeof FareLineSchema>;
export type Quote = z.infer<typeof QuoteSchema>;
export type RideState = z.infer<typeof RideStateSchema>;
export type RideDetails = z.infer<typeof RideDetailsSchema>;
export type RideHistoryPage = z.infer<typeof RideHistoryPageSchema>;
export type PaymentState = z.infer<typeof PaymentStateSchema>;
export type PaymentSession = z.infer<typeof PaymentSessionSchema>;
export type PaymentStatus = z.infer<typeof PaymentStatusSchema>;
export type SavedCard = z.infer<typeof SavedCardSchema>;
export type SavedCardList = z.infer<typeof SavedCardListSchema>;
export type CardSetup = z.infer<typeof CardSetupSchema>;
export type RideStats = z.infer<typeof RideStatsSchema>;
