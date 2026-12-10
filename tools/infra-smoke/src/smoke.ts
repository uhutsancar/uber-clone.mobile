/**
 * Infrastructure smoke check (no domain data):
 *   run                 topics match infra/kafka/topics.txt, produce + consume on
 *                       ops.smoke.v1, Redis ACL/PING/GEOSEARCH/TTL, leaves a marker
 *   verify-persistence  after a broker/Redis restart, the last marker is still in
 *                       Kafka and Redis
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import kafkaPackage from "@confluentinc/kafka-javascript";
import { Redis } from "ioredis";

const { Kafka, logLevel } = kafkaPackage.KafkaJS;

const SMOKE_TOPIC = "ops.smoke.v1";
const MARKER_KEY = "ops:smoke:last-run";
const GEO_KEY = "ops:smoke:geo";
const TIMEOUT_MS = 30_000;

const report = (event: Record<string, unknown>) => console.log(JSON.stringify(event));

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function redisClient(): Redis {
  return new Redis({
    host: env("REDIS_HOST"),
    port: 6379,
    username: env("REDIS_USERNAME"),
    password: readFileSync(env("REDIS_PASSWORD_FILE"), "utf8").trim(),
    connectionName: "infra-smoke",
    maxRetriesPerRequest: 2,
    lazyConnect: true,
  });
}

function expectedTopics(): Map<string, number> {
  const topics = new Map<string, number>();
  for (const line of readFileSync("infra/kafka/topics.txt", "utf8").split("\n")) {
    const [name, partitions] = line.trim().split(/\s+/);
    if (name && !name.startsWith("#") && partitions) topics.set(name, Number(partitions));
  }
  return topics;
}

const kafka = new Kafka({ kafkaJS: { brokers: env("KAFKA_BROKERS").split(","), clientId: "infra-smoke", logLevel: logLevel.WARN } });

async function checkTopics() {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const expected = expectedTopics();
    // This client returns the topic array directly (not KafkaJS's { topics }).
    const topics = await admin.fetchTopicMetadata({ topics: [...expected.keys()] });
    const wrong = topics
      .filter((topic) => topic.partitions.length !== expected.get(topic.name))
      .map((topic) => `${topic.name}=${topic.partitions.length}`);
    if (topics.length !== expected.size || wrong.length > 0) {
      throw new Error(`topic contract mismatch: found ${topics.length}/${expected.size}, wrong ${wrong.join(", ")}`);
    }
    report({ check: "kafka.topics", ok: true, topics: expected.size });
  } finally {
    await admin.disconnect();
  }
}

/** Reads SMOKE_TOPIC until a message with this runId arrives. */
async function consumeUntil(runId: string, groupId: string, commit: boolean): Promise<number> {
  const consumer = kafka.consumer({ kafkaJS: { groupId, fromBeginning: true, autoCommit: commit } });
  await consumer.connect();
  try {
    await consumer.subscribe({ topic: SMOKE_TOPIC });
    return await new Promise<number>((resolve, reject) => {
      const started = Date.now();
      const timer = setTimeout(() => reject(new Error(`message ${runId} not consumed within ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
      consumer
        .run({
          eachMessage: async ({ message }) => {
            if (message.key?.toString() === runId) {
              clearTimeout(timer);
              resolve(Date.now() - started);
            }
          },
        })
        .catch(reject);
    });
  } finally {
    await consumer.disconnect();
  }
}

async function run() {
  const runId = randomUUID();
  await checkTopics();

  const producer = kafka.producer({ kafkaJS: { idempotent: true, acks: -1 } });
  await producer.connect();
  try {
    const [delivery] = await producer.send({
      topic: SMOKE_TOPIC,
      messages: [{ key: runId, value: JSON.stringify({ type: "ops.smoke", runId, at: new Date().toISOString() }) }],
    });
    report({ check: "kafka.produce", ok: true, topic: SMOKE_TOPIC, partition: delivery?.partition, offset: delivery?.baseOffset });
  } finally {
    await producer.disconnect();
  }
  const consumedMs = await consumeUntil(runId, "ops-smoke", true);
  report({ check: "kafka.consume", ok: true, group: "ops-smoke", ms: consumedMs });

  const redis = redisClient();
  await redis.connect();
  try {
    report({ check: "redis.ping", ok: (await redis.ping()) === "PONG", user: await redis.call("ACL", "WHOAMI") });

    // Security: the service user cannot run @dangerous commands.
    const denied = await redis.call("KEYS", "*").then(
      () => false,
      (error: Error) => /NOPERM/.test(error.message),
    );
    if (!denied) throw new Error("redis user 'app' can run KEYS; ACL is too broad");
    report({ check: "redis.acl", ok: true, denied: "KEYS" });

    // GEO: two points within 1 km of the centre, one ~5 km away.
    await redis.geoadd(GEO_KEY, 29.0, 41.05, "near-a", 29.005, 41.052, "near-b", 29.06, 41.05, "far");
    await redis.expire(GEO_KEY, 600);
    const found = (await redis.call("GEOSEARCH", GEO_KEY, "FROMLONLAT", "29.0", "41.05", "BYRADIUS", "1", "km", "ASC")) as string[];
    if (found.join(",") !== "near-a,near-b") throw new Error(`GEOSEARCH returned ${found.join(",")}`);
    report({ check: "redis.geosearch", ok: true, radius_km: 1, members: found.length, ttl_s: await redis.ttl(GEO_KEY) });

    await redis.set(MARKER_KEY, runId, "EX", 3600);
    report({ check: "redis.ttl", ok: true, key: MARKER_KEY, ttl_s: await redis.ttl(MARKER_KEY) });
  } finally {
    redis.disconnect();
  }
  report({ result: "PASS", runId });
}

async function verifyPersistence() {
  const redis = redisClient();
  await redis.connect();
  let runId: string | null;
  try {
    runId = await redis.get(MARKER_KEY);
    if (!runId) throw new Error(`${MARKER_KEY} is missing after restart (Redis persistence failed or TTL expired)`);
    report({ check: "redis.persistence", ok: true, ttl_s: await redis.ttl(MARKER_KEY) });
  } finally {
    redis.disconnect();
  }
  await checkTopics();
  // No commit: every verification re-reads the retained log from the start.
  const ms = await consumeUntil(runId, "ops-smoke-verify", false);
  report({ check: "kafka.persistence", ok: true, ms });
  report({ result: "PASS", runId });
}

const command = process.argv[2] ?? "run";
const task = command === "verify-persistence" ? verifyPersistence : command === "run" ? run : undefined;
if (!task) {
  console.error("usage: smoke.ts run | verify-persistence");
  process.exit(2);
}
task().catch((error: Error) => {
  report({ result: "FAIL", error: error.message });
  process.exit(1);
});
