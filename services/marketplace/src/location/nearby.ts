import { findZone, haversineMeters, zonesIntersectingCap, type CompiledZone } from "@uber-clone/geo";
import type { Redis } from "ioredis";

import type { MarketplaceConfig } from "../config.ts";
import { shardKeys, shardOf } from "./keys.ts";
import type { LiveIndex } from "./live-index.ts";
import { runScript } from "./scripts.ts";

export interface NearbyCandidate {
  driverId: string;
  /** Filtered (smoothed) position, the one the index matches on. */
  lat: number;
  lon: number;
  /** Great-circle distance to the query point: not a driving distance. */
  distanceM: number;
  headingDeg: number | null;
  receivedAtMs: number;
  accuracyM: number;
  idleSinceMs: number;
}

export interface NearbyQuery {
  lat: number;
  lon: number;
  category: string;
  limit: number;
  /** Matching (20 s) or browse-map (30 s) freshness. */
  freshSec: number;
  exclude?: ReadonlySet<string>;
}

export type NearbyResult =
  | { status: "ok"; candidates: NearbyCandidate[]; epoch: string; rounds: number; regionId: string }
  | { status: "outside_service_area"; candidates: []; epoch: null; rounds: 0; regionId: null };

/** The live index of a shard the query needs is not rebuilt: answer 503, never a partial list. */
export class LocationIndexNotReadyError extends Error {
  override name = "LocationIndexNotReadyError";
}

const FIELDS = ["online", "eligible", "busy", "risk", "cat", "gen", "lgen", "rcv", "acc", "idx", "flat", "flon", "hdg", "idle"] as const;

/**
 * Region first, then index, then eligibility and freshness (docs/spec/05a
 * §5.5): the S2 cap cover picks the bounded set of shards, GEOSEARCH grows the
 * radius step by step until enough candidates or the budget ends, metadata is
 * read in one pipeline per round and every candidate is checked against its
 * hash, so a stale or busy GEO member never comes back. A full raw window
 * (COUNT members) means this radius has more members than were read: the next
 * round reads deeper at the same radius (COUNT doubles, up to 8x) before the
 * radius grows, so a minority category or many stale members in a dense area
 * cannot hide matchable drivers behind the same nearest window (docs/spec/06
 * nearby benchmark).
 */
export function createNearbySearch(deps: { redis: Redis; index: LiveIndex; zones: () => readonly CompiledZone[]; config: MarketplaceConfig; now?: () => number }) {
  const { redis, config } = deps;
  const now = deps.now ?? Date.now;
  const maxRadius = config.nearby.radiiM.at(-1)!;

  return async function searchNearby(query: NearbyQuery): Promise<NearbyResult> {
    const zones = deps.zones();
    const home = findZone(zones, query.lat, query.lon);
    if (!home) return { status: "outside_service_area", candidates: [], epoch: null, rounds: 0, regionId: null };
    const shards = [...new Set([home, ...zonesIntersectingCap(zones, query.lat, query.lon, maxRadius)].map((zone) => shardOf(zone.regionId)))];
    const epochs = await deps.index.epochs(shards);
    if (epochs.some((epoch) => epoch === null)) throw new LocationIndexNotReadyError("The live location index is rebuilding");

    const started = now();
    const seen = new Set<string>();
    const found = new Map<string, NearbyCandidate>();
    const radii = config.nearby.radiiM;
    const maxCount = config.nearby.rawCount * 8;
    let count = config.nearby.rawCount;
    let step = 0;
    let rounds = 0;
    while (step < radii.length) {
      if (rounds > 0 && now() - started > config.nearby.budgetMs) break;
      rounds++;
      const search = redis.pipeline();
      for (const shard of shards) {
        search.geosearch(shardKeys(shard).geo, "FROMLONLAT", query.lon, query.lat, "BYRADIUS", radii[step]!, "m", "ASC", "COUNT", count);
      }
      const replies = (await search.exec()) ?? [];
      let truncated = false;
      const fresh: { shard: string; driverId: string }[] = [];
      replies.forEach(([error, members], index) => {
        if (error) throw error;
        if ((members as string[]).length === count) truncated = true;
        for (const driverId of members as string[]) {
          if (seen.has(driverId)) continue;
          seen.add(driverId);
          if (!query.exclude?.has(driverId)) fresh.push({ shard: shards[index]!, driverId });
        }
      });
      if (fresh.length > 0) await inspect(fresh, query, found);
      if (found.size >= query.limit) break;
      if (truncated && count < maxCount) count *= 2;
      else step++;
    }

    const candidates = [...found.values()]
      .sort((a, b) => a.distanceM - b.distanceM || (a.driverId < b.driverId ? -1 : a.driverId > b.driverId ? 1 : 0))
      .slice(0, query.limit);
    return { status: "ok", candidates, epoch: epochs[shards.indexOf(shardOf(home.regionId))]!, rounds, regionId: home.regionId };
  };

  /** One pipeline of HMGETs; members whose hash is gone are removed from the index on the way. */
  async function inspect(members: { shard: string; driverId: string }[], query: NearbyQuery, found: Map<string, NearbyCandidate>) {
    const pipeline = redis.pipeline();
    for (const { shard, driverId } of members) pipeline.hmget(shardKeys(shard).driver(driverId), ...FIELDS);
    const replies = (await pipeline.exec()) ?? [];
    const cutoff = now() - query.freshSec * 1000;
    const ghosts = redis.pipeline();
    let ghostCount = 0;
    replies.forEach(([error, values], index) => {
      if (error) throw error;
      const { shard, driverId } = members[index]!;
      const [online, eligible, busy, risk, category, gen, lgen, rcv, acc, idx, flat, flon, hdg, idle] = values as (string | null)[];
      if (online === null && gen === null) {
        const keys = shardKeys(shard);
        runScript(ghosts, "mktLeave", [keys.driver(driverId), keys.geo, keys.fresh, keys.supply], [driverId, "", "0"]);
        ghostCount++;
        return;
      }
      const receivedAtMs = Number(rcv);
      const accuracyM = Number(acc);
      const matchable =
        online === "1" &&
        eligible === "1" &&
        !busy &&
        !risk &&
        category === query.category &&
        gen !== null &&
        lgen === gen &&
        idx === "1" &&
        receivedAtMs >= cutoff &&
        accuracyM <= config.live.matchAccuracyM &&
        flat !== null &&
        flon !== null;
      if (!matchable) return;
      const lat = Number(flat);
      const lon = Number(flon);
      found.set(driverId, {
        driverId,
        lat,
        lon,
        distanceM: haversineMeters({ lat: query.lat, lon: query.lon }, { lat, lon }),
        headingDeg: hdg ? Number(hdg) : null,
        receivedAtMs,
        accuracyM,
        idleSinceMs: Number(idle ?? receivedAtMs),
      });
    });
    if (ghostCount > 0) await ghosts.exec();
  }
}

export type NearbySearch = ReturnType<typeof createNearbySearch>;
