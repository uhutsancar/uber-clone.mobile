/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import { GpsUploader, MAX_BATCH, MAX_BUFFERED, type DeviceFix } from "./gps-buffer.ts";

const fix = (timestamp: number, extra: Partial<DeviceFix> = {}): DeviceFix => ({
  timestamp,
  latitude: 40.2,
  longitude: 29.06,
  accuracy: 6,
  speed: 10,
  heading: 90,
  ...extra,
});

const ok = (accepted: number) => ({ accepted, highestSequence: null, rejected: [], durability: "kafka_acked" as const, serverTime: new Date().toISOString() });

function harness(send: (points: number[]) => Promise<void>) {
  let id = 0;
  let clock = 1_000_000;
  const batches: number[][] = [];
  const lost: string[] = [];
  const uploader = new GpsUploader({
    sessionId: "00000000-0000-4000-8000-000000000001",
    send: async (batch) => {
      const sequences = batch.points.map((point) => point.sequence);
      batches.push(sequences);
      await send(sequences);
      return ok(sequences.length);
    },
    onSessionLost: (code) => lost.push(code),
    newId: () => `id-${++id}`,
    now: () => clock,
  });
  return { uploader, batches, lost, advance: (ms: number) => (clock += ms) };
}

test("sequences only grow, even when the device clock repeats or goes back", async () => {
  const { uploader, batches } = harness(async () => undefined);
  uploader.push(fix(5_000));
  uploader.push(fix(5_000));
  uploader.push(fix(4_000));
  // The first fix is already in flight; the others follow when it is answered.
  while (uploader.pending > 0) await new Promise((resolve) => setTimeout(resolve, 1));
  const sent = batches.flat();
  assert.deepEqual(sent, [5_000, 5_001, 5_002]);
});

test("one batch in flight; a failed send keeps the fixes and retries the same ids after the backoff", async () => {
  let fail = true;
  const { uploader, batches, advance } = harness(async () => {
    if (fail) throw new Error("network down");
  });
  uploader.push(fix(1_000));
  await uploader.flush();
  assert.equal(uploader.pending, 1, "kept after the failure");
  uploader.push(fix(2_000));
  await uploader.flush();
  assert.equal(batches.length, 1, "no resend before the backoff");
  advance(2_500);
  fail = false;
  await uploader.flush();
  assert.equal(uploader.pending, 0);
  assert.deepEqual(batches.at(-1), [1_000, 2_000], "the failed fix is resent with its sequence, in order");
});

test("the buffer is bounded and drops the oldest; batches respect the contract limit", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { uploader, batches } = harness(() => gate);
  for (let i = 0; i < MAX_BUFFERED + 40; i++) uploader.push(fix(10_000 + i));
  assert.equal(uploader.pending, MAX_BUFFERED);
  release();
  await uploader.flush();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(batches.every((batch) => batch.length <= MAX_BATCH));
  assert.equal(uploader.pending, 0);
});

test("a server-ended session stops the uploader and reports it once", async () => {
  const { uploader, lost, batches } = harness(async () => {
    throw Object.assign(new Error("ended"), { code: "session_mismatch" });
  });
  uploader.push(fix(1_000));
  await uploader.flush();
  uploader.push(fix(2_000));
  await uploader.flush();
  assert.deepEqual(lost, ["session_mismatch"]);
  assert.equal(batches.length, 1, "nothing is sent after the session ended");
  assert.equal(uploader.pending, 0);
});

test("fixes are mapped to the contract: no negative speed or out-of-range heading, mock flag kept", async () => {
  const sent: unknown[] = [];
  const uploader = new GpsUploader({
    sessionId: "00000000-0000-4000-8000-000000000001",
    send: async (batch) => {
      sent.push(...batch.points);
      return ok(batch.points.length);
    },
    onSessionLost: () => undefined,
    newId: () => "id-1",
  });
  uploader.push(fix(1_700_000_000_000, { speed: -1, heading: 360, accuracy: null, mocked: true }));
  await uploader.flush();
  assert.deepEqual(sent[0], {
    eventId: "id-1",
    sequence: 1_700_000_000_000,
    observedAt: new Date(1_700_000_000_000).toISOString(),
    latitude: 40.2,
    longitude: 29.06,
    accuracyM: 9_999,
    speedMps: null,
    headingDeg: null,
    mocked: true,
  });
});
