-- requires-extension: postgis
-- Rides (Faz 5B): when the search started (backstop deadline sweeper), the driver's
-- pending offer and trip history lookups.
ALTER TABLE rides.rides ADD COLUMN search_started_at timestamptz;
CREATE INDEX rides_searching_idx ON rides.rides (search_started_at) WHERE state IN ('SEARCHING','OFFERED');
CREATE INDEX rides_driver_history_idx ON rides.rides (assigned_driver_id, created_at DESC, id DESC) WHERE assigned_driver_id IS NOT NULL;
CREATE INDEX ride_offers_driver_pending_idx ON rides.ride_offers (driver_id) WHERE state = 'PENDING';
-- The dispatcher's pickup estimate for the offered driver (Google route matrix), shown on the
-- driver's offer card. NULL when the matrix could not answer: no estimate is invented.
ALTER TABLE rides.ride_offers
  ADD COLUMN pickup_eta_sec    integer CHECK (pickup_eta_sec BETWEEN 0 AND 86400),
  ADD COLUMN pickup_distance_m integer CHECK (pickup_distance_m BETWEEN 0 AND 1000000);
