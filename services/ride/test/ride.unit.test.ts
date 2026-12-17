import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { decodeCursor, encodeCursor } from "../src/application/history-cursor.ts";
import {
  RULES,
  START_AUTHORIZATION_MARGIN_MS,
  TERMINAL_STATES,
  decideTransition,
  paymentAllowsStart,
  type RideCommand,
  type RideState,
} from "../src/domain/ride.ts";

const ride = (state: RideState, version = 3) => ({ state, version });

test("the happy path runs through every state in order", () => {
  const path: [RideCommand, "SYSTEM" | "DRIVER", RideState][] = [
    ["PAYMENT_AUTHORIZED", "SYSTEM", "SEARCHING"],
    ["RESERVE", "SYSTEM", "OFFERED"],
    ["ACCEPT_OFFER", "DRIVER", "DRIVER_ASSIGNED"],
    ["DRIVER_ARRIVING", "DRIVER", "DRIVER_ARRIVING"],
    ["DRIVER_ARRIVED", "DRIVER", "DRIVER_ARRIVED"],
    ["START", "DRIVER", "IN_PROGRESS"],
    ["COMPLETE", "DRIVER", "COMPLETED"],
  ];
  let state: RideState = "AWAITING_PAYMENT";
  for (const [command, actor, next] of path) {
    const decision = decideTransition(ride(state), command, actor);
    assert.equal(decision.kind, "apply", `${command} from ${state}`);
    assert.equal(decision.kind === "apply" && decision.to, next);
    state = next;
  }
});

test("terminal states accept no transition, and a started trip cannot be cancelled normally", () => {
  for (const terminal of TERMINAL_STATES) {
    for (const command of Object.keys(RULES) as RideCommand[]) {
      if (RULES[command].to === terminal) continue;
      for (const actor of RULES[command].actors) {
        assert.deepEqual(decideTransition(ride(terminal), command, actor), { kind: "rejected", reason: "invalid_transition" }, `${command} from ${terminal}`);
      }
    }
  }
  assert.deepEqual(decideTransition(ride("IN_PROGRESS"), "CANCEL", "RIDER"), { kind: "rejected", reason: "invalid_transition" });
});

test("no SEARCHING without payment authorization, actors are checked, versions are compared", () => {
  assert.deepEqual(decideTransition(ride("AWAITING_PAYMENT"), "RESERVE", "SYSTEM"), { kind: "rejected", reason: "invalid_transition" });
  assert.deepEqual(decideTransition(ride("AWAITING_PAYMENT"), "PAYMENT_AUTHORIZED", "RIDER"), { kind: "rejected", reason: "forbidden" });
  assert.deepEqual(decideTransition(ride("DRIVER_ARRIVED"), "START", "RIDER"), { kind: "rejected", reason: "forbidden" });
  assert.deepEqual(decideTransition(ride("SEARCHING", 4), "CANCEL", "RIDER", 3), { kind: "rejected", reason: "version_conflict" });
  assert.equal(decideTransition(ride("SEARCHING", 4), "CANCEL", "RIDER", 4).kind, "apply");
});

test("a repeated command is unchanged even with an old version; offer commands are not repeatable", () => {
  assert.deepEqual(decideTransition(ride("CANCELLED", 5), "CANCEL", "RIDER", 4), { kind: "unchanged" });
  assert.deepEqual(decideTransition(ride("COMPLETED"), "COMPLETE", "DRIVER"), { kind: "unchanged" });
  assert.deepEqual(decideTransition(ride("OFFERED"), "RESERVE", "SYSTEM"), { kind: "rejected", reason: "invalid_transition" });
});

test("booking emits RideCreated; the authorized payment emits RideRequested (the dispatch trigger)", () => {
  assert.deepEqual(decideTransition(ride("AWAITING_PAYMENT"), "PAYMENT_AUTHORIZED", "SYSTEM"), { kind: "apply", to: "SEARCHING", event: "RideRequested" });
  assert.deepEqual(decideTransition(ride("SEARCHING"), "PAYMENT_AUTHORIZED", "SYSTEM"), { kind: "unchanged" });
  assert.deepEqual(decideTransition(ride("CANCELLED"), "PAYMENT_AUTHORIZED", "SYSTEM"), { kind: "rejected", reason: "invalid_transition" });
});

test("a trip starts only on a valid, not soon expiring payment authorization", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const later = (ms: number) => new Date(now.getTime() + ms);
  assert.equal(paymentAllowsStart({ state: "AUTHORIZED", authorizedUntil: later(7 * 24 * 3600_000) }, now), true);
  assert.equal(paymentAllowsStart({ state: "AUTHORIZED", authorizedUntil: null }, now), true);
  assert.equal(paymentAllowsStart({ state: "AUTHORIZED", authorizedUntil: later(START_AUTHORIZATION_MARGIN_MS) }, now), false);
  for (const state of [null, "CREATED", "REQUIRES_ACTION", "AUTHORIZATION_PENDING", "CANCELLED", "FAILED", "UNKNOWN_RECONCILE", "CAPTURED"]) {
    assert.equal(paymentAllowsStart({ state, authorizedUntil: null }, now), false, String(state));
  }
});

test("history cursors round-trip and anything malformed is rejected", () => {
  const at = { position: "2026-12-10T10:11:12.123456Z", id: randomUUID() };
  assert.deepEqual(decodeCursor(encodeCursor(at)), at);
  const forged = Buffer.from(JSON.stringify({ p: "2026-12-10", i: at.id })).toString("base64url");
  for (const cursor of ["", "not-base64!", forged, Buffer.from('{"p":1}').toString("base64url")]) {
    assert.equal(decodeCursor(cursor), null);
  }
});
