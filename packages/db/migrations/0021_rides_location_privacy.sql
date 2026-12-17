-- requires-extension: postgis
-- Ended rides keep their fare and timeline, but the exact pickup and dropoff are erased:
-- after the retention period, or at once for a rider whose account was deleted.
ALTER TABLE rides.rides ADD COLUMN precise_location_erased_at timestamptz;
CREATE INDEX rides_location_retention_idx ON rides.rides (created_at) WHERE precise_location_erased_at IS NULL;

CREATE TABLE rides.erasure_requests (
  rider_id     uuid PRIMARY KEY,
  requested_at timestamptz NOT NULL DEFAULT now()
);
