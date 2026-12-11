/** WGS84 point in degrees. Order is always (lat, lon) in this code; adapters that want (lon, lat) say so. */
export interface LatLon {
  lat: number;
  lon: number;
}

/** IUGG mean Earth radius, the usual sphere for haversine. */
export const EARTH_MEAN_RADIUS_M = 6_371_008.8;

/**
 * Redis GEO stores points as 52-bit geohashes in Web Mercator and rejects
 * latitudes beyond this limit (EPSG:900913). Such points are refused with an
 * explicit reason instead of being clamped.
 */
export const REDIS_GEO_MAX_LAT = 85.05112878;

/** Finite and inside the WGS84 ranges. 0 is a valid coordinate; null/undefined/NaN are not. */
export function isValidLatLon(lat: unknown, lon: unknown): lat is number {
  return (
    typeof lat === "number" &&
    typeof lon === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

const rad = (deg: number) => (deg * Math.PI) / 180;

/**
 * Great-circle distance on the mean sphere. The intermediate term is clamped
 * to [0, 1] so rounding never yields NaN for (near-)antipodal points. This is
 * a straight-line distance, never a driving time.
 */
export function haversineMeters(a: LatLon, b: LatLon): number {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_MEAN_RADIUS_M * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

/** Heading in [0, 360). Unknown (null, negative as reported by Android, non-finite) is null. */
export function normalizeHeading(heading: number | null | undefined): number | null {
  if (heading === null || heading === undefined || !Number.isFinite(heading) || heading < 0) return null;
  return ((heading % 360) + 360) % 360;
}
