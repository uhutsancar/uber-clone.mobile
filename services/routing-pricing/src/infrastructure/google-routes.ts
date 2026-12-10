import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";

import { RouteUnavailableError, type LatLon, type RouteProvider } from "../domain/route.ts";

const ENDPOINT = "https://routes.googleapis.com/directions/v2:computeRoutes";
// Field mask: only what pricing and the map need (billing depends on it).
const FIELD_MASK = "routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline";

const ResponseSchema = z.object({
  routes: z
    .array(
      z.object({
        distanceMeters: z.number().int().nonnegative().optional(),
        duration: z.string().regex(/^\d+(\.\d+)?s$/).optional(),
        polyline: z.object({ encodedPolyline: z.string() }).optional(),
      }),
    )
    .optional(),
});

const waypoint = (point: LatLon) => ({ location: { latLng: { latitude: point.lat, longitude: point.lon } } });

/**
 * Google Routes API computeRoutes with the server-only key. Any failure is
 * "unavailable": no fallback route or price is invented. Logs carry status and
 * latency only, never coordinates or the key.
 */
export function createGoogleRoutesProvider(options: {
  apiKey: string;
  timeoutMs: number;
  log: FastifyBaseLogger;
  fetchImpl?: typeof fetch;
}): RouteProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    source: "google_routes",
    async computeRoute(from, to) {
      const started = performance.now();
      let response: Response;
      try {
        response = await fetchImpl(ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": options.apiKey, "x-goog-fieldmask": FIELD_MASK },
          body: JSON.stringify({ origin: waypoint(from), destination: waypoint(to), travelMode: "DRIVE", routingPreference: "TRAFFIC_AWARE" }),
          signal: AbortSignal.timeout(options.timeoutMs),
        });
      } catch (error) {
        options.log.warn({ provider: "google_routes", err: (error as Error).name }, "route provider unreachable");
        throw new RouteUnavailableError("The route provider is unreachable");
      }
      options.log.info({ provider: "google_routes", status: response.status, ms: Math.round(performance.now() - started) }, "route request");
      if (!response.ok) throw new RouteUnavailableError(`The route provider answered ${response.status}`);
      const parsed = ResponseSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) throw new RouteUnavailableError("The route provider response is malformed");
      const route = parsed.data.routes?.[0];
      if (!route) return null;
      return {
        distanceM: route.distanceMeters ?? 0,
        durationSec: Math.round(Number.parseFloat(route.duration ?? "0s")),
        polyline: route.polyline?.encodedPolyline ?? null,
      };
    },
  };
}
