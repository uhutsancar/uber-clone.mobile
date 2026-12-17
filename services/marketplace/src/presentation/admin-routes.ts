import { AdminZoneListSchema, parseBody, requireServiceAuth, type InternalTokenVerifier } from "@uber-clone/service-kit";
import type { CompiledZone } from "@uber-clone/geo";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import { z } from "zod";

import { shardKeys, shardOf } from "../location/keys.ts";
import { personalData } from "../location/repository.ts";

/** "<category>|<h3Cell>" counters summed per category: the console never sees a cell or a position. */
function byCategory(cells: Record<string, string>): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const [field, count] of Object.entries(cells)) {
    const category = field.split("|", 1)[0]!;
    totals[category] = (totals[category] ?? 0) + Number(count);
  }
  return totals;
}

/** Region aggregates of the live index for the admin service (its own token issuer). */
export function registerAdminRoutes(
  app: FastifyInstance,
  deps: { redis: Redis; pool: pg.Pool; zones: () => readonly CompiledZone[]; verifyAdmin: InternalTokenVerifier | null },
) {
  app.get("/internal/v1/admin/zones", async (request) => {
    await requireServiceAuth(request, deps.verifyAdmin, "admin:read");
    const zones = deps.zones();
    const lastMinute = Math.floor(Date.now() / 60_000) * 60_000 - 60_000;
    const items = await Promise.all(
      [...new Set(zones.map((zone) => zone.regionId))].map(async (regionId) => {
        const keys = shardKeys(shardOf(regionId));
        const [ready, available, tracked, supply, demand] = await Promise.all([
          deps.redis.exists(keys.ready),
          deps.redis.zcard(keys.geo),
          deps.redis.zcard(keys.fresh),
          deps.redis.hgetall(keys.supply),
          deps.redis.hgetall(keys.demand(lastMinute)),
        ]);
        return {
          regionId,
          zones: zones.filter((zone) => zone.regionId === regionId).map(({ name, version }) => ({ name, version })),
          indexReady: ready === 1,
          availableDrivers: available,
          trackedDrivers: tracked,
          supply: byCategory(supply),
          demandLastMinute: byCategory(demand),
        };
      }),
    );
    return AdminZoneListSchema.parse({ items });
  });

  app.get("/internal/v1/admin/personal-data", async (request) => {
    await requireServiceAuth(request, deps.verifyAdmin, "admin:read");
    const { driverId } = parseBody(z.strictObject({ driverId: z.uuid() }), request.query ?? {});
    return personalData(deps.pool, driverId);
  });
}
