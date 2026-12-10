-- Transactional outbox and consumer inbox for every event-producing domain
-- (docs/spec/03-backend-core.md §9.3). Same shape in each schema; no shared table.
DO $$
DECLARE
  domain text;
BEGIN
  FOREACH domain IN ARRAY ARRAY['identity','fleet','rides','location','dispatch','pricing','payments']
  LOOP
    EXECUTE format($ddl$
      CREATE TABLE %1$I.outbox_events (
        event_id          uuid PRIMARY KEY,
        aggregate_type    text NOT NULL,
        aggregate_id      uuid NOT NULL,
        aggregate_version bigint NOT NULL CHECK (aggregate_version >= 0),
        event_index       integer NOT NULL DEFAULT 0 CHECK (event_index >= 0),
        event_type        text NOT NULL,
        topic             text NOT NULL,
        partition_key     text NOT NULL,
        payload           jsonb NOT NULL,
        status            text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','LEASED','PUBLISHED','FAILED')),
        available_at      timestamptz NOT NULL DEFAULT now(),
        lease_until       timestamptz,
        lease_token       uuid,
        attempts          integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        created_at        timestamptz NOT NULL DEFAULT now(),
        published_at      timestamptz,
        UNIQUE (aggregate_type, aggregate_id, aggregate_version, event_index)
      );
      CREATE INDEX outbox_pending_idx ON %1$I.outbox_events (available_at, created_at) WHERE status = 'PENDING';
      CREATE INDEX outbox_leased_idx ON %1$I.outbox_events (lease_until) WHERE status = 'LEASED';
      CREATE TABLE %1$I.processed_events (
        consumer_name text NOT NULL,
        event_id      uuid NOT NULL,
        processed_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (consumer_name, event_id)
      );
    $ddl$, domain);
  END LOOP;
END
$$;
