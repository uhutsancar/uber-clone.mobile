/**
 * Operator access. The first ADMIN can only be granted here, by someone with
 * the admin database login; every change is written to the audit log.
 *
 *   npm run admin:operators -- list
 *   npm run admin:operators -- grant --subject user_... --name "Ada" --role ADMIN
 *   npm run admin:operators -- revoke --subject user_...
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { createPool, loadDbConfig, withTransaction } from "@uber-clone/db";
import { z } from "zod";

import { OperatorRoleSchema, type Operator } from "./domain/access.ts";
import { grantOperator, listOperators, revokeOperator, writeAudit } from "./infrastructure/admin-repository.ts";

const Subject = z.string().regex(/^user_[A-Za-z0-9]{8,64}$/, "--subject must be a Clerk user id (user_...)");
const GrantSchema = z.object({ subject: Subject, name: z.string().trim().min(1).max(100), role: OperatorRoleSchema });
const CLI: Operator = { subject: "cli", name: "cli", role: "ADMIN" };

const [command, ...rest] = process.argv.slice(2);
const pool = createPool(loadDbConfig(process.env, { applicationName: "admin-cli", poolMax: 1 }));

try {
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
    throw new Error("usage: list | grant --subject <id> --name <name> --role VIEWER|SUPPORT|FINANCE|ADMIN | revoke --subject <id>");
  }
} catch (error) {
  console.error(error instanceof z.ZodError ? error.issues.map((issue) => issue.message).join("; ") : (error as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
