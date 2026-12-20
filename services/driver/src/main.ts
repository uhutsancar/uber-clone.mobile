import { IDENTITY_TOPIC } from "@uber-clone/contracts";
import { createPool, loadDbConfig, scheduleRetention } from "@uber-clone/db";
import { createInboxConsumer, createKafkaFromEnv, createOutboxRelay } from "@uber-clone/kafka";
import { createInternalTokenVerifier, intFromEnv, readSecret, requireSecret, startService } from "@uber-clone/service-kit";

import { createDriverService } from "./application/drivers.ts";
import { buildDriverApp } from "./presentation/http.ts";

const env = process.env;
const pool = createPool(loadDbConfig(env, { applicationName: "driver-service", poolMax: 10 }));
const drivers = createDriverService(pool);
const adminKey = readSecret(env, "ADMIN_SERVICE_PUBLIC_JWK");

const app = buildDriverApp({
  drivers,
  verifyInternal: await createInternalTokenVerifier(requireSecret(env, "INTERNAL_TOKEN_PUBLIC_JWK"), "driver"),
  admin: { pool, verifyAdmin: adminKey ? await createInternalTokenVerifier(adminKey, "driver", "admin") : null },
  ready: async () => {
    // The inbox consumer needs the newest fleet table; migrations run in order, so every older one is there too.
    const { rows } = await pool.query<{ ok: boolean }>("SELECT to_regclass('fleet.parked_events') IS NOT NULL AS ok");
    if (!rows[0]?.ok) throw new Error("fleet schema is not migrated");
  },
  logLevel: env.LOG_LEVEL,
});

const kafka = createKafkaFromEnv(env, "driver-service");
const relay = createOutboxRelay({ kafka, pool, schema: "fleet", log: app.log });
const identityEvents = createInboxConsumer({
  kafka,
  pool,
  schema: "fleet",
  consumerName: "fleet.identity-user-projection",
  topic: IDENTITY_TOPIC,
  dlqTopic: `${IDENTITY_TOPIC}.dlq`,
  accepts: { UserSynced: [1], UserDisabled: [1] },
  handle: (client, event) => drivers.applyIdentityEvent(client, event),
  log: app.log,
});
relay.start();
const stopRetention = scheduleRetention({ pool, schema: "fleet", tasks: [], log: app.log });
// Connects in the background (retrying while Kafka is down); HTTP serves meanwhile.
identityEvents.start().catch((error: unknown) => {
  // A consumer that cannot run must not leave a half-working driver service: exit and let it restart.
  app.log.fatal({ err: error }, "identity event consumer stopped");
  process.exit(1);
});

await startService(app, intFromEnv(env, "PORT", 8082, 1, 65535), async () => {
  stopRetention();
  await identityEvents.stop();
  await relay.stop();
  await pool.end();
});
