# syntax=docker/dockerfile:1.7

# The web app (apps/web): Next.js 16 standalone output on the FIPS Bun base.
# No database, no secrets: it reaches the API at API_URL.
#
# Build from the REPOSITORY ROOT:
#
#   docker build -f apps/web/Dockerfile -t charthouse:web .
ARG BUN_DEV_IMAGE=ghcr.io/astryx-labs/debian-fipsbase-bun:latest-dev
ARG BUN_IMAGE=ghcr.io/astryx-labs/debian-fipsbase-bun:latest

FROM ${BUN_DEV_IMAGE} AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 TURBO_TELEMETRY_DISABLED=1

FROM base AS pruner
COPY . .
RUN set -eux; \
    TURBO_VERSION="$(grep -oE '"turbo@[0-9]+\.[0-9]+\.[0-9]+"' bun.lock | head -1 | tr -d '"' | cut -d@ -f2)"; \
    test -n "$TURBO_VERSION"; \
    bunx "turbo@${TURBO_VERSION}" prune web --docker --out-dir /pruned

FROM base AS deps
COPY --from=pruner /pruned/json/ ./
RUN bun install --frozen-lockfile

FROM base AS builder
COPY --from=deps /app/ ./
COPY --from=pruner /pruned/full/ ./
# The handbook (/docs) isn't a workspace package, so turbo prune leaves it out.
COPY --from=pruner /app/docs/handbook/ ./docs/handbook/
WORKDIR /app/apps/web
RUN --mount=type=cache,target=/app/apps/web/.next/cache bun run build

FROM ${BUN_IMAGE} AS runner
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
# The release tag (--build-arg VERSION=v0.4.1), shown next to the API's version in Settings.
ARG VERSION=""
ENV CHARTHOUSE_VERSION=${VERSION}
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
COPY --from=builder /app/apps/web/.next/standalone/ ./
COPY --from=builder /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder /app/apps/web/public ./apps/web/public
USER 1001:1001
EXPOSE 3000
CMD ["bun", "apps/web/server.js"]
