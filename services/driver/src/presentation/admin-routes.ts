import { DriverEligibilitySchema } from "@uber-clone/contracts";
import { createOutboxAdmin } from "@uber-clone/db";
import {
  ADMIN_PAGE_MAX,
  AdminDriverListSchema,
  AdminDriverSchema,
  AdminEligibilityCommandSchema,
  HttpError,
  parseBody,
  registerOutboxAdminRoutes,
  requireServiceAuth,
  type InternalTokenVerifier,
} from "@uber-clone/service-kit";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";

import { DriverVersionConflictError, type DriverService } from "../application/drivers.ts";
import { listForAdmin, personalData } from "../infrastructure/driver-repository.ts";

const ListQuerySchema = z.strictObject({
  eligibility: DriverEligibilitySchema.optional(),
  driverId: z.uuid().optional(),
  userId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(ADMIN_PAGE_MAX).default(50),
});

/** Driver list and approval for the admin service (its own token issuer). */
export function registerAdminRoutes(
  app: FastifyInstance,
  deps: { pool: pg.Pool; drivers: DriverService; verifyAdmin: InternalTokenVerifier | null },
) {
  const list = async (filter: Parameters<typeof listForAdmin>[1], limit: number) =>
    (await listForAdmin(deps.pool, filter, limit)).map(({ driver, updatedAt }) => ({
      driverId: driver.id,
      userId: driver.userId,
      eligibility: driver.eligibility,
      online: driver.online,
      version: driver.version,
      vehicle: driver.vehicle,
      updatedAt: updatedAt.toISOString(),
    }));

  registerOutboxAdminRoutes(app, deps.verifyAdmin, createOutboxAdmin(deps.pool, "fleet"));

  app.get("/internal/v1/admin/drivers", async (request) => {
    await requireServiceAuth(request, deps.verifyAdmin, "admin:read");
    const { limit, ...filter } = parseBody(ListQuerySchema, request.query ?? {});
    return AdminDriverListSchema.parse({ items: await list(filter, limit) });
  });

  app.post<{ Params: { driverId: string } }>("/internal/v1/admin/drivers/:driverId/eligibility", async (request) => {
    await requireServiceAuth(request, deps.verifyAdmin, "admin:write");
    const command = parseBody(AdminEligibilityCommandSchema, request.body ?? {});
    const { driverId } = request.params;
    const notFound = () => new HttpError(404, "driver_not_found", "Driver not found");
    if (!z.uuid().safeParse(driverId).success) throw notFound();
    try {
      if (!(await deps.drivers.changeEligibility(driverId, command.eligibility, request.id, command.expectedVersion))) throw notFound();
    } catch (error) {
      if (error instanceof DriverVersionConflictError) throw new HttpError(409, "version_conflict", "The driver changed; reload and retry");
      throw error;
    }
    return AdminDriverSchema.parse((await list({ driverId }, 1))[0]);
  });

  app.get("/internal/v1/admin/personal-data", async (request) => {
    await requireServiceAuth(request, deps.verifyAdmin, "admin:read");
    const { userId } = parseBody(z.strictObject({ userId: z.uuid() }), request.query ?? {});
    return personalData(deps.pool, userId);
  });
}
