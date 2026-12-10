-- Faz 4 payment saga (docs/spec/04-payment.md §8). Evolves the (still empty)
-- 0005 tables: the spec's payment states, durable provider operations (stable
-- Stripe idempotency key and the exact request stored before the call, worker
-- lease + fencing token, UNKNOWN outcome for reconciliation), the Stripe
-- customer mapping as an idempotent operation, refunds, a webhook inbox worker
-- and a balanced, append-only double-entry ledger. Authorization holds are not
-- money movements and never enter the ledger. No PostGIS.

-- One Stripe customer per user. The row (with its stable key) exists before
-- the provider call; provider_customer_id is filled in from the result.
ALTER TABLE payments.payment_customers
  ALTER COLUMN provider_customer_id DROP NOT NULL,
  ADD COLUMN idempotency_key    text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 255),
  ADD COLUMN first_attempted_at timestamptz,
  ADD COLUMN updated_at         timestamptz NOT NULL DEFAULT now();

ALTER TABLE payments.payments
  DROP CONSTRAINT payments_state_check,
  ADD CONSTRAINT payments_state_check CHECK (state IN (
    'CREATED','REQUIRES_ACTION','AUTHORIZATION_PENDING','AUTHORIZED','CAPTURE_PENDING','CAPTURED',
    'CANCEL_PENDING','CANCELLED','REFUND_PENDING','PARTIALLY_REFUNDED','REFUNDED','FAILED','UNKNOWN_RECONCILE')),
  ADD COLUMN quote_id                 uuid NOT NULL,
  ADD COLUMN refunded_minor           bigint NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  ADD COLUMN intent_attempt           integer NOT NULL DEFAULT 1 CHECK (intent_attempt >= 1),
  -- Last canonical provider status and when it was read (a slower, older read never overwrites a newer one).
  ADD COLUMN provider_status          text CHECK (length(provider_status) <= 40),
  ADD COLUMN provider_synced_at       timestamptz,
  -- Card authorizations expire (Stripe charge capture_before); captures after it fail.
  ADD COLUMN authorization_expires_at timestamptz,
  -- Provider decline/error code for the rider UI (e.g. card_declined); never a message or card data.
  ADD COLUMN last_error_code          text CHECK (length(last_error_code) <= 100),
  -- Set when an operator must look at the payment (capture failed, provider mismatch, dispute).
  ADD COLUMN review_reason            text CHECK (length(review_reason) <= 200),
  ADD CONSTRAINT payments_refund_le_capture CHECK (refunded_minor <= captured_minor);
CREATE INDEX payments_sync_due_idx ON payments.payments (provider_synced_at)
  WHERE state IN ('CREATED','REQUIRES_ACTION','AUTHORIZATION_PENDING','AUTHORIZED','UNKNOWN_RECONCILE');
CREATE INDEX payments_review_idx ON payments.payments (updated_at) WHERE review_reason IS NOT NULL;

-- Operator refunds; the sum of live refunds never exceeds the captured amount.
CREATE TABLE payments.refunds (
  id                 uuid PRIMARY KEY DEFAULT uuidv7(),
  payment_id         uuid NOT NULL REFERENCES payments.payments (id),
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  currency           char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  reason             text NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
  requested_by       text NOT NULL CHECK (length(requested_by) BETWEEN 1 AND 100),
  state              text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','SUCCEEDED','FAILED')),
  provider_refund_id text UNIQUE,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refunds_payment_idx ON payments.refunds (payment_id, created_at);

ALTER TABLE payments.payment_operations
  DROP CONSTRAINT payment_operations_state_check,
  ADD CONSTRAINT payment_operations_state_check CHECK (state IN ('PENDING','UNKNOWN','SUCCEEDED','FAILED','REQUIRES_REVIEW')),
  ADD COLUMN refund_id          uuid REFERENCES payments.refunds (id),
  -- Exact provider parameters, written once before the first call and reused by every retry.
  ADD COLUMN provider_request   jsonb,
  ADD COLUMN attempts           integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- Provider idempotency keys are pruned after >= 24h: past that, reconcile instead of resending.
  ADD COLUMN first_attempted_at timestamptz,
  ADD COLUMN next_attempt_at    timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN lease_until        timestamptz,
  ADD COLUMN lease_token        uuid,
  ADD COLUMN last_error         text CHECK (length(last_error) <= 300),
  ADD COLUMN updated_at         timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT payment_operations_refund_ref CHECK ((operation = 'REFUND') = (refund_id IS NOT NULL));
-- The key is also the provider Idempotency-Key: globally unique.
CREATE UNIQUE INDEX payment_op_key_idx ON payments.payment_operations (operation_key);
CREATE INDEX payment_op_due_idx ON payments.payment_operations (next_attempt_at) WHERE state IN ('PENDING','UNKNOWN');
CREATE INDEX payment_op_payment_idx ON payments.payment_operations (payment_id, created_at, id);

-- Webhook inbox worker: rows are claimed with a lease and retried with backoff.
ALTER TABLE payments.webhook_inbox
  DROP CONSTRAINT webhook_inbox_status_check,
  ADD CONSTRAINT webhook_inbox_status_check CHECK (status IN ('RECEIVED','PROCESSED','IGNORED','FAILED')),
  ADD COLUMN object_id       text CHECK (length(object_id) <= 255),
  ADD COLUMN attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN lease_until     timestamptz,
  ADD COLUMN lease_token     uuid,
  ADD COLUMN outcome         text CHECK (length(outcome) <= 100);
DROP INDEX payments.payments_webhook_unprocessed_idx;
CREATE INDEX payments_webhook_due_idx ON payments.webhook_inbox (next_attempt_at) WHERE status = 'RECEIVED';

-- Double-entry ledger: one transaction per provider money movement (capture:
-- the charge, refund: the refund object), unique by provider reference, with
-- balanced positive postings. CAPTURE debits processor_receivable and credits
-- rider_payments; REFUND reverses it. Settlement, fees and driver earnings are
-- later projections, not part of the Sandbox phase.
CREATE TABLE payments.ledger_transactions (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  payment_id   uuid NOT NULL REFERENCES payments.payments (id),
  kind         text NOT NULL CHECK (kind IN ('CAPTURE','REFUND')),
  provider_ref text NOT NULL CHECK (length(provider_ref) BETWEEN 1 AND 255),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency     char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, provider_ref)
);
CREATE INDEX ledger_tx_payment_idx ON payments.ledger_transactions (payment_id, created_at);

