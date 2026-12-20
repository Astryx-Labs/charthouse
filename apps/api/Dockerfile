# syntax=docker/dockerfile:1.7

# The API service (apps/api): Hono + oRPC on Bun, bundled into one file and run
# on the distroless FIPS Bun base.
#
# Build from the REPOSITORY ROOT:
#
#   docker build -f apps/api/Dockerfile --target runner  -t charthouse:api .
#   docker build -f apps/api/Dockerfile --target migrate -t charthouse:migrate .
#
# `migrate` is the init container: it applies packages/db/drizzle before the API starts.
# --build-arg VERSION=v0.4.1 compiles in the hub's version (system.version; agents are compared with it).
ARG BUN_DEV_IMAGE=ghcr.io/astryx-labs/debian-fipsbase-bun:latest-dev
ARG BUN_IMAGE=ghcr.io/astryx-labs/debian-fipsbase-bun:latest

FROM ${BUN_DEV_IMAGE} AS base
WORKDIR /app
ENV TURBO_TELEMETRY_DISABLED=1

# pruner: apps/api and the packages it depends on, plus a trimmed lockfile.
FROM base AS pruner
COPY . .
RUN set -eux; \
    TURBO_VERSION="$(grep -oE '"turbo@[0-9]+\.[0-9]+\.[0-9]+"' bun.lock | head -1 | tr -d '"' | cut -d@ -f2)"; \
    test -n "$TURBO_VERSION"; \
    bunx "turbo@${TURBO_VERSION}" prune api --docker --out-dir /pruned

FROM base AS deps
COPY --from=pruner /pruned/json/ ./
RUN bun install --frozen-lockfile

FROM base AS builder
COPY --from=deps /app/ ./
COPY --from=pruner /pruned/full/ ./
WORKDIR /app/apps/api
ARG VERSION=""
RUN set -eu; \
    if [ -n "$VERSION" ] && ! printf '%s' "$VERSION" | grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$'; then echo "VERSION must be a release tag like v0.4.1" >&2; exit 1; fi; \
    if [ -n "$VERSION" ]; then DEFINE="--define=process.env.CHARTHOUSE_VERSION=\"${VERSION}\""; else DEFINE=""; fi; \
    bun build src/index.ts --target=bun --outfile=/out/index.js $DEFINE; \
    bun build src/scripts/create-owner.ts --target=bun --outfile=/out/create-owner.js
WORKDIR /app/packages/db
RUN bun build src/migrate.ts --target=bun --outfile=/migrate/dist/migrate.js && cp -r drizzle /migrate/drizzle

FROM ${BUN_IMAGE} AS migrate
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
COPY --from=builder /migrate/ /app/
ENV MIGRATIONS_DIR=/app/drizzle
USER 1001:1001
CMD ["bun", "dist/migrate.js"]

FROM ${BUN_IMAGE} AS runner
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3001
ENV HOST=0.0.0.0
COPY --from=builder /out/index.js /app/index.js
# The first-owner CLI for scripted installs (the Helm chart's owner Job): bun create-owner.js --email ... --name ...
COPY --from=builder /out/create-owner.js /app/create-owner.js
USER 1001:1001
EXPOSE 3001
# SIGTERM drains: /ready turns 503, in-flight requests finish, the pool closes.
CMD ["bun", "index.js"]
