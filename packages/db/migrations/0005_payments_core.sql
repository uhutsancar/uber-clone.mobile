-- Payments: the backend owns amount, currency, customer and ride. No card data is stored.
CREATE TABLE payments.payment_customers (
  user_id              uuid PRIMARY KEY,
  provider             text NOT NULL DEFAULT 'stripe' CHECK (provider IN ('stripe')),
  provider_customer_id text NOT NULL UNIQUE,
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payments.payments (
  id                 uuid PRIMARY KEY DEFAULT uuidv7(),
  ride_id            uuid NOT NULL UNIQUE,
  user_id            uuid NOT NULL,
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  currency           char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  state              text NOT NULL CHECK (state IN ('CREATED','REQUIRES_ACTION','AUTHORIZED','CAPTURED',
                                                    'PARTIALLY_REFUNDED','REFUNDED','CANCELED','FAILED')),
  provider_intent_id text,
  authorized_minor   bigint NOT NULL DEFAULT 0 CHECK (authorized_minor >= 0),
  captured_minor     bigint NOT NULL DEFAULT 0 CHECK (captured_minor >= 0),
  version            bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (captured_minor <= authorized_minor)
);
CREATE UNIQUE INDEX payments_provider_intent_idx ON payments.payments (provider_intent_id)
  WHERE provider_intent_id IS NOT NULL;
CREATE INDEX payments_user_created_idx ON payments.payments (user_id, created_at DESC);

-- Every provider call has a business key; a retry reuses it (also the Stripe Idempotency-Key).
CREATE TABLE payments.payment_operations (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  payment_id    uuid NOT NULL REFERENCES payments.payments (id),
  operation     text NOT NULL CHECK (operation IN ('AUTHORIZE','CAPTURE','CANCEL','REFUND')),
  operation_key text NOT NULL CHECK (length(operation_key) BETWEEN 8 AND 255),
  request_hash  text NOT NULL,
  amount_minor  bigint CHECK (amount_minor >= 0),
  state         text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','SUCCEEDED','FAILED','UNKNOWN')),
  provider_ref  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz
);
CREATE UNIQUE INDEX payment_op_business_key_idx ON payments.payment_operations (payment_id, operation_key);

CREATE TABLE payments.webhook_inbox (
  provider_account text NOT NULL,
  event_id         text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 255),
  event_type       text NOT NULL,
  livemode         boolean NOT NULL,
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED','PROCESSED','FAILED')),
  received_at      timestamptz NOT NULL DEFAULT now(),
  processed_at     timestamptz,
  PRIMARY KEY (provider_account, event_id)
);
CREATE INDEX payments_webhook_unprocessed_idx ON payments.webhook_inbox (received_at) WHERE status = 'RECEIVED';

-- Append-only ledger: signed amounts, one entry per (operation, type).
CREATE TABLE payments.ledger_entries (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id   uuid NOT NULL REFERENCES payments.payments (id),
  operation_id uuid REFERENCES payments.payment_operations (id),
  entry_type   text NOT NULL CHECK (entry_type IN ('AUTHORIZATION','CAPTURE','RELEASE','REFUND','FEE','ADJUSTMENT')),
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),
  currency     char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (operation_id, entry_type)
);
CREATE INDEX ledger_payment_idx ON payments.ledger_entries (payment_id, id);

CREATE FUNCTION payments.forbid_ledger_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'payments.ledger_entries is append-only' USING ERRCODE = 'P0001';
END
$$;
CREATE TRIGGER ledger_entries_immutable BEFORE UPDATE OR DELETE ON payments.ledger_entries
  FOR EACH ROW EXECUTE FUNCTION payments.forbid_ledger_mutation();
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON payments.ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION payments.forbid_ledger_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON payments.ledger_entries FROM uber_payments_rw;
