# syntax=docker/dockerfile:1.7

# The image scanner (apps/scanner): one Bun file plus Trivy and cosign built from pinned commits, on the
# FIPS Bun base like the API and the renderer. It scans images (pinned by digest) for vulnerabilities and
# writes SBOMs; the pod spec (deploy/charthouse/scanner.yaml) limits egress to registries and the DB mirror,
# and takes away cluster credentials and most writable storage.
#
# Build from the REPOSITORY ROOT:
#
#   docker build -f apps/scanner/Dockerfile -t charthouse:scanner \
#     --build-arg TRIVY_VERSION=0.77.0 --build-arg TRIVY_COMMIT=<commit the tag points at> \
#     --build-arg COSIGN_VERSION=v3.1.7 --build-arg COSIGN_COMMIT=<commit the tag points at> .
#
# TRIVY_COMMIT and COSIGN_COMMIT are required; release.yml pins both (SCANNER_COSIGN_*, separate from the cosign
# that signs releases). cosign verifies signatures (POST /verify) offline, against the Sigstore trust root
# POST /db/update mirrors.
# Nothing in Charthouse downloads Trivy at runtime; the DB is mirrored by POST /db/update (or from an
# internal OCI copy via TRIVY_DB_REPOSITORY).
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
    bunx "turbo@${TURBO_VERSION}" prune scanner --docker --out-dir /pruned

FROM base AS deps
COPY --from=pruner /pruned/json/ ./
RUN bun install --frozen-lockfile

FROM base AS builder
COPY --from=deps /app/ ./
COPY --from=pruner /pruned/full/ ./
WORKDIR /app/apps/scanner
RUN bun build src/index.ts --target=bun --outfile=/out/index.js

# trivy, built from its source at a pinned commit with a current Go (the release binary's Go and bundled
# dependencies fail the Trivy gate until upstream ships a fix). TRIVY_BUMPS: dependency upgrades applied
# before building, checked against go.sum and the public checksum database. Go back to the release binary
# (ADD --checksum) once one passes the gate.
FROM ${GO_IMAGE} AS trivy
ARG TRIVY_VERSION=0.77.0
ARG TRIVY_COMMIT
ARG TRIVY_BUMPS="golang.org/x/net@v0.64.0"
RUN set -eux; \
    test -n "${TRIVY_COMMIT}"; \
    git clone --quiet --depth 1 --branch "v${TRIVY_VERSION}" https://github.com/aquasecurity/trivy.git /src/trivy; \
    cd /src/trivy; \
    test "$(git rev-parse HEAD)" = "${TRIVY_COMMIT}"; \
    for m in ${TRIVY_BUMPS}; do go get "$m"; done; \
    go mod tidy; \
    CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -buildid= -X github.com/aquasecurity/trivy/pkg/version/app.ver=${TRIVY_VERSION}" -o /usr/local/bin/trivy ./cmd/trivy; \
    /usr/local/bin/trivy --version

# cosign, built from its source at a pinned commit (the release binary's bundled dependencies fail the Trivy
# gate until upstream ships a fix). COSIGN_BUMPS lists dependency upgrades applied before building; Go
# checks every module against go.sum and the public checksum database. Remove a bump once a cosign release
# includes it, and go back to the release binary when none are left.
FROM ${GO_IMAGE} AS cosign
ARG COSIGN_VERSION=v3.1.7
ARG COSIGN_COMMIT
ARG COSIGN_BUMPS=""
RUN set -eux; \
    test -n "${COSIGN_COMMIT}"; \
    git clone --quiet --depth 1 --branch "${COSIGN_VERSION}" https://github.com/sigstore/cosign.git /src/cosign; \
    cd /src/cosign; \
    test "$(git rev-parse HEAD)" = "${COSIGN_COMMIT}"; \
    for m in ${COSIGN_BUMPS}; do go get "$m"; done; \
    go mod tidy; \
    CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -buildid= -X sigs.k8s.io/release-utils/version.gitVersion=${COSIGN_VERSION} -X sigs.k8s.io/release-utils/version.gitCommit=${COSIGN_COMMIT}" -o /usr/local/bin/cosign ./cmd/cosign; \
    /usr/local/bin/cosign version

FROM ${BUN_IMAGE} AS runner
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8091
ENV HOST=0.0.0.0
ENV TRIVY_BIN=/usr/local/bin/trivy
ENV COSIGN_BIN=/usr/local/bin/cosign
ENV SCAN_TMP_DIR=/tmp
ENV SCANNER_DB_DIR=/var/lib/charthouse-scanner
COPY --from=trivy /usr/local/bin/trivy /usr/local/bin/trivy
COPY --from=cosign /usr/local/bin/cosign /usr/local/bin/cosign
COPY --from=builder /out/index.js /app/index.js
USER 1001:1001
EXPOSE 8091
CMD ["bun", "index.js"]
