import { RideStateSchema } from "@uber-clone/contracts";
import { createOutboxAdmin } from "@uber-clone/db";
import {
  ADMIN_PAGE_MAX,
  AdminRideDetailSchema,
  AdminRideListSchema,
  AdminRideStatsSchema,
  HttpError,
  parseBody,
  registerOutboxAdminRoutes,
  requireServiceAuth,
  type InternalTokenVerifier,
} from "@uber-clone/service-kit";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";

import { decodeCursor, encodeCursor } from "../application/history-cursor.ts";
import { listRides, personalData, rideDetail, rideStats } from "../infrastructure/admin-queries.ts";

const ListQuerySchema = z.strictObject({
  state: RideStateSchema.optional(),
  riderId: z.uuid().optional(),
  driverId: z.uuid().optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(ADMIN_PAGE_MAX).default(50),
});
const PersonSchema = z.strictObject({ userId: z.uuid(), driverId: z.uuid().optional() });

/** Read-only views for the admin service (its own token issuer, scope admin:read). */
export function registerAdminRoutes(app: FastifyInstance, deps: { pool: pg.Pool; verifyAdmin: InternalTokenVerifier | null }) {
  registerOutboxAdminRoutes(app, deps.verifyAdmin, createOutboxAdmin(deps.pool, "rides"));

  app.get("/internal/v1/admin/rides", async (request) => {
    await requireServiceAuth(request, deps.verifyAdmin, "admin:read");
    const { cursor, limit, ...filter } = parseBody(ListQuerySchema, request.query ?? {});
    const after = cursor === undefined ? null : decodeCursor(cursor);
    if (cursor !== undefined && !after) throw new HttpError(422, "invalid_cursor", "The cursor is invalid");
    const page = await listRides(deps.pool, filter, after, limit + 1);
    const items = page.slice(0, limit);
    const last = items.at(-1);
    return AdminRideListSchema.parse({
      items: items.map((item) => item.ride),
      nextCursor: page.length > limit && last ? encodeCursor({ position: last.position, id: last.ride.rideId }) : null,
    });
  });

  app.get("/internal/v1/admin/rides/stats", async (request) => {
    await requireServiceAuth(request, deps.verifyAdmin, "admin:read");
    return AdminRideStatsSchema.parse(await rideStats(deps.pool));
  });

  app.get<{ Params: { rideId: string } }>("/internal/v1/admin/rides/:rideId", async (request) => {
    await requireServiceAuth(request, deps.verifyAdmin, "admin:read");
    const ride = z.uuid().safeParse(request.params.rideId).success ? await rideDetail(deps.pool, request.params.rideId) : null;
    if (!ride) throw new HttpError(404, "ride_not_found", "Ride not found");
    return AdminRideDetailSchema.parse(ride);
  });

  app.get("/internal/v1/admin/personal-data", async (request) => {
    await requireServiceAuth(request, deps.verifyAdmin, "admin:read");
    const person = parseBody(PersonSchema, request.query ?? {});
    return personalData(deps.pool, person.userId, person.driverId ?? null);
  });
}
