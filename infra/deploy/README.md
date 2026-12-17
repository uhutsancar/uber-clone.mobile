# Deployment

A Helm chart for the ten services and a release workflow. Both are templates: they are validated in CI, and **nothing has been provisioned or deployed from them**. The examples use AWS; only the ingress annotations and the registry login are AWS-specific.

```mermaid
flowchart TB
  apps[Rider and driver apps] --> dns[DNS, TLS, WAF]
  dns --> alb[Public load balancer]
  operators[Operators] --> vpn[VPN or SSO proxy]
  subgraph cluster[Private subnets, three availability zones]
    gw[api-gateway]
    rt[realtime]
    admin[admin console]
    svc[identity, driver, ride, payment,<br/>routing-pricing, marketplace, analytics]
    gw --> svc
    rt --> svc
    admin --> svc
  end
  alb -->|/v1| gw
  alb -->|/socket.io| rt
  vpn --> admin
  svc --> pg[(External PostgreSQL 18 + PostGIS)]
  svc --> kafka[(Managed Kafka, 3 brokers)]
  svc --> redis[(Managed Redis)]
  svc -->|443 only| providers[Stripe, Google Routes]
```

## What the chart sets up

- One Deployment, Service, ServiceAccount, autoscaler and disruption budget per service, spread over zones and nodes.
- Pods run as a non-root user with a read-only root file system, no Linux capability and no Kubernetes API token.
- A NetworkPolicy per service: it accepts calls only from the services that use it and reaches only its own stores. Only `payment` and `routing-pricing` can reach the internet, on port 443.
- An ingress for exactly two paths, `/v1` and `/socket.io`. The operator console has none.
- A migration job that runs before each upgrade.
- TLS to PostgreSQL (always `verify-full`), Kafka and Redis.

A render fails when a required value is missing, or when a service at full scale would open more database connections than its login allows.

## What you bring

| | Requirement |
|---|---|
| Cluster | Kubernetes 1.30 or later, a CNI that enforces NetworkPolicy, metrics-server, an ingress controller |
| PostgreSQL | Your own server, reachable over a private route (VPN, peering or allow-list). `max_connections` ≥ 500 for the default replica limits, or smaller limits |
| Kafka | Three brokers, replication factor 3, `min.insync.replicas` 2, no automatic topic creation |
| Redis | 8.x with one replica and automatic failover, `noeviction`, AOF. One primary endpoint: keys are already grouped per region with hash tags, but the services do not use a cluster client yet |
| Secrets | A secret manager synced by External Secrets or the Secrets Store CSI driver, with one role per service |
| Telemetry | An OpenTelemetry collector; dashboards and alert rules are in [`../observability`](../observability) |

Each service reads the Kubernetes Secret `<release>-<service>`. Its keys are listed under `services.<name>.secrets` in [`chart/values.yaml`](chart/values.yaml) and described in [`.env.example`](../../.env.example). With SASL, every Kafka client also needs `KAFKA_SASL_PASSWORD`. The `migration` secret holds the `DATABASE_URL` of the schema owner, and no service ever gets that one.

## First installation

1. Create the namespace, the secrets and a ConfigMap with the database CA (`db-ca.pem`).
2. Create the topics with [`../kafka/init-topics.sh`](../kafka/init-topics.sh) in the Kafka image, with `TOPIC_REPLICATION_FACTOR=3`, `TOPIC_MIN_INSYNC_REPLICAS=2` and `KAFKA_COMMAND_CONFIG` pointing at the client properties.
3. Run the `migration` image once with `migrate`, then once with `logins`, all `*_DATABASE_URL_FILE` variables set and `DB_LOGIN_CONNECTION_LIMIT` equal to `postgres.loginConnectionLimit`.
4. Copy [`chart/values.example.yaml`](chart/values.example.yaml), fill it in and install:

```bash
helm upgrade --install ryde infra/deploy/chart -n ryde -f values.production.yaml --set-string image.tag=<commit> --wait
```

5. Grant the first operator inside the `admin` pod: `node services/admin/src/cli.ts grant --subject user_... --name "..." --role ADMIN`.

## Releases

[`release.yml`](../../.github/workflows/release.yml) is started by hand. It runs the whole CI, builds and scans one image per service, pushes it under the commit SHA and upgrades the cluster after the approval of the GitHub environment. The registry should refuse to overwrite tags.

- **Order:** migration job, then a rolling update that adds a pod before it removes one. A pod leaves the load balancer, waits 8 seconds and then finishes its requests, commits its Kafka offsets and exits.
- **Compatibility:** migrations only add. Remove a column one release after the last code that reads it.
- **Canary:** deploy a new version of a single service first with `image.digests.<service>`.
- **Rollback:** `helm rollback ryde`. The database stays as it is, because the previous version works with the newer schema.
- **Mobile apps** are released separately and stay in the field for a long time, so `/v1` only changes in compatible ways. Store builds, signing and an update channel are not set up in this repository.

## Scaling

CPU drives the autoscalers. Two services have a better signal, which `services.<name>.metrics` accepts once a metrics adapter exposes it: consumer lag for `marketplace` and `analytics`, open sockets for `realtime`. Measured on one development machine, a gateway replica with 1 vCPU serves about 140 requests per second; repeat the load test (`npm run perf:k6`) on the real cluster before trusting any limit.

Set a cloud budget alert, and quotas on the Google Routes key: `ROUTE_MATRIX_ELEMENTS_PER_MINUTE` is a limit per replica.

## Before real users

Open items that no template can close:

- [ ] High availability, backups and a restore test of the PostgreSQL server ([runbook](../RUNBOOK.md#backups-and-restore))
- [ ] A load test at the expected peak on this topology, and a Kafka broker and Redis failover test
- [ ] Stripe live mode: the payment service **refuses live keys** on purpose until the provider review is done
- [ ] Privacy notice, retention periods and data processing agreements reviewed by a lawyer (KVKK, GDPR)
- [ ] Transport licensing, driver document checks, insurance, emergency support and trip sharing
- [ ] Background location and push notifications tested on real Android and iOS builds
- [ ] An on-call rota that has practised the [runbook](../RUNBOOK.md)
