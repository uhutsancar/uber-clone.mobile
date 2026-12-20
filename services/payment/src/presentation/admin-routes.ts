import { createOutboxAdmin } from "@uber-clone/db";
import {
  AdminCommandSchema,
  AdminPaymentListSchema,
  AdminPaymentSchema,
  AdminRefundCommandSchema,
  HttpError,
  parseBody,
  registerOutboxAdminRoutes,
  requireServiceAuth,
  type InternalTokenVerifier,
} from "@uber-clone/service-kit";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";

import type { PaymentService } from "../application/payments.ts";
import { adminPayments, personalData } from "../infrastructure/admin-queries.ts";
import { run } from "./failures.ts";

const ListQuerySchema = z.union([z.strictObject({ view: z.literal("review") }), z.strictObject({ rideId: z.uuid() })]);
const ACTIONS = ["reconcile", "acknowledge", "refund"] as const;

/** Review queue and operator commands for the admin service (its own token issuer). */
export function registerAdminRoutes(
  app: FastifyInstance,
  deps: { pool: pg.Pool; payments: PaymentService; verifyAdmin: InternalTokenVerifier | null },
) {
  const paymentOf = async (paymentId: string) => {
    const [payment] = z.uuid().safeParse(paymentId).success ? await adminPayments(deps.pool, { paymentId }) : [];
    if (!payment) throw new HttpError(404, "payment_not_found", "Payment not found");
    return AdminPaymentSchema.parse(payment);
  };

  registerOutboxAdminRoutes(app, deps.verifyAdmin, createOutboxAdmin(deps.pool, "payments"));

  app.get("/internal/v1/admin/payments", async (request) => {
    await requireServiceAuth(request, deps.verifyAdmin, "admin:read");
    const query = parseBody(ListQuerySchema, request.query ?? {});
    return AdminPaymentListSchema.parse({ items: await adminPayments(deps.pool, "rideId" in query ? { rideId: query.rideId } : "review") });
  });

  for (const action of ACTIONS) {
    app.post<{ Params: { paymentId: string } }>(`/internal/v1/admin/payments/:paymentId/${action}`, async (request) => {
      await requireServiceAuth(request, deps.verifyAdmin, "admin:write");
      const { paymentId } = await paymentOf(request.params.paymentId);
      if (action === "refund") {
        const command = parseBody(AdminRefundCommandSchema, request.body ?? {});
        const { operator, ...refund } = command;
        await run(() => deps.payments.requestRefund({ ...refund, paymentId, requestedBy: operator }));
      } else {
        parseBody(AdminCommandSchema, request.body ?? {});
        await run(() => (action === "reconcile" ? deps.payments.syncPayment(paymentId) : deps.payments.acknowledgeReview(paymentId)));
      }
      return paymentOf(paymentId);
    });
  }

  app.get("/internal/v1/admin/personal-data", async (request) => {
    await requireServiceAuth(request, deps.verifyAdmin, "admin:read");
    const { userId } = parseBody(z.strictObject({ userId: z.uuid() }), request.query ?? {});
    return personalData(deps.pool, userId);
  });
}
