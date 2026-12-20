# syntax=docker/dockerfile:1.7

# The sandboxed renderer (apps/renderer): one Bun file plus a helm binary built from a pinned commit, on
# the FIPS Bun base like the API. It runs chart templates (helm template) and nothing else; the pod spec
# (deploy/charthouse/renderer.yaml) takes away network egress, credentials and writable storage.
#
# Build from the REPOSITORY ROOT:
#
#   docker build -f apps/renderer/Dockerfile -t charthouse:renderer \
#     --build-arg HELM_VERSION=v4.3.3 --build-arg HELM_COMMIT=<commit the tag points at> .
#
# HELM_COMMIT is required; release.yml pins it (RENDERER_HELM_*). helm v4 (the -X version paths below are v4's).
ARG BUN_DEV_IMAGE=ghcr.io/astryx-labs/debian-fipsbase-bun:latest-dev
ARG BUN_IMAGE=ghcr.io/astryx-labs/debian-fipsbase-bun:latest
ARG GO_IMAGE=golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f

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

# helm, built from its source at a pinned commit with a current Go (the release binary's Go and bundled
# dependencies fail the Trivy gate until upstream ships a fix). HELM_BUMPS lists dependency upgrades applied
# before building; Go checks every module against go.sum and the public checksum database. The -X flags are
# the ones helm's Makefile sets. Go back to the release binary (ADD --checksum) once one passes the gate.
FROM ${GO_IMAGE} AS helm
ARG HELM_VERSION=v4.3.3
ARG HELM_COMMIT
ARG HELM_BUMPS="golang.org/x/net@v0.64.0"
RUN set -eux; \
    test -n "${HELM_COMMIT}"; \
    git clone --quiet --depth 1 --branch "${HELM_VERSION}" https://github.com/helm/helm.git /src/helm; \
    cd /src/helm; \
    test "$(git rev-parse HEAD)" = "${HELM_COMMIT}"; \
    for m in ${HELM_BUMPS}; do go get "$m"; done; \
    go mod tidy; \
    m=helm.sh/helm/v4/internal/version; \
    CGO_ENABLED=0 go build -trimpath -o /usr/local/bin/helm \
      -ldflags "-s -w -buildid= -X $m.version=${HELM_VERSION} -X $m.gitCommit=${HELM_COMMIT} -X $m.gitTreeState=clean" ./cmd/helm; \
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
