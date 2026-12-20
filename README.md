<div align="center">

<img src=".github/assets/hero.svg" width="100%" alt="Ryde: a ride-hailing platform built end to end" />

<br/>

**Two React Native apps on an event-driven microservice backend,<br/>with live GPS, geo-indexed dispatch and server-side Stripe payments.**

<br/>

![Expo](https://img.shields.io/badge/Expo-SDK_58-0F1115?style=flat-square&logo=expo&logoColor=white)
![React Native](https://img.shields.io/badge/React_Native-0.88-0F1115?style=flat-square&logo=react&logoColor=61DAFB)
![TypeScript](https://img.shields.io/badge/TypeScript-6.0-0F1115?style=flat-square&logo=typescript&logoColor=3178C6)
![Node.js](https://img.shields.io/badge/Node.js-26-0F1115?style=flat-square&logo=nodedotjs&logoColor=5FA04E)
![Fastify](https://img.shields.io/badge/Fastify-5-0F1115?style=flat-square&logo=fastify&logoColor=white)
<br/>
![Kafka](https://img.shields.io/badge/Apache_Kafka-4.3-0F1115?style=flat-square&logo=apachekafka&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-8.12-0F1115?style=flat-square&logo=redis&logoColor=FF4438)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL_18-PostGIS-0F1115?style=flat-square&logo=postgresql&logoColor=4169E1)
![Stripe](https://img.shields.io/badge/Stripe-test_mode-0F1115?style=flat-square&logo=stripe&logoColor=635BFF)
![OpenTelemetry](https://img.shields.io/badge/OpenTelemetry-OTLP-0F1115?style=flat-square&logo=opentelemetry&logoColor=F5A800)

<br/>

[Overview](#overview) ·
[Apps](#the-apps) ·
[Architecture](#architecture) ·
[How a ride works](#how-a-ride-works) ·
[Engineering](#engineering-notes) ·
[Performance](#performance) ·
[Getting started](#getting-started) ·
[Testing](#testing)

</div>

---

## Overview

Most ride-hailing clones stop at the screen: random car markers, a fare computed on the phone and a "payment successful" toast. Ryde starts there and builds the system behind it.

Riders and drivers each have their own app. Drivers' phones stream real GPS fixes, the backend indexes them, picks a driver, holds the fare on the rider's card and captures it when the trip ends. The server decides every price and every charge. Every step is designed to survive retries, crashes and duplicate messages.

<table>
<tr>
<td width="50%" valign="top">

**Real drivers, real GPS**<br/>
Driver phones send batched, sequence-numbered fixes. The server validates and smooths them, flags jumps and mock locations, and indexes them in Redis GEO. Simulated drivers exist only in a clearly labelled sandbox profile.

</td>
<td width="50%" valign="top">

**The server owns the money**<br/>
Fares are immutable quotes in integer minor units. Cards are held with Stripe manual capture and captured on completion. Every Stripe call carries an idempotency key, and an append-only ledger records every movement.

</td>
</tr>
<tr>
<td valign="top">

**Correct under failure**<br/>
Transactional outbox to Kafka, per-consumer inbox dedup, dead-letter topics, fencing tokens on driver offers, idempotency keys on bookings. Tests cover double booking, double capture and webhook replays.

</td>
<td valign="top">

**Each geo tool does one job**<br/>
Google S2 for service zones and geofences, Uber H3 for demand and supply cells, Redis GEO for hot nearby search, PostGIS for durable spatial data.

</td>
</tr>
<tr>
<td valign="top">

**Surge from live data**<br/>
Event-time windows over the GPS and ride streams count demand and supply per H3 cell. A bounded surge policy feeds pricing, and pricing falls back to the base fare when analytics is unavailable.

</td>
<td valign="top">

**Fails closed, never fakes it**<br/>
A missing key or an unreachable dependency returns an explicit `503` with a machine-readable code. The apps show "pricing temporarily unavailable" instead of making up a route or a fare.

</td>
</tr>
</table>

---

## The apps

<table>
<tr>
<th width="50%">Ryde · rider app</th>
<th width="50%">Ryde Driver · driver app</th>
</tr>
<tr>
<td valign="top">

- Photo onboarding, sign-up with email code, Google sign-in (Clerk)
- Map-first home showing anonymised nearby drivers, refreshed every 10 s
- Full-screen destination search on Google Places
- Confirm sheet with the server quote, route polyline and a surge notice when it applies
- Stripe PaymentSheet and saved cards: add, set default, remove
- Live trip screen over Socket.IO: driver position, trip status, cancel, payment status
- Ride history with cursor pagination, a monthly summary and a 6-month chart
- Light, dark and system themes. Turkish and English, picked from the device locale

</td>
<td valign="top">

- Clerk sign-in with driver states: not registered, pending approval, suspended
- Going online requires location permission, and going offline is blocked during an active trip
- GPS upload: bounded 300-point buffer, batches of up to 50, backoff, stable event IDs on resend
- Sends over the socket when connected and falls back to HTTP
- Background location task with a foreground-service notification (dev and store builds)
- Offer card counts down on server time. Accept and reject carry the offer's fencing token
- Trip steps: arriving → arrived → start → complete
- Trip and fare history

</td>
</tr>
</table>

Both apps share one visual language (fonts, colours, buttons) and talk to the backend only through the API gateway. Neither app holds a database URL, a Stripe secret, or a Kafka or Redis connection.

---

## Architecture

<p align="center"><img src=".github/assets/architecture.svg" width="100%" alt="System architecture: two mobile apps, the API gateway and realtime at the edge, seven domain services, and Kafka, Redis and PostgreSQL underneath" /></p>

Each service is its own Docker image with its own database schema, its own least-privilege database login and its own secrets, so each one builds, deploys and scales on its own.

| Service | Owns | Responsibility |
|---|---|---|
| [`api-gateway`](services/api-gateway) | — | Verifies Clerk sessions, resolves the user, signs short-lived EdDSA tokens for upstream calls, rate-limits in Redis, issues realtime tickets, serves `GET /v1/openapi.json` |
| [`identity`](services/identity) | `identity` | Users, just-in-time provisioning, verified Clerk webhooks with ordering and tombstones |
| [`driver`](services/driver) | `fleet` | Drivers, vehicles, eligibility, server-issued online sessions. Onboarding through an operator CLI |
| [`routing-pricing`](services/routing-pricing) | `pricing` | Google Routes adapter, versioned rate card, immutable 120 s quotes, surge lookup, ETA route matrix |
| [`ride`](services/ride) | `rides` | Ride state machine, offers, atomic driver reservation, history and monthly stats |
| [`payment`](services/payment) | `payments` | Stripe adapter, operation worker, webhook inbox, ride ↔ payment saga, ledger, reconciliation, saved cards |
| [`marketplace`](services/marketplace) | `location`, `dispatch` | GPS ingestion, live Redis GEO index, nearby search, dispatch jobs and driver scoring |
| [`realtime`](services/realtime) | — | Socket.IO with Redis Streams adapter. User, driver and ride rooms fed from Kafka |
| [`analytics`](services/analytics) | — | Event-time demand and supply windows per H3 cell, surge multipliers |
| [`admin`](services/admin) | `admin` | Internal operator console: ride and payment status, review queue, refunds, driver approval, data export, append-only audit log |

Shared code lives in a few small packages: [`contracts`](packages/contracts) (zod schemas used by both apps and services), [`api-client`](packages/api-client), [`db`](packages/db), [`kafka`](packages/kafka), [`geo`](packages/geo), [`service-kit`](packages/service-kit) and [`telemetry`](packages/telemetry).

---

## How a ride works

<p align="center"><img src=".github/assets/ride-journey.svg" width="100%" alt="A ride in seven steps: quote, book, hold, match, offer, trip, capture, with the ride state under each step" /></p>

<details>
<summary><b>Full sequence diagram</b></summary>
<br/>

```mermaid
sequenceDiagram
    autonumber
    actor R as Rider
    participant App as Ryde app
    participant GW as Gateway
    participant RP as Routing & Pricing
    participant RD as Ride
    participant PY as Payment
    participant ST as Stripe
    participant MK as Marketplace
    participant DA as Driver app

    R->>App: Choose a destination
    App->>GW: POST /v1/quotes
    GW->>RP: Route, fare and surge
    RP-->>App: Immutable quote, valid 120 s
    App->>GW: POST /v1/rides with Idempotency-Key
    GW->>RD: Create ride in AWAITING_PAYMENT
    App->>GW: POST /v1/rides/{id}/payment-session
    GW->>PY: PaymentIntent with manual capture
    App->>ST: PaymentSheet confirms the card
    ST-->>PY: Webhook, amount held
    PY--)RD: payments.lifecycle.v1
    RD--)MK: rides.lifecycle.v1 RideRequested
    MK->>MK: S2 cover, Redis GEOSEARCH, score candidates
    MK->>RD: Reserve the best driver with a fencing token
    RD--)DA: Offer delivered over Realtime
    DA->>GW: Accept with fencing token
    Note over App,DA: The driver's live position streams to the rider over Socket.IO
    DA->>GW: arriving, arrived, start, complete
    RD--)PY: RideCompleted
    PY->>ST: Capture the held amount
```

</details>

### Ride states

<p align="center"><img src=".github/assets/ride-states.svg" width="100%" alt="Ride state machine: the happy path from AWAITING_PAYMENT to COMPLETED, with CANCELLED and NO_DRIVER_FOUND exits" /></p>

A ride can be cancelled from any state before `IN_PROGRESS`. Every transition is checked against the actor, the expected version and the source state, and each one writes a `rides.lifecycle.v1` event in the same transaction. Payment has its own state machine and never moves a ride backwards. A cancelled ride or a failed search releases the hold, and a completed trip captures it.

---

## Engineering notes

### Live location pipeline

<p align="center"><img src=".github/assets/gps-pipeline.svg" width="100%" alt="Live location pipeline: driver app, gateway, marketplace ingestion, Kafka location.gps.v1, then the live driver index, the rider map and surge windows" /></p>

### Reliability

<p align="center"><img src=".github/assets/outbox.svg" width="100%" alt="Transactional outbox: the service writes state and event in one transaction, a relay publishes to Kafka, the consumer applies each event once through an inbox, bad events go to a DLQ" /></p>

<details>
<summary><b>Reliability: outbox, inbox, idempotency and fencing</b></summary>
<br/>

- **Transactional outbox.** A service writes its state change and its event in one Postgres transaction. A relay leases rows with `FOR UPDATE SKIP LOCKED` and publishes them with an idempotent `acks=all` producer. It keeps per-aggregate order: a later event waits until the earlier one is published. An event Kafka refuses for good is quarantined, and an operator requeues or skips it with an audited command.
- **Inbox per consumer.** Marking an event processed and applying its effect happen in one transaction, and the Kafka offset is committed only after that. Malformed or unknown events go to `<topic>.dlq` with the source partition and offset. On a transient error the consumer backs off on the same message. If it keeps failing, that event and the later ones of its key are parked and retried in order, while the other rides on the partition move on.
- **At-least-once delivery, applied once per consumer.** Nothing here claims global exactly-once.
- **Idempotent commands.** Booking and cancelling require an `Idempotency-Key`. Repeating a command returns the original result. Driver offers use fencing tokens, so an expired or replaced offer cannot be accepted.
- **One ride per rider, one trip per driver.** Partial unique indexes and an active-assignment table enforce both in the database, not only in code.
- **High-volume GPS skips the outbox.** It goes straight to `location.gps.v1` with batch consumers and manual commits. When the broker does not acknowledge in time, ingestion answers with a fast `503`.

</details>

### Payments

<p align="center"><img src=".github/assets/money-flow.svg" width="100%" alt="Payment state machine: CREATED, AUTHORIZATION_PENDING, AUTHORIZED hold, CAPTURE_PENDING, CAPTURED, with failed, cancelled, refunded and reconcile paths" /></p>

<details>
<summary><b>Payments: holds, sagas and an append-only ledger</b></summary>
<br/>

- Amounts are `bigint` minor units with an ISO 4217 check. Fares round once per line, and the breakdown always adds up to the total.
- Payment states: `AUTHORIZATION_PENDING → AUTHORIZED → CAPTURE_PENDING → CAPTURED`, plus cancel, refund and `UNKNOWN_RECONCILE` for outcomes Stripe has not confirmed yet. A reconciler resolves those against Stripe instead of guessing.
- Stripe webhooks are signature-checked, deduplicated in an inbox and applied in order. A redelivered webhook changes nothing.
- The ledger is append-only: a trigger plus revoked `UPDATE`/`DELETE`/`TRUNCATE` rights.
- A live Stripe key is refused at startup. Card data stays at Stripe, card ownership is checked on every request, and another user's card returns `404`.

</details>

### Geo

<p align="center"><img src=".github/assets/geo-layers.svg" width="100%" alt="Four geo layers: Google S2 zone cover, Uber H3 demand cells, Redis GEO radius search, PostGIS durable storage" /></p>

<details>
<summary><b>Geo: S2, H3, Redis GEO and PostGIS</b></summary>
<br/>

| Tool | Used for |
|---|---|
| **Google S2** (`s2js`) | Service zone cover and geofence checks. Picks which Redis shards to search |
| **Uber H3** (`h3-js`) | Marketplace cells (resolution 8) for demand and supply windows and surge |
| **Redis GEO** + Lua | Live driver index, with `{shard}` hash tags and (generation, sequence) guards against stale fixes |
| **PostGIS** | Durable service zones, location snapshots and spatial cross-checks |

Nearby search widens in steps: S2 cap → shard → `GEOSEARCH` at 0.5 / 1 / 2 / 4 / 8 km → attribute filter → haversine. Riders only see anonymised positions quantised to about 50 m. After a restart the live index rebuilds from recent PostGIS snapshots, and until it is ready nearby search answers `503 location_index_rebuilding` instead of an empty map. The first service zone is seeded for Bursa, Türkiye.

Dispatch scores at most 10 candidates: `0.65 ETA + 0.15 distance + 0.10 idle time + 0.10 reliability`. ETAs come from a budgeted Google route matrix. Without one, candidates are ranked by straight-line distance and no ETA is shown.

</details>

### More details

<details>
<summary><b>Surge pricing</b></summary>
<br/>

- 30 s event-time windows with a 10 s allowance for late events, per H3 cell and ride category. Each window counts unique searching riders and unique free, fresh, non-mock drivers.
- Policy: `ratio = (demand + 2) / (supply + 2)`, smoothed (EMA 0.5), at most ±0.25 change per window, capped at ×2.5, with hysteresis and a cold-start period. No supply means ×1.0.
- Windows stop closing while consumer lag is high. If Redis state is lost, it is rebuilt by replaying Kafka from timestamp offsets, and the rebuild is crash-safe.
- Pricing reads surge with a 150 ms budget. A stale, missing or disabled signal means the base fare, never a guess.

</details>

<details>
<summary><b>Security</b></summary>
<br/>

- The gateway verifies Clerk session tokens (signature, `exp`/`nbf`, issuer, optional `azp` allow-list) and only active users get through.
- Services never trust identity headers from the client. They accept only a 30 s EdDSA token with a single audience, and hold only the public key.
- Rate limits on IP and user use hashed keys, so no raw IP or subject is stored in Redis.
- Socket.IO connections use a single-use 30 s ticket. The Clerk token never reaches the socket.
- Each service gets one database login with access to its own schema only. Redis runs with ACLs (`default` user off, dangerous commands denied). Kafka UI is read-only.
- Container images are pinned by tag and digest. `.dockerignore` is an allow-list, so `.env` and the mobile code never enter an image.

</details>

<details>
<summary><b>Observability</b></summary>
<br/>

- OpenTelemetry traces, metrics and logs over OTLP. Traces carry through Kafka: the producer span travels in the event envelope, and consumer spans attach to it.
- One trace follows a GPS upload from the gateway through identity, driver and marketplace, including Postgres and Redis.
- Prometheus, Tempo, Loki and Grafana are provisioned with three dashboards (Platform, Marketplace, Events and money).
- Twelve alert rules (outbox backlog, payments stuck in `UNKNOWN`, consumer lag and stuck partitions, parked events, stale analytics, DB pool waits, Redis evictions, slow nearby search, error budget burn…), each with `promtool` unit tests.

</details>

### Kafka topics

<p align="center"><img src=".github/assets/event-map.svg" width="100%" alt="Kafka event map: Identity, Fleet, Marketplace, Ride and Payment publish five topics consumed by Fleet, Marketplace, Ride, Payment, Realtime and Analytics" /></p>

| Topic | Partitions | Retention |
|---|---:|---:|
| `identity.user.events.v1` | 3 | 7 days |
| `fleet.driver.events.v1` | 6 | 7 days |
| `location.gps.v1` | 12 | 3 days |
| `rides.lifecycle.v1` | 6 | 30 days |
| `payments.lifecycle.v1` | 6 | 30 days |
| `pricing.quotes.v1` | 3 | 7 days |
| `marketplace.zone.windows.v1` | 6 | 7 days |

Every domain topic has a `.dlq` twin with 14-day retention. Topics are created once by `kafka-init`, and auto-creation is disabled. The full contract is in [`infra/kafka/topics.txt`](infra/kafka/topics.txt).

---

## Performance

All numbers below come from disposable test databases on one development machine: Docker Desktop VM with 8 vCPU and 7.7 GiB RAM, one replica per service, each limited to 1 vCPU and 256 MiB, gateway hop included. They describe this setup, not production capacity.

| Scenario | Result |
|---|---|
| Nearby search, **100,000 drivers** in 3 regions, single client | p50 **5.8 ms** · p95 **26.3 ms** · 0 mismatches against a full-scan oracle · 200/200 PostGIS KNN cross-checks |
| k6 smoke: 100 drivers, 50 riders | p95: GPS 69 ms · nearby 68 ms · quote 50 ms · **0 % errors** |
| 10-minute soak at ~150 req/s | **0 % errors**, 0 × 5xx, flat memory (every service under 256 MiB) |
| Chaos: analytics down for 90 s | GPS, nearby search and quotes unaffected. Quotes fall back to the base fare and recover at once |
| Chaos: Kafka down for 60 s | Quotes and nearby search keep working because outbox rows wait in Postgres. GPS ingestion fails closed, and full recovery took 14 s |

The measured bottleneck is the gateway: one 1-vCPU replica saturates at about 140 req/s, so more traffic needs more gateway replicas. The rider app's Hermes bundle (6.6 MiB) is held under a 7 MiB budget by `npm run mobile:bundle-budget`.

---

## Tech stack

| Layer | Technology |
|---|---|
| **Mobile** | Expo SDK 58 · React Native 0.88 (New Architecture) · React 19.3 · Expo Router with typed routes · NativeWind · Reanimated 4 · Gesture Handler 3 · Bottom Sheet · react-native-maps · TanStack Query 5 · Zustand 5 · socket.io-client |
| **Auth** | Clerk (Expo SDK in the apps, backend SDK in the gateway and identity) |
| **Payments** | Stripe PaymentSheet · Stripe Node SDK · Stripe CLI for local webhooks |
| **Backend** | Node.js 26 running TypeScript natively · Fastify 5 · zod 4 · Ed25519 service tokens |
| **Messaging** | Apache Kafka 4.3 (KRaft) via `@confluentinc/kafka-javascript` (librdkafka) |
| **Hot state** | Redis 8.12: GEO, Lua scripts, ACLs, AOF, Streams adapter for Socket.IO |
| **Database** | PostgreSQL 18 (`uuidv7()`) + PostGIS · 21 forward-only SQL migrations with checksums and advisory locks |
| **Geo** | Google S2 · Uber H3 · Google Routes API · Google Places |
| **Observability** | OpenTelemetry SDK and Collector · Prometheus · Grafana · Tempo · Loki |
| **Testing** | `node:test` · k6 · promtool · disposable PostGIS, Redis and Kafka containers |
| **Tooling** | npm workspaces with one lockfile · Docker Compose profiles · digest-pinned images |

---

## Repository layout

```text
.
├── apps/
│   ├── passenger-mobile/     Ryde: rider app (Expo Router)
│   └── driver-mobile/        Ryde Driver: driver app (Expo Router)
├── services/
│   ├── api-gateway/          Clerk auth, rate limiting, routing, OpenAPI
│   ├── identity/             Users and Clerk webhooks
│   ├── driver/               Fleet: drivers, vehicles, online sessions
│   ├── routing-pricing/      Routes, fares, immutable quotes, surge lookup
│   ├── ride/                 Ride state machine, offers, assignments
│   ├── payment/              Stripe adapter, saga, webhooks, ledger
│   ├── marketplace/          GPS ingestion, live geo index, dispatch
│   ├── realtime/             Socket.IO fanout
│   ├── analytics/            Demand and supply windows, surge
│   └── admin/                Operator console with roles, MFA and audit log
├── packages/
│   ├── contracts/            zod schemas shared by apps and services
│   ├── api-client/           Typed, validated HTTP client for the apps
│   ├── db/                   Pool, migrator, outbox helpers, SQL migrations
│   ├── kafka/                Outbox relay, inbox consumer, DLQ, stream consumer
│   ├── geo/                  S2 and H3 helpers
│   ├── service-kit/          HTTP defaults, internal tokens, env parsing
│   ├── clerk-auth/           Clerk session verification for the edge services
│   └── telemetry/            OpenTelemetry bootstrap
├── infra/                    Dockerfiles, Kafka topics, Redis config, observability, Helm chart, runbook, scripts
├── tests/integration/        Cross-service, Stripe, restart, perf and chaos suites
├── tools/infra-smoke/        Kafka and Redis smoke check
└── compose.yaml              Every container, grouped by profile
```

---

## Getting started

### Prerequisites

- **Node.js 24** (see [`.nvmrc`](.nvmrc)) and npm 10+
- **Docker Desktop** with Linux containers
- **PostgreSQL 18 with PostGIS** that you run yourself. The default profile ships no database container
- An **Android device or emulator** with Expo Go for SDK 58
- Accounts for **Clerk**, **Stripe** (test mode) and **Google Cloud** (Maps and Places keys for the apps, a separate Routes API key for the server)

> [!IMPORTANT]
> Don't run `npm install` or `npm ci` at the repository root. Backend dependencies include native Kafka bindings and are installed only inside Linux containers. On the host, install only the mobile workspaces, as in step 1.

### 1. Install the mobile workspaces

```bash
git clone https://github.com/uhutsancar/uber-clone.mobile.git
cd uber-clone.mobile
npm run mobile:install
```

### 2. Configure the backend

```bash
cp .env.example .env
# Fill in DATABASE_URL, the Redis and Kafka UI passwords, the Clerk issuer and key,
# a Stripe sk_test_ key and the server-side Google Routes key.

node infra/scripts/dev-secrets.mjs
# Generates the service signing keys and one database login per service.
# Values go straight into .env and are never printed.
```

Every variable is documented in [`.env.example`](.env.example). If an optional key is missing, only that feature turns off and answers `503`.

### 3. Start infrastructure, migrate and run the services

```bash
npm run infra:up     # Kafka (KRaft), Redis, Kafka UI, Redis Insight
npm run db:migrate   # applies packages/db/migrations (needs PostGIS)
npm run db:logins    # creates the least-privilege service logins
npm run core:up      # builds and starts every service, waits until healthy
```

### 4. Run the apps

```bash
cp apps/passenger-mobile/.env.example apps/passenger-mobile/.env
cp apps/driver-mobile/.env.example apps/driver-mobile/.env
# Public keys only: Clerk publishable key, Stripe publishable key, Google Maps key,
# EXPO_PUBLIC_API_BASE_URL=http://127.0.0.1:8080 and EXPO_PUBLIC_REALTIME_URL=http://127.0.0.1:8090

adb reverse tcp:8080 tcp:8080   # API gateway
adb reverse tcp:8090 tcp:8090   # Realtime

npm run mobile:start            # rider app
npm run driver:start            # driver app
```

Both apps use Metro's default port, so run one at a time, or start the second from its own folder with `npx expo start --port 8082`.

### 5. Onboard a driver

Drivers can't register themselves. An operator approves them:

```bash
docker compose run --rm driver node services/driver/src/cli.ts register \
  --user-id <identity-user-uuid> --category STANDARD --seats 4 --plate-ref <record-ref>

docker compose run --rm driver node services/driver/src/cli.ts eligibility \
  --driver-id <driver-uuid> --set ELIGIBLE
```

Approval also works in the operator console at http://localhost:8088. It needs a Clerk account with a second factor and an operator record:

```bash
npm run admin:operators -- grant --subject user_... --name "Your name" --role ADMIN
```

### Sandbox: the full flow without your own database

```bash
npm run sandbox:up                              # whole backend on disposable PostGIS, Redis and Kafka + Stripe CLI
npm run sandbox:sim -- register-driver          # approve your signed-in user as a driver
npm run sandbox:sim -- zone <lat> <lon> 5       # open a service zone around you
npm run sandbox:sim -- sim-driver               # start a SIMULATED driver near the latest pickup
npm run sandbox:sim -- advance arriving         # step the trip: arriving | arrived | start | complete
npm run sandbox:down
```

The sandbox still uses real Clerk verification and real Stripe test mode, and Stripe CLI forwards webhooks to it. Simulated drivers exist only in the sandbox database and are labelled as simulated. The sandbox serves HTTP on port 8180 and Socket.IO on port 8190.

### Local dashboards

| URL | What |
|---|---|
| http://localhost:8080/v1/openapi.json | API gateway OpenAPI document |
| http://localhost:8088 | Operator console |
| http://localhost:8085 | Kafka UI (read-only): topics, consumer groups, lag |
| http://localhost:5540 | Redis Insight: GEO keys, TTLs, streams |
| http://localhost:3030 | Grafana (after `npm run ops:up`) |
| http://localhost:9090 | Prometheus (after `npm run ops:up`) |

---

## Testing

| Command | What it runs |
|---|---|
| `npm run test:packages` | Contract, API client and app unit tests on the host |
| `npm run mobile:lint` · `mobile:typecheck` | Rider app lint and type check (`driver:*` for the driver app) |
| `npm run test:services` | Type checks plus 143 unit and integration tests for every service, against disposable PostGIS, Redis and Kafka. Containers are removed afterwards |
| `npm run test:db` | Migration and schema tests on a throwaway PostGIS |
| `npm run test:stripe-sandbox` | Payment flows against real Stripe test mode |
| `npm run test:kafka-restart` | Outbox and consumers across a broker restart |
| `npm run infra:smoke` | Topic contracts, produce and consume, Redis ACL, GEO and TTL |
| `npm run ops:test-rules` | `promtool` unit tests for the alert rules |
| `npm run security:scan` | Secrets in files and history, dependency advisories, licenses, SBOMs, container and deployment configuration |
| `npm run deploy:check` | Lints and renders the Helm chart and validates it against the Kubernetes schemas |
| `npm run perf:up` → `perf:k6 -- smoke` | Load profiles (`smoke`, `ramp`, `spike`, `soak`) on an isolated stack |
| `npm run perf:bench` | 100K-driver nearby search benchmark |
| `npm run perf:chaos` | Stops and restarts dependencies under steady load |

The integration suites cover the cases that usually break: 100 riders competing for one driver, racing payment confirmations, duplicate webhooks, expired offers, replayed Kafka events and rebuilding the live index.

Deployment is a template that has not been used yet: see the [Helm chart and release guide](infra/deploy/README.md) and the [operations runbook](infra/RUNBOOK.md).

---

## Known limitations

- **iOS** builds have not been checked on a device yet. All device testing so far is on Android.
- **Background GPS** needs a development or store build. In Expo Go the driver app shares location only in the foreground, and the app says so on screen.
- **Quotes need a Google Routes key.** Without one, `POST /v1/quotes` returns `503`. This is deliberate: the app never shows a made-up route or fare.
- **Single-node Kafka and Redis** in Compose are for development. A high-availability claim would need a multi-node deployment and its own tests.
- **Not built yet:** push notifications, multiple ride categories in the product (the backend supports them, the app offers STANDARD).
- The analytics worker can crash in the native Kafka client while the broker reconnects. It restarts on its own and its state rebuild is crash-safe, but the root cause is still open.

---

<div align="center">

Built by [Uhut Sancar](https://github.com/uhutsancar)

<sub>A personal engineering project, not affiliated with Uber Technologies Inc. Rate cards and surge policies are sandbox values, and Stripe runs in test mode only.</sub>

</div>
