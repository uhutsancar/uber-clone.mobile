// Transactional outbox relay and inbox consumer against a real Kafka
// broker (test profile) and a disposable PostGIS. Delivery is at least once;
// these tests show effects are applied once per consumer, per-aggregate order
// holds across relay processes, and failures are retried or quarantined.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { createOutboxAdmin } from "@uber-clone/db";
import { createInboxConsumer, createOutboxRelay, createProducer, type InboxConsumer } from "@uber-clone/kafka";

import { createDriverService, type DriverService } from "../../../services/driver/src/application/drivers.ts";
import { createTestDatabase } from "./harness.ts";
import { createTopics, groupCaughtUp, identityUserEvent, kafka, memoryLog, readTopic, waitFor } from "./kafka-harness.ts";

const IDENTITY_TOPIC = "identity.user.events.v1";
const DLQ_TOPIC = "identity.user.events.v1.dlq";
const run = Date.now().toString(36);
const ORDER_TOPIC = `it.ordering.${run}`;

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let drivers: DriverService;
const consumers: InboxConsumer[] = [];

before(async () => {
  db = await createTestDatabase("delivery", ["identity", "driver"]);
  drivers = createDriverService(db.pools.driver);
  await createTopics([
    [IDENTITY_TOPIC, 3],
    [DLQ_TOPIC, 3],
    ["fleet.driver.events.v1", 6],
    [ORDER_TOPIC, 3],
  ]);
});

after(async () => {
  for (const consumer of consumers) await consumer.stop();
  await db?.drop();
});

/** An online, eligible driver for a fresh user id. */
async function onlineDriver() {
  const userId = randomUUID();
  const driver = await drivers.register({ userId, category: "STANDARD", seats: 4, plateRef: "plate-ref" }, "it");
  await drivers.changeEligibility(driver.id, "ELIGIBLE", "it");
  const result = await drivers.setAvailability(userId, true, undefined, "it");
  assert.ok(result.ok);
  return { userId, driverId: driver.id };
}

function relay(leaseMs?: number) {
  return createOutboxRelay({ kafka, pool: db.pools.identity, schema: "identity", log: memoryLog().log, batchSize: 7, leaseMs });
}

/** The driver service's identity projection consumer, with a counter of applied (non-duplicate) events. */
function identityConsumer(groupId: string, log = memoryLog().log) {
  const applied: string[] = [];
  const consumer = createInboxConsumer({
    kafka,
    pool: db.pools.driver,
    schema: "fleet",
    consumerName: groupId,
    topic: IDENTITY_TOPIC,
    dlqTopic: DLQ_TOPIC,
    accepts: { UserSynced: [1], UserDisabled: [1] },
    handle: async (client, event) => {
      await drivers.applyIdentityEvent(client, event);
      applied.push(event.eventId);
    },
    log,
    maxBackoffMs: 1_000,
  });
  consumers.push(consumer);
  return { consumer, applied };
}

async function drain(...relays: ReturnType<typeof relay>[]) {
  for (;;) {
    const claimed = await Promise.all(relays.map((r) => r.runOnce()));
    if (claimed.every((count) => count === 0)) return;
  }
}

const driverRow = async (driverId: string) =>
  (await db.admin.query("SELECT online_intent AS online, version::int, identity_user_version::float8 AS seen FROM fleet.drivers WHERE id = $1", [driverId])).rows[0];
const offlineEvents = async (driverId: string) =>
  (await db.admin.query("SELECT payload FROM fleet.outbox_events WHERE aggregate_id = $1 AND event_type = 'DriverOnlineChanged' AND payload->'payload'->>'reason' = 'account_inactive'", [driverId])).rows;

test("three relays publish with broker acks and keep per-aggregate order", async () => {
  const aggregates = Array.from({ length: 6 }, () => randomUUID());
  for (let version = 1; version <= 5; version++) {
    for (const userId of aggregates) await identityUserEvent(db.admin, { userId, version, state: "ACTIVE", topic: ORDER_TOPIC });
  }
  const relays = [relay(), relay(), relay()];
  await drain(...relays);
  for (const r of relays) await r.stop();

  const pending = await db.admin.query("SELECT count(*)::int AS n FROM identity.outbox_events WHERE topic = $1 AND status <> 'PUBLISHED'", [ORDER_TOPIC]);
  assert.equal(pending.rows[0].n, 0);
  const messages = await readTopic(ORDER_TOPIC, (read) => read.length >= aggregates.length * 5);
  assert.equal(messages.length, 30);
  for (const userId of aggregates) {
    const versions = messages.filter((message) => message.key === userId).map((message) => JSON.parse(message.value!).aggregateVersion);
    assert.deepEqual(versions, [1, 2, 3, 4, 5], `order of ${userId}`);
  }
  assert.ok(messages.every((message) => message.headers["event-id"] && message.headers["event-type"] === "UserSynced"));
});

