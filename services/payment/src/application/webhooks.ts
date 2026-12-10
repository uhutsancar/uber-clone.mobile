import { withTransaction } from "@uber-clone/db";
import { backoffMs, describeError, type Logger } from "@uber-clone/kafka";
import type pg from "pg";
import { z } from "zod";

import { ProviderError, type PaymentProvider, type RefundSnapshot } from "../domain/provider.ts";
import * as repo from "../infrastructure/payment-repository.ts";
import type { WebhookRow } from "../infrastructure/payment-repository.ts";
import { applyIntent, applyRefunds, refresh } from "./state.ts";

/** Event types that may change a payment. Everything else is stored as IGNORED. */
const HANDLED_TYPES: ReadonlySet<string> = new Set([
  "payment_intent.created",
  "payment_intent.requires_action",
  "payment_intent.processing",
  "payment_intent.amount_capturable_updated",
  "payment_intent.payment_failed",
  "payment_intent.succeeded",
  "payment_intent.canceled",
  "charge.captured",
  "charge.expired",
  "charge.refunded",
  "charge.refund.updated",
  "refund.created",
  "refund.updated",
  "refund.failed",
  "charge.dispute.created",
]);
const REFUND_TYPES: ReadonlySet<string> = new Set(["charge.refunded", "charge.refund.updated", "refund.created", "refund.updated", "refund.failed"]);

const isUuid = (value: unknown) => z.uuid().safeParse(value).success;

/**
 * Webhook ingress (docs/spec/04 §8.4). The signature is checked over the raw
 * bytes before anything is stored; a valid event is inserted once by its
 * provider event id with a minimal payload (ids and type only, no customer or
 * card details). The caller answers 2xx only after this resolves, i.e. after
 * the insert committed. Live-mode events, connected-account events and
 * unhandled types are kept as IGNORED for audit and never processed.
 */
export function createWebhookIngest(deps: { pool: pg.Pool; provider: PaymentProvider }) {
  return async (rawBody: Buffer, signature: string) => {
    const event = deps.provider.verifyWebhook(rawBody, signature);
    const ignored = event.livemode
      ? "livemode"
      : event.account !== null
        ? "connected_account"
        : !HANDLED_TYPES.has(event.type)
          ? "unhandled_type"
          : !event.object.paymentIntent
            ? "no_payment_intent"
            : null;
    const inserted = await repo.insertWebhook(deps.pool, {
      providerAccount: event.account ?? "platform",
      eventId: event.id,
      eventType: event.type,
      livemode: event.livemode,
      objectId: event.object.paymentIntent,
      payload: { objectType: event.object.object, objectId: event.object.id, created: event.created, apiVersion: event.apiVersion },
      status: ignored ? "IGNORED" : "RECEIVED",
      outcome: ignored,
    });
    return { duplicate: !inserted, queued: inserted && ignored === null };
  };
}

export type WebhookIngest = ReturnType<typeof createWebhookIngest>;

type Outcome = ["PROCESSED" | "IGNORED", string];

/**
 * Processes stored webhook events. Event order and payloads are not trusted:
 * each event only names an intent, whose canonical state is read from Stripe
 * and validated against the payment it belongs to (internal mapping first,
 * then the intent's metadata for an event that beat our own create response).
 * An intent without our metadata, such as a `stripe trigger` fixture, never
 * marks anything paid.
 */
export function createWebhookWorker(options: { pool: pg.Pool; provider: PaymentProvider; log: Logger; leaseSeconds?: number; maxAttempts?: number }) {
  const { pool, provider, log } = options;
  const leaseSeconds = options.leaseSeconds ?? 60;
  const maxAttempts = options.maxAttempts ?? 10;

  async function handle(row: WebhookRow): Promise<Outcome> {
    const intentId = row.objectId;
    if (!intentId) return ["IGNORED", "no_payment_intent"];
    const readAt = new Date();
    let intent;
    try {
      intent = await provider.retrieveIntent(intentId);
    } catch (error) {
      if (error instanceof ProviderError && error.kind === "rejected") return ["IGNORED", "intent_not_found"];
      throw error;
    }
    let payment = await repo.findPaymentByIntent(pool, intentId);
    if (!payment) {
      const paymentId = intent.metadata.paymentId;
      if (!isUuid(paymentId)) return ["IGNORED", "unmapped_intent"];
      payment = await repo.findPayment(pool, paymentId!);
      if (!payment) return ["IGNORED", "unknown_payment"];
    }
    const context = { correlationId: `stripe-event:${row.eventId}`, causationId: null };
    if (payment.providerIntentId && payment.providerIntentId !== intentId) {
      // A second intent claims this payment (e.g. created again after a key expired): an operator must look.
      await withTransaction(pool, async (client) => {
        const locked = (await repo.findPayment(client, payment.id, true))!;
        await refresh(client, locked, { reviewReason: "second_intent_for_payment" }, context);
      });
      return ["PROCESSED", "second_intent_flagged"];
    }
    const refunds: RefundSnapshot[] = REFUND_TYPES.has(row.eventType) || intent.amountReceived > 0 ? await provider.listRefunds(intentId) : [];
    const state = await withTransaction(pool, async (client) => {
      const locked = (await repo.findPayment(client, payment.id, true))!;
      let updated = await applyIntent(client, locked, intent, readAt, context);
      if (refunds.length > 0) updated = await applyRefunds(client, updated, refunds, context);
      if (row.eventType === "charge.dispute.created") updated = await refresh(client, updated, { reviewReason: "dispute_opened" }, context);
      return updated.state;
    });
    return ["PROCESSED", `state:${state}`];
  }

  async function processRow(row: WebhookRow) {
    try {
      const [status, outcome] = await handle(row);
      await repo.finishWebhook(pool, row, status, outcome);
    } catch (error) {
      const detail = error instanceof ProviderError ? `${error.kind}:${error.code ?? "none"}` : describeError(error);
      if (row.attempts >= maxAttempts) {
        // Quarantined: kept with its outcome for an operator, never silently dropped.
        log.error({ eventId: row.eventId, eventType: row.eventType, attempts: row.attempts }, "webhook event quarantined after repeated failures");
        await repo.finishWebhook(pool, row, "FAILED", detail).catch(() => undefined);
        return;
      }
      log.warn({ eventId: row.eventId, eventType: row.eventType, attempts: row.attempts, err: detail }, "webhook event failed; retrying");
      await repo.finishWebhook(pool, row, "RECEIVED", detail, backoffMs(row.attempts, 2_000, 10 * 60_000)).catch(() => undefined);
    }
  }

  return {
    /** Claims and processes due events; returns how many were claimed. */
    async runDue(limit = 20): Promise<number> {
      const rows = await repo.claimWebhooks(pool, limit, leaseSeconds);
      for (const row of rows) await processRow(row);
      return rows.length;
    },
  };
}

export type WebhookWorker = ReturnType<typeof createWebhookWorker>;
