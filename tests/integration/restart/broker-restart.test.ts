// Run by `npm run test:kafka-restart` (infra/scripts/kafka-restart-test.mjs):
// the host script restarts the test broker when this test prints
// READY_FOR_BROKER_RESTART. Events written before, during and after the
// restart must all be published by the relay and applied once by the consumer.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { createInboxConsumer, createOutboxRelay } from "@uber-clone/kafka";

import { createDriverService } from "../../../services/driver/src/application/drivers.ts";
import { createTestDatabase } from "../test/harness.ts";
import { createTopics, groupCaughtUp, identityUserEvent, kafka, memoryLog, waitFor } from "../test/kafka-harness.ts";

const TOPIC = "identity.user.events.v1";
let db: Awaited<ReturnType<typeof createTestDatabase>>;

before(async () => {
  db = await createTestDatabase("restart", ["identity", "driver"]);
  await createTopics([[TOPIC, 3], [`${TOPIC}.dlq`, 3], ["fleet.driver.events.v1", 6]]);
});

after(async () => {
  await db?.drop();
});

test("relay and consumer recover across a broker restart without losing or double-applying events", async () => {
  const drivers = createDriverService(db.pools.driver);
  const relayLog = memoryLog();
  const relay = createOutboxRelay({ kafka, pool: db.pools.identity, schema: "identity", log: relayLog.log, maxBackoffMs: 2_000 });
  const applied: string[] = [];
  const group = `fleet.identity.restart.${Date.now()}`;
  const consumer = createInboxConsumer({
    kafka,
    pool: db.pools.driver,
    schema: "fleet",
    consumerName: group,
    topic: TOPIC,
    dlqTopic: `${TOPIC}.dlq`,
    accepts: { UserSynced: [1], UserDisabled: [1] },
    handle: async (client, event) => {
      await drivers.applyIdentityEvent(client, event);
      applied.push(event.eventId);
    },
    log: memoryLog().log,
    maxBackoffMs: 2_000,
  });

  const disabled: { driverId: string; eventId: string }[] = [];
  async function disableNewDriver(version: number) {
    const userId = randomUUID();
    const driver = await drivers.register({ userId, category: "STANDARD", seats: 4, plateRef: "plate-ref" }, "restart");
    await drivers.changeEligibility(driver.id, "ELIGIBLE", "restart");
    await drivers.setAvailability(userId, true, undefined, "restart");
    disabled.push({ driverId: driver.id, eventId: await identityUserEvent(db.admin, { userId, version, state: "SUSPENDED" }) });
  }

  relay.start();
  void consumer.start();
  await disableNewDriver(1);
  await waitFor("the first event to be applied", async () => applied.length === 1, 60_000);

  console.log("READY_FOR_BROKER_RESTART");
  // Written while the broker goes down and comes back.
  for (let i = 0; i < 12; i++) {
    await disableNewDriver(10 + i);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }

  const ids = disabled.map((entry) => entry.eventId);
  await waitFor("every event to be published", async () => {
    const { rows } = await db.admin.query("SELECT count(*)::int AS n FROM identity.outbox_events WHERE event_id = ANY($1) AND status = 'PUBLISHED'", [ids]);
    return rows[0].n === ids.length;
  }, 180_000);
  await waitFor("every event to be applied", async () => ids.every((id) => applied.includes(id)), 180_000);
  await waitFor("the group to catch up", () => groupCaughtUp(group, TOPIC), 60_000);
  await consumer.stop();
  await relay.stop();

  for (const id of ids) assert.equal(applied.filter((seen) => seen === id).length, 1, `applied once: ${id}`);
  const { rows } = await db.admin.query("SELECT count(*)::int AS n FROM fleet.drivers WHERE id = ANY($1) AND online_intent", [disabled.map((entry) => entry.driverId)]);
  assert.equal(rows[0].n, 0, "every disabled driver is offline");
  const failures = relayLog.lines.filter((line) => line.level === "warn").length;
  console.log(JSON.stringify({ events: ids.length, relayWarnings: failures }));
});
