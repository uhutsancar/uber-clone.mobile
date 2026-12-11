import type { MultiPolygon, Polygon as GeoJsonPolygon } from "geojson";
import { geojson, s2 } from "s2js";

import { EARTH_MEAN_RADIUS_M } from "./coordinates.ts";

/*
 * Google S2 through s2js (a TypeScript port of the Go/C++ S2 library, Apache-2.0;
 * not Google's own binary). S2 is used for what H3 is not: service-zone
 * polygons, their cell coverings, point-in-zone checks and finding which
 * zones (Redis shards) a search radius touches. It is not a routing or GPS
 * provider. Cell ids are BigInt inside this module and hex tokens outside it:
 * a 64-bit id never becomes a JS number (53-bit mantissa).
 */

/** Level of the token stored with every live GPS snapshot (~0.08 km² cells). */
export const S2_SNAPSHOT_LEVEL = 15;

/** Covering budget of a service zone: coarse enough to cache, fine enough to reject most outside points cheaply. */
export const ZONE_COVER = { minLevel: 8, maxLevel: 13, maxCells: 64 } as const;
/** Covering budget of a search cap (shard discovery). */
export const CAP_COVER = { minLevel: 8, maxLevel: 13, maxCells: 16 } as const;

export interface CoverOptions {
  minLevel: number;
  maxLevel: number;
  maxCells: number;
}

const leafOf = (lat: number, lon: number): bigint => s2.cellid.fromLatLng(s2.LatLng.fromDegrees(lat, lon));
const pointOf = (lat: number, lon: number) => s2.Point.fromLatLng(s2.LatLng.fromDegrees(lat, lon));

/** The S2 cell id of a point at a level (30 = leaf), as BigInt. */
export function pointToS2CellId(lat: number, lon: number, level = 30): bigint {
  if (!Number.isInteger(level) || level < 0 || level > 30) throw new RangeError("S2 level must be 0..30");
  const leaf = leafOf(lat, lon);
  return level === 30 ? leaf : s2.cellid.parent(leaf, level);
}

/** Hex token of the point's cell (trailing zeros dropped, as in the reference library). */
export function pointToS2Token(lat: number, lon: number, level = S2_SNAPSHOT_LEVEL): string {
  return s2.cellid.toToken(pointToS2CellId(lat, lon, level));
}

export function s2TokenToCellId(token: string): bigint {
  const id = s2.cellid.fromToken(token);
  if (!s2.cellid.valid(id)) throw new RangeError("invalid S2 token");
  return id;
}

export function s2TokenLevel(token: string): number {
  return s2.cellid.level(s2TokenToCellId(token));
}

/** A spherical cap: everything within radiusM (great-circle) of the center. */
export function capAround(lat: number, lon: number, radiusM: number) {
  return s2.Cap.fromCenterAngle(pointOf(lat, lon), radiusM / EARTH_MEAN_RADIUS_M);
}

/** Outer covering of a region as normalized cell tokens. It may contain points outside the region. */
export function coverRegion(region: s2.Polygon | s2.Cap, options: CoverOptions): string[] {
  const covering = new s2.RegionCoverer(options).covering(region);
  return [...covering].map((id) => s2.cellid.toToken(id));
}

export interface ServiceZoneInput {
  id: string;
  regionId: string;
  name: string;
  version: number;
  /** GeoJSON (lon, lat order) as stored in PostGIS. Ring orientation is normalized by the decoder. */
  geometry: MultiPolygon | GeoJsonPolygon;
}

export interface CompiledZone {
  id: string;
  regionId: string;
  name: string;
  version: number;
  polygons: s2.Polygon[];
  /** Outer covering: a cheap first filter, always refined by exact containment. */
  covering: s2.CellUnion;
  coveringTokens: string[];
}

/** Decodes and validates a versioned zone and caches its covering (computed once per zone version, never per request). */
export function compileZone(input: ServiceZoneInput, options: CoverOptions = ZONE_COVER): CompiledZone {
  const decoded = geojson.fromGeoJSON(input.geometry);
  const polygons = (Array.isArray(decoded) ? decoded : [decoded]) as s2.Polygon[];
  if (polygons.length === 0 || !polygons.every((polygon) => polygon instanceof s2.Polygon)) {
    throw new Error(`service zone ${input.name} is not a polygon`);
  }
  for (const polygon of polygons) {
    const error = polygon.validate();
    if (error) throw new Error(`service zone ${input.name} v${input.version} is invalid: ${error.message}`);
  }
  const coverer = new s2.RegionCoverer(options);
  const covering = s2.CellUnion.fromUnion(...polygons.map((polygon) => coverer.covering(polygon)));
  return {
    id: input.id,
    regionId: input.regionId,
    name: input.name,
    version: input.version,
    polygons,
    covering,
    coveringTokens: [...covering].map((id) => s2.cellid.toToken(id)),
  };
}

/**
 * Exact point-in-zone on the sphere: covering filter first, then S2 polygon
 * containment. S2 uses a semi-open boundary model: a point exactly on an edge
 * shared by two zones belongs to exactly one of them (never both, never none).
 */
export function zoneContainsPoint(zone: CompiledZone, lat: number, lon: number): boolean {
  if (!zone.covering.containsCellID(leafOf(lat, lon))) return false;
  const point = pointOf(lat, lon);
  return zone.polygons.some((polygon) => polygon.containsPoint(point));
}

/** The zone that serves this point, if any. */
export function findZone(zones: readonly CompiledZone[], lat: number, lon: number): CompiledZone | null {
  return zones.find((zone) => zoneContainsPoint(zone, lat, lon)) ?? null;
}

/**
 * Zones whose covering intersects the cap of radiusM around the point: the
 * bounded set of shards a nearby search must look into (e.g. near a city
 * border). Outer approximation; exact distance filtering happens per driver.
 */
export function zonesIntersectingCap(zones: readonly CompiledZone[], lat: number, lon: number, radiusM: number): CompiledZone[] {
  const capCovering = new s2.RegionCoverer(CAP_COVER).covering(capAround(lat, lon, radiusM));
  return zones.filter((zone) => s2.CellUnion.fromIntersection(capCovering, zone.covering).length > 0);
}
