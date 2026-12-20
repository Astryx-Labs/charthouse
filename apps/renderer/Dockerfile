# syntax=docker/dockerfile:1.7

# The sandboxed renderer (apps/renderer): one Bun file plus a pinned, checksum-verified helm binary, on
# the FIPS Bun base like the API. It runs chart templates (helm template) and nothing else; the pod spec
# (deploy/charthouse/renderer.yaml) takes away network egress, credentials and writable storage.
#
# Build from the REPOSITORY ROOT:
#
#   docker build -f apps/renderer/Dockerfile -t charthouse:renderer \
#     --build-arg HELM_VERSION=v4.3.2 --build-arg HELM_SHA256=<sha256 of helm-v4.3.2-linux-amd64.tar.gz> .
#
# HELM_SHA256 is required: take it from https://get.helm.sh/helm-<version>-linux-<arch>.tar.gz.sha256sum
# and pin it in CI. Both helm v3 and v4 work (same `helm template` flags; see the integration test).
ARG BUN_DEV_IMAGE=ghcr.io/astryx-labs/debian-fipsbase-bun:latest-dev
ARG BUN_IMAGE=ghcr.io/astryx-labs/debian-fipsbase-bun:latest

FROM ${BUN_DEV_IMAGE} AS base
WORKDIR /app
ENV TURBO_TELEMETRY_DISABLED=1

FROM base AS pruner
COPY . .
RUN set -eux; \
    TURBO_VERSION="$(grep -oE '"turbo@[0-9]+\.[0-9]+\.[0-9]+"' bun.lock | head -1 | tr -d '"' | cut -d@ -f2)"; \
    test -n "$TURBO_VERSION"; \
    bunx "turbo@${TURBO_VERSION}" prune renderer --docker --out-dir /pruned

FROM base AS deps
COPY --from=pruner /pruned/json/ ./
RUN bun install --frozen-lockfile

FROM base AS builder
COPY --from=deps /app/ ./
COPY --from=pruner /pruned/full/ ./
WORKDIR /app/apps/renderer
RUN bun build src/index.ts --target=bun --outfile=/out/index.js

# helm, downloaded at build time only and verified against a pinned checksum.
# BuildKit fetches and checks it (ADD --checksum): the FIPS base has no curl.
FROM base AS helm
ARG HELM_VERSION=v4.3.2
ARG HELM_SHA256
ARG TARGETARCH=amd64
ADD --checksum=sha256:${HELM_SHA256} https://get.helm.sh/helm-${HELM_VERSION}-linux-${TARGETARCH}.tar.gz /tmp/helm.tgz
RUN set -eux; \
    tar -xzf /tmp/helm.tgz -C /tmp; \
    install -m 0555 "/tmp/linux-${TARGETARCH}/helm" /usr/local/bin/helm; \
    /usr/local/bin/helm version --short

FROM ${BUN_IMAGE} AS runner
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8090
ENV HOST=0.0.0.0
ENV HELM_BIN=/usr/local/bin/helm
ENV RENDER_TMP_DIR=/tmp
COPY --from=helm /usr/local/bin/helm /usr/local/bin/helm
COPY --from=builder /out/index.js /app/index.js
USER 1001:1001
EXPOSE 8090
CMD ["bun", "index.js"]
