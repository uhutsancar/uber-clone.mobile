import { createHmac } from "node:crypto";

import { LocationBatchSchema, NearbyDriversSchema, NearbyQuerySchema, type NearbyDrivers } from "@uber-clone/contracts";
import {
  HttpError,
  INTERNAL_TOKEN_HEADER,
  createServiceApp,
  parseBody,
  requireUser,
  type InternalTokenVerifier,
} from "@uber-clone/service-kit";
import type { CompiledZone } from "@uber-clone/geo";
import type { FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";

import type { MarketplaceConfig } from "../config.ts";
import { IngestionError, type Ingestion } from "../location/ingestion.ts";
import { LocationIndexNotReadyError, type NearbySearch } from "../location/nearby.ts";
import { registerAdminRoutes } from "./admin-routes.ts";

export interface MarketplaceAppDeps {
  ingestion: Ingestion;
  search: NearbySearch;
  config: MarketplaceConfig;
  /** Gateway-issued tokens (riders' map, drivers' HTTP fallback upload). */
  verifyGateway: InternalTokenVerifier;
  /** Realtime-issued tokens (the socket GPS path); null without its key. */
  verifyRealtime: InternalTokenVerifier | null;
  /** Region aggregates for the admin service; absent: the routes do not exist. */
  admin?: { redis: Redis; pool: pg.Pool; zones: () => readonly CompiledZone[]; verifyAdmin: InternalTokenVerifier | null };
  ready?: () => Promise<void>;
  logLevel?: string;
}

const INGESTION_ERRORS = {
  driver_offline: () => new HttpError(409, "driver_offline", "Go online before sending your location"),
  session_mismatch: () => new HttpError(409, "session_mismatch", "This online session has ended; reload your driver status"),
  telemetry_unavailable: () =>
    new HttpError(503, "telemetry_unavailable", "Location updates cannot be stored right now; keep them and retry", {
      headers: { "retry-after": "5" },
    }),
};

const notReady = () =>
  new HttpError(503, "location_index_rebuilding", "Nearby drivers are temporarily unavailable", { headers: { "retry-after": "5" } });

/** ~50 m grid for the browse map: a marker never shows a driver's exact position. */
const quantize = (value: number) => Math.round(value / 0.0005) * 0.0005;

export function buildMarketplaceApp(deps: MarketplaceAppDeps) {
  const app = createServiceApp({ name: "marketplace", logLevel: deps.logLevel, readiness: deps.ready, bodyLimit: 32 * 1024 });

  /**
   * The driver id comes from a verified token, never from the body: the
   * gateway's (HTTP fallback, scope user) or the realtime service's (socket
   * frames, scope location:ingest). Each issuer has its own key.
   */
  async function uploader(request: FastifyRequest) {
    const token = request.headers[INTERNAL_TOKEN_HEADER];
    if (typeof token !== "string") throw new HttpError(401, "unauthenticated", "Missing or invalid service credentials");
    const fromGateway = await deps.verifyGateway(token);
    const claims = fromGateway?.scope === "user" ? fromGateway : deps.verifyRealtime ? await deps.verifyRealtime(token) : null;
    if (!claims || (claims !== fromGateway && claims.scope !== "location:ingest") || !claims.userId) {
      throw new HttpError(401, "unauthenticated", "Missing or invalid service credentials");
    }
    if (!claims.driverId) throw new HttpError(403, "not_a_driver", "This account is not registered as a driver");
    return claims.driverId;
  }

  app.post("/v1/driver/location/batch", async (request) => {
    const driverId = await uploader(request);
    const batch = parseBody(LocationBatchSchema, request.body ?? {});
    try {
      return await deps.ingestion.ingest(driverId, batch);
    } catch (error) {
      if (error instanceof IngestionError) throw INGESTION_ERRORS[error.code]();
      throw error;
    }
  });

  app.get("/v1/nearby-drivers", async (request): Promise<NearbyDrivers> => {
    await requireUser(request, deps.verifyGateway);
    const query = parseBody(NearbyQuerySchema, request.query ?? {});
    const nowMs = Date.now();
    let result;
    try {
      result = await deps.search({
        lat: query.lat,
        lon: query.lon,
        category: query.category,
        limit: deps.config.nearby.displayLimit,
        freshSec: deps.config.live.displayFreshSec,
      });
    } catch (error) {
      if (error instanceof LocationIndexNotReadyError) throw notReady();
      throw error;
    }
    const serverTime = new Date(nowMs).toISOString();
    if (result.status !== "ok") return { status: "outside_service_area", drivers: [], serverTime };
    return NearbyDriversSchema.parse({
      status: "ok",
      // Anonymous ids: stable while the index epoch lasts, unlinkable to the driver id.
      drivers: result.candidates.map((candidate) => ({
        markerId: createHmac("sha256", result.epoch).update(candidate.driverId).digest("base64url").slice(0, 16),
        lat: Number(quantize(candidate.lat).toFixed(4)),
        lon: Number(quantize(candidate.lon).toFixed(4)),
        headingDeg: candidate.headingDeg === null ? null : Math.round(candidate.headingDeg / 15) * 15 % 360,
        ageSec: Math.max(0, Math.floor((nowMs - candidate.receivedAtMs) / 1000)),
      })),
      serverTime,
    });
  });

  if (deps.admin) registerAdminRoutes(app, deps.admin);
  return app;
}
