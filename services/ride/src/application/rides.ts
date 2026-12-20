import { createHash } from "node:crypto";

import {
  DriverPresencePayloadSchema,
  IdentityUserPayloadSchema,
  PaymentEventPayloadSchema,
  RIDES_TOPIC,
  type EventEnvelope,
} from "@uber-clone/contracts";
import { appendOutboxEvent, withTransaction } from "@uber-clone/db";
import { marketCell } from "@uber-clone/geo";
import { PermanentEventError } from "@uber-clone/kafka";
import type pg from "pg";

import { RULES, decideTransition, paymentAllowsStart, type ActorType, type RideCommand, type TransitionDecision } from "../domain/ride.ts";
import { requestErasure } from "../infrastructure/admin-queries.ts";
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
  | "driver_not_available"
  | "offer_not_current"
  | "offer_expired"
  | "invalid_cursor"
  | "invalid_time_zone"
  | "dispatch_unavailable"
  | "payment_not_authorized"
  | "stale_fencing_token";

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
   * Whether a booked ride can reach a driver. Without a dispatcher booking
   * answers 503 dispatch_unavailable, so no card hold is ever started for a
   * ride nobody can serve.
   */
  dispatchAvailable: boolean;
  /** Offer lifetime. Expiry is durable: the offer sweeper reads expires_at from the database. */
  offerTtlSeconds?: number;
  now?: () => Date;
}

/** Pre-trip states that a failed or cancelled payment cancels. */
const CANCELLABLE_BY_PAYMENT = new Set(RULES.CANCEL.from);

