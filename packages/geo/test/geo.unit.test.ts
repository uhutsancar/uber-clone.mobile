import assert from "node:assert/strict";
import { test } from "node:test";

import type { MultiPolygon } from "geojson";
import { getPentagons } from "h3-js";
import { s2 } from "s2js";

import {
  capAround,
  cellToBoundary,
  cellToLatLng,
  compileZone,
  coverRegion,
  findZone,
  gridDisk,
  haversineMeters,
  isMarketCell,
  marketCell,
  normalizeHeading,
  pointToS2CellId,
  pointToS2Token,
  s2TokenLevel,
  s2TokenToCellId,
  zoneContainsPoint,
  zonesIntersectingCap,
} from "../src/index.ts";

/** The seeded Bursa service area (same ring as migration 0016), GeoJSON lon/lat. */
export const BURSA: MultiPolygon = {
  type: "MultiPolygon",
  coordinates: [[[[28.8, 40.12], [29.25, 40.12], [29.25, 40.3], [29.05, 40.32], [28.8, 40.28], [28.8, 40.12]]]],
};

/** Deterministic pseudo-random sequence (no Math.random in tests that must be reproducible). */
function lcg(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/*
 * Independent oracle for the S2 leaf cell id, written from the published S2
 * definitions (face projection, quadratic UV->ST, Hilbert curve orientation
 * tables), sharing no code with s2js.
 */
const IJ_TO_POS = [
  [0, 1, 3, 2],
  [0, 3, 1, 2],
  [2, 3, 1, 0],
  [2, 1, 3, 0],
];
const POS_TO_ORIENTATION = [1, 0, 0, 3];

function oracleLeafId(latDeg: number, lonDeg: number): bigint {
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  const [x, y, z] = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
  const abs = [Math.abs(x), Math.abs(y), Math.abs(z)];
  let axis = abs[0]! > abs[1]! ? 0 : 1;
  if (abs[2]! > abs[axis]!) axis = 2;
  const face = [x, y, z][axis]! < 0 ? axis + 3 : axis;
  const [u, v] = [
    [y / x, z / x],
    [-x / y, z / y],
    [-x / z, -y / z],
    [z / x, y / x],
    [z / y, -x / y],
    [-y / z, -x / z],
  ][face]!;
  const st = (w: number) => (w >= 0 ? 0.5 * Math.sqrt(1 + 3 * w) : 1 - 0.5 * Math.sqrt(1 - 3 * w));
  const ij = (w: number) => Math.min(2 ** 30 - 1, Math.max(0, Math.floor(st(w) * 2 ** 30)));
  const i = ij(u!);
  const j = ij(v!);
  let id = BigInt(face) << 61n;
  let orientation = face & 1;
  for (let k = 29; k >= 0; k--) {
    const pos = IJ_TO_POS[orientation]![(((i >> k) & 1) << 1) | ((j >> k) & 1)]!;
    id |= BigInt(pos) << BigInt(2 * k + 1);
    orientation ^= POS_TO_ORIENTATION[pos]!;
  }
  return id | 1n;
}

test("S2 leaf ids match an independent implementation of the S2 projection and Hilbert curve", () => {
  const random = lcg(20261211);
  const points: [number, number][] = [
    [40.2146237, 28.922387],
    [0.000001, 0.000001],
    [-33.8688, 151.2093],
    [89.9, 10],
    [-89.9, -170],
    [12.5, 179.9999],
    [12.5, -179.9999],
  ];
  for (let n = 0; n < 2_000; n++) points.push([random() * 179.8 - 89.9, random() * 359.8 - 179.9]);
  for (const [lat, lon] of points) {
    assert.equal(pointToS2CellId(lat, lon), oracleLeafId(lat, lon), `leaf of (${lat}, ${lon})`);
  }
});

test("S2 face goldens, token round trip, hierarchy and 64-bit precision", () => {
  // Level-0 cells of the six cube faces (S2 definition: id = face<<61 | 1<<60).
  assert.equal(pointToS2Token(0, 0, 0), "1");
  assert.equal(pointToS2Token(0, 90, 0), "3");
  assert.equal(pointToS2Token(90, 0, 0), "5");
  assert.equal(pointToS2Token(0, 180, 0), "7");
  assert.equal(pointToS2Token(-90, 0, 0), "b");

  const token = pointToS2Token(40.2146237, 28.922387);
  assert.match(token, /^[0-9a-f]{1,16}$/);
  assert.equal(s2TokenLevel(token), 15);
  const id = s2TokenToCellId(token);
  assert.equal(typeof id, "bigint");
  assert.equal(s2.cellid.toToken(id), token);
  assert.ok(id > BigInt(Number.MAX_SAFE_INTEGER));
  // A leaf (level 30) id has ~61 significant bits: a JS number would silently change it,
  // so ids stay BigInt/tokens end to end.
  const leaf = pointToS2CellId(40.2146237, 28.922387);
  assert.equal(s2.cellid.level(leaf), 30);
  assert.notEqual(BigInt(Number(leaf)), leaf);
  assert.equal(s2.cellid.fromToken(s2.cellid.toToken(leaf)), leaf);
  // Every coarser level contains the finer cell.
  for (let level = 0; level < 15; level++) {
    assert.ok(s2.cellid.contains(pointToS2CellId(40.2146237, 28.922387, level), id));
  }
  // Swapping lat and lon is a different place.
  assert.notEqual(pointToS2Token(28.922387, 40.2146237), token);
  assert.throws(() => s2TokenToCellId("zz"), RangeError);
});

test("service zone: exact containment refines the outer covering; lat/lon swap is rejected", () => {
  const zone = compileZone({ id: "z1", regionId: "bursa", name: "bursa-core", version: 1, geometry: BURSA });
  assert.ok(zone.coveringTokens.length > 0 && zone.coveringTokens.length <= 64);
  assert.equal(zoneContainsPoint(zone, 40.2146237, 28.922387), true);
  assert.equal(zoneContainsPoint(zone, 28.922387, 40.2146237), false);
  assert.equal(zoneContainsPoint(zone, 40.37, 28.88), false); // Mudanya, outside the area
  assert.equal(findZone([zone], 40.19, 29.06)?.regionId, "bursa");

  // Points inside the covering but outside the polygon exist (outer covering), and are refused.
  let falsePositives = 0;
  for (let lat = 40.05; lat <= 40.4; lat += 0.005) {
    for (let lon = 28.7; lon <= 29.35; lon += 0.005) {
      const covered = zone.covering.containsCellID(pointToS2CellId(lat, lon));
      const inside = zoneContainsPoint(zone, lat, lon);
      if (inside) assert.ok(covered, "the covering never misses an inside point");
      if (covered && !inside) falsePositives++;
    }
  }
  assert.ok(falsePositives > 0);
});

test("polygon holes, antimeridian and pole", () => {
  const withHole = compileZone({
    id: "z2",
    regionId: "test",
    name: "ring",
    version: 1,
    geometry: {
      type: "MultiPolygon",
      coordinates: [
        [
          [[10, 10], [11, 10], [11, 11], [10, 11], [10, 10]],
          [[10.4, 10.4], [10.4, 10.6], [10.6, 10.6], [10.6, 10.4], [10.4, 10.4]],
        ],
      ],
    },
  });
  assert.equal(zoneContainsPoint(withHole, 10.2, 10.2), true);
  assert.equal(zoneContainsPoint(withHole, 10.5, 10.5), false);

  // A loop across the antimeridian, counter-clockwise: S2 needs no splitting.
  const vertices = [[-1, 179], [-1, -179], [1, -179], [1, 179]].map(([lat, lon]) => s2.Point.fromLatLng(s2.LatLng.fromDegrees(lat!, lon!)));
  const polygon = new s2.Polygon([new s2.Loop(vertices)]);
  const at = (lat: number, lon: number) => s2.Point.fromLatLng(s2.LatLng.fromDegrees(lat, lon));
  assert.equal(polygon.containsPoint(at(0, 179.9)), true);
  assert.equal(polygon.containsPoint(at(0, -179.9)), true);
  assert.equal(polygon.containsPoint(at(0, 0)), false);
  const capTokens = new Set(coverRegion(capAround(0, 179.999, 2_000), { minLevel: 8, maxLevel: 13, maxCells: 16 }));
  const coveredBy = (lat: number, lon: number) => [...capTokens].some((token) => s2.cellid.contains(s2TokenToCellId(token), pointToS2CellId(lat, lon)));
  assert.equal(coveredBy(0, 179.995), true);
  assert.equal(coveredBy(0, -179.995), true);

  assert.match(pointToS2Token(90, 0), /^[0-9a-f]+$/);
  assert.match(pointToS2Token(-90, 45), /^[0-9a-f]+$/);
});

test("search caps find only the zones they touch", () => {
  const bursa = compileZone({ id: "z1", regionId: "bursa", name: "core", version: 1, geometry: BURSA });
  const far = compileZone({
    id: "z3",
    regionId: "istanbul",
    name: "core",
    version: 1,
    geometry: { type: "MultiPolygon", coordinates: [[[[28.6, 40.9], [29.4, 40.9], [29.4, 41.2], [28.6, 41.2], [28.6, 40.9]]]] },
  });
  assert.deepEqual(zonesIntersectingCap([bursa, far], 40.2, 29.0, 8_000).map((zone) => zone.regionId), ["bursa"]);
  // Just outside Bursa's eastern edge, an 8 km cap still reaches into Bursa.
  assert.deepEqual(zonesIntersectingCap([bursa, far], 40.2, 29.3, 8_000).map((zone) => zone.regionId), ["bursa"]);
  assert.deepEqual(zonesIntersectingCap([bursa, far], 39.0, 32.0, 8_000), []);
});

test("haversine: known distances, antimeridian and antipodes stay finite", () => {
  const degree = (Math.PI / 180) * 6_371_008.8;
  assert.ok(Math.abs(haversineMeters({ lat: 0, lon: 0 }, { lat: 0, lon: 1 }) - degree) < 1e-6);
  assert.ok(Math.abs(haversineMeters({ lat: 0, lon: 179.5 }, { lat: 0, lon: -179.5 }) - degree) < 1e-6);
  const antipodal = haversineMeters({ lat: 0, lon: 0 }, { lat: 0, lon: 180 });
  assert.ok(Number.isFinite(antipodal) && Math.abs(antipodal - Math.PI * 6_371_008.8) < 1e-3);
  assert.equal(haversineMeters({ lat: 40.2, lon: 29 }, { lat: 40.2, lon: 29 }), 0);
  assert.equal(normalizeHeading(-1), null);
  assert.equal(normalizeHeading(null), null);
  assert.equal(normalizeHeading(725), 5);
  assert.equal(normalizeHeading(0), 0);
});

test("H3: reference cell, string indexes, neighbours, pentagons and (lat, lon) order", () => {
  // Example from the H3 documentation.
  assert.equal(marketCell(37.3615593, -122.0553238, 7), "87283472bffffff");
  const cell = marketCell(40.2146237, 28.922387);
  assert.ok(isMarketCell(cell));
  assert.equal(typeof cell, "string");
  assert.equal(gridDisk(cell, 1).length, 7);
  assert.equal(cellToBoundary(cell).length, 6);
  const [lat, lon] = cellToLatLng(cell);
  assert.ok(Math.abs(lat! - 40.2146237) < 0.01 && Math.abs(lon! - 28.922387) < 0.01);
  assert.notEqual(marketCell(28.922387, 40.2146237), cell);
  const pentagons = getPentagons(8);
  assert.equal(pentagons.length, 12);
  assert.equal(gridDisk(pentagons[0]!, 1).length, 6);
  assert.equal(isMarketCell("8828308281fffff0"), false);
});
