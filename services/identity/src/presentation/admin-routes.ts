import { createOutboxAdmin } from "@uber-clone/db";
import { AdminUserLookupSchema, AdminUserSchema, HttpError, parseBody, registerOutboxAdminRoutes, requireServiceAuth, type InternalTokenVerifier } from "@uber-clone/service-kit";
import type { FastifyInstance } from "fastify";
import type pg from "pg";

import { findForAdmin } from "../infrastructure/user-repository.ts";

/** Account lookup for the admin service (its own token issuer). The e-mail travels in the body, never in a URL or log. */
export function registerAdminRoutes(app: FastifyInstance, deps: { pool: pg.Pool; verifyAdmin: InternalTokenVerifier | null }) {
  registerOutboxAdminRoutes(app, deps.verifyAdmin, createOutboxAdmin(deps.pool, "identity"));

  app.post("/internal/v1/admin/users/lookup", async (request) => {
    await requireServiceAuth(request, deps.verifyAdmin, "admin:read");
    const user = await findForAdmin(deps.pool, parseBody(AdminUserLookupSchema, request.body ?? {}));
    if (!user) throw new HttpError(404, "user_not_found", "User not found");
    return AdminUserSchema.parse(user);
  });
}
