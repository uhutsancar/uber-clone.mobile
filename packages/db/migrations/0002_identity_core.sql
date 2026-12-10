-- Identity: Clerk is the source of truth; rows are projected from signed webhooks.
-- IDs are UUIDv7 (PostgreSQL 18 uuidv7()), exposed as strings.
CREATE TABLE identity.users (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  clerk_subject text NOT NULL UNIQUE CHECK (length(clerk_subject) BETWEEN 1 AND 255),
  email         text CHECK (length(email) <= 320),
  display_name  text CHECK (length(display_name) <= 200),
  state         text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE','SUSPENDED','DELETED')),
  version       bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Webhook dedup: a redelivered Svix event hits the primary key, not the handler twice.
CREATE TABLE identity.webhook_inbox (
  provider     text NOT NULL CHECK (provider IN ('clerk')),
  event_id     text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 255),
  event_type   text NOT NULL,
  payload      jsonb NOT NULL,
  status       text NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED','PROCESSED','FAILED')),
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  PRIMARY KEY (provider, event_id)
);
CREATE INDEX identity_webhook_unprocessed_idx ON identity.webhook_inbox (received_at) WHERE status = 'RECEIVED';
