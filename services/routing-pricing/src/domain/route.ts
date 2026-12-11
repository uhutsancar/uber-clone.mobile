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

export interface MatrixElement {
  originIndex: number;
  status: "OK" | "NO_ROUTE" | "ERROR";
  durationSec: number | null;
  distanceM: number | null;
}

/** Many origins (candidate drivers) to one destination (the pickup): dispatch ETA (docs/spec/05b §5). */
export interface RouteMatrixProvider {
  readonly source: "google_routes";
  /** One element per origin, in origin order. Throws RouteUnavailableError when the provider cannot answer. */
  computeMatrix(origins: LatLon[], destination: LatLon): Promise<MatrixElement[]>;
}

/**
 * Fixed one-minute window of matrix elements (Google bills per element), so a
 * burst of dispatch attempts cannot run up the provider bill or quota. The
 * budget is per replica: the configured value is divided by the replica count.
 */
export function createElementBudget(perMinute: number, now: () => number = Date.now) {
  let windowStart = 0;
  let used = 0;
  return {
    /** Reserves `elements`; false when the window has no room left (the caller falls back or retries later). */
    take(elements: number): boolean {
      const minute = Math.floor(now() / 60_000);
      if (minute !== windowStart) {
        windowStart = minute;
        used = 0;
      }
      if (used + elements > perMinute) return false;
      used += elements;
      return true;
    },
  };
}
