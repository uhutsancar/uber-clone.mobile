-- requires-extension: postgis
-- Rides (Faz 5B): the ride service's read-only projection of driver availability,
-- updated only from fleet.driver.events.v1 (the driver service owns the truth).
-- An accept by a driver who is no longer eligible or online is refused, and a
-- pending offer of such a driver is withdrawn at once instead of at its expiry.
-- source_version is the fleet aggregate version: stale events never win.
CREATE TABLE rides.driver_availability (
  driver_id      uuid PRIMARY KEY,
  eligible       boolean NOT NULL,
  online         boolean NOT NULL,
  source_version bigint NOT NULL CHECK (source_version >= 0),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
