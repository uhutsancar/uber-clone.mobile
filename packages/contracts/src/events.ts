import { z } from "zod";

import { PaymentStateSchema, RideStateSchema } from "./v1.ts";

/*
 * Payloads of the ride <-> payment saga events (docs/spec/04 §8.1), carried
 * in the EventEnvelope. Only opaque ids, states and server-owned amounts: no
 * addresses, coordinates, card data or client secrets ever go on the bus.
 */

export const RIDES_TOPIC = "rides.lifecycle.v1";
export const PAYMENTS_TOPIC = "payments.lifecycle.v1";

/** Every event type on rides.lifecycle.v1 (consumers must accept or ignore each one explicitly). */
export const RIDE_EVENT_TYPES = [
  "RideCreated",
  "RideRequested",
  "RideCancelled",
  "DriverReserved",
  "OfferReleased",
  "DriverAssigned",
  "NoDriverFound",
  "DriverArriving",
  "DriverArrived",
  "RideStarted",
  "RideCompleted",
] as const;

export const PAYMENT_EVENT_TYPES = [
  "PaymentAuthorized",
  "PaymentFailed",
  "PaymentCancelled",
  "PaymentCaptured",
  "PaymentCaptureFailed",
  "RefundSucceeded",
] as const;

export type RideEventType = (typeof RIDE_EVENT_TYPES)[number];
export type PaymentEventType = (typeof PAYMENT_EVENT_TYPES)[number];

const AmountSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const CurrencyCodeSchema = z.string().regex(/^[A-Z]{3}$/);

/** RideCreated: a booked ride waiting for its payment authorization. */
export const RideCreatedPayloadSchema = z.object({
  rideId: z.uuid(),
  state: z.literal("AWAITING_PAYMENT"),
  riderId: z.uuid(),
  quoteId: z.uuid(),
  category: z.string().min(1),
  amountMinor: AmountSchema,
  currency: CurrencyCodeSchema,
});

/** Every other ride event: the ride and the state it moved to. */
export const RideTransitionPayloadSchema = z.object({
  rideId: z.uuid(),
  state: RideStateSchema,
  previousState: RideStateSchema.optional(),
});

/** Every payment event: the payment's state after the change and the amount the ride was quoted. */
export const PaymentEventPayloadSchema = z.object({
  paymentId: z.uuid(),
  rideId: z.uuid(),
  state: PaymentStateSchema,
  amountMinor: AmountSchema,
  currency: CurrencyCodeSchema,
  authorizedUntil: z.iso.datetime().nullable(),
  /** Machine-readable cause for PaymentFailed/PaymentCancelled/PaymentCaptureFailed. */
  reason: z.string().max(100).nullable(),
  /** RefundSucceeded only. */
  refundedMinor: z.number().int().nonnegative().optional(),
});

/**
 * RideRequested: the paid ride starts its driver search. pickupCell is the H3
 * market cell (resolution 8, about 0.7 km2) of the pickup: coarse enough for
 * supply/demand analytics, never the exact coordinates. Events written before
 * Faz 6 have no cell.
 */
export const RideRequestedPayloadSchema = RideTransitionPayloadSchema.extend({
  riderId: z.uuid(),
  category: z.string().min(1),
  regionId: z.string().min(1),
  pickupCell: z.string().regex(/^[0-9a-f]{15}$/).optional(),
});

export type RideRequestedPayload = z.infer<typeof RideRequestedPayloadSchema>;
export type RideCreatedPayload = z.infer<typeof RideCreatedPayloadSchema>;
export type RideTransitionPayload = z.infer<typeof RideTransitionPayloadSchema>;
export type PaymentEventPayload = z.infer<typeof PaymentEventPayloadSchema>;
