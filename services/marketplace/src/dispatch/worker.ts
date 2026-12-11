import { randomUUID } from "node:crypto";

import { marketCell } from "@uber-clone/geo";
import {
  DispatchContextSchema,
  ReserveResultSchema,
  RouteMatrixResultSchema,
  ServiceCallError,
  type DispatchContext,
  type RouteMatrixResult,
  type ServiceClient,
} from "@uber-clone/service-kit";
import type { FastifyBaseLogger } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import { z } from "zod";

import type { MarketplaceConfig } from "../config.ts";
import { shardKeys, shardOf } from "../location/keys.ts";
import { LocationIndexNotReadyError, type NearbyCandidate, type NearbySearch } from "../location/nearby.ts";
import * as jobs from "./jobs.ts";
import { rankCandidates, type CandidateSignals } from "./scoring.ts";

const ACCEPTED_STATES = new Set(["DRIVER_ASSIGNED", "DRIVER_ARRIVING", "DRIVER_ARRIVED", "IN_PROGRESS", "COMPLETED"]);
const NoDriverResultSchema = z.object({ rideId: z.uuid(), state: z.string(), version: z.number().int() });

export type EtaSource = "google_routes" | "great_circle";

export interface Estimated {
  candidate: NearbyCandidate;
  etaSec: number | null;
  routeDistanceM: number | null;
}

/** Bounded retry delay of a search with no reservable driver. */
export const retryDelayMs = (attempt: number) => Math.min(10_000, 1_000 * 2 ** Math.min(4, Math.max(0, attempt - 1)));

/**
 * The matching loop (docs/spec/05b §6.1): claim due jobs, read the ride's
 * dispatch context, find fresh candidates, estimate pickup ETAs with one
 * bounded route-matrix call, rank them and reserve the best one through the
 * ride service (which owns the atomic hold). A 409 moves to the next
 * candidate. All timing is durable in the job row: no in-memory expiry.
 */