ALTER TABLE payments.ledger_entries
  DROP CONSTRAINT ledger_entries_operation_id_entry_type_key,
  DROP CONSTRAINT ledger_entries_amount_minor_check,
  ADD COLUMN transaction_id uuid NOT NULL REFERENCES payments.ledger_transactions (id),
  ADD COLUMN account        text NOT NULL CHECK (account IN ('processor_receivable','rider_payments')),
  ADD COLUMN direction      text NOT NULL CHECK (direction IN ('DEBIT','CREDIT')),
  ADD CONSTRAINT ledger_entries_amount_positive CHECK (amount_minor > 0),
  ADD CONSTRAINT ledger_entries_one_line UNIQUE (transaction_id, account, direction);

-- Checked at COMMIT: debits = credits = transaction amount in its currency,
-- and a payment's refunds never exceed its captures.
CREATE FUNCTION payments.check_ledger_transaction(tx_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  tx payments.ledger_transactions%ROWTYPE;
  debits bigint;
  credits bigint;
  foreign_currency boolean;
  captured bigint;
  refunded bigint;
BEGIN
  SELECT * INTO tx FROM payments.ledger_transactions WHERE id = tx_id;
  SELECT COALESCE(sum(amount_minor) FILTER (WHERE direction = 'DEBIT'), 0),
         COALESCE(sum(amount_minor) FILTER (WHERE direction = 'CREDIT'), 0),
         COALESCE(bool_or(currency <> tx.currency), false)
    INTO debits, credits, foreign_currency
    FROM payments.ledger_entries WHERE transaction_id = tx_id;
  IF debits <> tx.amount_minor OR credits <> tx.amount_minor OR foreign_currency THEN
    RAISE EXCEPTION 'ledger transaction % is not balanced', tx_id USING ERRCODE = '23514';
  END IF;
  SELECT COALESCE(sum(amount_minor) FILTER (WHERE kind = 'CAPTURE'), 0),
         COALESCE(sum(amount_minor) FILTER (WHERE kind = 'REFUND'), 0)
    INTO captured, refunded
    FROM payments.ledger_transactions WHERE payment_id = tx.payment_id;
  IF refunded > captured THEN
    RAISE EXCEPTION 'refunds exceed captures for payment %', tx.payment_id USING ERRCODE = '23514';
  END IF;
END
$$;
CREATE FUNCTION payments.ledger_entry_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM payments.check_ledger_transaction(NEW.transaction_id);
  RETURN NULL;
END
$$;
CREATE FUNCTION payments.ledger_transaction_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM payments.check_ledger_transaction(NEW.id);
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER ledger_entries_balanced AFTER INSERT ON payments.ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION payments.ledger_entry_balanced();
CREATE CONSTRAINT TRIGGER ledger_transactions_balanced AFTER INSERT ON payments.ledger_transactions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION payments.ledger_transaction_balanced();
CREATE TRIGGER ledger_transactions_immutable BEFORE UPDATE OR DELETE ON payments.ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION payments.forbid_ledger_mutation();
CREATE TRIGGER ledger_transactions_no_truncate BEFORE TRUNCATE ON payments.ledger_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION payments.forbid_ledger_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON payments.ledger_transactions FROM uber_payments_rw;
