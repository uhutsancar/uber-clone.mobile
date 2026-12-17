-- Operator console: who may act, and an append-only record of every action.
CREATE SCHEMA IF NOT EXISTS admin;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'uber_admin_rw') THEN
    CREATE ROLE uber_admin_rw NOLOGIN;
  END IF;
END
$$;
REVOKE ALL ON SCHEMA admin FROM PUBLIC;
GRANT USAGE ON SCHEMA admin TO uber_admin_rw;
ALTER DEFAULT PRIVILEGES IN SCHEMA admin GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO uber_admin_rw;
ALTER DEFAULT PRIVILEGES IN SCHEMA admin GRANT USAGE, SELECT ON SEQUENCES TO uber_admin_rw;

-- Access is granted by Clerk subject from the admin CLI; signing in never creates a row.
CREATE TABLE admin.operators (
  clerk_subject text PRIMARY KEY CHECK (length(clerk_subject) BETWEEN 1 AND 255),
  display_name  text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 100),
  role          text NOT NULL CHECK (role IN ('VIEWER','SUPPORT','FINANCE','ADMIN')),
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- A command writes REQUESTED before it runs and its outcome after, under one request id:
-- a REQUESTED row without an outcome is a command that was interrupted.
CREATE TABLE admin.audit_log (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id       text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  operator_subject text NOT NULL,
  operator_name    text NOT NULL,
  operator_role    text NOT NULL,
  action           text NOT NULL CHECK (action ~ '^[a-z]+\.[a-z_]+$'),
  target           text CHECK (length(target) <= 255),
  outcome          text NOT NULL CHECK (outcome IN ('REQUESTED','SUCCEEDED','REJECTED','FAILED')),
  details          jsonb NOT NULL DEFAULT '{}',
  occurred_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_target_idx ON admin.audit_log (target, id DESC);

CREATE FUNCTION admin.forbid_audit_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'admin.audit_log is append-only' USING ERRCODE = 'P0001';
END
$$;
CREATE TRIGGER audit_log_immutable BEFORE UPDATE OR DELETE ON admin.audit_log
  FOR EACH ROW EXECUTE FUNCTION admin.forbid_audit_mutation();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON admin.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION admin.forbid_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON admin.audit_log FROM uber_admin_rw;
