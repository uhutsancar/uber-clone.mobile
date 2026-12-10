import { PaymentSessionRequestSchema, PaymentSessionSchema, PaymentStatusSchema } from "@uber-clone/contracts";
import { HttpError, createServiceApp, parseBody, requireUser, type InternalTokenVerifier } from "@uber-clone/service-kit";
import { z } from "zod";

import { PaymentFailure, type PaymentService } from "../application/payments.ts";
import type { WebhookIngest } from "../application/webhooks.ts";
import { WebhookSignatureError } from "../domain/provider.ts";

export interface PaymentAppDeps {
  payments: PaymentService;
  /** null while no Stripe webhook secret is configured: the webhook route fails closed with 503. */
  ingestWebhook: WebhookIngest | null;
  verifyInternal: InternalTokenVerifier;
  /** false while the payments schema is not migrated: /v1 routes answer 503 instead of failing on SQL. */
  storeReady: () => Promise<boolean>;
  /** Called after a webhook was stored, to process it without waiting for the next poll. */
  onWebhookQueued?: () => void;
  ready?: () => Promise<void>;
  logLevel?: string;
}

/** Stripe events are a few KB; anything far larger is not a Stripe event. */
export const WEBHOOK_BODY_LIMIT = 256 * 1024;

const isUuid = (value: string) => z.uuid().safeParse(value).success;

function rideIdOf(params: { rideId: string }) {
  if (!isUuid(params.rideId)) throw new HttpError(404, "payment_not_found", "Payment not found");
  return params.rideId;
}

async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof PaymentFailure && error.code === "provider_unavailable") {
      throw new HttpError(503, "payment_provider_unavailable", "Payments are temporarily unavailable", { headers: { "retry-after": "30" } });
    }
    throw error;
  }
}

export function buildPaymentApp(deps: PaymentAppDeps) {
  const app = createServiceApp({ name: "payment", logLevel: deps.logLevel, readiness: deps.ready });

  app.addHook("onRequest", async (request) => {
    if (request.url.startsWith("/v1/") && !(await deps.storeReady())) {
      throw new HttpError(503, "payments_unavailable", "Payments are temporarily unavailable", { headers: { "retry-after": "30" } });
    }
  });

  /**
   * POST /v1/rides/:rideId/payment-session: the ride's one PaymentIntent for
   * PaymentSheet. Repeating it (double tap, retry, app restart) returns the
   * same intent. 202 while the intent is still being created.
   */
  app.post<{ Params: { rideId: string } }>("/v1/rides/:rideId/payment-session", async (request, reply) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const rideId = rideIdOf(request.params);
    parseBody(PaymentSessionRequestSchema, request.body ?? {});
    const session = await run(() => deps.payments.session(userId, rideId));
    reply.header("cache-control", "no-store");
    if (!session) return reply.code(202).header("retry-after", "1").send({ rideId, status: "preparing" });
    return PaymentSessionSchema.parse(session);
  });

  app.get<{ Params: { rideId: string } }>("/v1/rides/:rideId/payment-status", async (request, reply) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const status = await run(() => deps.payments.status(userId, rideIdOf(request.params)));
    if (!status) throw new HttpError(404, "payment_not_found", "Payment not found");
    reply.header("cache-control", "no-store");
    return PaymentStatusSchema.parse(status);
  });

  // Stripe signs the exact bytes: this scope keeps the body as an unparsed Buffer.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: WEBHOOK_BODY_LIMIT }, (_request, body, done) => done(null, body));

    scope.post("/v1/webhooks/stripe", { bodyLimit: WEBHOOK_BODY_LIMIT }, async (request) => {
      if (!deps.ingestWebhook) throw new HttpError(503, "webhook_not_configured", "Stripe webhooks are not configured");
      const signature = request.headers["stripe-signature"];
      if (typeof signature !== "string" || !Buffer.isBuffer(request.body)) {
        throw new HttpError(400, "invalid_signature", "Webhook signature verification failed");
      }
      let result;
      try {
        result = await deps.ingestWebhook(request.body, signature);
      } catch (error) {
        if (error instanceof WebhookSignatureError) throw new HttpError(400, "invalid_signature", "Webhook signature verification failed");
        throw error;
      }
      if (result.queued) deps.onWebhookQueued?.();
      request.log.info({ duplicate: result.duplicate, queued: result.queued }, "stripe webhook stored");
      return { received: true };
    });
  });

  return app;
}
