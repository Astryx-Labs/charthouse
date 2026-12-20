# syntax=docker/dockerfile:1.7

# The spoke agent (apps/agent-go): one static Go binary on the FIPS base. Helm is linked in as the Helm v4 Go SDK
# (signed helm commands on the helm and managed drivers), so the image carries no helm binary and no shell tools
# the agent needs.
#
# Build from the REPOSITORY ROOT:
#
#   docker build -f apps/agent-go/Dockerfile -t charthouse:agent --build-arg VERSION=v0.4.1 .
#
# VERSION (the release tag) is compiled in as the version the agent reports to the hub; without it the agent
# reports "<package version>-dev", which the hub never flags as skewed.
#
# FIPS: built against Go's native FIPS 140-3 module (GOFIPS140=v1.0.0, the CMVP-validated snapshot), and the
# binary defaults to GODEBUG=fips140=on (cmd/agent's //go:debug directive). CGO is off: the module is pure Go,
# so no OpenSSL is involved.
#
# The builder is the official Go image pinned by digest (the 1.27.5-bookworm index, resolved 2026-12-11; keep it
# equal to go.mod's toolchain line).
ARG GO_IMAGE=golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f
ARG RUNTIME_IMAGE=ghcr.io/astryx-labs/debian-fips-base:latest

FROM ${GO_IMAGE} AS builder
WORKDIR /src
ENV CGO_ENABLED=0 GOFIPS140=v1.0.0 GOFLAGS=-mod=readonly GOTOOLCHAIN=local
COPY apps/agent-go/go.mod apps/agent-go/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download && go mod verify
COPY apps/agent-go/ ./
ARG VERSION=""
ARG TARGETARCH=amd64
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    set -eu; \
    if [ -n "$VERSION" ] && ! printf '%s' "$VERSION" | grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$'; then echo "VERSION must be a release tag like v0.4.1" >&2; exit 1; fi; \
    GOARCH="$TARGETARCH" go build -trimpath \
      -ldflags "-s -w -X github.com/Astryx-Labs/charthouse/apps/agent-go/internal/version.Injected=${VERSION}" \
      -o /out/charthouse-agent ./cmd/agent; \
    go version -m /out/charthouse-agent | grep -q 'DefaultGODEBUG=fips140=on'; \
    /out/charthouse-agent --version

FROM ${RUNTIME_IMAGE} AS runner
LABEL org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.description="Charthouse spoke agent (Go, FIPS 140-3 mode)"
COPY --from=builder --chmod=0555 /out/charthouse-agent /usr/local/bin/charthouse-agent
# STATE_DIR (seen command ids) lives on a mounted volume, so the root filesystem can be read-only.
ENV STATE_DIR=/var/lib/charthouse-agent
USER 1001:1001
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/charthouse-agent"]