export function createRideService(deps: RideServiceDeps) {
  const offerTtlSeconds = deps.offerTtlSeconds ?? 15;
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
    const updated = await rides.transition(client, ride, decision.to, extra.assignedDriverId);
    if (!updated) throw new RideFailure("version_conflict");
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

  /**
   * OFFERED -> SEARCHING inside the caller's transaction: the driver declined,
   * the offer expired, or it was withdrawn because the driver went offline or
   * lost eligibility. Only the hold of this offer is released (an old command
   * cannot release a newer hold).
   */
  async function releaseLocked(
    client: pg.ClientBase,
    offerId: string,
    outcome: { kind: "DECLINED"; driverId: string; fencingToken?: number } | { kind: "EXPIRED" } | { kind: "WITHDRAWN" },
    correlationId: string,
  ) {
    const { ride, offer } = await lockOffer(client, offerId);
    if (outcome.kind === "DECLINED" && offer.driverId !== outcome.driverId) throw new RideFailure("offer_not_current");
    const offerState = outcome.kind === "WITHDRAWN" ? "CANCELLED" : outcome.kind;
    if (offer.state === offerState) return ride;
    if (offer.state !== "PENDING") throw new RideFailure("offer_not_current");
    const assignment = await rides.findAssignment(client, ride.id);
    if (assignment?.offerId !== offerId) throw new RideFailure("offer_not_current");
    if (outcome.kind === "DECLINED" && outcome.fencingToken !== undefined && assignment.fencingToken !== outcome.fencingToken) {
      throw new RideFailure("stale_fencing_token");
    }
    if (outcome.kind === "EXPIRED" && !offer.expired) throw new RideFailure("invalid_transition");
    const actor: Actor = outcome.kind === "DECLINED" ? { type: "DRIVER", id: outcome.driverId } : { type: "SYSTEM" };
    const decision = decideTransition(ride, "RELEASE_OFFER", actor.type);
    decided(decision);
    if (decision.kind !== "apply") throw new RideFailure("invalid_transition");
    await rides.setOfferState(client, offerId, offerState);
    await rides.releaseAssignment(client, ride.id);
    return record(client, ride, decision, actor, correlationId, {
      payload: { driverId: offer.driverId, offerId, outcome: outcome.kind },
    });
  }

  const service = {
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

    /** GET /v1/me/ride-stats: trips and charged amounts per month in the rider's time zone. */
    async stats(riderId: string, months: number, timeZone: string) {
      try {
        return { months: await rides.monthlyStats(deps.pool, riderId, months, timeZone) };
      } catch (error) {
        if ((error as { code?: string }).code === "22023") throw new RideFailure("invalid_time_zone");
        throw error;
      }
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
     * Dispatch command: SEARCHING -> OFFERED. The hold is a row in
     * active_assignments, unique per driver and per rider, so a driver can
     * never be held for two live rides at once (a unique violation is the
     * normal "driver taken" answer, not a crash). The command key makes a
     * retried command (worker crash, timeout) return the same offer.
     */
    async reserve(
      rideId: string,
      driverId: string,
      correlationId: string,
      commandKey?: string,
      estimate: rides.PickupEstimate = { pickupEtaSec: null, pickupDistanceM: null },
    ) {
      const requestHash = hash({ driverId });
      return withTransaction(deps.pool, async (client) => {
        if (commandKey && !(await rides.claimIdempotency(client, rideId, "dispatch.reserve", commandKey, requestHash))) {
          const stored = (await rides.findIdempotency(client, rideId, "dispatch.reserve", commandKey))!;
          if (stored.requestHash !== requestHash) throw new RideFailure("idempotency_key_reused");
          const offer = stored.resourceId ? await rides.findOffer(client, stored.resourceId) : null;
          const ride = await rides.findRide(client, rideId);
          if (!offer || !ride) throw new RideFailure("request_in_progress");
          const assignment = await rides.findAssignment(client, rideId);
          return { ride, offerId: offer.id, expiresAt: offer.expiresAt, fencingToken: assignment?.offerId === offer.id ? assignment.fencingToken : -1 };
        }
        const ride = await rides.findRide(client, rideId, true);
        if (!ride) throw new RideFailure("ride_not_found");
        const availability = await rides.findDriverAvailability(client, driverId);
        if (availability && !(availability.eligible && availability.online)) throw new RideFailure("driver_unavailable");
        const decision = decideTransition(ride, "RESERVE", "SYSTEM");
        decided(decision);
        if (decision.kind !== "apply") throw new RideFailure("invalid_transition");
        const offer = await rides.insertOffer(client, ride.id, driverId, offerTtlSeconds, estimate);
        const fencingToken = ride.version + 1;
        try {
          await rides.insertAssignment(client, {
            rideId: ride.id,
            driverId,
            riderId: ride.riderId,
            offerId: offer.offerId,
            leaseUntil: offer.expiresAt,
            fencingToken,
          });
        } catch (error) {
          throw uniqueViolation(error) ?? error;
        }
        const updated = await record(client, ride, decision, { type: "SYSTEM" }, correlationId, {
          payload: { driverId, offerId: offer.offerId, offerExpiresAt: offer.expiresAt.toISOString() },
        });
        if (commandKey) await rides.completeIdempotency(client, rideId, "dispatch.reserve", commandKey, 201, offer.offerId);
        return { ride: updated, offerId: offer.offerId, expiresAt: offer.expiresAt, fencingToken };
      });
    },

    /**
     * Driver accepts the current, unexpired offer made to them: OFFERED ->
     * DRIVER_ASSIGNED. Accept and expiry/cancel lock the same ride row, so only
     * one of them wins. The fencing token must be the one of this hold.
     * Repeating a successful accept returns the ride.
     */
    async acceptOffer(offerId: string, driverId: string, correlationId: string, fencingToken?: number) {
      return withTransaction(deps.pool, async (client) => {
        const { ride, offer } = await lockOffer(client, offerId);
        if (offer.driverId !== driverId) throw new RideFailure("offer_not_current");
        if (offer.state === "ACCEPTED" && ride.assignedDriverId === driverId) return ride;
        const assignment = await rides.findAssignment(client, ride.id);
        if (offer.state !== "PENDING" || assignment?.offerId !== offerId) throw new RideFailure("offer_not_current");
        if (fencingToken !== undefined && assignment.fencingToken !== fencingToken) throw new RideFailure("stale_fencing_token");
        if (offer.expired) throw new RideFailure("offer_expired");
        // The fleet (driver service) is the truth; this projection lags it by one Kafka hop.
        // No row yet means no fleet event arrived: dispatch only offers to live, online drivers.
        const availability = await rides.findDriverAvailability(client, driverId);
        if (availability && !(availability.eligible && availability.online)) throw new RideFailure("driver_not_available");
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

    /**
     * Driver declines, or the offer sweeper expires an offer: OFFERED ->
     * SEARCHING and the driver is free again. Only the hold of this offer is
     * released (an old command cannot release a newer hold).
     */
    async releaseOffer(
      offerId: string,
      outcome: { kind: "DECLINED"; driverId: string; fencingToken?: number } | { kind: "EXPIRED" },
      correlationId: string,
    ) {
      return withTransaction(deps.pool, (client) => releaseLocked(client, offerId, outcome, correlationId));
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
     * Dispatch deadline: SEARCHING/OFFERED -> NO_DRIVER_FOUND. A pending offer
     * and its hold are released in the same transaction (accept of that offer
     * then gets offer_not_current); NoDriverFound makes the payment service
     * cancel the card hold.
     */
    async exhaustSearch(rideId: string, reason: string, correlationId: string) {
      return withTransaction(deps.pool, async (client) => {
        const ride = await rides.findRide(client, rideId, true);
        if (!ride) throw new RideFailure("ride_not_found");
        const decision = decideTransition(ride, "SEARCH_EXHAUSTED", "SYSTEM");
        decided(decision);
        if (decision.kind === "unchanged") return ride;
        const updated = await record(client, ride, decision, { type: "SYSTEM" }, correlationId, { reason, payload: { reason } });
        await rides.releaseAssignment(client, ride.id);
        await rides.cancelPendingOffers(client, ride.id);
        return updated;
      });
    },

    /** Durable offer expiry: every pending offer past expires_at (database clock) is released. Returns how many. */
    async expireDueOffers(limit = 50): Promise<number> {
      let expired = 0;
      for (const offerId of await rides.dueOfferIds(deps.pool, limit)) {
        try {
          await service.releaseOffer(offerId, { kind: "EXPIRED" }, `offer-expiry:${offerId}`);
          expired++;
        } catch (error) {
          // Accepted, declined or cancelled meanwhile: the other command won the ride lock.
          if (!(error instanceof RideFailure)) throw error;
        }
      }
      return expired;
    },

    /** Backstop for a dispatcher that is down: searches older than the deadline end as NO_DRIVER_FOUND. */
    async sweepOverdueSearches(deadlineSeconds: number, limit = 50): Promise<number> {
      let swept = 0;
      for (const rideId of await rides.overdueSearchIds(deps.pool, deadlineSeconds, limit)) {
        try {
          await service.exhaustSearch(rideId, "search_deadline", `search-deadline:${rideId}`);
          swept++;
        } catch (error) {
          if (!(error instanceof RideFailure)) throw error;
        }
      }
      return swept;
    },

    /** What the dispatcher needs about a ride; the pickup is never put on Kafka. */
    async dispatchContext(rideId: string) {
      return rides.findRide(deps.pool, rideId);
    },

    /** The driver's pending offer with the ride it is for, or null. */
    async currentOffer(driverId: string) {
      const assignment = await rides.findDriverAssignment(deps.pool, driverId);
      if (!assignment || assignment.state !== "HELD") return null;
      const offer = await rides.findOffer(deps.pool, assignment.offerId);
      const ride = await rides.findRide(deps.pool, assignment.rideId);
      if (!offer || !ride || offer.state !== "PENDING" || offer.expired || ride.state !== "OFFERED") return null;
      return { offer, ride, fencingToken: assignment.fencingToken };
    },

    /** The driver's accepted trip (assigned .. in progress), or null. */
    async currentRide(driverId: string) {
      const assignment = await rides.findDriverAssignment(deps.pool, driverId);
      if (!assignment || assignment.state === "HELD") return null;
      const ride = await rides.findRide(deps.pool, assignment.rideId);
      return ride && ride.assignedDriverId === driverId ? ride : null;
    },

    /** GET /v1/driver/rides: the driver's trips, newest first. */
    async driverHistory(driverId: string, limit: number, cursor?: string) {
      const after = cursor === undefined ? null : decodeCursor(cursor);
      if (cursor !== undefined && !after) throw new RideFailure("invalid_cursor");
      const page = await rides.listForDriver(deps.pool, driverId, after, limit + 1);
      const items = page.slice(0, limit);
      const last = items.at(-1);
      return { items, nextCursor: page.length > limit && last ? encodeCursor({ position: last.position, id: last.id }) : null };
    },

    /** Realtime room check: the rider of the ride, or its assigned driver. Anyone else gets null. */
    async participant(rideId: string, userId: string | undefined, driverId: string | undefined) {
      const ride = await rides.findRide(deps.pool, rideId);
      if (!ride) return null;
      if (userId && ride.riderId === userId) return { role: "rider" as const, ride };
      if (driverId && ride.assignedDriverId === driverId) return { role: "driver" as const, ride };
      return null;
    },

    /**
     * Ride side of fleet.driver.events.v1, inside the inbox transaction. Every
     * event carries the driver's full availability at its aggregate version, so
     * only a newer snapshot is stored. A driver who went offline or lost
     * eligibility has their pending offer withdrawn now (dispatch searches the
     * next driver); an accepted or started trip is left to the rider and
     * operator, never cancelled here.
     */
    async applyFleetEvent(client: pg.PoolClient, event: EventEnvelope) {
      if (event.producer !== "driver-service" || event.aggregateType !== "driver") throw new PermanentEventError("unexpected_producer");
      const parsed = DriverPresencePayloadSchema.safeParse(event.payload);
      if (!parsed.success || parsed.data.driverId !== event.aggregateId) throw new PermanentEventError("invalid_payload");
      const { driverId, eligibility, online } = parsed.data;
      const eligible = eligibility === "ELIGIBLE";
      const fresh = await rides.upsertDriverAvailability(client, { driverId, eligible, online, sourceVersion: event.aggregateVersion });
      if (!fresh || (eligible && online)) return;
      const assignment = await rides.findDriverAssignment(client, driverId);
      if (assignment?.state !== "HELD") return;
      try {
        await releaseLocked(client, assignment.offerId, { kind: "WITHDRAWN" }, event.correlationId);
      } catch (error) {
        // Accepted, declined or expired meanwhile: nothing left to withdraw.
        if (!(error instanceof RideFailure)) throw error;
      }
    },

    /** A deleted account (terminal state) leaves an erasure request for that rider's exact locations. */
    async applyIdentityEvent(client: pg.PoolClient, event: EventEnvelope) {
      const parsed = IdentityUserPayloadSchema.safeParse(event.payload);
      if (!parsed.success || parsed.data.userId !== event.aggregateId) throw new PermanentEventError("invalid_payload");
      if (parsed.data.state === "DELETED") await requestErasure(client, parsed.data.userId);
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
            // The H3 market cell of the pickup (analytics supply/demand), not its coordinates.
            payload: { riderId: ride.riderId, category: ride.category, regionId: ride.regionId, pickupCell: marketCell(ride.pickup.lat, ride.pickup.lon) },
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
  return service;
}

export type RideService = ReturnType<typeof createRideService>;
