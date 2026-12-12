// Perf profile only (`npm run perf:up`, docs/spec/06 §18.2): prepares an isolated load
// environment on the disposable test PostGIS/Redis/Kafka and exits. Synthetic load
// fixtures, clearly labelled: accounts are named user_perf_*, plates "perf-fixture",
// and the Clerk issuer is a throwaway RSA key of this run (https://clerk.perf.test),
// never the real Clerk instance. Drivers go through the real identity and driver
// services (register -> ELIGIBLE -> online); the driver container relays their fleet
// events and marketplace projects presence, exactly as in the core profile.
// Writes /perf/secrets/* (service logins and keys of this run) and /perf/state.json
// (k6 tokens), on the perf-state volume that only perf containers mount.
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

import { intFromEnv } from "@uber-clone/service-kit";

import { createDriverService } from "../../../services/driver/src/application/drivers.ts";
import { createUserService } from "../../../services/identity/src/application/users.ts";
import { createTestDatabase } from "../test/harness.ts";
import { kafka } from "../test/kafka-harness.ts";

const env = process.env;
const DRIVERS = intFromEnv(env, "PERF_DRIVERS", 2_000, 10, 20_000);
const RIDERS = intFromEnv(env, "PERF_RIDERS", 500, 10, 20_000);
const ISSUER = "https://clerk.perf.test";
/** Long enough for the soak run; the key dies with the run. */
const TOKEN_SECONDS = 8 * 3_600;
const STATE_DIR = "/perf";

// Deterministic positions inside the Bursa service zone (migration 0016): 30% in a
// dense hotspot around the centre, the rest spread over the zone.
let seed = 0x5eed;
const random = () => ((seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) / 0x7fffffff);
const position = (i: number) =>
  i % 10 < 3
    ? { lat: 40.1885 + (random() - 0.5) * 0.02, lon: 29.061 + (random() - 0.5) * 0.026 }
    : { lat: 40.15 + random() * 0.1, lon: 28.86 + random() * 0.33 };

const clerk = generateKeyPairSync("rsa", { modulusLength: 2048 });
// Header as Clerk issues session tokens (`cat` = session token category, checked by the SDK).
const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
function clerkToken(subject: string) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "RS256", typ: "JWT", kid: "ins_perf", cat: "cl_B7d4PD111AAA" })}.${b64({ iss: ISSUER, sub: subject, sid: `sess_${subject}`, iat: now, nbf: now - 5, exp: now + TOKEN_SECONDS })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(clerk.privateKey).toString("base64url")}`;
}

async function inBatches<T>(count: number, size: number, task: (index: number) => Promise<T>): Promise<T[]> {
  const out: T[] = [];
  for (let start = 0; start < count; start += size) {
    out.push(...(await Promise.all(Array.from({ length: Math.min(size, count - start) }, (_, k) => task(start + k)))));
  }
  return out;
}

// Topics exactly as the contract file (kafka-init) defines them.
const contract = (await readFile(new URL("../../../infra/kafka/topics.txt", import.meta.url), "utf8"))
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith("#"))
  .map((line) => line.split(/\s+/))
  .filter(([name]) => name !== "ops.smoke.v1");
const admin = kafka.admin();
await admin.connect();
const existing = new Set(await admin.listTopics());
await admin.createTopics({
  topics: contract
    .filter(([name]) => !existing.has(name!))
    .map(([topic, partitions, retention, cleanup]) => ({
      topic: topic!,
      numPartitions: Number(partitions),
      replicationFactor: 1,
      configEntries: [
        { name: "retention.ms", value: retention! },
        { name: "cleanup.policy", value: cleanup! },
      ],
    })),
});
await admin.disconnect();

const started = Date.now();
const db = await createTestDatabase("perf", ["identity", "driver", "pricing", "location", "dispatch"]);
const users = createUserService(db.pools.identity);
const drivers = createDriverService(db.pools.driver);

const driverFixtures = await inBatches(DRIVERS, 25, async (i) => {
  const subject = `user_perf_driver_${i}`;
  const { userId } = await users.resolve(subject, `perf-seed-d${i}`);
  const driver = await drivers.register({ userId, category: "STANDARD", seats: 4, plateRef: "perf-fixture" }, "perf-seed");
  await drivers.changeEligibility(driver.id, "ELIGIBLE", "perf-seed");
  const online = await drivers.setAvailability(userId, true, undefined, "perf-seed");
  if (!online.ok || !online.driver.sessionId) throw new Error(`perf driver ${i} did not go online`);
  return { token: clerkToken(subject), sessionId: online.driver.sessionId, ...position(i) };
});
const riderFixtures = await inBatches(RIDERS, 25, async (i) => {
  const subject = `user_perf_rider_${i}`;
  await users.resolve(subject, `perf-seed-r${i}`);
  return { token: clerkToken(subject), ...position(i + DRIVERS) };
});

const gateway = generateKeyPairSync("ed25519");
const secrets: Record<string, string> = {
  identity_database_url: db.urls.identity,
  driver_database_url: db.urls.driver,
  pricing_database_url: db.urls.pricing,
  location_database_url: db.urls.location,
  dispatch_database_url: db.urls.dispatch,
  internal_token_private_jwk: JSON.stringify(gateway.privateKey.export({ format: "jwk" })),
  internal_token_public_jwk: JSON.stringify(gateway.publicKey.export({ format: "jwk" })),
  clerk_jwt_key: clerk.publicKey.export({ type: "spki", format: "pem" }).toString(),
};
await mkdir(`${STATE_DIR}/secrets`, { recursive: true, mode: 0o700 });
for (const [name, value] of Object.entries(secrets)) await writeFile(`${STATE_DIR}/secrets/${name}`, value, { mode: 0o600 });
await writeFile(`${STATE_DIR}/state.json`, JSON.stringify({ database: db.name, issuer: ISSUER, drivers: driverFixtures, riders: riderFixtures }), { mode: 0o600 });

// The database stays for the run (the test PostGIS is tmpfs and goes with `perf:down`).
await Promise.all([...Object.values(db.pools).map((pool) => pool.end()), db.admin.end()]);
console.log(JSON.stringify({ msg: "perf fixtures ready", drivers: DRIVERS, riders: RIDERS, database: db.name, seconds: Math.round((Date.now() - started) / 1000) }));
