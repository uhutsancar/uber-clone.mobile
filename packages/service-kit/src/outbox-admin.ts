import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { ADMIN_PAGE_MAX, AdminCommandSchema, AdminFailedEventListSchema, AdminOutboxCommandResultSchema, type AdminFailedEvent } from "./admin-api.ts";
import { HttpError, parseBody, requireServiceAuth } from "./http.ts";
import type { InternalTokenVerifier } from "./internal-token.ts";

/** The owning domain's outbox (createOutboxAdmin of @uber-clone/db). */
export interface OutboxOperations {
  listFailed(limit: number): Promise<AdminFailedEvent[]>;
  requeue(eventId: string): Promise<boolean>;
  skip(eventId: string): Promise<boolean>;
}

/** Quarantined outbox events of one service, for the admin service (its own token issuer). */
export function registerOutboxAdminRoutes(app: FastifyInstance, verifyAdmin: InternalTokenVerifier | null, outbox: OutboxOperations) {
  app.get("/internal/v1/admin/outbox/failed", async (request) => {
    await requireServiceAuth(request, verifyAdmin, "admin:read");
    return AdminFailedEventListSchema.parse({ items: await outbox.listFailed(ADMIN_PAGE_MAX) });
  });

  for (const command of ["requeue", "skip"] as const) {
    app.post<{ Params: { eventId: string } }>(`/internal/v1/admin/outbox/:eventId/${command}`, async (request) => {
      await requireServiceAuth(request, verifyAdmin, "admin:write");
      const { operator } = parseBody(AdminCommandSchema, request.body ?? {});
      const { eventId } = request.params;
      if (!z.uuid().safeParse(eventId).success || !(await outbox[command](eventId))) {
        throw new HttpError(409, "event_not_failed", "No quarantined event with this id");
      }
      request.log.warn({ eventId, command, operator }, "quarantined outbox event settled by an operator");
      return AdminOutboxCommandResultSchema.parse({ eventId, status: command === "requeue" ? "PENDING" : "SKIPPED" });
    });
  }
}
