import { DriverAvailabilityCommandSchema, DriverProfileSchema } from "@uber-clone/contracts";
import {
  HttpError,
  createServiceApp,
  parseBody,
  requireInternalAuth,
  requireUser,
  type InternalTokenVerifier,
} from "@uber-clone/service-kit";
import type pg from "pg";
import { z } from "zod";

import type { DriverService } from "../application/drivers.ts";
import { currentSession, type Driver } from "../domain/driver.ts";
import { registerAdminRoutes } from "./admin-routes.ts";

export interface DriverAppDeps {
  drivers: DriverService;
  verifyInternal: InternalTokenVerifier;
  /** Operator routes for the admin service; absent: the routes do not exist. */
  admin?: { pool: pg.Pool; verifyAdmin: InternalTokenVerifier | null };
  ready?: () => Promise<void>;
  logLevel?: string;
}

const NOT_A_DRIVER = () => new HttpError(403, "not_a_driver", "This account is not registered as a driver");

const REJECTIONS: Record<string, string> = {
  version_conflict: "The driver state changed; reload and retry",
  driver_not_eligible: "The driver is not approved to go online",
  no_active_vehicle: "The driver has no active vehicle",
};

const toProfile = (driver: Driver) =>
  DriverProfileSchema.parse({
    driverId: driver.id,
    eligibility: driver.eligibility,
    online: driver.online,
    version: driver.version,
    vehicle: driver.vehicle,
    session: currentSession(driver),
  });

export function buildDriverApp(deps: DriverAppDeps) {
  const app = createServiceApp({ name: "driver", logLevel: deps.logLevel, readiness: deps.ready });

  // Being a driver is decided here, by the fleet record of the token's user.
  app.get("/v1/driver/me", async (request) => {
    const { userId } = await requireUser(request, deps.verifyInternal);
    const driver = await deps.drivers.profile(userId);
    if (!driver) throw NOT_A_DRIVER();
    return toProfile(driver);
  });

  // Gateway -> driver: user id -> driver id for driver routes (scope drivers:resolve, no user token).
  app.post("/internal/v1/drivers/resolve", async (request) => {
    await requireInternalAuth(request, deps.verifyInternal, "drivers:resolve");
    const { userId } = parseBody(z.strictObject({ userId: z.uuid() }), request.body ?? {});
    const driverId = await deps.drivers.resolve(userId);
    if (!driverId) throw NOT_A_DRIVER();
    return { driverId };
  });

  for (const [path, online] of [["/v1/driver/online", true], ["/v1/driver/offline", false]] as const) {
    app.post(path, async (request) => {
      const { userId } = await requireUser(request, deps.verifyInternal);
      const command = parseBody(DriverAvailabilityCommandSchema, request.body ?? {});
      const result = await deps.drivers.setAvailability(userId, online, command.expectedVersion, request.id);
      if (result.ok) return toProfile(result.driver);
      if (result.reason === "not_a_driver") throw NOT_A_DRIVER();
      throw new HttpError(409, result.reason, REJECTIONS[result.reason]!);
    });
  }

  if (deps.admin) registerAdminRoutes(app, { ...deps.admin, drivers: deps.drivers });
  return app;
}