test("relay crash after the broker ack: the event is published twice with one eventId and applied once", async () => {
  const { userId, driverId } = await onlineDriver();
  const eventId = await identityUserEvent(db.admin, { userId, version: 1_000, state: "SUSPENDED" });

  const crashed = relay(1_000);
  await crashed.connect();
  const claimed = await crashed.claim();
  assert.deepEqual(claimed.map((event) => event.eventId), [eventId]);
  assert.ok((await crashed.publish(claimed)).every((outcome) => outcome.ok), "acked by the broker");
  await crashed.stop(); // "crash": the PUBLISHED mark is never written

  await new Promise((resolve) => setTimeout(resolve, 1_200)); // lease expiry
  const survivor = relay();
  await drain(survivor);
  await survivor.stop();
  const row = await db.admin.query("SELECT status, attempts FROM identity.outbox_events WHERE event_id = $1", [eventId]);
  assert.deepEqual(row.rows[0], { status: "PUBLISHED", attempts: 2 });
  const copies = await readTopic(IDENTITY_TOPIC, (read) => read.filter((message) => message.headers["event-id"] === eventId).length >= 2);
  assert.equal(copies.filter((message) => message.headers["event-id"] === eventId).length, 2);

  const group = `fleet.identity.crash-ack.${run}`;
  const { consumer, applied } = identityConsumer(group);
  void consumer.start();
  await waitFor("the group to consume both copies", async () => (await groupCaughtUp(group, IDENTITY_TOPIC)) && applied.includes(eventId));
  assert.equal(applied.filter((id) => id === eventId).length, 1);
  assert.deepEqual(await driverRow(driverId), { online: false, version: 3, seen: 1_000 });
  const caused = await offlineEvents(driverId);
  assert.equal(caused.length, 1);
  assert.equal(caused[0].payload.causationId, eventId);
});

test("consumer crash after its DB commit but before the offset commit: the redelivery is a duplicate", async () => {
  const { userId, driverId } = await onlineDriver();
  const eventId = await identityUserEvent(db.admin, { userId, version: 2_000, state: "DELETED" });
  const publisher = relay();
  await drain(publisher);
  await publisher.stop();

  const group = `fleet.identity.crash-offset.${run}`;
  const first = identityConsumer(group);
  // Crashing instance: same group, applies messages but never commits an offset.
  const crashing = kafka.consumer({ kafkaJS: { groupId: group, fromBeginning: true, autoCommit: false } });
  await crashing.connect();
  await crashing.subscribe({ topic: IDENTITY_TOPIC });
  await new Promise<void>((resolve, reject) => {
    crashing
      .run({
        eachMessage: async ({ topic, partition, message }) => {
          if (message.headers?.["event-id"]?.toString() !== eventId) return;
          await first.consumer.process({ topic, partition, offset: message.offset, key: message.key, value: message.value });
          resolve();
        },
      })
      .catch(reject);
  });
  await crashing.disconnect();
  assert.equal(first.applied.filter((id) => id === eventId).length, 1);
  assert.equal((await driverRow(driverId)).online, false);

  const second = identityConsumer(group);
  void second.consumer.start();
  await waitFor("the restarted group to catch up", () => groupCaughtUp(group, IDENTITY_TOPIC));
  assert.equal(second.applied.includes(eventId), false, "redelivered event recognised by the inbox");
  const inbox = await db.admin.query("SELECT count(*)::int AS n FROM fleet.processed_events WHERE consumer_name = $1 AND event_id = $2", [group, eventId]);
  assert.equal(inbox.rows[0].n, 1);
  assert.equal((await offlineEvents(driverId)).length, 1);
});

