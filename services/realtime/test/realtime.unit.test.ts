import assert from "node:assert/strict";
import { test } from "node:test";

import { SOCKET_EVENTS, type EventEnvelope } from "@uber-clone/contracts";

import { createThrottle, paymentEmissions, rideEmissions } from "../src/fanout.ts";

const RIDE = "0193a0a0-0000-7000-8000-00000000000a";
const DRIVER = "0193a0a0-0000-7000-8000-00000000000d";
const OFFER = "0193a0a0-0000-7000-8000-00000000000f";
const NOW = "2026-12-11T10:00:00.000Z";

function rideEvent(eventType: string, version: number, payload: Record<string, unknown>): EventEnvelope {
  return {
    eventId: "0193a0a0-0000-7000-8000-000000000001",
    eventType,
    schemaVersion: 1,
    aggregateType: "ride",
    aggregateId: RIDE,
    aggregateVersion: version,
    occurredAt: NOW,
    producer: "ride-service",
    correlationId: "c",
    causationId: null,
    regionId: "bursa",
    payload: { rideId: RIDE, ...payload },
  };
}

test("a reservation sends the offer to that driver's room only, plus the ride state", () => {
  const { emissions, changes } = rideEmissions(
    rideEvent("DriverReserved", 3, { state: "OFFERED", driverId: DRIVER, offerId: OFFER, offerExpiresAt: NOW }),
    NOW,
    null,
  );
  assert.deepEqual(
    emissions.map((emission) => [emission.room, emission.event]),
    [
      [`ride:${RIDE}`, SOCKET_EVENTS.rideState],
      [`driver:${DRIVER}`, SOCKET_EVENTS.driverOffer],
    ],
  );
  assert.deepEqual(emissions[1]!.payload, { offerId: OFFER, rideId: RIDE, rideVersion: 3, expiresAt: NOW, serverTime: NOW });
  assert.deepEqual(changes, [{ kind: "offer-open", rideId: RIDE, driverId: DRIVER }]);
});

test("acceptance closes the offer and starts trip tracking", () => {
  const { emissions, changes } = rideEmissions(rideEvent("DriverAssigned", 4, { state: "DRIVER_ASSIGNED", driverId: DRIVER, offerId: OFFER }), NOW, null);
  assert.equal(emissions[1]!.event, SOCKET_EVENTS.driverOfferClosed);
  assert.equal(emissions[1]!.payload.reason, "accepted");
  assert.deepEqual(changes, [{ kind: "assign", rideId: RIDE, driverId: DRIVER }]);
});

test("a cancel during an offer tells the offered driver; completion ends the room", () => {
  const cancelled = rideEmissions(rideEvent("RideCancelled", 5, { state: "CANCELLED" }), NOW, DRIVER);
  assert.deepEqual(
    cancelled.emissions.map((emission) => [emission.room, emission.event, emission.payload.reason]),
    [
      [`ride:${RIDE}`, SOCKET_EVENTS.rideState, undefined],
      [`driver:${DRIVER}`, SOCKET_EVENTS.driverOfferClosed, "cancelled"],
    ],
  );
  assert.deepEqual(cancelled.changes, [{ kind: "end", rideId: RIDE }]);
  const completed = rideEmissions(rideEvent("RideCompleted", 9, { state: "COMPLETED", driverId: DRIVER }), NOW, null);
  assert.equal(completed.emissions.length, 1);
  assert.deepEqual(completed.changes, [{ kind: "end", rideId: RIDE }]);
});

test("a payload for another ride is ignored", () => {
  const event = rideEvent("RideStarted", 7, { state: "IN_PROGRESS" });
  event.payload.rideId = DRIVER;
  assert.deepEqual(rideEmissions(event, NOW, null), { emissions: [], changes: [] });
});

test("payment status goes to the ride room with the payment version", () => {
  const event = { ...rideEvent("PaymentAuthorized", 2, {}), aggregateType: "payment", payload: { rideId: RIDE, state: "AUTHORIZED" } };
  assert.deepEqual(paymentEmissions(event, NOW), [
    { room: `ride:${RIDE}`, event: SOCKET_EVENTS.paymentStatus, payload: { rideId: RIDE, state: "AUTHORIZED", paymentVersion: 2, serverTime: NOW } },
  ]);
});

test("trip location throttle: one emission per interval and driver", () => {
  const allow = createThrottle(1_000);
  assert.equal(allow("a", 0), true);
  assert.equal(allow("a", 500), false);
  assert.equal(allow("b", 500), true);
  assert.equal(allow("a", 1_000), true);
});
