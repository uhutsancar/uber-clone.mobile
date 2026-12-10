-- requires-extension: postgis
-- Rides: state machine with optimistic version, immutable quote reference and the
-- "one live ride per rider / per driver" invariants.
CREATE TABLE rides.rides (
  id                 uuid PRIMARY KEY DEFAULT uuidv7(),
  rider_id           uuid NOT NULL,
  quote_id           uuid NOT NULL UNIQUE,
  state              text NOT NULL CHECK (state IN ('AWAITING_PAYMENT','SEARCHING','OFFERED','DRIVER_ASSIGNED',
                                                    'DRIVER_ARRIVING','DRIVER_ARRIVED','IN_PROGRESS',
                                                    'COMPLETED','CANCELLED','NO_DRIVER_FOUND')),
  version            bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  region_id          text NOT NULL,
  category           text NOT NULL CHECK (category ~ '^[A-Z][A-Z0-9_]{1,31}$'),
  -- Exact client coordinates with strict ranges (0 is valid; NaN/Infinity fail).
  -- Geography is derived: PostGIS would silently wrap out-of-range input.
  pickup_lat         double precision NOT NULL CHECK (pickup_lat BETWEEN -90 AND 90),
  pickup_lon         double precision NOT NULL CHECK (pickup_lon BETWEEN -180 AND 180),
  dropoff_lat        double precision NOT NULL CHECK (dropoff_lat BETWEEN -90 AND 90),
  dropoff_lon        double precision NOT NULL CHECK (dropoff_lon BETWEEN -180 AND 180),
  pickup             geography(Point, 4326) GENERATED ALWAYS AS
                       (ST_SetSRID(ST_MakePoint(pickup_lon, pickup_lat), 4326)::geography) STORED,
  dropoff            geography(Point, 4326) GENERATED ALWAYS AS
                       (ST_SetSRID(ST_MakePoint(dropoff_lon, dropoff_lat), 4326)::geography) STORED,
  pickup_address     text CHECK (length(pickup_address) <= 500),
  dropoff_address    text CHECK (length(dropoff_address) <= 500),
  assigned_driver_id uuid,
  amount_minor       bigint NOT NULL CHECK (amount_minor >= 0),
  currency           char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  completed_at       timestamptz,
  CHECK ((state = 'COMPLETED') = (completed_at IS NOT NULL)),
  CHECK (state NOT IN ('DRIVER_ASSIGNED','DRIVER_ARRIVING','DRIVER_ARRIVED','IN_PROGRESS','COMPLETED')
         OR assigned_driver_id IS NOT NULL)
);
CREATE UNIQUE INDEX rides_one_live_request_per_rider ON rides.rides (rider_id)
  WHERE state IN ('AWAITING_PAYMENT','SEARCHING','OFFERED','DRIVER_ASSIGNED',
                  'DRIVER_ARRIVING','DRIVER_ARRIVED','IN_PROGRESS');
CREATE INDEX rides_rider_history_idx ON rides.rides (rider_id, created_at DESC, id DESC);
CREATE INDEX rides_region_state_idx ON rides.rides (region_id, state, created_at);

CREATE TABLE rides.ride_offers (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  ride_id      uuid NOT NULL REFERENCES rides.rides (id),
  attempt_no   integer NOT NULL CHECK (attempt_no >= 1),
  driver_id    uuid NOT NULL,
  state        text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','ACCEPTED','DECLINED','EXPIRED','CANCELLED')),
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz,
  UNIQUE (ride_id, attempt_no)
);
CREATE INDEX ride_offers_pending_expiry_idx ON rides.ride_offers (expires_at) WHERE state = 'PENDING';
CREATE INDEX ride_offers_driver_idx ON rides.ride_offers (driver_id, created_at DESC);

-- Only live holds/assignments live here: a driver and a rider each appear at most once.
CREATE TABLE rides.active_assignments (
  ride_id        uuid PRIMARY KEY REFERENCES rides.rides (id),
  driver_id      uuid NOT NULL UNIQUE,
  rider_id       uuid NOT NULL UNIQUE,
  offer_id       uuid NOT NULL UNIQUE REFERENCES rides.ride_offers (id),
  state          text NOT NULL CHECK (state IN ('HELD','ACCEPTED','IN_PROGRESS')),
  lease_until    timestamptz,
  fencing_token  bigint NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rides.ride_state_history (
  ride_id     uuid NOT NULL REFERENCES rides.rides (id),
  version     bigint NOT NULL CHECK (version >= 0),
  from_state  text,
  to_state    text NOT NULL,
  actor_type  text NOT NULL CHECK (actor_type IN ('RIDER','DRIVER','SYSTEM','OPERATOR')),
  actor_id    text,
  reason      text CHECK (length(reason) <= 500),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ride_id, version)
);

-- Client Idempotency-Key: same key + same request hash replays the stored result.
CREATE TABLE rides.idempotency_requests (
  actor_id        uuid NOT NULL,
  operation       text NOT NULL,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  request_hash    text NOT NULL,
  status          text NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS','COMPLETED','FAILED')),
  response_status smallint,
  resource_id     uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  PRIMARY KEY (actor_id, operation, idempotency_key)
);
CREATE INDEX rides_idempotency_expiry_idx ON rides.idempotency_requests (expires_at);
