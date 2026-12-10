-- Pricing: the immutable inputs of a quote (docs/spec/03 §7.2), so the ride service
-- takes pickup/dropoff, category and amount from the quote instead of the client.
-- No PostGIS: plain checked coordinates. The table is empty until Faz 3B quotes.
ALTER TABLE pricing.fare_quotes
  ADD COLUMN category        text NOT NULL CHECK (category ~ '^[A-Z][A-Z0-9_]{1,31}$'),
  ADD COLUMN distance_m      integer NOT NULL CHECK (distance_m >= 0),
  ADD COLUMN duration_sec    integer NOT NULL CHECK (duration_sec >= 0),
  ADD COLUMN pickup_lat      double precision NOT NULL CHECK (pickup_lat BETWEEN -90 AND 90),
  ADD COLUMN pickup_lon      double precision NOT NULL CHECK (pickup_lon BETWEEN -180 AND 180),
  ADD COLUMN dropoff_lat     double precision NOT NULL CHECK (dropoff_lat BETWEEN -90 AND 90),
  ADD COLUMN dropoff_lon     double precision NOT NULL CHECK (dropoff_lon BETWEEN -180 AND 180),
  ADD COLUMN pickup_address  text CHECK (length(pickup_address) <= 500),
  ADD COLUMN dropoff_address text CHECK (length(dropoff_address) <= 500),
  ADD COLUMN surge_version   text,
  ADD COLUMN provider_source text NOT NULL CHECK (provider_source IN ('google_routes'));
