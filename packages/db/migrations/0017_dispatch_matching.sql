-- Dispatch (Faz 5B): the durable matching state of one ride. The pickup is copied once
-- from the ride service (never carried on Kafka); every attempt, offer and deadline is
-- in this row, so no expiry depends on an in-memory timer. Workers claim due rows with
-- FOR UPDATE SKIP LOCKED; a RUNNING row whose lease (next_run_at) passed is reclaimed.
ALTER TABLE dispatch.dispatch_jobs
  ADD COLUMN region_id         text,
  ADD COLUMN category          text,
  ADD COLUMN pickup_lat        double precision CHECK (pickup_lat BETWEEN -90 AND 90),
  ADD COLUMN pickup_lon        double precision CHECK (pickup_lon BETWEEN -180 AND 180),
  ADD COLUMN current_offer_id  uuid,
  ADD COLUMN current_driver_id uuid,
  ADD COLUMN tried_driver_ids  uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN offers_made       integer NOT NULL DEFAULT 0 CHECK (offers_made >= 0),
  ADD COLUMN last_error        text CHECK (length(last_error) <= 200),
  ADD CONSTRAINT dispatch_jobs_pickup_complete CHECK ((pickup_lat IS NULL) = (pickup_lon IS NULL));
CREATE INDEX dispatch_due_idx ON dispatch.dispatch_jobs (next_run_at) WHERE state IN ('PENDING','RETRY','RUNNING','OFFERED');
