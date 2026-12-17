import { createHash } from "node:crypto";

import { isSupportedCurrency, type PaymentSession, type PaymentStatus } from "@uber-clone/contracts";
import { withTransaction } from "@uber-clone/db";
import { describeError, type Logger } from "@uber-clone/kafka";
import type pg from "pg";

import { PAYABLE_STATES, PRE_AUTHORIZATION_STATES, operationKey } from "../domain/payment.ts";
import type { PaymentProvider, RefundRequest } from "../domain/provider.ts";
import * as repo from "../infrastructure/payment-repository.ts";
import type { PaymentRecord } from "../infrastructure/payment-repository.ts";
import { applyIntent, applyRefunds, refresh } from "./state.ts";

export type PaymentFailureCode =
  | "payment_not_found"
  | "provider_unavailable"
  | "not_refundable"
  | "currency_mismatch"
  | "exceeds_captured"
  | "refund_id_reused"
  | "card_not_found";

export class PaymentFailure extends Error {
  override name = "PaymentFailure";
  readonly code: PaymentFailureCode;
  constructor(code: PaymentFailureCode) {
    super(code);
    this.code = code;
  }
}

/** A client poll re-reads a pre-authorization intent at most this often (webhooks may be late or lost). */
const STATUS_SYNC_MS = 10_000;

/** A pending refund does not block another one: the live (not FAILED) refunds together stay within the capture. */
const REFUNDABLE_STATES: ReadonlySet<PaymentRecord["state"]> = new Set(["CAPTURED", "PARTIALLY_REFUNDED", "REFUND_PENDING"]);

const toStatus = (payment: PaymentRecord): PaymentStatus => ({
  paymentId: payment.id,
  rideId: payment.rideId,
  state: payment.state,
  amountMinor: payment.amountMinor,
  currency: payment.currency,
  authorizedMinor: payment.authorizedMinor,
  capturedMinor: payment.capturedMinor,
  refundedMinor: payment.refundedMinor,
  lastErrorCode: payment.lastErrorCode,
  authorizationExpiresAt: payment.authorizationExpiresAt?.toISOString() ?? null,
  updatedAt: payment.updatedAt.toISOString(),
});

