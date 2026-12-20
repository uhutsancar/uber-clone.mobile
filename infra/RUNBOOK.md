# Operations runbook

For whoever is on call. Commands are written for the local stack; in a cluster, run the same thing with `kubectl exec` on the matching pod. Deployment itself is covered in [deploy/README.md](deploy/README.md).

**First look, always:** the operator console overview (readiness of every service, ride states, payments waiting for a person, drivers per zone), then the Grafana dashboards *Platform*, *Marketplace* and *Events and money* (outbox age, consumer lag). Every API error carries a `requestId`; searching Loki for it returns the whole request across services.

**Rules that hold in every incident**

- Money is never fixed by hand in the database. Use the console or the payment CLI: both go through Stripe with a stable idempotency key and write the ledger.
- `outbox_events`, `processed_events`, ledger and `admin.audit_log` rows are never deleted or edited to make an alert go away.
- Kafka topics are never deleted and consumer offsets are never moved forward past unprocessed messages.

## Alerts

### Payment result unknown

`PaymentUnknownTooOld`: a Stripe call ended without an answer (timeout, 5xx) and the reconciler has not been able to read the result for five minutes. The rider sees the payment as pending; nothing was retried with a new key, so nothing was charged twice.

1. Check [status.stripe.com](https://status.stripe.com) and the `payment` logs for `provider` errors. During a Stripe outage, wait: the reconciler keeps asking.
2. Console → Payments → *Reconcile* reads the canonical PaymentIntent or refund now. CLI: `docker compose exec payment node services/payment/src/cli.ts reconcile <paymentId>`.
3. Still unknown while Stripe is healthy: open the PaymentIntent in the Stripe dashboard. The console settles on whatever Stripe reports; only clear the review flag once both agree.

### Outbox backlog

`OutboxBacklogOld`: events are committed in PostgreSQL but not published. No data is lost; everything downstream is late.

1. One schema or all of them? All means Kafka is unreachable: check the brokers, then credentials and TLS.
2. One schema means its service. The relay runs inside it: check that it is ready and look for `outbox publish failed`.
3. After recovery the backlog drains by itself in order per aggregate. Consumers ignore the duplicates.

### Quarantined events

`OutboxEventQuarantined`: Kafka refused a message for good (usually its size). Later events of the same aggregate wait behind it on purpose.

1. `npm run admin:outbox -- list-failed` shows every quarantined event with its service, aggregate, payload size and the number of events waiting behind it. The relay's log line `outbox event quarantined` has the broker's error.
2. Fix the cause (topic `max.message.bytes`, or the producer), then hand the event back to the relay: `npm run admin:outbox -- requeue <eventId>`.
3. Only when the event can never be published and its consumers can live without it: `npm run admin:outbox -- skip <eventId> --reason "..."`. The later events go out and consumers see a gap, so check the aggregate (ride, payment, driver) in the console afterwards.

Both commands are in the audit log.

Events a **consumer** cannot apply go to `<topic>.dlq` with `dlq-reason`, `dlq-consumer` and the source position in the headers (Kafka UI shows them). Deploy the fix, then reset that consumer group to the source offset while the service is stopped: everything already applied is skipped by event id.

### Consumer lag

`GpsConsumerLagHigh`: positions are processed more than 30 seconds late, so nearby results thin out (stale drivers are hidden, never shown as fresh).

`ConsumerPartitionStuck`: messages wait on a partition whose offset has not moved for minutes. `ConsumerLagHigh`: a domain event consumer is moving, but far behind.

1. Is a replica of the service that owns the group (`payments.*` is `payment`, `rides.*` is `ride`, `fleet.*` is `driver`, `location.*` and `dispatch.*` are `marketplace`) missing or restarting? A rebalance clears within a minute.
2. Stuck with a running service: look for `event cannot be applied or parked; its partition waits` (its database is unreachable) or `stream batch failed` at error level (usually Redis). Nothing is skipped; it continues by itself once the dependency is back.
3. Otherwise check Redis latency and CPU of the consumers, then add replicas. `location.gps.v1` has 12 partitions, so replicas beyond 12 stay idle.

### Parked events

`ConsumerEventsParked`: a consumer failed on an event eight times, set it aside with every later event of the same key (one ride, driver or payment), and went on with the others. Parked events are retried in order, at most ten minutes apart, and leave the table when they succeed.

1. What and why: `SELECT consumer_name, partition_key, event_id, envelope->>'eventType' AS type, attempts, last_error, next_attempt_at FROM <schema>.parked_events ORDER BY id;` (schema of the service that owns the group; only the first event of a key carries an error).
2. Fix the cause or deploy the fix. Do not delete rows: the next attempt applies them.
3. To retry at once: `UPDATE <schema>.parked_events SET next_attempt_at = now();`

### Surge aggregates stale

`AnalyticsStale`: quotes fall back to the base fare, which is safe. Check the `analytics` logs. After a loss of its Redis state it rebuilds from Kafka and reports itself healthy when it has caught up; do not interrupt that.

### Database pool exhausted

`DbPoolWaiting`: requests wait for a connection.

1. Look for a blocker: `SELECT pid, usename, state, wait_event_type, now() - xact_start AS age, left(query, 80) FROM pg_stat_activity WHERE xact_start IS NOT NULL ORDER BY age DESC LIMIT 10;`
2. Without a blocker, raise replicas or `DB_POOL_MAX`, keeping replicas × pool below the login's connection limit and the sum below about 70 % of `max_connections` (`npm run db:check` prints it).

### Redis evictions

`RedisEvictions`: the policy must be `noeviction`; an eviction means someone changed it, and live positions or tickets may be gone. Restore the policy and add memory. Live positions come back with the next GPS fixes. With `noeviction` and a full memory, writes fail instead and the gateway answers `503`.

### Nearby search slow

`NearbySearchSlow`: the p95 is above 150 ms. Compare Redis command latency with the `marketplace` event loop delay on the *Marketplace* dashboard. Slow Redis: look for `SLOWLOG GET 10` and memory pressure. Busy service: add replicas.

### Error budget burn

`HttpErrorBudgetBurn`: 5xx answers burn the monthly budget 14 times too fast. The *Platform* dashboard splits errors by service and route. If it started with a deployment, roll back first and investigate afterwards.

## Deleting and exporting a person's data

- **Deletion** starts in Clerk. Its signed webhook closes the account, erases e-mail and name and leaves a tombstone, so the same person cannot be recreated by a late event. The ride service then reduces that rider's exact locations to about 1 km and drops the addresses at its next hourly run (an active ride is finished first). Stripe customer deletion is a manual step in the Stripe dashboard.
- **Export** is in the console under *Users* (support role). It is written to the audit log with the operator and the stated reason.
- **Clerk webhook down?** Deliveries wait at Clerk and can be replayed from its dashboard; replays are deduplicated.

### Retention

| Data | Kept | Removed by |
|---|---|---|
| Live position in Redis | 2 minutes after the last fix | key expiry |
| Last known driver position | 24 hours | marketplace |
| Raw GPS events in Kafka | 3 days | topic retention |
| Exact pickup in a finished dispatch job | 7 days | marketplace |
| Fare quotes that expired | 30 days | routing-pricing |
| Exact ride locations and addresses | 180 days, then about 1 km without an address | ride |
| GPS risk flags | 90 days | marketplace |
| Stripe and Clerk webhook deliveries | 30 days | payment, identity |
| Published outbox rows / processed event ids | 7 / 45 days | every owner service |
| Payments, refunds, ledger, operator audit log | not deleted | legal retention decides |

These are engineering defaults. The final periods, the privacy notice and the legal basis (KVKK, GDPR) need a legal review before real users.

## Backups and restore

PostgreSQL is the only store that cannot be rebuilt: Redis is refilled by GPS fixes, Kafka and tickets, and Kafka holds copies of what the outboxes already published.

**Target:** encrypted daily base backup plus continuous WAL archiving (point-in-time recovery), RPO ≤ 5 minutes, RTO ≤ 1 hour, a restore test every month. The database is operated by its owner; whether backups and a standby exist has **not** been verified from this repository.

**Restore test**, always into an isolated server, never over the original:

1. Restore to a new instance at a chosen time and point `DATABASE_URL` of a separate environment at it.
2. `npm run db:status` must list every migration as applied with matching checksums.
3. Check the invariants; each query must return no row:

```sql
-- every ledger transaction balances
SELECT transaction_id FROM payments.ledger_entries GROUP BY transaction_id
HAVING sum(CASE direction WHEN 'DEBIT' THEN amount_minor ELSE -amount_minor END) <> 0;
-- captured and refunded totals match the ledger
SELECT p.id FROM payments.payments p LEFT JOIN payments.ledger_transactions t ON t.payment_id = p.id
GROUP BY p.id
HAVING p.captured_minor <> coalesce(sum(t.amount_minor) FILTER (WHERE t.kind = 'CAPTURE'), 0)
    OR p.refunded_minor <> coalesce(sum(t.amount_minor) FILTER (WHERE t.kind = 'REFUND'), 0);
-- every running ride holds its driver, and only that one
SELECT r.id FROM rides.rides r LEFT JOIN rides.active_assignments a ON a.ride_id = r.id
WHERE r.state IN ('DRIVER_ASSIGNED','DRIVER_ARRIVING','DRIVER_ARRIVED','IN_PROGRESS')
  AND a.driver_id IS DISTINCT FROM r.assigned_driver_id;
```

**After a real restore**, the database is older than Stripe and Kafka. Keep the gateway closed, start `payment` first and let it reconcile open payments with Stripe, compare the Stripe balance report with the ledger for the lost interval, then open the gateway. Consumers re-read retained topics without applying anything twice.

## Region outage

One region is active at a time; there is no automatic failover. Promoting a standby while the old primary still accepts writes would create two owners of the same ride and payment.

1. Fence the old side first: revoke its database logins or network path, and take it out of DNS.
2. Promote the standby database, deploy the same image tag there, create the topics and run the restore checks above.
3. Reconcile payments with Stripe, then move DNS.

## Rotating secrets

| Secret | How |
|---|---|
| Service token keys (`*_PRIVATE_JWK`) | Give the verifying services `{"keys": [<new public>, <old public>]}` and roll them; then the new private key to the issuer; then remove the old public key. |
| Database logins | Change the password in the service URL, run `npm run db:logins`, roll the service at once (open connections survive, new ones need the new password). |
| `STRIPE_WEBHOOK_SECRET` | Roll it in the Stripe dashboard with an overlap period, update the secret, roll `payment`. |
| `STRIPE_SECRET_KEY`, `GOOGLE_ROUTES_API_KEY`, Clerk keys | Create the new key, roll the services, check readiness and one request, revoke the old key. |
| Redis and Kafka passwords | Add a second ACL user or SCRAM credential, roll the clients, remove the old one. |

**A secret leaked:** revoke it at the provider first, then rotate, then look for use of it in the provider's log. Removing it from a file or from Git history is not a fix. `npm run security:scan -- source` checks the history and the working tree.

## Operator access

The console needs a Clerk account with a second factor **and** an operator record. `npm run admin:operators -- list | grant | revoke` manages records; every change and every console action is in the audit log. `npm run admin:outbox` uses the same audit log. Roles: `VIEWER` reads, `SUPPORT` approves drivers and handles user data, `FINANCE` reconciles and refunds, `ADMIN` does both and reads the audit log. Reach the console through the VPN or SSO proxy only.

## Incidents

1. One person leads, one writes down times and decisions. Severity 1: money moved wrongly, personal data exposed, a rider or driver at risk, or no bookings possible.
2. Stop the damage before looking for the cause: roll back, or remove the marketplace key from `ride` so that booking answers `503` before any card hold.
3. Suspected personal data exposure: preserve logs and the audit trail and inform the data protection contact immediately; legal notification periods (72 hours under GDPR and KVKK practice) start at discovery.
4. Within five working days: a blameless review with timeline, cause and follow-ups.

## Accepted dependency advisories

`npm run security:scan` fails on a critical advisory in a backend service. What it currently reports elsewhere:

- **Clerk packages in the mobile apps** (2.x line): the advisories concern `has()` checks for organizations, billing and reverification and the Next.js middleware. Neither app uses any of them, and the backend verifies sessions itself. The fixed line needs a device test of every sign-in path first.
- **`tar`, used by the Kafka client's installer:** runs only while an image is built, on a checksummed lockfile, and is not part of the runtime images.

Review both with every dependency update.
