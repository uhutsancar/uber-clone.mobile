-- Dispatch: one durable job per ride; workers claim due jobs with SKIP LOCKED + lease.
CREATE TABLE dispatch.dispatch_jobs (
  ride_id     uuid PRIMARY KEY,
  state       text NOT NULL CHECK (state IN ('PENDING','RUNNING','RETRY','OFFERED','ASSIGNED','EXHAUSTED','CANCELED')),
  attempt     integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  next_run_at timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  lease_token uuid,
  lease_until timestamptz,
  version     bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dispatch_pending_idx ON dispatch.dispatch_jobs (next_run_at) WHERE state IN ('PENDING','RETRY');
