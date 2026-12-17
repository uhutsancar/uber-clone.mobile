# syntax=docker/dockerfile:1
# Server-side Node tooling built on Linux only (never `npm ci` on the Windows host):
#   migration    PostgreSQL migration runner (production deps only)
#   db-test      the same package with dev deps, for typecheck + tests
#   infra-smoke  Kafka/Redis smoke checks with the native librdkafka client
ARG NODE_IMAGE=node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f

# npm may nest a workspace-specific version under <workspace>/node_modules;
# those folders are copied too (created empty when npm nests nothing).
# The single root lockfile validates against every workspace manifest, so all
# manifests are copied; each target installs only its own workspace.
FROM ${NODE_IMAGE} AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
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

FROM manifests AS db-deps
RUN npm ci --workspace @uber-clone/db --include-workspace-root=false --omit=dev --no-audit --no-fund \
 && mkdir -p packages/db/node_modules

FROM manifests AS db-deps-dev
RUN npm ci --workspace @uber-clone/db --include-workspace-root=false --no-audit --no-fund \
 && mkdir -p packages/db/node_modules

FROM manifests AS smoke-deps
RUN npm ci --workspace @uber-clone/infra-smoke --include-workspace-root=false --omit=dev --no-audit --no-fund \
 && node -e "require('@confluentinc/kafka-javascript')" \
 && echo "native librdkafka binding loaded" \
 && mkdir -p tools/infra-smoke/node_modules

FROM ${NODE_IMAGE} AS migration
# Debian security fixes newer than the pinned base image; npm is only needed to build.
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
 /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production
WORKDIR /app
COPY --from=db-deps /app/node_modules ./node_modules
COPY --from=db-deps /app/packages/db/node_modules ./packages/db/node_modules
COPY packages/db/package.json packages/db/
COPY packages/db/src packages/db/src
COPY packages/db/migrations packages/db/migrations
USER node
ENTRYPOINT ["node", "packages/db/src/cli.ts"]
CMD ["status"]

FROM ${NODE_IMAGE} AS db-test
WORKDIR /app
COPY --from=db-deps-dev /app/node_modules ./node_modules
COPY packages/db packages/db
COPY --from=db-deps-dev /app/packages/db/node_modules ./packages/db/node_modules
USER node
WORKDIR /app/packages/db
CMD ["sh", "-c", "npm run typecheck && npm run test:all"]

FROM ${NODE_IMAGE} AS infra-smoke
ENV NODE_ENV=production
WORKDIR /app
COPY --from=smoke-deps /app/node_modules ./node_modules
COPY --from=smoke-deps /app/tools/infra-smoke/node_modules ./tools/infra-smoke/node_modules
COPY tools/infra-smoke/package.json tools/infra-smoke/
COPY tools/infra-smoke/src tools/infra-smoke/src
COPY infra/kafka/topics.txt infra/kafka/topics.txt
USER node
ENTRYPOINT ["node", "tools/infra-smoke/src/smoke.ts"]
CMD ["run"]
