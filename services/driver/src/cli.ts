/**
 * Operator commands for driver onboarding: there is no self-registration, and
 * the operations console only approves drivers that exist. Runs with the driver
 * service's own database login:
 *
 *   docker compose run --rm driver node services/driver/src/cli.ts register \
 *     --user-id <identity user uuid> --category STANDARD --seats 4 --plate-ref <private record ref>
 *   docker compose run --rm driver node services/driver/src/cli.ts eligibility --driver-id <uuid> --set ELIGIBLE
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { DriverEligibilitySchema } from "@uber-clone/contracts";
import { createPool, loadDbConfig } from "@uber-clone/db";
import { z } from "zod";

import { createDriverService } from "./application/drivers.ts";

const RegisterSchema = z.object({
  "user-id": z.uuid(),
  category: z.string().regex(/^[A-Z][A-Z0-9_]{1,31}$/),
  seats: z.coerce.number().int().min(1).max(8),
  "plate-ref": z.string().min(1).max(255),
});
const EligibilitySchema = z.object({ "driver-id": z.uuid(), set: DriverEligibilitySchema });

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: Object.fromEntries(
    ["user-id", "category", "seats", "plate-ref", "driver-id", "set"].map((name) => [name, { type: "string" as const }]),
  ),
});

const pool = createPool(loadDbConfig(process.env, { applicationName: "driver-cli", poolMax: 1 }));
const drivers = createDriverService(pool);
const correlationId = `cli-${randomUUID()}`;

try {
  if (command === "register") {
    const input = RegisterSchema.parse(values);
    const driver = await drivers.register(
      { userId: input["user-id"], category: input.category, seats: input.seats, plateRef: input["plate-ref"] },
      correlationId,
    );
    console.log(JSON.stringify({ msg: "driver registered", driverId: driver.id, eligibility: driver.eligibility }));
  } else if (command === "eligibility") {
    const input = EligibilitySchema.parse(values);
    const driver = await drivers.changeEligibility(input["driver-id"], input.set, correlationId);
    if (!driver) throw new Error("driver not found");
    console.log(JSON.stringify({ msg: "eligibility set", driverId: driver.id, eligibility: driver.eligibility, online: driver.online }));
  } else {
    throw new Error("usage: cli.ts register|eligibility [options]");
  }
} catch (error) {
  console.error(JSON.stringify({ level: "error", msg: error instanceof z.ZodError ? "invalid arguments" : (error as Error).message }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
