import { createHash } from "node:crypto";

import {
  RIDE_EVENT_TYPES,
  RideCreatedPayloadSchema,
  RideTransitionPayloadSchema,
  type EventEnvelope,
} from "@uber-clone/contracts";
import { PermanentEventError } from "@uber-clone/kafka";
import type pg from "pg";

import { operationKey, unchargeableReason } from "../domain/payment.ts";
import * as repo from "../infrastructure/payment-repository.ts";
import { refresh, type ChangeContext } from "./state.ts";

const RIDE_PRODUCER = "ride-service";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Every ride lifecycle event at schema version 1; the ones without a payment effect are acknowledged as no-ops. */
export const RIDE_EVENTS_ACCEPTED: Record<string, readonly number[]> = Object.fromEntries(RIDE_EVENT_TYPES.map((type) => [type, [1]]));

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, event: EventEnvelope): T {
  if (event.producer !== RIDE_PRODUCER) throw new PermanentEventError("unexpected_producer");
  const result = schema.safeParse(event.payload);
  if (!result.success) throw new PermanentEventError("invalid_payload");
  if ((result.data as { rideId: string }).rideId !== event.aggregateId) throw new PermanentEventError("aggregate_mismatch");
  return result.data;
}

/**
 * Payment side of the ride saga (docs/spec/04 §8.1), run inside the inbox
 * transaction of rides.lifecycle.v1: the processed_events row, the payment
 * change, its operation (TX1) and its outbox events commit together, so a
 * redelivered event changes nothing twice. No provider call happens here.
 */
export async function handleRideEvent(client: pg.PoolClient, event: EventEnvelope): Promise<void> {
  const context: ChangeContext = { correlationId: event.correlationId, causationId: event.eventId };
  switch (event.eventType) {
    case "RideCreated":
      return onRideCreated(client, event, context);
    case "RideCancelled":
    case "NoDriverFound":
      return onRideEndedBeforeTrip(client, event, context);
    case "RideCompleted":
      return onRideCompleted(client, event, context);
    default:
      return;
  }
}

/** A booked ride: one payment for the quoted amount and its intent-create operation. */
async function onRideCreated(client: pg.PoolClient, event: EventEnvelope, context: ChangeContext) {
  const ride = parse(RideCreatedPayloadSchema, event);
  const payment = await repo.insertPayment(client, {
    rideId: ride.rideId,
    userId: ride.riderId,
    quoteId: ride.quoteId,
    amountMinor: ride.amountMinor,
    currency: ride.currency,
  });
  if (!payment) return;
  const unchargeable = unchargeableReason(payment.amountMinor, payment.currency);
  if (unchargeable) {
    await refresh(client, payment, { state: "FAILED", lastErrorCode: unchargeable }, { ...context, reason: unchargeable });
    return;
  }
  await repo.insertOperation(client, {
    paymentId: payment.id,
    operation: "AUTHORIZE",
    operationKey: operationKey.intent(payment.id, payment.intentAttempt),
    requestHash: hash({ paymentId: payment.id, rideId: payment.rideId, amountMinor: payment.amountMinor, currency: payment.currency, captureMethod: "manual" }),
    amountMinor: payment.amountMinor,
  });
}

/**
 * Cancelled or no driver before the trip: release the hold. An intent that
 * was never requested is closed locally; otherwise a CANCEL operation runs
 * against the provider (it waits for an in-flight create to resolve).
 */
async function onRideEndedBeforeTrip(client: pg.PoolClient, event: EventEnvelope, context: ChangeContext) {
  const ride = parse(RideTransitionPayloadSchema, event);
  if (ride.state !== "CANCELLED" && ride.state !== "NO_DRIVER_FOUND") throw new PermanentEventError("state_mismatch");
  const payment = await repo.findPaymentByRide(client, ride.rideId, true);
  if (!payment || payment.state === "CANCELLED" || payment.state === "FAILED") return;
  const reason = ride.state === "NO_DRIVER_FOUND" ? "no_driver_found" : "ride_cancelled";
  if (payment.providerStatus === "succeeded") {
    // Money already moved: a refund is an explicit operator decision, never automatic here.
    await refresh(client, payment, { reviewReason: `${reason}_after_capture` }, context);
    return;
  }
  const operations = await repo.operationsOf(client, payment.id, true);
  const authorize = operations.find((operation) => operation.operation === "AUTHORIZE");
  if (!payment.providerIntentId && authorize?.state === "PENDING" && authorize.attempts === 0) {
    await repo.settleOperation(client, authorize.id, { state: "FAILED", lastError: "cancelled_before_attempt" });
    await refresh(client, payment, { state: "CANCELLED" }, { ...context, reason });
    return;
  }
  await repo.insertOperation(client, {
    paymentId: payment.id,
    operation: "CANCEL",
    operationKey: operationKey.cancel(payment.id),
    requestHash: hash({ paymentId: payment.id, cancellationReason: "abandoned" }),
  });
  await refresh(client, payment, {}, { ...context, reason });
}

/** A verified completion from the ride service: capture the upfront quoted amount once. */
async function onRideCompleted(client: pg.PoolClient, event: EventEnvelope, context: ChangeContext) {
  const ride = parse(RideTransitionPayloadSchema, event);
  if (ride.state !== "COMPLETED") throw new PermanentEventError("state_mismatch");
  const payment = await repo.findPaymentByRide(client, ride.rideId, true);
  if (!payment) throw new PermanentEventError("payment_missing");
  if (payment.providerStatus === "succeeded") return;
  await repo.insertOperation(client, {
    paymentId: payment.id,
    operation: "CAPTURE",
    operationKey: operationKey.capture(payment.id),
    requestHash: hash({ paymentId: payment.id, amountToCapture: payment.amountMinor, currency: payment.currency }),
    amountMinor: payment.amountMinor,
  });
  await refresh(client, payment, {}, context);
}
