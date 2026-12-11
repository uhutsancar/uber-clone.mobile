import { compileZone, type CompiledZone } from "@uber-clone/geo";
import type { FastifyBaseLogger } from "fastify";
import type pg from "pg";

import { loadZones } from "./repository.ts";

/**
 * Service zones compiled once per version (S2 polygon + covering), refreshed
 * from PostgreSQL. A zone that fails to compile keeps its previous version;
 * until the first successful load there are no zones and every lookup is
 * outside the service area (fail closed).
 */
export function createZoneRegistry(deps: { pool: pg.Pool; log: FastifyBaseLogger }) {
  let zones: CompiledZone[] = [];
  return {
    current: (): readonly CompiledZone[] => zones,
    regions: (): string[] => [...new Set(zones.map((zone) => zone.regionId))],
    async refresh() {
      const inputs = await loadZones(deps.pool);
      const previous = new Map(zones.map((zone) => [`${zone.regionId}/${zone.name}`, zone]));
      const next: CompiledZone[] = [];
      for (const input of inputs) {
        const key = `${input.regionId}/${input.name}`;
        const known = previous.get(key);
        if (known && known.version === input.version && known.id === input.id) {
          next.push(known);
          continue;
        }
        try {
          next.push(compileZone(input));
        } catch (error) {
          deps.log.error({ zone: key, version: input.version, err: (error as Error).message }, "service zone does not compile; keeping the previous version");
          if (known) next.push(known);
        }
      }
      zones = next;
    },
  };
}

export type ZoneRegistry = ReturnType<typeof createZoneRegistry>;
