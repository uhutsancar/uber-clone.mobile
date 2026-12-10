-- Fleet: driver accounts and vehicles. user_id refers to identity.users by value
-- (other domain), so there is no FK across schemas.
CREATE TABLE fleet.drivers (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id       uuid NOT NULL UNIQUE,
  eligibility   text NOT NULL DEFAULT 'PENDING' CHECK (eligibility IN ('PENDING','ELIGIBLE','SUSPENDED','REJECTED')),
  online_intent boolean NOT NULL DEFAULT false,
  version       bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE fleet.vehicles (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  driver_id  uuid NOT NULL REFERENCES fleet.drivers (id),
  category   text NOT NULL CHECK (category ~ '^[A-Z][A-Z0-9_]{1,31}$'),
  seats      smallint NOT NULL CHECK (seats BETWEEN 1 AND 8),
  -- Reference to the plate record in private storage, not the raw plate.
  plate_ref  text NOT NULL CHECK (length(plate_ref) BETWEEN 1 AND 255),
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX vehicles_driver_idx ON fleet.vehicles (driver_id);
-- A driver drives one vehicle at a time.
CREATE UNIQUE INDEX vehicles_one_active_per_driver ON fleet.vehicles (driver_id) WHERE active;
