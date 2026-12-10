import { DriverAvailabilityCommandSchema, DriverProfileSchema } from "@uber-clone/contracts";
import {
  HttpError,
  createServiceApp,
  parseBody,
  requireUser,
  type InternalTokenVerifier,
} from "@uber-clone/service-kit";

import type { DriverService } from "../application/drivers.ts";
import type { Driver } from "../domain/driver.ts";

export interface DriverAppDeps {
  drivers: DriverService;
  verifyInternal: InternalTokenVerifier;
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

  return app;
}
