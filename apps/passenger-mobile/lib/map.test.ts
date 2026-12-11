/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import { calculateRegion, decodePolyline } from "./map.ts";

test("decodes Google's reference polyline", () => {
  // From Google's Encoded Polyline Algorithm documentation.
  assert.deepEqual(decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@"), [
    { latitude: 38.5, longitude: -120.2 },
    { latitude: 40.7, longitude: -120.95 },
    { latitude: 43.252, longitude: -126.453 },
  ]);
});

test("a truncated polyline stops at the last whole point instead of throwing", () => {
  assert.deepEqual(decodePolyline("_p~iF~ps|U_ulL"), [{ latitude: 38.5, longitude: -120.2 }]);
  assert.deepEqual(decodePolyline(""), []);
});

test("a region never has a zero span", () => {
  const region = calculateRegion({ userLatitude: 40, userLongitude: 29, destinationLatitude: 40, destinationLongitude: 29 });
  assert.ok(region.latitudeDelta > 0 && region.longitudeDelta > 0);
});
