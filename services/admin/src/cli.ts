/**
 * Operator access and quarantined events. The first ADMIN can only be granted
 * here, by someone with the admin database login; every change is written to
 * the audit log.
 *
 *   npm run admin:operators -- list
 *   npm run admin:operators -- grant --subject user_... --name "Ada" --role ADMIN
 *   npm run admin:operators -- revoke --subject user_...
 *   npm run admin:outbox -- list-failed
 *   npm run admin:outbox -- requeue <eventId>
 *   npm run admin:outbox -- skip <eventId> --reason "..."
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { createPool, loadDbConfig, withTransaction } from "@uber-clone/db";
import { requireSecret } from "@uber-clone/service-kit";
import { z } from "zod";

import { createAudit } from "./application/audit.ts";
import { createOutboxDesk } from "./application/outbox.ts";
import { createUpstreamClients, createUpstreams } from "./application/upstreams.ts";
import { loadAdminConfig } from "./config.ts";
import { OperatorRoleSchema, type Operator } from "./domain/access.ts";
import { grantOperator, listOperators, revokeOperator, writeAudit } from "./infrastructure/admin-repository.ts";

const Subject = z.string().regex(/^user_[A-Za-z0-9]{8,64}$/, "--subject must be a Clerk user id (user_...)");
const GrantSchema = z.object({ subject: Subject, name: z.string().trim().min(1).max(100), role: OperatorRoleSchema });
const EventId = z.uuid("<eventId> must be a uuid (see outbox list-failed)");
const SkipReason = z.string("--reason is required").trim().min(3, "--reason needs at least 3 characters").max(200);
const CLI: Operator = { subject: "cli", name: "cli", role: "ADMIN" };

const [command, ...rest] = process.argv.slice(2);
const pool = createPool(loadDbConfig(process.env, { applicationName: "admin-cli", poolMax: 1 }));

async function outbox(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { reason: { type: "string" } } });
  const [action, id] = positionals;
  const config = loadAdminConfig(process.env);
  const desk = createOutboxDesk({
    upstreams: createUpstreams(await createUpstreamClients(config.upstreams, requireSecret(process.env, "ADMIN_SERVICE_PRIVATE_JWK"), config.upstreamTimeoutMs)),
    audit: createAudit({ pool, log: console }),
    operator: CLI,
  });
  if (action === "list-failed") {
    const { events, unreachable } = await desk.listFailed();
    if (events.length > 0) console.table(events);
    else if (unreachable.length === 0) console.log("no quarantined events");
    if (unreachable.length > 0) throw new Error(`incomplete: no answer from ${unreachable.join(", ")}`);
  } else if (action === "requeue") {
    const event = await desk.requeue(EventId.parse(id));
    console.log(`${event.eventId} is back with the ${event.service} relay`);
  } else if (action === "skip") {
    const event = await desk.skip(EventId.parse(id), SkipReason.parse(values.reason));
    console.log(`${event.eventId} will never be published; ${event.waitingEvents} later event(s) of ${event.aggregateType} ${event.aggregateId} go out now`);
  } else {
    throw new Error('usage: outbox list-failed | requeue <eventId> | skip <eventId> --reason "..."');
  }
}

async function operators() {
  const { values } = parseArgs({ args: rest, options: { subject: { type: "string" }, name: { type: "string" }, role: { type: "string" } } });
  if (command === "list") {
    console.table(await listOperators(pool));
  } else if (command === "grant") {
    const operator = GrantSchema.parse(values);
    await withTransaction(pool, async (client) => {
      await grantOperator(client, operator);
      await writeAudit(client, {
        requestId: `cli-${randomUUID()}`,
        operator: CLI,
        action: "operator.grant",
        target: operator.subject,
        outcome: "SUCCEEDED",
        details: { role: operator.role },
      });
    });
    console.log(`${operator.subject} is now ${operator.role}`);
  } else if (command === "revoke") {
    const subject = Subject.parse(values.subject);
    await withTransaction(pool, async (client) => {
      if (!(await revokeOperator(client, subject))) throw new Error("no active operator with this subject");
      await writeAudit(client, { requestId: `cli-${randomUUID()}`, operator: CLI, action: "operator.revoke", target: subject, outcome: "SUCCEEDED" });
    });
    console.log(`${subject} no longer has access`);
  } else {
    throw new Error("usage: list | grant --subject <id> --name <name> --role VIEWER|SUPPORT|FINANCE|ADMIN | revoke --subject <id> | outbox ...");
  }
}

try {
  await (command === "outbox" ? outbox(rest) : operators());
} catch (error) {
  console.error(error instanceof z.ZodError ? error.issues.map((issue) => issue.message).join("; ") : (error as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