export function createPaymentService(deps: { pool: pg.Pool; provider: PaymentProvider | null; log: Logger }) {
  const { pool, log } = deps;
  // Concurrent requests for one payment share one provider read (single flight per process).
  const inFlight = new Map<string, Promise<{ payment: PaymentRecord; clientSecret: string | null }>>();

  function requireProvider(): PaymentProvider {
    if (!deps.provider) throw new PaymentFailure("provider_unavailable");
    return deps.provider;
  }

  /** Reads the canonical intent (with its client secret) and applies it; shared by concurrent callers. */
  function readCanonical(payment: PaymentRecord, withSecret: boolean) {
    const key = `${payment.id}:${withSecret}`;
    const pending = inFlight.get(key);
    if (pending) return pending;
    const provider = requireProvider();
    const work = (async () => {
      const readAt = new Date();
      const { intent, clientSecret } = withSecret
        ? await provider.sessionIntent(payment.providerIntentId!)
        : { intent: await provider.retrieveIntent(payment.providerIntentId!), clientSecret: null };
      const updated = await withTransaction(pool, async (client) => {
        const locked = (await repo.findPayment(client, payment.id, true))!;
        return applyIntent(client, locked, intent, readAt, { correlationId: `payment-read:${payment.id}` });
      });
      return { payment: updated, clientSecret };
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, work);
    return work;
  }

  async function ownPayment(userId: string, rideId: string) {
    const payment = await repo.findPaymentByRide(pool, rideId);
    // Another rider's payment is indistinguishable from a missing one.
    return payment && payment.userId === userId ? payment : null;
  }

  async function syncPayment(paymentId: string) {
    const provider = requireProvider();
    const payment = await repo.findPayment(pool, paymentId);
    if (!payment?.providerIntentId) return payment;
    const readAt = new Date();
    const intent = await provider.retrieveIntent(payment.providerIntentId);
    const refunds = intent.amountReceived > 0 ? await provider.listRefunds(intent.id) : [];
    return withTransaction(pool, async (client) => {
      const locked = (await repo.findPayment(client, paymentId, true))!;
      const context = { correlationId: `payment-reconcile:${paymentId}` };
      const updated = await applyIntent(client, locked, intent, readAt, context);
      return refunds.length > 0 ? applyRefunds(client, updated, refunds, context) : updated;
    });
  }

  return {
    /**
     * PaymentSheet parameters for the rider's own ride: the single stable
     * intent's client secret, read from Stripe on demand (never stored,
     * logged or cached). null = the intent is still being created (202).
     * The secret is returned only while the rider still has something to
     * confirm; amount, currency and customer are never client input.
     */
    async session(userId: string, rideId: string): Promise<PaymentSession | null> {
      const payment = await ownPayment(userId, rideId);
      if (!payment) return null;
      let current = payment;
      let clientSecret: string | null = null;
      if (payment.providerIntentId && PAYABLE_STATES.has(payment.state)) {
        const read = await readCanonical(payment, true);
        current = read.payment;
        clientSecret = PAYABLE_STATES.has(current.state) ? read.clientSecret : null;
      } else if (!payment.providerIntentId && (payment.state === "CREATED" || payment.state === "UNKNOWN_RECONCILE")) {
        return null;
      }
      return {
        paymentId: current.id,
        rideId: current.rideId,
        state: current.state,
        amountMinor: current.amountMinor,
        currency: current.currency,
        clientSecret,
      };
    },

    /** Server-owned payment state for the rider's ride; re-reads a stale pre-authorization intent. */
    async status(userId: string, rideId: string): Promise<PaymentStatus | null> {
      const payment = await ownPayment(userId, rideId);
      if (!payment) return null;
      const stale = !payment.providerSyncedAt || Date.now() - payment.providerSyncedAt.getTime() > STATUS_SYNC_MS;
      if (deps.provider && payment.providerIntentId && PRE_AUTHORIZATION_STATES.has(payment.state) && stale) {
        try {
          return toStatus((await readCanonical(payment, false)).payment);
        } catch (error) {
          // The stored state is still the honest answer; the reconciler retries the read.
          log.warn({ paymentId: payment.id, err: describeError(error) }, "payment status read failed");
        }
      }
      return toStatus(payment);
    },

    syncPayment,

    /** Reconciler sweep: re-reads payments whose webhooks may be late or lost. */
    async reconcileDue(limit = 20): Promise<number> {
      if (!deps.provider) return 0;
      const due = await repo.paymentsDueForSync(pool, limit);
      for (const paymentId of due) {
        try {
          await syncPayment(paymentId);
        } catch (error) {
          log.warn({ paymentId, err: describeError(error) }, "payment reconciliation failed; retrying next sweep");
        }
      }
      return due.length;
    },

    /**
     * Operator refund of a captured payment (TX1): the refund row and its
     * REFUND operation with a stable key and the exact provider request.
     * Live refunds never exceed the captured amount. A repeated `refundId`
     * returns the refund it already created.
     */
    async requestRefund(input: { refundId?: string; paymentId: string; amountMinor: number; currency: string; reason: string; requestedBy: string }) {
      if (!isSupportedCurrency(input.currency)) throw new PaymentFailure("currency_mismatch");
      return withTransaction(pool, async (client) => {
        const payment = await repo.findPayment(client, input.paymentId, true);
        if (!payment) throw new PaymentFailure("payment_not_found");
        if (payment.currency !== input.currency) throw new PaymentFailure("currency_mismatch");
        const refunds = await repo.refundsOf(client, payment.id);
        const repeated = refunds.find((refund) => refund.id === input.refundId);
        if (repeated) {
          if (repeated.amountMinor !== input.amountMinor) throw new PaymentFailure("refund_id_reused");
          return repeated;
        }
        if (!payment.providerIntentId || !REFUNDABLE_STATES.has(payment.state)) throw new PaymentFailure("not_refundable");
        const live = refunds.filter((refund) => refund.state !== "FAILED").reduce((sum, refund) => sum + refund.amountMinor, 0);
        if (live + input.amountMinor > payment.capturedMinor) throw new PaymentFailure("exceeds_captured");
        const refund = await repo.insertRefund(client, {
          id: input.refundId,
          paymentId: payment.id,
          amountMinor: input.amountMinor,
          currency: payment.currency,
          reason: input.reason,
          requestedBy: input.requestedBy,
        });
        const request: RefundRequest = {
          paymentIntent: payment.providerIntentId,
          amount: input.amountMinor,
          metadata: { paymentId: payment.id, refundId: refund.id },
        };
        await repo.insertOperation(client, {
          paymentId: payment.id,
          operation: "REFUND",
          operationKey: operationKey.refund(payment.id, refund.id),
          requestHash: createHash("sha256").update(JSON.stringify(request)).digest("hex"),
          amountMinor: input.amountMinor,
          refundId: refund.id,
          providerRequest: request as unknown as Record<string, unknown>,
        });
        await refresh(client, payment, {}, { correlationId: `operator-refund:${refund.id}` });
        return refund;
      });
    },

    /** Clears the review flag after an operator handled the case; the state is derived again. */
    async acknowledgeReview(paymentId: string) {
      return withTransaction(pool, async (client) => {
        const payment = await repo.findPayment(client, paymentId, true);
        if (!payment) throw new PaymentFailure("payment_not_found");
        return refresh(client, payment, { reviewReason: null }, { correlationId: `operator-ack:${paymentId}` });
      });
    },

    listReview: (limit = 50) => repo.listReview(pool, limit),
  };
}

export type PaymentService = ReturnType<typeof createPaymentService>;
