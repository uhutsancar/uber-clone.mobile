-- Pricing: immutable server-side fare quotes. Money is integer minor units + ISO 4217.
CREATE TABLE pricing.fare_quotes (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  rider_id       uuid NOT NULL,
  currency       char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor   bigint NOT NULL CHECK (amount_minor >= 0),
  route_hash     text NOT NULL,
  breakdown      jsonb NOT NULL,
  region_id      text NOT NULL,
  policy_version text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX fare_quotes_rider_created_idx ON pricing.fare_quotes (rider_id, created_at DESC);
