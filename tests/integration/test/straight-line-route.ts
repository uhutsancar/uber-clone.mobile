import type { LatLon, RouteProvider } from "../../../services/routing-pricing/src/domain/route.ts";

/**
 * Test fixture for the sandbox and perf profiles only (B-05: no Google Routes
 * key; Google is never load tested): great-circle distance with a detour
 * factor, at 30 km/h. The core profile uses Google Routes.
 */
export const straightLineRoutes: RouteProvider = {
  source: "google_routes",
  async computeRoute(from: LatLon, to: LatLon) {
    const rad = (deg: number) => (deg * Math.PI) / 180;
    const a =
      Math.sin(rad(to.lat - from.lat) / 2) ** 2 + Math.cos(rad(from.lat)) * Math.cos(rad(to.lat)) * Math.sin(rad(to.lon - from.lon) / 2) ** 2;
    const distanceM = Math.round(2 * 6_371_000 * Math.asin(Math.sqrt(a)) * 1.3);
    return { distanceM, durationSec: Math.max(60, Math.round(distanceM / (30_000 / 3_600))), polyline: null };
  },
};
