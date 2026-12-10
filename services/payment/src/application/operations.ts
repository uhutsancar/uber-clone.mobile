import { withTransaction } from "@uber-clone/db";
import { backoffMs, describeError, type Logger } from "@uber-clone/kafka";
import type pg from "pg";

import { intentMismatch, operationKey, withinIdempotencyWindow } from "../domain/payment.ts";
import {
  ProviderError,
  type IntentRequest,
  type IntentSnapshot,
  type PaymentProvider,
  type RefundRequest,
  type RefundSnapshot,
} from "../domain/provider.ts";
import * as repo from "../infrastructure/payment-repository.ts";
import type { OperationRecord, PaymentRecord } from "../infrastructure/payment-repository.ts";
import { applyIntent, applyRefunds, refresh, type ChangeContext } from "./state.ts";

export interface OperationWorkerOptions {
  pool: pg.Pool;
  provider: PaymentProvider;
  log: Logger;
  /** Must outlast one provider call including the SDK's own retries. */
  leaseSeconds?: number;
  /** Failed attempts (uncertain or retryable) before an operator must decide. */
  maxAttempts?: number;
  now?: () => Date;
}

type Finish = (client: pg.PoolClient, payment: PaymentRecord) => Promise<void>;

const DEFER_MS = 5_000;
const REFUND_POLL_MS = 60_000;

/**
 * Executes durable provider operations (docs/spec/04 §8.3). TX1 (the saga
 * or an operator command) recorded the operation under its stable key. The
 * worker leases it, reads the stored request, calls Stripe outside any SQL
 * transaction with that key, then in TX2 re-locks payment and operation,
 * checks its lease token (a newer worker wins) and stores the canonical
 * result. An uncertain outcome becomes UNKNOWN and is retried with the same
 * key while the provider still remembers it; after that it is reconciled by
 * reading provider state, never by a blind new create or capture.
 */
