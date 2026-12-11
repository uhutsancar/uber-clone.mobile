import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";

import { RouteUnavailableError, type LatLon, type MatrixElement, type RouteMatrixProvider } from "../domain/route.ts";

const ENDPOINT = "https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix";
const FIELD_MASK = "originIndex,destinationIndex,status,condition,distanceMeters,duration";

// Proto3 JSON omits default values: index 0 and an OK status can be absent.
const ElementSchema = z.object({
  originIndex: z.number().int().nonnegative().optional(),
  destinationIndex: z.number().int().nonnegative().optional(),
  status: z.object({ code: z.number().int().optional() }).optional(),
  condition: z.string().optional(),
  distanceMeters: z.number().int().nonnegative().optional(),
  duration: z.string().regex(/^\d+(\.\d+)?s$/).optional(),
});
const ResponseSchema = z.array(ElementSchema);

const waypoint = (point: LatLon) => ({ waypoint: { location: { latLng: { latitude: point.lat, longitude: point.lon } } } });

/** Maps the provider's elements to one result per origin; a missing element is an error, never a guess. */
export function toMatrixElements(raw: z.infer<typeof ResponseSchema>, originCount: number): MatrixElement[] {
  const elements: MatrixElement[] = Array.from({ length: originCount }, (_, originIndex) => ({
    originIndex,
    status: "ERROR",
    durationSec: null,
    distanceM: null,
  }));
  for (const element of raw) {
    const originIndex = element.originIndex ?? 0;
    if ((element.destinationIndex ?? 0) !== 0 || originIndex >= originCount) continue;
    if ((element.status?.code ?? 0) !== 0) continue;
    if (element.condition === "ROUTE_NOT_FOUND") {
      elements[originIndex] = { originIndex, status: "NO_ROUTE", durationSec: null, distanceM: null };
    } else if (element.condition === "ROUTE_EXISTS" && element.duration !== undefined) {
      elements[originIndex] = {
        originIndex,
        status: "OK",
        durationSec: Math.round(Number.parseFloat(element.duration)),
        distanceM: element.distanceMeters ?? 0,
      };
    }
  }
  return elements;
}

/**
 * Google Routes computeRouteMatrix (traffic aware, DRIVE) with the server-only
 * key. Per-element errors stay per element; a transport, status or body error
 * fails the whole call (the dispatcher then ranks by distance, labelled so).
 */
export function createGoogleRouteMatrixProvider(options: {
  apiKey: string;
  timeoutMs: number;
  log: FastifyBaseLogger;
  fetchImpl?: typeof fetch;
}): RouteMatrixProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    source: "google_routes",
    async computeMatrix(origins, destination) {
      const started = performance.now();
      let response: Response;
      try {
        response = await fetchImpl(ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": options.apiKey, "x-goog-fieldmask": FIELD_MASK },
          body: JSON.stringify({
            origins: origins.map(waypoint),
            destinations: [waypoint(destination)],
            travelMode: "DRIVE",
            routingPreference: "TRAFFIC_AWARE",
          }),
          signal: AbortSignal.timeout(options.timeoutMs),
        });
      } catch (error) {
        options.log.warn({ provider: "google_route_matrix", err: (error as Error).name }, "route matrix provider unreachable");
        throw new RouteUnavailableError("The route matrix provider is unreachable");
      }
      options.log.info(
        { provider: "google_route_matrix", status: response.status, elements: origins.length, ms: Math.round(performance.now() - started) },
        "route matrix request",
      );
      if (!response.ok) throw new RouteUnavailableError(`The route matrix provider answered ${response.status}`);
      const parsed = ResponseSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) throw new RouteUnavailableError("The route matrix provider response is malformed");
      return toMatrixElements(parsed.data, origins.length);
    },
  };
}
