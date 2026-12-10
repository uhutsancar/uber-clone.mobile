-- Faz 4: the ride's read-only projection of its payment, updated only from
-- payments.lifecycle.v1 (the payment service owns the truth). START needs a
-- valid authorization; the version guard drops stale payment events.
ALTER TABLE rides.rides
  ADD COLUMN payment_id               uuid,
  ADD COLUMN payment_state            text CHECK (payment_state IN (
    'CREATED','REQUIRES_ACTION','AUTHORIZATION_PENDING','AUTHORIZED','CAPTURE_PENDING','CAPTURED',
    'CANCEL_PENDING','CANCELLED','REFUND_PENDING','PARTIALLY_REFUNDED','REFUNDED','FAILED','UNKNOWN_RECONCILE')),
  ADD COLUMN payment_version          bigint CHECK (payment_version >= 0),
  ADD COLUMN payment_authorized_until timestamptz,
  ADD CONSTRAINT rides_payment_projection_complete
    CHECK ((payment_id IS NULL) = (payment_state IS NULL) AND (payment_state IS NULL) = (payment_version IS NULL));

-- The payment-window sweeper scans only unpaid rides.
CREATE INDEX rides_awaiting_payment_idx ON rides.rides (created_at) WHERE state = 'AWAITING_PAYMENT';
