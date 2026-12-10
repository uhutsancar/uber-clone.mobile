-- Domain schemas and one NOLOGIN runtime role per domain.
-- Each role sees only its own schema; there are no cross-domain FKs or grants.
-- Login users for services are created per service (Faz 3) and granted their
-- domain role; DDL stays with the migration user.
DO $$
DECLARE
  domain text;
  role_name text;
BEGIN
  FOREACH domain IN ARRAY ARRAY['identity','fleet','rides','location','dispatch','pricing','payments','notifications','analytics']
  LOOP
    role_name := 'uber_' || domain || '_rw';
    EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', domain);
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', role_name);
    END IF;
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', domain);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', domain, role_name);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', domain, role_name);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I', domain, role_name);
  END LOOP;
END
$$;

REVOKE ALL ON SCHEMA platform FROM PUBLIC;
