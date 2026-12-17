# syntax=docker/dockerfile:1
# Backend services, built on Linux only (never `npm ci` on the Windows host).
#   runtime  one service: --build-arg WORKSPACE=@uber-clone/<name> SERVICE_DIR=services/<dir>
#            (production deps of that workspace only; independent image per service)
#   test     typecheck + unit and cross-service integration tests (dev deps)
ARG NODE_IMAGE=node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f

# The single root lockfile validates against every workspace manifest.
FROM ${NODE_IMAGE} AS manifests
WORKDIR /app
COPY package.json package-lock.json tsconfig.server.json ./
COPY apps/passenger-mobile/package.json apps/passenger-mobile/
COPY apps/driver-mobile/package.json apps/driver-mobile/
COPY packages/contracts/package.json packages/contracts/
COPY packages/api-client/package.json packages/api-client/
COPY packages/db/package.json packages/db/
COPY packages/service-kit/package.json packages/service-kit/
COPY packages/clerk-auth/package.json packages/clerk-auth/
COPY packages/kafka/package.json packages/kafka/
COPY packages/geo/package.json packages/geo/
COPY packages/telemetry/package.json packages/telemetry/
COPY services/api-gateway/package.json services/api-gateway/
COPY services/identity/package.json services/identity/
COPY services/driver/package.json services/driver/
COPY services/routing-pricing/package.json services/routing-pricing/
COPY services/ride/package.json services/ride/
COPY services/payment/package.json services/payment/
COPY services/marketplace/package.json services/marketplace/
COPY services/realtime/package.json services/realtime/
COPY services/analytics/package.json services/analytics/
COPY services/admin/package.json services/admin/
COPY tools/infra-smoke/package.json tools/infra-smoke/
COPY tests/integration/package.json tests/integration/

# Every service image also gets the OpenTelemetry preload (@uber-clone/telemetry).
# The Kafka client's installer (node-pre-gyp, tar) is only needed here and is not shipped.
FROM manifests AS deps
ARG WORKSPACE
ARG SERVICE_DIR
RUN test -n "$WORKSPACE" && test -n "$SERVICE_DIR" \
 && npm ci --workspace "$WORKSPACE" --workspace @uber-clone/telemetry --include-workspace-root=false --omit=dev --no-audit --no-fund \
 && rm -rf node_modules/@mapbox node_modules/tar \
 && mkdir -p "$SERVICE_DIR/node_modules" packages/telemetry/node_modules

FROM ${NODE_IMAGE} AS runtime
# Debian security fixes newer than the pinned base image; npm is only needed to build.
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
 /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
ARG SERVICE_DIR
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/${SERVICE_DIR}/node_modules ./${SERVICE_DIR}/node_modules
COPY packages/contracts/package.json packages/contracts/
COPY packages/contracts/src packages/contracts/src
COPY packages/db/package.json packages/db/
COPY packages/db/src packages/db/src
COPY packages/service-kit/package.json packages/service-kit/
COPY packages/service-kit/src packages/service-kit/src
COPY packages/clerk-auth/package.json packages/clerk-auth/
COPY packages/clerk-auth/src packages/clerk-auth/src
COPY packages/kafka/package.json packages/kafka/
COPY packages/kafka/src packages/kafka/src
COPY packages/geo/package.json packages/geo/
COPY packages/geo/src packages/geo/src
COPY --from=deps /app/packages/telemetry/node_modules ./packages/telemetry/node_modules
COPY packages/telemetry/package.json packages/telemetry/
COPY packages/telemetry/src packages/telemetry/src
COPY ${SERVICE_DIR}/package.json ${SERVICE_DIR}/
COPY ${SERVICE_DIR}/src ${SERVICE_DIR}/src
ENV SERVICE_DIR=${SERVICE_DIR}
USER node
# Telemetry is preloaded but stays off unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
# Under a 256 MiB limit V8 sizes the young generation from the small heap, so request garbage is
# promoted and scavenged constantly (~23% of the gateway's CPU under load). A 16 MiB semi-space
# keeps short-lived request objects in the young generation.
CMD ["sh", "-c", "exec node --max-semi-space-size=16 --import @uber-clone/telemetry/register \"$SERVICE_DIR/src/main.ts\""]

FROM manifests AS test-deps
RUN npm ci --workspace @uber-clone/integration-tests --workspace @uber-clone/telemetry --include-workspace-root=false --no-audit --no-fund

FROM test-deps AS test
COPY packages/contracts/src packages/contracts/src
COPY packages/db/src packages/db/src
COPY packages/db/migrations packages/db/migrations
COPY packages/service-kit packages/service-kit
COPY packages/clerk-auth packages/clerk-auth
COPY packages/kafka/src packages/kafka/src
COPY packages/kafka/tsconfig.json packages/kafka/
COPY packages/geo/src packages/geo/src
COPY packages/geo/test packages/geo/test
COPY packages/geo/tsconfig.json packages/geo/
COPY packages/telemetry/src packages/telemetry/src
COPY packages/telemetry/tsconfig.json packages/telemetry/
COPY services services
COPY tests/integration tests/integration
COPY infra/kafka/topics.txt infra/kafka/topics.txt
# Mount point of the perf-state volume (a new named volume takes this ownership).
RUN mkdir /perf && chown node:node /perf
USER node
CMD ["sh", "-c", "set -e; for p in packages/service-kit packages/clerk-auth packages/kafka packages/geo packages/telemetry services/api-gateway services/identity services/driver services/routing-pricing services/ride services/payment services/marketplace services/realtime services/analytics services/admin tests/integration; do npx tsc --noEmit -p $p/tsconfig.json; echo \"typecheck ok: $p\"; done; node --test --test-concurrency=1 --test-timeout=180000 'packages/service-kit/test/*.test.ts' 'packages/clerk-auth/test/*.test.ts' 'packages/geo/test/*.test.ts' 'services/*/test/*.test.ts' 'tests/integration/test/*.test.ts'"]