test("malformed, unknown and invalid events go to the DLQ with a reason; valid ones after them are applied", async () => {
  const { userId, driverId } = await onlineDriver();
  const validId = await identityUserEvent(db.admin, { userId, version: 3_000, state: "SUSPENDED" });
  const wrongPayloadUser = randomUUID();
  await identityUserEvent(db.admin, { userId: wrongPayloadUser, version: 1, state: "SUSPENDED", payload: { userId: randomUUID(), state: "SUSPENDED" } });
  const publisher = relay();
  await drain(publisher);
  await publisher.stop();

  const envelope = (overrides: Record<string, unknown>) =>
    JSON.stringify({
      eventId: randomUUID(),
      eventType: "UserSynced",
      schemaVersion: 1,
      aggregateType: "user",
      aggregateId: randomUUID(),
      aggregateVersion: 1,
      occurredAt: new Date().toISOString(),
      producer: "test",
      correlationId: "it",
      causationId: null,
      regionId: null,
      payload: {},
      ...overrides,
    });
  const bad = { json: `bad-json-${run}`, envelope: `bad-envelope-${run}`, type: `unknown-type-${run}`, version: `future-version-${run}` };
  const producer = createProducer(kafka);
  await producer.connect();
  await producer.send({
    topic: IDENTITY_TOPIC,
    messages: [
      { key: bad.json, value: "{not json" },
      { key: bad.envelope, value: JSON.stringify({ hello: "world" }) },
      { key: bad.type, value: envelope({ eventType: "UserRenamed" }) },
      { key: bad.version, value: envelope({ schemaVersion: 2 }) },
    ],
  });
  await producer.disconnect();

  const group = `fleet.identity.dlq.${run}`;
  const { consumer, applied } = identityConsumer(group);
  void consumer.start();
  await waitFor("the group to catch up", async () => (await groupCaughtUp(group, IDENTITY_TOPIC)) && applied.includes(validId));

  const keys = new Set([...Object.values(bad), wrongPayloadUser]);
  const dlq = (await readTopic(DLQ_TOPIC, (read) => read.filter((message) => keys.has(message.key!) && message.headers["dlq-consumer"] === group).length >= 5))
    .filter((message) => message.headers["dlq-consumer"] === group);
  const reasons = Object.fromEntries(dlq.map((message) => [message.key, message.headers["dlq-reason"]]));
  assert.deepEqual(reasons, {
    [bad.json]: "invalid_json",
    [bad.envelope]: "invalid_envelope",
    [bad.type]: "unsupported_event",
    [bad.version]: "unsupported_event",
    [wrongPayloadUser]: "invalid_payload",
  });
  assert.ok(dlq.every((message) => message.headers["dlq-source-topic"] === IDENTITY_TOPIC && message.headers["dlq-source-offset"]));
  assert.equal((await driverRow(driverId)).online, false);
});

test("a transient database failure is retried on the same message, without skipping or double-applying it", async () => {
  const { userId, driverId } = await onlineDriver();
  const eventId = await identityUserEvent(db.admin, { userId, version: 4_000, state: "SUSPENDED" });
  const publisher = relay();
  await drain(publisher);
  await publisher.stop();

  // Hold the driver row lock longer than the driver pool's lock_timeout (3 s).
  const blocker = await db.admin.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT 1 FROM fleet.drivers WHERE id = $1 FOR UPDATE", [driverId]);
  const { log, lines } = memoryLog();
  const group = `fleet.identity.retry.${run}`;
  const { consumer, applied } = identityConsumer(group, log);
  void consumer.start();
  await waitFor("a failed attempt", async () => lines.some((line) => line.message === "event processing failed; retrying"));
  await blocker.query("ROLLBACK");
  blocker.release();

  await waitFor("the event to be applied", async () => applied.includes(eventId));
  await waitFor("the group to catch up", () => groupCaughtUp(group, IDENTITY_TOPIC));
  assert.equal(applied.filter((id) => id === eventId).length, 1);
  assert.equal((await driverRow(driverId)).online, false);
});

