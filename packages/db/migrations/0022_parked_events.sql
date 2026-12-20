-- Two ways out of a stuck event, in every domain that has an outbox and an inbox.
-- parked_events: an event a consumer keeps failing on waits here together with the later
-- events of its partition key, so the partition moves on and the key keeps its order.
-- SKIPPED: an operator gave up on a FAILED outbox row; the events behind it may be published.
DO $$
DECLARE
  domain text;
BEGIN
  FOREACH domain IN ARRAY ARRAY['identity','fleet','rides','location','dispatch','pricing','payments']
  LOOP
    EXECUTE format($ddl$
      CREATE TABLE %1$I.parked_events (
        id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        consumer_name    text NOT NULL,
        event_id         uuid NOT NULL,
        partition_key    text NOT NULL,
        envelope         jsonb NOT NULL,
        source_topic     text NOT NULL,
        source_partition integer NOT NULL,
        source_offset    bigint NOT NULL,
        attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        last_error       text,
        next_attempt_at  timestamptz NOT NULL DEFAULT now(),
        parked_at        timestamptz NOT NULL DEFAULT now(),
        UNIQUE (consumer_name, event_id)
      );
      CREATE INDEX parked_events_key_idx ON %1$I.parked_events (consumer_name, partition_key, id);
      ALTER TABLE %1$I.outbox_events
        DROP CONSTRAINT outbox_events_status_check,
        ADD CONSTRAINT outbox_events_status_check CHECK (status IN ('PENDING','LEASED','PUBLISHED','FAILED','SKIPPED'));
    $ddl$, domain);
  END LOOP;
END
$$;
