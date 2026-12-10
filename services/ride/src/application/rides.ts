import { createHash } from "node:crypto";

import { PaymentEventPayloadSchema, RIDES_TOPIC, type EventEnvelope } from "@uber-clone/contracts";
import { appendOutboxEvent, withTransaction } from "@uber-clone/db";
import { PermanentEventError } from "@uber-clone/kafka";
import type pg from "pg";

import { RULES, decideTransition, paymentAllowsStart, type ActorType, type RideCommand, type TransitionDecision } from "../domain/ride.ts";
import { PricingUnavailableError, type PricingClient } from "../infrastructure/pricing-client.ts";
import * as rides from "../infrastructure/ride-repository.ts";
import type { RideRecord } from "../infrastructure/ride-repository.ts";
import { decodeCursor, encodeCursor } from "./history-cursor.ts";

export type RideFailureCode =
  | "quote_not_found"
  | "quote_expired"
  | "quote_already_used"
  | "active_ride_exists"
  | "ride_not_found"
  | "invalid_transition"
  | "version_conflict"
  | "forbidden"
  | "idempotency_key_reused"
  | "request_in_progress"
  | "pricing_unavailable"
  | "driver_unavailable"
  | "offer_not_current"
  | "offer_expired"
  | "invalid_cursor"
  | "dispatch_unavailable"
  | "payment_not_authorized";

/** An expected rejection. Thrown inside a transaction it also rolls the transaction back. */
export class RideFailure extends Error {
  override name = "RideFailure";
  readonly code: RideFailureCode;
  constructor(code: RideFailureCode) {
    super(code);
    this.code = code;
  }
}