export function createOperationWorker(options: OperationWorkerOptions) {
  const { pool, provider, log } = options;
  const leaseSeconds = options.leaseSeconds ?? 90;
  const maxAttempts = options.maxAttempts ?? 12;
  const now = options.now ?? (() => new Date());

  const contextOf = (operation: OperationRecord): ChangeContext => ({ correlationId: `payment-operation:${operation.id}`, causationId: null });

  /** TX2: re-lock, check the lease (fencing), then store the result. false = another worker owns the operation now. */
  async function finish(operation: OperationRecord, work: Finish): Promise<boolean> {
    return withTransaction(pool, async (client) => {
      const payment = (await repo.findPayment(client, operation.paymentId, true))!;
      const current = await repo.findOperation(client, operation.id, true);
      if (!current || current.leaseToken !== operation.leaseToken || (current.state !== "PENDING" && current.state !== "UNKNOWN")) {
        log.warn({ operationId: operation.id, operation: operation.operation }, "operation result discarded: lease lost or already settled");
        return false;
      }
      await work(client, payment);
      return true;
    });
  }

  /** Closes the operation for an operator, with the reason on both the operation and the payment. */
  function review(operation: OperationRecord, reason: string) {
    log.error({ operationId: operation.id, paymentId: operation.paymentId, operation: operation.operation, reason }, "payment operation requires review");
    return finish(operation, async (client, payment) => {
      await repo.settleOperation(client, operation.id, { state: "REQUIRES_REVIEW", lastError: reason });
      await refresh(client, payment, { reviewReason: reason }, {
        ...contextOf(operation),
        events: operation.operation === "CAPTURE" ? [{ type: "PaymentCaptureFailed", reason }] : [],
      });
    });
  }

  function retryLater(operation: OperationRecord, state: "PENDING" | "UNKNOWN", error: string, delayMs?: number) {
    if (operation.attempts >= maxAttempts) return review(operation, `attempts_exhausted:${error}`.slice(0, 200));
    return finish(operation, async (client, payment) => {
      await repo.settleOperation(client, operation.id, {
        state,
        lastError: error,
        retryInMs: delayMs ?? backoffMs(operation.attempts, 2_000, 10 * 60_000),
      });
      await refresh(client, payment, {}, contextOf(operation));
    });
  }

  /** Waits for another operation without spending this one's attempts. */
  function defer(operation: OperationRecord, why: string) {
    return finish(operation, async (client) => {
      await repo.settleOperation(client, operation.id, { state: operation.state === "UNKNOWN" ? "UNKNOWN" : "PENDING", lastError: why, retryInMs: DEFER_MS });
      await client.query("UPDATE payments.payment_operations SET attempts = greatest(attempts - 1, 0) WHERE id = $1", [operation.id]);
    });
  }

  /** One Stripe customer per user, created under its own stable key (or found again past the key window). */
  async function ensureCustomer(userId: string): Promise<string> {
    const row = await repo.beginCustomerAttempt(pool, userId, operationKey.customer(userId));
    if (row.providerCustomerId) return row.providerCustomerId;
    const found = withinIdempotencyWindow(row.firstAttemptedAt, now()) ? null : await provider.findCustomer(userId);
    const customer = found ?? (await provider.createCustomer(userId, row.idempotencyKey));
    return repo.storeCustomerId(pool, userId, customer.id);
  }

  async function authorize(operation: OperationRecord, payment: PaymentRecord) {
    if (payment.providerIntentId || payment.state === "FAILED" || payment.state === "CANCELLED") {
      return finish(operation, async (client, locked) => {
        const succeeded = locked.providerIntentId !== null;
        await repo.settleOperation(client, operation.id, {
          state: succeeded ? "SUCCEEDED" : "FAILED",
          providerRef: locked.providerIntentId,
          lastError: succeeded ? null : "payment_closed",
        });
        await refresh(client, locked, {}, contextOf(operation));
      });
    }
    const expected = { paymentId: payment.id, rideId: payment.rideId, amountMinor: payment.amountMinor, currency: payment.currency, intentId: null };
    if (!withinIdempotencyWindow(operation.firstAttemptedAt, now())) {
      // The provider may have forgotten the key: find what the first attempts created instead of creating again.
      let found: IntentSnapshot[];
      try {
        found = await provider.findIntents(payment.id);
      } catch (error) {
        if (error instanceof ProviderError && (error.kind === "rejected" || error.kind === "declined")) return review(operation, "intent_search_failed");
        throw error;
      }
      const matches = found.filter((intent) => intentMismatch(expected, intent) === null);
      if (matches.length !== 1) return review(operation, matches.length === 0 ? "intent_unprovable" : "duplicate_intents");
      const readAt = now();
      return finish(operation, async (client, locked) => {
        await applyIntent(client, locked, matches[0]!, readAt, contextOf(operation));
      });
    }
    const customer = await ensureCustomer(payment.userId);
    const request = (operation.providerRequest ??
      (await repo.storeProviderRequest(pool, operation.id, {
        amount: payment.amountMinor,
        currency: payment.currency,
        customer,
        metadata: { paymentId: payment.id, rideId: payment.rideId },
      } satisfies IntentRequest))) as unknown as IntentRequest;
    const readAt = now();
    const intent = await provider.createIntent(request, operation.operationKey);
    return finish(operation, async (client, locked) => {
      await applyIntent(client, locked, intent, readAt, contextOf(operation));
    });
  }

  /** After applyIntent: an operation the canonical status did not close needs an operator. */
  async function closeIfStillOpen(client: pg.PoolClient, operation: OperationRecord, payment: PaymentRecord, reason: string) {
    const after = await repo.findOperation(client, operation.id);
    if (after && (after.state === "PENDING" || after.state === "UNKNOWN")) {
      await repo.settleOperation(client, operation.id, { state: "REQUIRES_REVIEW", lastError: reason });
      await refresh(client, payment, { reviewReason: reason }, {
        ...contextOf(operation),
        events: operation.operation === "CAPTURE" ? [{ type: "PaymentCaptureFailed", reason }] : [],
      });
    }
  }

  async function authorizeStillOpen(paymentId: string) {
    const operations = await repo.operationsOf(pool, paymentId);
    return operations.find((operation) => operation.operation === "AUTHORIZE")?.state;
  }

  /** Capture of the authorized intent after a verified ride completion, for the quoted amount (never more than authorized). */
  async function capture(operation: OperationRecord, payment: PaymentRecord) {
    if (!payment.providerIntentId) {
      const authorizeState = await authorizeStillOpen(payment.id);
      if (authorizeState === "PENDING" || authorizeState === "UNKNOWN") return defer(operation, "waiting_for_intent");
      return review(operation, "capture_without_intent");
    }
    const intentId = payment.providerIntentId;
    let failure: string | null = null;
    let intent: IntentSnapshot;
    const readAt = now();
    if (payment.providerStatus === "succeeded" || !withinIdempotencyWindow(operation.firstAttemptedAt, readAt)) {
      intent = await provider.retrieveIntent(intentId);
    } else {
      try {
        intent = await provider.captureIntent(intentId, operation.amountMinor ?? payment.amountMinor, operation.operationKey);
      } catch (error) {
        if (!(error instanceof ProviderError) || (error.kind !== "rejected" && error.kind !== "declined")) throw error;
        failure = error.code ?? error.kind;
        intent = await provider.retrieveIntent(intentId);
      }
    }
    return finish(operation, async (client, locked) => {
      const updated = await applyIntent(client, locked, intent, readAt, contextOf(operation));
      await closeIfStillOpen(client, operation, updated, failure ? `capture_failed:${failure}` : `capture_unprovable:${intent.status}`);
    });
  }

  /** Releases the hold (or abandons an unconfirmed intent) for a ride that ended before its trip. */
  async function cancel(operation: OperationRecord, payment: PaymentRecord) {
    if (!payment.providerIntentId) {
      const authorizeState = await authorizeStillOpen(payment.id);
      if (authorizeState === "PENDING" || authorizeState === "UNKNOWN") return defer(operation, "waiting_for_intent");
      if (authorizeState === "REQUIRES_REVIEW") return review(operation, "cancel_without_known_intent");
      return finish(operation, async (client, locked) => {
        await repo.settleOperation(client, operation.id, { state: "SUCCEEDED", lastError: "no_provider_object" });
        await refresh(client, locked, { state: locked.state === "FAILED" ? "FAILED" : "CANCELLED" }, contextOf(operation));
      });
    }
    const intentId = payment.providerIntentId;
    let failure: string | null = null;
    let intent: IntentSnapshot;
    const readAt = now();
    try {
      intent = await provider.cancelIntent(intentId, operation.operationKey);
    } catch (error) {
      if (!(error instanceof ProviderError) || (error.kind !== "rejected" && error.kind !== "declined")) throw error;
      failure = error.code ?? error.kind;
      intent = await provider.retrieveIntent(intentId);
    }
    return finish(operation, async (client, locked) => {
      const updated = await applyIntent(client, locked, intent, readAt, contextOf(operation));
      await closeIfStillOpen(client, operation, updated, `cancel_failed:${failure ?? intent.status}`);
    });
  }

  async function refund(operation: OperationRecord, payment: PaymentRecord) {
    const request = operation.providerRequest as unknown as RefundRequest | null;
    if (!request || !payment.providerIntentId || !operation.refundId) return review(operation, "refund_request_missing");
    let snapshot: RefundSnapshot | undefined;
    if (operation.providerRef) {
      snapshot = await provider.retrieveRefund(operation.providerRef);
    } else if (withinIdempotencyWindow(operation.firstAttemptedAt, now())) {
      try {
        snapshot = await provider.createRefund(request, operation.operationKey);
      } catch (error) {
        if (!(error instanceof ProviderError) || (error.kind !== "rejected" && error.kind !== "declined")) throw error;
        const reason = `refund_rejected:${error.code ?? error.kind}`;
        return finish(operation, async (client, locked) => {
          await repo.finishRefund(client, operation.refundId!, "FAILED", null);
          await repo.settleOperation(client, operation.id, { state: "FAILED", lastError: reason });
          await refresh(client, locked, { reviewReason: reason }, contextOf(operation));
        });
      }
    } else {
      snapshot = (await provider.listRefunds(payment.providerIntentId)).find((item) => item.metadata.refundId === operation.refundId);
      if (!snapshot) return review(operation, "refund_unprovable");
    }
    const result = snapshot;
    return finish(operation, async (client, locked) => {
      await applyRefunds(client, locked, [result], contextOf(operation));
      const after = await repo.findOperation(client, operation.id);
      if (after && (after.state === "PENDING" || after.state === "UNKNOWN")) {
        // Still pending at the provider: poll the same refund (never create another).
        await repo.settleOperation(client, operation.id, { state: "PENDING", providerRef: result.id, retryInMs: REFUND_POLL_MS });
      }
    });
  }

  async function execute(operation: OperationRecord) {
    const payment = await repo.findPayment(pool, operation.paymentId);
    if (!payment) return;
    try {
      switch (operation.operation) {
        case "AUTHORIZE":
          return void (await authorize(operation, payment));
        case "CAPTURE":
          return void (await capture(operation, payment));
        case "CANCEL":
          return void (await cancel(operation, payment));
        case "REFUND":
          return void (await refund(operation, payment));
      }
    } catch (error) {
      if (!(error instanceof ProviderError)) {
        // Database or programming failure: the lease expires and the same key is retried.
        log.error({ operationId: operation.id, err: describeError(error) }, "payment operation failed; it will be retried after its lease");
        return;
      }
      log.warn({ operationId: operation.id, operation: operation.operation, kind: error.kind, code: error.code }, "provider call failed");
      switch (error.kind) {
        case "retryable":
          return void (await retryLater(operation, "PENDING", error.code ?? "retryable"));
        case "uncertain":
          return void (await retryLater(operation, "UNKNOWN", error.code ?? "uncertain"));
        case "conflict":
          return void (await review(operation, `idempotency_conflict:${error.code ?? "unknown"}`));
        default:
          // declined/rejected outside the handled cases: only AUTHORIZE (customer or intent create) gets here.
          await finish(operation, async (client, locked) => {
            await repo.settleOperation(client, operation.id, { state: "FAILED", lastError: `${error.kind}:${error.code ?? "unknown"}` });
            await refresh(client, locked, { state: "FAILED", lastErrorCode: error.code ?? error.kind }, {
              ...contextOf(operation),
              reason: error.code ?? error.kind,
            });
          });
      }
    }
  }

  return {
    execute,
    /** Claims and runs due operations; returns how many were claimed. */
    async runDue(limit = 10): Promise<number> {
      const claimed = await repo.claimDueOperations(pool, limit, leaseSeconds);
      for (const operation of claimed) await execute(operation);
      return claimed.length;
    },
  };
}

export type OperationWorker = ReturnType<typeof createOperationWorker>;
