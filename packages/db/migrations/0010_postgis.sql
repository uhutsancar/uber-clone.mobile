-- requires-extension: postgis
-- PostGIS for durable geography (rides pickup/dropoff, location snapshots, zones).
-- If the server has no PostGIS package the runner stops here with BLOCKED; it
-- never falls back to another database.
CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;