export function createDispatchWorker(deps: {
  pool: pg.Pool;
  redis: Redis;
  search: NearbySearch;
  ride: ServiceClient;
  routing: ServiceClient | null;
  config: MarketplaceConfig;
  log: FastifyBaseLogger;
}) {
  const { config, log } = deps;
  let running = false;
  let loop: Promise<void> | null = null;
  let wake: (() => void) | null = null;

  async function estimate(pickup: { lat: number; lon: number }, candidates: NearbyCandidate[], requestId: string): Promise<{ source: EtaSource; rows: Estimated[] }> {
    const fallback = { source: "great_circle" as const, rows: candidates.map((candidate) => ({ candidate, etaSec: null, routeDistanceM: null })) };
    if (!deps.routing) return fallback;
    let matrix: RouteMatrixResult;
    try {
      matrix = await deps.routing("POST", "/internal/v1/route-matrix", "routes:matrix", RouteMatrixResultSchema, {
        body: { origins: candidates.map(({ lat, lon }) => ({ lat, lon })), destination: pickup },
        requestId,
      });
    } catch (error) {
      // Provider down, over quota or slow: rank by distance and say so; no ETA is invented.
      const failure = error as ServiceCallError;
      log.warn({ status: failure.status, code: failure.code }, "route matrix unavailable; ranking by great-circle distance");
      return fallback;
    }
    const rows: Estimated[] = [];
    candidates.forEach((candidate, index) => {
      const element = matrix.elements[index];
      if (element?.status === "NO_ROUTE") return; // no drivable route to this pickup: not a candidate
      rows.push({
        candidate,
        etaSec: element?.status === "OK" ? element.durationSec : null,
        routeDistanceM: element?.status === "OK" ? element.distanceM : null,
      });
    });
    return { source: "google_routes", rows };
  }

  async function recordDemand(regionId: string, category: string, pickup: { lat: number; lon: number }) {
    const windowStart = Math.floor(Date.now() / 60_000) * 60_000;
    const key = shardKeys(shardOf(regionId)).demand(windowStart);
    await deps.redis.multi().hincrby(key, `${category}|${marketCell(pickup.lat, pickup.lon)}`, 1).expire(key, 3_600).exec();
  }

  async function search(job: jobs.ClaimedJob, context: DispatchContext, requestId: string) {
    if (job.pastDeadline) {
      await deps.ride("POST", `/internal/v1/rides/${job.rideId}/no-driver`, "rides:dispatch", NoDriverResultSchema, {
        body: { reason: "dispatch_deadline" },
        requestId,
      });
      await jobs.markFinished(deps.pool, job, "EXHAUSTED", "dispatch_deadline");
      return;
    }
    const pickup = context.pickup;
    const found = await deps.search({
      lat: pickup.lat,
      lon: pickup.lon,
      category: context.category,
      limit: config.dispatch.etaCandidates,
      freshSec: config.live.matchFreshSec,
      exclude: new Set(job.triedDriverIds),
    });
    if (!job.pickup) {
      // First search of this ride: keep the pickup on the job and count the request in its H3 cell.
      await jobs.savePickup(deps.pool, job, pickup, context.regionId, context.category);
      if (found.status === "ok") {
        await recordDemand(found.regionId, context.category, pickup).catch((error: unknown) => {
          log.warn({ err: (error as Error).message }, "demand counter not recorded");
        });
      }
    }
    if (found.status === "outside_service_area") {
      await deps.ride("POST", `/internal/v1/rides/${job.rideId}/no-driver`, "rides:dispatch", NoDriverResultSchema, {
        body: { reason: "outside_service_area" },
        requestId,
      });
      await jobs.markFinished(deps.pool, job, "EXHAUSTED", "outside_service_area");
      return;
    }
    if (found.candidates.length === 0) {
      await jobs.markRetry(deps.pool, job, retryDelayMs(job.attempt), "no_candidates");
      return;
    }

    const estimated = await estimate(pickup, found.candidates, requestId);
    const nowMs = Date.now();
    const signals: (CandidateSignals & { row: Estimated })[] = estimated.rows.map((row) => ({
      driverId: row.candidate.driverId,
      etaSec: row.etaSec,
      distanceM: row.routeDistanceM ?? row.candidate.distanceM,
      idleSec: Math.max(0, (nowMs - row.candidate.idleSinceMs) / 1000),
      locationAgeSec: Math.max(0, (nowMs - row.candidate.receivedAtMs) / 1000),
      row,
    }));
    const ranked = rankCandidates(signals, {
      etaCapSec: 900,
      distanceCapM: config.nearby.radiiM.at(-1)!,
      idleCapSec: 1_800,
      freshSec: config.live.matchFreshSec,
    });
    const byDriver = new Map(signals.map((signal) => [signal.driverId, signal.row]));

    for (const candidate of ranked) {
      const row = byDriver.get(candidate.driverId)!;
      try {
        const reserved = await deps.ride("POST", `/internal/v1/rides/${job.rideId}/reserve`, "rides:dispatch", ReserveResultSchema, {
          body: {
            driverId: candidate.driverId,
            // Same key on a retried call (timeout, crash before the job update) = same offer.
            commandKey: `${job.rideId}:${job.attempt}:${candidate.driverId}`,
            pickupEtaSec: row.etaSec,
            pickupDistanceM: row.routeDistanceM === null ? Math.round(row.candidate.distanceM) : row.routeDistanceM,
          },
          requestId,
        });
        const reconcileAt = new Date(Date.parse(reserved.expiresAt) + config.dispatch.offerGraceSec * 1000);
        await jobs.markOffered(deps.pool, job, { offerId: reserved.offerId, driverId: candidate.driverId, reconcileAt });
        log.info(
          { rideId: job.rideId, offerId: reserved.offerId, rank: ranked.indexOf(candidate) + 1, candidates: ranked.length, etaSource: estimated.source },
          "offer reserved",
        );
        return;
      } catch (error) {
        if (!(error instanceof ServiceCallError) || error.status !== 409) throw error;
        if (error.code === "driver_unavailable") continue;
        // The ride moved on (offered elsewhere, cancelled): reconcile from its context soon.
        await jobs.markRetry(deps.pool, job, 1_000, error.code);
        return;
      }
    }
    await jobs.markRetry(deps.pool, job, retryDelayMs(job.attempt), "all_candidates_held");
  }

  async function work(job: jobs.ClaimedJob) {
    const requestId = `dispatch-${randomUUID()}`;
    try {
      let context: DispatchContext;
      try {
        context = await deps.ride("GET", `/internal/v1/rides/${job.rideId}/dispatch-context`, "rides:dispatch", DispatchContextSchema, { requestId });
      } catch (error) {
        if (error instanceof ServiceCallError && error.status === 404) {
          await jobs.markFinished(deps.pool, job, "CANCELED", "ride_not_found");
          return;
        }
        throw error;
      }
      if (context.state === "SEARCHING") return await search(job, context, requestId);
      if (context.state === "OFFERED") {
        // An offer is pending (made before a crash or by an older lease): look again after it can expire.
        await jobs.markWaiting(deps.pool, job, new Date(Date.now() + 5_000));
        return;
      }
      if (ACCEPTED_STATES.has(context.state)) return await jobs.markFinished(deps.pool, job, "ASSIGNED");
      if (context.state === "CANCELLED") return await jobs.markFinished(deps.pool, job, "CANCELED");
      if (context.state === "NO_DRIVER_FOUND") return await jobs.markFinished(deps.pool, job, "EXHAUSTED");
      await jobs.markRetry(deps.pool, job, 5_000, `ride_${context.state.toLowerCase()}`);
    } catch (error) {
      if (error instanceof LocationIndexNotReadyError) {
        await jobs.markRetry(deps.pool, job, 2_000, "location_index_rebuilding");
        return;
      }
      const failure = error as Error & { status?: number | null; code?: string | null };
      log.warn({ rideId: job.rideId, err: failure.message, status: failure.status, code: failure.code }, "dispatch attempt failed; retrying");
      await jobs.markRetry(deps.pool, job, 2_000, failure.code ?? failure.name).catch(() => undefined);
    }
  }

  async function run() {
    while (running) {
      let claimed: jobs.ClaimedJob[] = [];
      try {
        claimed = await jobs.claimDue(deps.pool, config.dispatch.concurrency, config.dispatch.leaseSec);
        await Promise.all(claimed.map(work));
      } catch (error) {
        log.error({ err: (error as Error).message }, "dispatch claim failed");
      }
      if (!running) break;
      if (claimed.length < config.dispatch.concurrency) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 250);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = null;
      }
    }
  }

  return {
    work,
    start() {
      running = true;
      loop = run();
    },
    async stop() {
      running = false;
      wake?.();
      await loop;
    },
  };
}

export type DispatchWorker = ReturnType<typeof createDispatchWorker>;
