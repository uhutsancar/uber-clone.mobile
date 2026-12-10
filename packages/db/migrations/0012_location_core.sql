-- requires-extension: postgis
-- Location: latest durable snapshot per driver (Redis GEO is the hot path; this is
-- the controlled, freshness-bounded fallback) and service zones.
CREATE TABLE location.driver_location_snapshots (
  driver_id   uuid PRIMARY KEY,
  region_id   text NOT NULL,
  -- Exact coordinates with strict ranges (0 is valid; NaN/Infinity fail).
  latitude    double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude   double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  -- Derived so out-of-range input is rejected instead of wrapped by PostGIS.
  location    geography(Point, 4326) GENERATED ALWAYS AS
                (ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography) STORED,
  session_id  uuid NOT NULL,
  sequence    bigint NOT NULL CHECK (sequence >= 0),
  observed_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  accuracy_m  real CHECK (accuracy_m >= 0 AND accuracy_m <= 10000),
  -- H3 index and S2 cell token stay strings: never converted to JS numbers.
  h3_cell     text NOT NULL CHECK (h3_cell ~ '^[0-9a-f]{15}$'),
  s2_token    text NOT NULL CHECK (s2_token ~ '^[0-9a-f]{1,16}$')
);
CREATE INDEX location_snapshot_geog_idx ON location.driver_location_snapshots USING GIST (location);
CREATE INDEX location_snapshot_region_age_idx ON location.driver_location_snapshots (region_id, received_at DESC);

CREATE TABLE location.service_zones (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  region_id  text NOT NULL,
  name       text NOT NULL,
  geometry   geography(MultiPolygon, 4326) NOT NULL,
  version    bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (region_id, name, version)
);
CREATE INDEX service_zones_geog_idx ON location.service_zones USING GIST (geometry);
