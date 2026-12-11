-- requires-extension: postgis
-- Location (Faz 5A): the availability projection of fleet.driver.events.v1 and
-- rides.lifecycle.v1 (authoritative input of the Redis live index and of its rebuild),
-- session-aware snapshots, risk flags for manual review, and the seeded service zone.
CREATE TABLE location.driver_presence (
  driver_id          uuid PRIMARY KEY,
  eligibility        text NOT NULL CHECK (eligibility IN ('PENDING','ELIGIBLE','SUSPENDED','REJECTED')),
  online             boolean NOT NULL,
  session_id         uuid,
  session_generation bigint NOT NULL CHECK (session_generation >= 0),
  category           text CHECK (category ~ '^[A-Z][A-Z0-9_]{1,31}$'),
  seats              smallint CHECK (seats BETWEEN 1 AND 8),
  -- Last fleet aggregate version applied (older or replayed fleet events are dropped).
  fleet_version      bigint NOT NULL CHECK (fleet_version >= 0),
  -- The ride holding this driver (offer hold or trip), from ride events; null = free.
  busy_ride_id       uuid,
  -- Monotonic local version of this row, carried into Redis so an older write never wins there.
  presence_version   bigint NOT NULL DEFAULT 1 CHECK (presence_version >= 1),
  idle_since         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX driver_presence_busy_ride_idx ON location.driver_presence (busy_ride_id) WHERE busy_ride_id IS NOT NULL;

-- Ride holds of drivers, one row per ride (rides.lifecycle.v1 is keyed by ride, so events
-- of two rides of one driver arrive in any order). Each row only moves forward by ride
-- version; a driver is busy while any of its rows is active.
CREATE TABLE location.driver_ride_holds (
  ride_id      uuid PRIMARY KEY,
  driver_id    uuid NOT NULL,
  ride_version bigint NOT NULL CHECK (ride_version >= 0),
  active       boolean NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX driver_ride_holds_active_idx ON location.driver_ride_holds (driver_id) WHERE active;
-- Rebuild reads only drivers that can be online or on a trip.
CREATE INDEX driver_presence_live_idx ON location.driver_presence (driver_id) WHERE online OR busy_ride_id IS NOT NULL;

-- Snapshots are compared by (session generation, sequence): an older fix never overwrites a newer one.
ALTER TABLE location.driver_location_snapshots
  ADD COLUMN session_generation bigint NOT NULL DEFAULT 0 CHECK (session_generation >= 0);

-- A risk flag is a signal for review, not a verdict; flagged drivers are left out of matching
-- for that session. One row per (driver, session, reason).
CREATE TABLE location.driver_risk_events (
  driver_id   uuid NOT NULL,
  session_id  uuid NOT NULL,
  reason      text NOT NULL CHECK (reason IN ('impossible_jump','mock_provider')),
  first_seen  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now(),
  occurrences integer NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
  PRIMARY KEY (driver_id, session_id, reason)
);

-- Initial service market: Bursa core (Osmangazi, Nilüfer, Yıldırım, Gürsu, Kestel). The
-- service compiles it into an S2 polygon + covering per version.
INSERT INTO location.service_zones (region_id, name, geometry, version)
VALUES ('bursa', 'bursa-core',
        ST_GeomFromText('MULTIPOLYGON(((28.8 40.12, 29.25 40.12, 29.25 40.3, 29.05 40.32, 28.8 40.28, 28.8 40.12)))', 4326)::geography,
        1);