interface Actor {
  type: ActorType;
  id?: string;
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function uniqueViolation(error: unknown): RideFailure | null {
  const { code, constraint } = error as { code?: string; constraint?: string };
  if (code !== "23505") return null;
  if (constraint === "rides_quote_id_key") return new RideFailure("quote_already_used");
  if (constraint === "rides_one_live_request_per_rider") return new RideFailure("active_ride_exists");
  if (constraint?.startsWith("active_assignments_")) return new RideFailure("driver_unavailable");
  return null;
}

function decided(decision: TransitionDecision): asserts decision is Exclude<TransitionDecision, { kind: "rejected" }> {
  if (decision.kind === "rejected") throw new RideFailure(decision.reason);
}

export interface RideServiceDeps {
  pool: pg.Pool;
  pricing: PricingClient;
  /**
   * Whether a booked ride can reach a driver. Without a dispatcher (before
   * Faz 5) booking answers 503 dispatch_unavailable, so no card hold is ever
   * started for a ride nobody can serve (docs/spec/04 session limits). Only an
   * explicit Sandbox smoke or test profile sets it.
   */
  dispatchAvailable: boolean;
  offerTtlSeconds?: number;
  now?: () => Date;
}

/** Pre-trip states that a failed or cancelled payment cancels. */
const CANCELLABLE_BY_PAYMENT = new Set(RULES.CANCEL.from);

export function createRideService(deps: RideServiceDeps) {
  const offerTtlSeconds = deps.offerTtlSeconds ?? 20;
  const now = deps.now ?? (() => new Date());

  async function emit(client: pg.ClientBase, ride: RideRecord, eventType: string, payload: Record<string, unknown>, correlationId: string) {
    // Only ids and states on the bus: no addresses, coordinates or free text.
    await appendOutboxEvent(client, "rides", {
      eventType,
      aggregateType: "ride",
      aggregateId: ride.id,
      aggregateVersion: ride.version,
      topic: RIDES_TOPIC,
      partitionKey: ride.id,
      producer: "ride-service",
      correlationId,
      regionId: ride.regionId,
      payload: { rideId: ride.id, state: ride.state, ...payload },
    });
  }

  /** New version + history row + lifecycle event, all on the caller's transaction. */
  async function record(
    client: pg.ClientBase,
    ride: RideRecord,
    decision: { to: RideRecord["state"]; event: string },
    actor: Actor,
    correlationId: string,
    extra: { assignedDriverId?: string; reason?: string; payload?: Record<string, unknown> } = {},
  ): Promise<RideRecord> {
    const updated = await rides.transition(client, ride.id, decision.to, extra.assignedDriverId);
    await rides.appendHistory(client, updated, ride.state, actor, extra.reason);
    await emit(client, updated, decision.event, { previousState: ride.state, ...extra.payload }, correlationId);
    return updated;
  }

  async function replay(db: pg.Pool | pg.ClientBase, stored: rides.IdempotencyRecord, requestHash: string) {
    if (stored.requestHash !== requestHash) throw new RideFailure("idempotency_key_reused");
    if (stored.status !== "COMPLETED" || !stored.resourceId) throw new RideFailure("request_in_progress");
    const ride = await rides.findRide(db, stored.resourceId);
    if (!ride) throw new RideFailure("ride_not_found");
    return { ride, replayed: true };
  }

  async function lockOwnRide(client: pg.ClientBase, rideId: string, riderId: string) {
    const ride = await rides.findRide(client, rideId, true);
    // Someone else's ride is reported as missing (no existence leak).
    if (!ride || ride.riderId !== riderId) throw new RideFailure("ride_not_found");
    return ride;
  }

  /** Locks the ride first, then its offer (one lock order for every offer command). */
  async function lockOffer(client: pg.ClientBase, offerId: string) {
    const offer = await rides.findOffer(client, offerId);
    if (!offer) throw new RideFailure("offer_not_current");
    const ride = (await rides.findRide(client, offer.rideId, true))!;
    return { ride, offer: (await rides.findOffer(client, offerId, true))! };
  }

  return {
    /**
     * Rider books a quote (POST /v1/rides). The quote is read outside the
     * transaction; then key, ride, history and RideCreated commit together.
     * One quote books one ride; a rider has at most one live ride; the same
     * Idempotency-Key returns the same ride.
     */
    async create(riderId: string, input: { quoteId: string; idempotencyKey: string; delegatedToken: string; correlationId: string }) {
      const operation = "ride.create";
      const requestHash = hash({ quoteId: input.quoteId });
      const stored = await rides.findIdempotency(deps.pool, riderId, operation, input.idempotencyKey);
      if (stored) return replay(deps.pool, stored, requestHash);
      if (!deps.dispatchAvailable) throw new RideFailure("dispatch_unavailable");

      let quote;
      try {
        quote = await deps.pricing.fetchQuote(input.quoteId, input.delegatedToken, input.correlationId);
      } catch (error) {
        if (error instanceof PricingUnavailableError) throw new RideFailure("pricing_unavailable");
        throw error;
      }
      if (!quote || quote.riderId !== riderId) throw new RideFailure("quote_not_found");
      if (Date.parse(quote.expiresAt) <= Date.now()) throw new RideFailure("quote_expired");

      return withTransaction(deps.pool, async (client) => {
        if (!(await rides.claimIdempotency(client, riderId, operation, input.idempotencyKey, requestHash))) {
          return replay(client, (await rides.findIdempotency(client, riderId, operation, input.idempotencyKey))!, requestHash);
        }
        let ride: RideRecord;
        try {
          ride = await rides.insertRide(client, riderId, quote);
        } catch (error) {
          throw uniqueViolation(error) ?? error;
        }
        await rides.appendHistory(client, ride, null, { type: "RIDER", id: riderId });
        await emit(
          client,
          ride,
          "RideCreated",
          { riderId, quoteId: ride.quoteId, category: ride.category, amountMinor: ride.amountMinor, currency: ride.currency },
          input.correlationId,
        );
        await rides.completeIdempotency(client, riderId, operation, input.idempotencyKey, 201, ride.id);
        return { ride, replayed: false };
      });
    },

    async get(riderId: string, rideId: string): Promise<RideRecord | null> {
      const ride = await rides.findRide(deps.pool, rideId);
      return ride && ride.riderId === riderId ? ride : null;
    },

    /** Rider cancel (POST /v1/rides/:id/cancel): releases any held driver and pending offer in the same transaction. */
    async cancel(
      riderId: string,
      rideId: string,
      input: { expectedVersion?: number; reason?: string; idempotencyKey: string; correlationId: string },
    ) {
      const operation = "ride.cancel";
      const requestHash = hash({ rideId, expectedVersion: input.expectedVersion ?? null, reason: input.reason ?? null });
      const stored = await rides.findIdempotency(deps.pool, riderId, operation, input.idempotencyKey);
      if (stored) return replay(deps.pool, stored, requestHash);

      return withTransaction(deps.pool, async (client) => {
        if (!(await rides.claimIdempotency(client, riderId, operation, input.idempotencyKey, requestHash))) {
          return replay(client, (await rides.findIdempotency(client, riderId, operation, input.idempotencyKey))!, requestHash);
        }
        const ride = await lockOwnRide(client, rideId, riderId);
        const decision = decideTransition(ride, "CANCEL", "RIDER", input.expectedVersion);
        decided(decision);
        let result = ride;
        if (decision.kind === "apply") {
          result = await record(client, ride, decision, { type: "RIDER", id: riderId }, input.correlationId, { reason: input.reason });
          await rides.releaseAssignment(client, ride.id);
          await rides.cancelPendingOffers(client, ride.id);
        }
        await rides.completeIdempotency(client, riderId, operation, input.idempotencyKey, 200, ride.id);
        return { ride: result, replayed: false };
      });
    },

    /** GET /v1/me/rides: newest first, keyset pagination over (created_at, id). */
    async history(riderId: string, limit: number, cursor?: string) {
      const after = cursor === undefined ? null : decodeCursor(cursor);
      if (cursor !== undefined && !after) throw new RideFailure("invalid_cursor");
      const page = await rides.listForRider(deps.pool, riderId, after, limit + 1);
      const items = page.slice(0, limit);
      const last = items.at(-1);
      return { items, nextCursor: page.length > limit && last ? encodeCursor({ position: last.position, id: last.id }) : null };
    },

    /**
     * Dispatch command (Faz 5 worker): SEARCHING -> OFFERED. The hold is a row
     * in active_assignments, unique per driver and per rider, so a driver can
     * never be held for two live rides at once.
     */
    async reserve(rideId: string, driverId: string, correlationId: string) {
      return withTransaction(deps.pool, async (client) => {
        const ride = await rides.findRide(client, rideId, true);
        if (!ride) throw new RideFailure("ride_not_found");
        const decision = decideTransition(ride, "RESERVE", "SYSTEM");
        decided(decision);
        if (decision.kind !== "apply") throw new RideFailure("invalid_transition");
        const offer = await rides.insertOffer(client, ride.id, driverId, offerTtlSeconds);
        try {
          await rides.insertAssignment(client, {
            rideId: ride.id,
            driverId,
            riderId: ride.riderId,
            offerId: offer.offerId,
            leaseUntil: offer.expiresAt,
            fencingToken: ride.version + 1,
          });
        } catch (error) {
          throw uniqueViolation(error) ?? error;
        }
        const updated = await record(client, ride, decision, { type: "SYSTEM" }, correlationId, {
          payload: { driverId, offerId: offer.offerId, offerExpiresAt: offer.expiresAt.toISOString() },
        });
        return { ride: updated, offerId: offer.offerId, expiresAt: offer.expiresAt };
      });
    },

    /** Driver accepts the current, unexpired offer made to them: OFFERED -> DRIVER_ASSIGNED. Repeating it is safe. */
    async acceptOffer(offerId: string, driverId: string, correlationId: string) {
      return withTransaction(deps.pool, async (client) => {
        const { ride, offer } = await lockOffer(client, offerId);
        if (offer.driverId !== driverId) throw new RideFailure("offer_not_current");
        if (offer.state === "ACCEPTED" && ride.assignedDriverId === driverId) return ride;
        const assignment = await rides.findAssignment(client, ride.id);
        if (offer.state !== "PENDING" || assignment?.offerId !== offerId) throw new RideFailure("offer_not_current");
        if (offer.expired) throw new RideFailure("offer_expired");
        const decision = decideTransition(ride, "ACCEPT_OFFER", "DRIVER");
        decided(decision);
        if (decision.kind !== "apply") throw new RideFailure("invalid_transition");
        await rides.setOfferState(client, offerId, "ACCEPTED");
        const updated = await record(client, ride, decision, { type: "DRIVER", id: driverId }, correlationId, {
          assignedDriverId: driverId,
          payload: { driverId, offerId },
        });
        await rides.updateAssignment(client, ride.id, "ACCEPTED", updated.version);
        return updated;
      });
    },

    /** Driver declines, or the dispatcher expires an offer: OFFERED -> SEARCHING and the driver is free again. */
    async releaseOffer(offerId: string, outcome: { kind: "DECLINED"; driverId: string } | { kind: "EXPIRED" }, correlationId: string) {
      return withTransaction(deps.pool, async (client) => {
        const { ride, offer } = await lockOffer(client, offerId);
        if (outcome.kind === "DECLINED" && offer.driverId !== outcome.driverId) throw new RideFailure("offer_not_current");
        if (offer.state === outcome.kind) return ride;
        if (offer.state !== "PENDING") throw new RideFailure("offer_not_current");
        if (outcome.kind === "EXPIRED" && !offer.expired) throw new RideFailure("invalid_transition");
        const actor: Actor = outcome.kind === "DECLINED" ? { type: "DRIVER", id: outcome.driverId } : { type: "SYSTEM" };
        const decision = decideTransition(ride, "RELEASE_OFFER", actor.type);
        decided(decision);
        if (decision.kind !== "apply") throw new RideFailure("invalid_transition");
        await rides.setOfferState(client, offerId, outcome.kind);
        await rides.releaseAssignment(client, ride.id);
        return record(client, ride, decision, actor, correlationId, {
          payload: { driverId: offer.driverId, offerId, outcome: outcome.kind },
        });
      });
    },

    /**
     * Assigned driver moves the trip forward. START keeps the assignment (now
     * IN_PROGRESS) and needs a valid, not soon expiring payment authorization
     * in the ride's projection; COMPLETE releases the assignment, and its
     * RideCompleted event is what the payment service captures on.
     */
    async advance(
      rideId: string,
      driverId: string,
      command: Extract<RideCommand, "DRIVER_ARRIVING" | "DRIVER_ARRIVED" | "START" | "COMPLETE">,
      expectedVersion: number | undefined,
      correlationId: string,
    ) {
      return withTransaction(deps.pool, async (client) => {
        const ride = await rides.findRide(client, rideId, true);
        if (!ride || ride.assignedDriverId !== driverId) throw new RideFailure("ride_not_found");
        const decision = decideTransition(ride, command, "DRIVER", expectedVersion);
        decided(decision);
        if (decision.kind === "unchanged") return ride;
        if (command === "START" && !paymentAllowsStart({ state: ride.payment?.state ?? null, authorizedUntil: ride.payment?.authorizedUntil ?? null }, now())) {
          throw new RideFailure("payment_not_authorized");
        }
        const updated = await record(client, ride, decision, { type: "DRIVER", id: driverId }, correlationId, { payload: { driverId } });
        if (command === "START") await rides.updateAssignment(client, ride.id, "IN_PROGRESS", updated.version);
        if (command === "COMPLETE") await rides.releaseAssignment(client, ride.id);
        return updated;
      });
    },

    /**
     * Ride side of the payment saga, inside the inbox transaction of
     * payments.lifecycle.v1. The projection only moves forward (payment
     * version); an authorization starts the search (RideRequested); a failed
     * or cancelled payment cancels a ride that has not started. Payment
     * events never change a started or completed trip.
     */
    async applyPaymentEvent(client: pg.PoolClient, event: EventEnvelope) {
      if (event.producer !== "payment-service") throw new PermanentEventError("unexpected_producer");
      const parsed = PaymentEventPayloadSchema.safeParse(event.payload);
      if (!parsed.success || parsed.data.paymentId !== event.aggregateId) throw new PermanentEventError("invalid_payload");
      const payment = parsed.data;
      const ride = await rides.findRide(client, payment.rideId, true);
      if (!ride) throw new PermanentEventError("unknown_ride");
      if (ride.payment && ride.payment.id !== payment.paymentId) throw new PermanentEventError("payment_mismatch");
      if (event.eventType === "PaymentAuthorized" && (payment.amountMinor !== ride.amountMinor || payment.currency !== ride.currency)) {
        throw new PermanentEventError("amount_mismatch");
      }
      const fresh = await rides.updatePaymentProjection(client, ride.id, {
        id: payment.paymentId,
        state: payment.state,
        version: event.aggregateVersion,
        authorizedUntil: payment.authorizedUntil,
      });
      if (!fresh) return;
      const actor: Actor = { type: "SYSTEM" };
      if (event.eventType === "PaymentAuthorized") {
        const decision = decideTransition(ride, "PAYMENT_AUTHORIZED", "SYSTEM");
        if (decision.kind === "apply") {
          await record(client, ride, decision, actor, event.correlationId, {
            payload: { riderId: ride.riderId, category: ride.category, regionId: ride.regionId },
          });
        }
      } else if ((event.eventType === "PaymentFailed" || event.eventType === "PaymentCancelled") && CANCELLABLE_BY_PAYMENT.has(ride.state)) {
        const decision = decideTransition(ride, "CANCEL", "SYSTEM");
        if (decision.kind === "apply") {
          const reason = event.eventType === "PaymentFailed" ? "payment_failed" : "payment_cancelled";
          await record(client, ride, decision, actor, event.correlationId, { reason, payload: { reason } });
          await rides.releaseAssignment(client, ride.id);
          await rides.cancelPendingOffers(client, ride.id);
        }
      }
    },

    /**
     * Cancels rides whose payment was not authorized within the window, so an
     * abandoned PaymentSheet never leaves a ride (or, through the saga, an
     * intent) open. Returns how many rides were cancelled.
     */
    async expireUnpaid(windowSeconds: number, limit = 50): Promise<number> {
      return withTransaction(deps.pool, async (client) => {
        const unpaid = await rides.lockUnpaidRides(client, windowSeconds, limit);
        for (const ride of unpaid) {
          const decision = decideTransition(ride, "CANCEL", "SYSTEM");
          if (decision.kind !== "apply") continue;
          await record(client, ride, decision, { type: "SYSTEM" }, `payment-window:${ride.id}`, {
            reason: "payment_window_expired",
            payload: { reason: "payment_window_expired" },
          });
        }
        return unpaid.length;
      });
    },
  };
}


export type RideService = ReturnType<typeof createRideService>;
