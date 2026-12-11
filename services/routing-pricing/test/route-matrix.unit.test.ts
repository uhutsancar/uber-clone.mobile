import assert from "node:assert/strict";
import { test } from "node:test";

import { createElementBudget } from "../src/domain/route.ts";
import { toMatrixElements } from "../src/infrastructure/google-route-matrix.ts";

test("matrix elements map per origin; proto3 defaults (index 0, empty status) are OK", () => {
  const elements = toMatrixElements(
    [
      { status: {}, condition: "ROUTE_EXISTS", distanceMeters: 820, duration: "160s" },
      { originIndex: 2, status: {}, condition: "ROUTE_NOT_FOUND" },
      { originIndex: 1, status: { code: 4 } },
    ],
    4,
  );
  assert.deepEqual(elements, [
    { originIndex: 0, status: "OK", durationSec: 160, distanceM: 820 },
    { originIndex: 1, status: "ERROR", durationSec: null, distanceM: null },
    { originIndex: 2, status: "NO_ROUTE", durationSec: null, distanceM: null },
    // No element for origin 3: an error, never an invented ETA.
    { originIndex: 3, status: "ERROR", durationSec: null, distanceM: null },
  ]);
});

test("elements for other destinations or unknown origins are ignored", () => {
  const elements = toMatrixElements(
    [
      { originIndex: 0, destinationIndex: 1, condition: "ROUTE_EXISTS", duration: "5s" },
      { originIndex: 9, condition: "ROUTE_EXISTS", duration: "5s" },
      { originIndex: 0, condition: "ROUTE_EXISTS" },
    ],
    1,
  );
  assert.deepEqual(elements, [{ originIndex: 0, status: "ERROR", durationSec: null, distanceM: null }]);
});

test("element budget is a fixed one-minute window", () => {
  let now = 120_000;
  const budget = createElementBudget(10, () => now);
  assert.equal(budget.take(6), true);
  assert.equal(budget.take(5), false, "would exceed the window");
  assert.equal(budget.take(4), true);
  assert.equal(budget.take(1), false);
  now += 59_999;
  assert.equal(budget.take(1), false, "same minute");
  now += 1;
  assert.equal(budget.take(10), true, "a new minute resets the window");
});
