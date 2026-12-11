/** Socket.IO rooms. A ride room is joined only after the ride service confirms the participant. */
export const userRoom = (userId: string) => `user:${userId}`;
export const driverRoom = (driverId: string) => `driver:${driverId}`;
export const rideRoom = (rideId: string) => `ride:${rideId}`;

/** Redis state of the fanout (shared by all replicas). */
export const keys = {
  /** Driver of a pending offer of the ride: who to tell when the offer closes. */
  offerDriver: (rideId: string) => `rt:offer:${rideId}`,
  /** Assigned ride of a driver (trip location goes to that ride's room only). */
  rideOfDriver: (driverId: string) => `rt:ride-of:${driverId}`,
  driverOfRide: (rideId: string) => `rt:driver-of:${rideId}`,
  /** ZSET ride id -> last trip fix (ms): a ride without fixes for a while gets location.stale.v1. */
  lastFix: "rt:last-fix",
  staleLock: "rt:stale-scan",
  /** One-time use of a connect ticket. */
  ticket: (hash: string) => `rt:ticket:${hash}`,
};
