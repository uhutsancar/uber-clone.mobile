import { randomBytes, randomUUID } from "node:crypto";

import type { GpsTelemetry } from "@uber-clone/contracts";
import type { Redis } from "ioredis";
import type pg from "pg";

import type { MarketplaceConfig } from "../config.ts";
import { pointerKey, shardKeys, shardOf, type ShardKeys } from "./keys.ts";
import * as repo from "./repository.ts";
import { runScript } from "./scripts.ts";

export type FixStatus = "applied" | "stale" | "session_mismatch" | "outside_index";

export interface FixOutcome {
  fix: GpsTelemetry;
  status: FixStatus;
  /** Set when this fix raised a risk flag for its session. */
  newRisk: string | null;
  snapshotDue: boolean;
  available: boolean;
}

const bool = (value: boolean) => (value ? "1" : "0");
const indexKeys = (keys: ShardKeys, driverId: string) => [keys.driver(driverId), keys.geo, keys.fresh, keys.supply];

/**
 * The Redis live index of driver positions and availability. Redis is the
 * hot read model only: presence comes from the PostgreSQL projection and the
 * index can be rebuilt from it plus the durable snapshots at any time.
 */
export function createLiveIndex(deps: { redis: Redis; pool: pg.Pool; config: MarketplaceConfig; now?: () => number }) {
  const { redis, config } = deps;
  const now = deps.now ?? Date.now;
  const live = config.live;

  function presenceArgs(row: repo.PresenceRow, mode: "update" | "hydrate", risk: string | null, snapshot?: repo.LiveSnapshotRow["snapshot"]) {
    const args: (string | number)[] = [
      row.driverId,
      row.presenceVersion,
      bool(row.online),
      bool(row.eligibility === "ELIGIBLE"),
      row.busyRideId ?? "",
      row.sessionId ?? "",
      String(row.sessionGeneration),
      row.category ?? "",
      row.idleSince.getTime(),
      mode,
      live.hashTtlSec,
      now(),
      live.displayFreshSec * 1000,
      live.matchAccuracyM,
      risk ?? "",
    ];
    if (!snapshot) return [...args, "0"];
    return [
      ...args,
      "1",
      String(snapshot.sessionGeneration),
      String(snapshot.sequence),
      snapshot.latitude.toFixed(7),
      snapshot.longitude.toFixed(7),
      snapshot.accuracyM,
      snapshot.observedAt.getTime(),
      snapshot.receivedAt.getTime(),
      snapshot.h3Cell,
      snapshot.s2Token,
      "1",
    ];
  }

  /** Pushes changed presence rows to the shard that holds each driver (no-op when Redis has no hash yet). */
  async function applyPresence(rows: repo.PresenceRow[]) {
    if (rows.length === 0) return;
    const pointers = await redis.mget(rows.map((row) => pointerKey(row.driverId)));
    const pipeline = redis.pipeline();
    let queued = 0;
    rows.forEach((row, index) => {
      const shard = pointers[index];
      if (!shard) return;
      runScript(pipeline, "mktPresence", indexKeys(shardKeys(shard), row.driverId), presenceArgs(row, "update", null));
      queued++;
    });
    if (queued > 0) throwOnPipelineError(await pipeline.exec());
  }

  /** Creates the driver's hash from PostgreSQL (first fix of a session, after a move or a Redis loss). */
  async function hydrate(driverIds: string[], shardByDriver: Map<string, string>) {
    const rows = await repo.findPresence(deps.pool, driverIds);
    const risks = await repo.currentRisks(deps.pool, rows);
    const pipeline = redis.pipeline();
    for (const row of rows) {
      const shard = shardByDriver.get(row.driverId)!;
      runScript(pipeline, "mktPresence", indexKeys(shardKeys(shard), row.driverId), presenceArgs(row, "hydrate", risks.get(row.driverId) ?? null));
    }
    if (rows.length > 0) throwOnPipelineError(await pipeline.exec());
  }

  function gpsArgs(fix: GpsTelemetry, indexable: boolean) {
    return [
      fix.driverId,
      fix.sessionId,
      String(fix.sessionGeneration),
      String(fix.sequence),
      fix.latitude.toFixed(7),
      fix.longitude.toFixed(7),
      fix.accuracyM,
      Date.parse(fix.observedAt),
      Date.parse(fix.receivedAt),
      fix.h3Cell,
      fix.s2Token,
      fix.speedMps ?? "",
      fix.headingDeg ?? "",
      bool(fix.mocked),
      bool(indexable),
      live.hashTtlSec,
      config.gps.maxSpeedMps,
      live.matchAccuracyM,
      live.snapshotEverySec * 1000,
      config.gps.processNoiseMps,
      now(),
      live.displayFreshSec * 1000,
    ];
  }

  async function runFixes(fixes: { fix: GpsTelemetry; shard: string; indexable: boolean }[]) {
    const pipeline = redis.pipeline();
    for (const { fix, shard, indexable } of fixes) runScript(pipeline, "mktGps", indexKeys(shardKeys(shard), fix.driverId), gpsArgs(fix, indexable));
    return throwOnPipelineError(await pipeline.exec()) as [string, string?, string?, number?, number?][];
  }

  return {
    applyPresence,

    /**
     * Applies the newest fix of each driver (one partition's batch, already
     * coalesced). Fixes outside every service zone update a driver's hash but
     * keep it out of the GEO index; a driver with no hash anywhere is skipped.
     */
    async applyFixes(fixes: GpsTelemetry[]): Promise<FixOutcome[]> {
      if (fixes.length === 0) return [];
      const pointers = await redis.mget(fixes.map((fix) => pointerKey(fix.driverId)));
      const targets: { fix: GpsTelemetry; shard: string; indexable: boolean }[] = [];
      const outcomes = new Map<string, FixOutcome>();
      const moves = redis.pipeline();
      let moved = 0;
      fixes.forEach((fix, index) => {
        const pointer = pointers[index] ?? null;
        const shard = fix.regionId ? shardOf(fix.regionId) : pointer;
        if (!shard) {
          outcomes.set(fix.driverId, { fix, status: "outside_index", newRisk: null, snapshotDue: false, available: false });
          return;
        }
        if (pointer && pointer !== shard) {
          // Region change: the old shard forgets the driver; the new one hydrates it.
          runScript(moves, "mktLeave", indexKeys(shardKeys(pointer), fix.driverId), [fix.driverId, "", "1"]);
          moved++;
        }
        targets.push({ fix, shard, indexable: fix.regionId !== null });
      });
      if (moved > 0) throwOnPipelineError(await moves.exec());

      let results = await runFixes(targets);
      const needPresence = targets.filter((_, index) => results[index]![0] === "need_presence");
      if (needPresence.length > 0) {
        await hydrate(
          needPresence.map(({ fix }) => fix.driverId),
          new Map(needPresence.map(({ fix, shard }) => [fix.driverId, shard])),
        );
        const retried = await runFixes(needPresence);
        const byDriver = new Map(needPresence.map(({ fix }, index) => [fix.driverId, retried[index]!]));
        results = results.map((result, index) => (result[0] === "need_presence" ? byDriver.get(targets[index]!.fix.driverId)! : result));
      }

      const pointerWrites = redis.pipeline();
      targets.forEach(({ fix, shard }, index) => {
        const [status, , newRisk, due, available] = results[index]!;
        if (status === "applied") pointerWrites.set(pointerKey(fix.driverId), shard, "EX", live.hashTtlSec);
        outcomes.set(fix.driverId, {
          fix,
          // A second need_presence means PostgreSQL has no such session either.
          status: status === "applied" || status === "stale" ? status : "session_mismatch",
          newRisk: newRisk ? newRisk : null,
          snapshotDue: due === 1,
          available: available === 1,
        });
      });
      throwOnPipelineError(await pointerWrites.exec());
      return fixes.map((fix) => outcomes.get(fix.driverId)!);
    },

    /** Removes drivers whose last fix is older than the cutoff from GEO and supply (bounded per run). */
    async janitor(shard: string, limit = 500): Promise<number> {
      const keys = shardKeys(shard);
      const cutoff = now() - live.janitorCutoffSec * 1000;
      const stale = await redis.zrangebyscore(keys.fresh, "-inf", cutoff, "LIMIT", 0, limit);
      if (stale.length === 0) return 0;
      const pipeline = redis.pipeline();
      for (const driverId of stale) runScript(pipeline, "mktLeave", indexKeys(keys, driverId), [driverId, cutoff, "0"]);
      const results = throwOnPipelineError(await pipeline.exec());
      return results.filter((result) => result === 1).length;
    },

    /**
     * Recounts the H3 supply hash from the drivers' own cell fields (the
     * counters are atomic per write, this repairs drift after hash expiry).
     */
    async reconcileSupply(shard: string) {
      const keys = shardKeys(shard);
      const counts = new Map<string, number>();
      let cursor = "0";
      do {
        const [next, members] = await redis.zscan(keys.fresh, cursor, "COUNT", 500);
        cursor = next;
        const ids = members.filter((_, index) => index % 2 === 0);
        if (ids.length === 0) continue;
        const pipeline = redis.pipeline();
        for (const id of ids) pipeline.hget(keys.driver(id), "incell");
        for (const cell of throwOnPipelineError(await pipeline.exec())) {
          if (typeof cell === "string" && cell !== "") counts.set(cell, (counts.get(cell) ?? 0) + 1);
        }
      } while (cursor !== "0");
      const transaction = redis.multi().del(keys.supply);
      if (counts.size > 0) transaction.hset(keys.supply, Object.fromEntries(counts));
      throwOnPipelineError(await transaction.exec());
    },

    /** The shard's epoch, or null while it is not rebuilt (nearby and dispatch fail closed). */
    async epochs(shards: string[]): Promise<(string | null)[]> {
      return redis.mget(shards.map((shard) => shardKeys(shard).ready));
    },

    /**
     * Rebuilds a shard that lost its ready marker (Redis restart or flush):
     * presence plus fresh snapshots from PostgreSQL, then the marker. One
     * replica rebuilds (lock with compare-and-delete); the others wait.
     */
    async ensureReady(regionId: string): Promise<"ready" | "rebuilt" | "busy"> {
      const keys = shardKeys(shardOf(regionId));
      if ((await redis.exists(keys.ready)) === 1) return "ready";
      const token = randomUUID();
      if ((await redis.set(keys.rebuildLock, token, "PX", 60_000, "NX")) !== "OK") return "busy";
      try {
        let after: string | null = null;
        for (;;) {
          const page = await repo.liveSnapshotsPage(deps.pool, regionId, live.displayFreshSec, after, 1_000);
          if (page.length === 0) break;
          const pipeline = redis.pipeline();
          for (const row of page) {
            runScript(pipeline, "mktPresence", indexKeys(keys, row.driverId), presenceArgs(row, "hydrate", row.risk, row.snapshot));
            pipeline.set(pointerKey(row.driverId), keys.shard, "EX", live.hashTtlSec);
          }
          throwOnPipelineError(await pipeline.exec());
          after = page.at(-1)!.driverId;
          await redis.pexpire(keys.rebuildLock, 60_000);
        }
        await redis.set(keys.ready, randomBytes(16).toString("hex"));
        return "rebuilt";
      } finally {
        await runScript(redis, "mktCompareDelete", [keys.rebuildLock], [token]);
      }
    },
  };
}

export type LiveIndex = ReturnType<typeof createLiveIndex>;

/** Pipeline replies without their error slots; the first error is thrown (the caller's batch retries). */
export function throwOnPipelineError(results: [Error | null, unknown][] | null): unknown[] {
  if (!results) throw new Error("Redis transaction aborted");
  return results.map(([error, value]) => {
    if (error) throw error;
    return value;
  });
}