test("an event that keeps failing is parked with the later events of its key; the partition moves on and the key keeps its order", async () => {
  const stuck = randomUUID();
  const group = `fleet.identity.parked.${run}`;
  const applied: string[] = [];
  let broken = true;
  const { log, lines } = memoryLog();
  const consumer = createInboxConsumer({
    kafka,
    pool: db.pools.driver,
    schema: "fleet",
    consumerName: group,
    topic: IDENTITY_TOPIC,
    dlqTopic: DLQ_TOPIC,
    accepts: { UserSynced: [1], UserDisabled: [1] },
    handle: async (_client, event) => {
      if (broken && event.aggregateId === stuck) throw new Error("bug in the handler");
      applied.push(event.eventId);
    },
    log,
    maxAttempts: 2,
    maxBackoffMs: 100,
    parkedRetryMs: 300,
    maxParkedBackoffMs: 600,
  });
  consumers.push(consumer);

  const publisher = relay();
  const publish = async (userId: string, version: number) => {
    const eventId = await identityUserEvent(db.admin, { userId, version, state: "ACTIVE" });
    await drain(publisher);
    return eventId;
  };
  const first = await publish(stuck, 1);
  const others: string[] = [];
  for (let i = 0; i < 6; i++) others.push(await publish(randomUUID(), 1));
  const second = await publish(stuck, 2);

  void consumer.start();
  await waitFor("the group to pass the failing event", async () => (await groupCaughtUp(group, IDENTITY_TOPIC)) && others.every((id) => applied.includes(id)));
  const parked = async () =>
    (await db.admin.query("SELECT event_id, partition_key, last_error FROM fleet.parked_events WHERE consumer_name = $1 ORDER BY id", [group])).rows;
  const rows = await parked();
  assert.deepEqual(rows.map((row) => row.event_id), [first, second]);
  assert.ok(rows.every((row) => row.partition_key === stuck));
  assert.match(rows[0].last_error, /bug in the handler/);
  assert.equal(rows[1].last_error, null, "the later event only waits for its turn");
  assert.ok(lines.some((line) => line.level === "error" && /parked/.test(line.message)));
  await waitFor("a failed retry", async () => lines.some((line) => line.message === "parked event failed again"));
  assert.equal(applied.includes(second), false, "never applied ahead of the first");

  broken = false;
  await waitFor("the parked events to be applied", async () => (await parked()).length === 0);
  const third = await publish(stuck, 3);
  await publisher.stop();
  await waitFor("the key to flow again", async () => applied.includes(third));
  assert.deepEqual(applied.filter((id) => [first, second, third].includes(id)), [first, second, third]);
});

test("a poison outbox row is quarantined as FAILED and blocks only its own aggregate until an operator settles it", async () => {
  const poisoned = randomUUID();
  const healthy = randomUUID();
  const big = "x".repeat(2_000_000); // over the producer's message.max.bytes
  const poisonId = await identityUserEvent(db.admin, { userId: poisoned, version: 1, state: "ACTIVE", topic: ORDER_TOPIC, payload: { userId: poisoned, state: "ACTIVE", big } });
  const blockedId = await identityUserEvent(db.admin, { userId: poisoned, version: 2, state: "ACTIVE", topic: ORDER_TOPIC });
  const healthyId = await identityUserEvent(db.admin, { userId: healthy, version: 1, state: "ACTIVE", topic: ORDER_TOPIC });

  const { log, lines } = memoryLog();
  const r = createOutboxRelay({ kafka, pool: db.pools.identity, schema: "identity", log });
  await drain(r);
  const backlog = await r.backlog();

  const status = async (eventId: string) => (await db.admin.query("SELECT status FROM identity.outbox_events WHERE event_id = $1", [eventId])).rows[0].status;
  assert.equal(await status(poisonId), "FAILED");
  assert.equal(await status(blockedId), "PENDING", "later events of the aggregate wait (order)");
  assert.equal(await status(healthyId), "PUBLISHED");
  assert.ok(backlog.failed >= 1 && backlog.pending >= 1);
  assert.ok(lines.some((line) => line.level === "error" && /quarantined/.test(line.message)));

  const outbox = createOutboxAdmin(db.pools.identity, "identity");
  const listed = (await outbox.listFailed(100)).find((event) => event.eventId === poisonId);
  assert.ok(listed && listed.payloadBytes > 2_000_000);
  assert.equal(listed.waitingEvents, 1);
  assert.equal(await outbox.requeue(blockedId), false, "only a quarantined event can be settled");
  assert.equal(await outbox.requeue(poisonId), true);
  await drain(r);
  assert.equal(await status(poisonId), "FAILED", "still too large: quarantined again");
  assert.equal(await outbox.skip(poisonId), true);
  assert.equal(await outbox.skip(poisonId), false);
  await drain(r);
  await r.stop();
  assert.equal(await status(poisonId), "SKIPPED");
  assert.equal(await status(blockedId), "PUBLISHED");
});
