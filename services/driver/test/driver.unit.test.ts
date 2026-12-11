import assert from "node:assert/strict";
import { test } from "node:test";

import { currentSession, decideAvailability, onlineAfterEligibility, presencePayload, type Driver } from "../src/domain/driver.ts";

const driver: Driver = {
  id: "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c01",
  userId: "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c02",
  eligibility: "ELIGIBLE",
  online: false,
  version: 3,
  vehicle: { category: "STANDARD", seats: 4 },
  identityUserVersion: 0,
  sessionId: null,
  sessionGeneration: 0,
};

test("an eligible driver with a vehicle goes online; a retry of the same command is unchanged", () => {
  assert.deepEqual(decideAvailability(driver, true, 3), { kind: "change" });
  assert.deepEqual(decideAvailability({ ...driver, online: true, version: 4 }, true, 3), { kind: "unchanged" });
});

test("stale version, missing approval or vehicle are rejected; going offline is always allowed", () => {
  assert.deepEqual(decideAvailability(driver, true, 2), { kind: "rejected", reason: "version_conflict" });
  assert.deepEqual(decideAvailability({ ...driver, eligibility: "PENDING" }, true), {
    kind: "rejected",
    reason: "driver_not_eligible",
  });
  assert.deepEqual(decideAvailability({ ...driver, vehicle: null }, true), { kind: "rejected", reason: "no_active_vehicle" });
  assert.deepEqual(decideAvailability({ ...driver, online: true, eligibility: "SUSPENDED" }, false), { kind: "change" });
});

test("losing eligibility forces offline", () => {
  assert.equal(onlineAfterEligibility({ ...driver, online: true }, "SUSPENDED"), false);
  assert.equal(onlineAfterEligibility({ ...driver, online: true }, "ELIGIBLE"), true);
});

test("presence events carry the full availability snapshot with the server-issued session", () => {
  const online = { ...driver, online: true, version: 4, sessionId: "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c03", sessionGeneration: 2 };
  assert.deepEqual(presencePayload(online), {
    driverId: driver.id,
    eligibility: "ELIGIBLE",
    online: true,
    sessionId: online.sessionId,
    sessionGeneration: 2,
    category: "STANDARD",
    seats: 4,
  });
  assert.deepEqual(currentSession(online), { sessionId: online.sessionId, generation: 2 });
  assert.equal(currentSession({ ...online, online: false }), null, "an offline driver has no current session");
});
