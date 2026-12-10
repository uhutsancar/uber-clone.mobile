export interface LatLon {
  lat: number;
  lon: number;
}

export interface RouteResult {
  distanceM: number;
  durationSec: number;
  /** Encoded polyline for display; never stored (provider terms). */
  polyline: string | null;
}

/** Map domain port (docs/spec/03 §7.1). */
export interface RouteProvider {
  readonly source: "google_routes";
  /** null: the provider answered and found no drivable route. Throws RouteUnavailableError when it cannot answer. */
  computeRoute(from: LatLon, to: LatLon): Promise<RouteResult | null>;
}

export class RouteUnavailableError extends Error {
  override name = "RouteUnavailableError";
}
