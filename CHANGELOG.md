# Changelog

All notable changes to Charthouse are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0, minor
versions may contain breaking changes.

## [Unreleased]

### Security

- The renderer's helm (v4.3.3) and the scanner's Trivy (0.77.0) are built from source with Go 1.27.5 and
  `golang.org/x/net` 0.64.0, like cosign (now v3.1.7): the release binaries carried Go 1.27.4 and x/net 0.62.0
  with fixable HIGH findings.

### Changed

- The default External Secrets store name is now `{namespace}-secret-store` (migration 0049 changes the
  column default; existing store settings keep their value).
- Code of Conduct reports go through the repository's private reporting form.

### Fixed

- Drift: the list's "What drifted" and "Delivered by" columns were empty (the labels came from a client module
  into a server component).
- Overview and a few other server-rendered pages: hydration errors around tooltips (the tooltip now always wraps
  what a server component passes it).

### Docs

- README: screenshots (from the `MOCK_API=1` sample data) and the drift and security features.

### Removed

- The TypeScript spoke agent (`apps/agent`). The Go agent (`apps/agent-go`)
  replaced it in v0.3.32; its tests keep comparing against the TypeScript
  outputs, frozen in `apps/agent-go/testdata/vectors.json`. The local fake
  cluster moved to `apps/agent-go/dev/fake-cluster.ts`.
- Generated agent installs no longer set `HELM_BIN` (the Go agent uses the
  Helm SDK), are sized for Go (10m/32Mi, 192Mi limit) and set `GOMEMLIMIT`.

### Added

- Go agent, signature follow-through for Helm/Managed clusters:
  - **Re-verification**: before a `helm-upgrade` applies, the agent re-verifies
    the cosign signatures its environment requires. It uses sigstore-go,
    offline against the Sigstore trust root the signed command now carries
    (`signatureTrust`, mirrored by the scanner and kept with the `sigstore`
    feed). Keyless signers match issuer and identity. Key signers' public keys
    are read from the in-cluster Secret named by `keyRef`. Registries are read
    with the release namespace's pull secrets. A Require miss rejects the
    command before anything is applied; Warn results are logged. The agent
    advertises `signatures.verify`.
  - **Admission engines**: reports which engines it detects (Sigstore
    policy-controller, Kyverno, with version).
  - **Admission policies**: runs `apply-admission-policy`: one
    `ClusterImagePolicy` or Kyverno `ClusterPolicy`, applied or deleted. It
    advertises `admissionPolicies.apply`. Generated installs and the agent
    chart (`admissionPolicies`) add the RBAC only behind the cluster's
    admission-policies opt-in.
- Signature verification: a trust policy on **Settings → Supply chain →
  Signatures** (keyless OIDC signers, exact or regexp, or a public key named
  by its Kubernetes secret; Off / Warn / Require per environment for images,
  OCI charts and SBOM/SLSA attestations, with a preview of what Require would
  block). The scanner verifies digests with a pinned, checksum-verified cosign
  (`POST /verify`, offline against a mirrored Sigstore trust root refreshed
  with the Trivy DB, OCI 1.1 referrers and legacy `.sig` tags, private
  registries through the existing credential references). Images show
  Verified / Untrusted signer / Unsigned / Not checked with the signer, Rekor
  entry and attestations, a Signature filter, Re-check now and Request
  exception. Rollouts are gated per wave environment on every driver (Warn
  notes, Require blocks the wave; GitOps PR bodies list verified digests,
  Helm/Managed commands carry the expected results for the newer agent), with
  per-digest, per-environment signature exceptions approved by someone other
  than the requester, an `unsigned_image` issue kind, and optional admission
  policies (Sigstore policy-controller or Kyverno, warn or enforce) delivered
  by pull request or, behind a new per-cluster opt-in, by a signed command for
  the newer agent. See [Signature verification](docs/handbook/signatures.md).

- Release drift detection: **Fleet → Drift** lists releases that moved away
  from what Charthouse delivered or adopted (version moved, changed outside
  Charthouse, values changed, edited in Git, objects edited, paused or out of
  sync) on every driver, next to CRD drift, with Restore, Accept as the new
  baseline and Snooze (each with a reason and an audit entry), per-environment
  and per-cluster settings and ignore rules, a `release_drift` issue kind and
  `release.drift` notification, drift badges on release rows and the cluster
  page, and release drift in the Overview's drift posture. Values, object and
  Flux status checks use optional report fields from newer agents; with older
  agents the page says which checks need one.

- Apache-2.0 licence, NOTICE, contributing guide, code of conduct, security
  policy, issue and pull request templates, and Dependabot configuration.
- The API refuses to start in production with the development secrets shipped
  in `compose.full.yaml` unless `CHARTHOUSE_INSECURE_DEV_SECRETS=1`.

### Changed

- Images are no longer marked "signed" because a `sha256-<hex>.sig` tag
  exists: real verification replaces that lookup, and the old value is only a
  hint until an image has been verified.
- **The spoke agent is now Go** (`apps/agent-go`): one static binary built with
  Go's FIPS 140-3 module (`fips140=on`), client-go for the Kubernetes API and
  the Helm v4 Go SDK for direct delivery, on
  `ghcr.io/astryx-labs/debian-fips-base`. The `-agent` image builds from
  `apps/agent-go/Dockerfile`; it has no helm binary and `HELM_BIN` is no
  longer read. Same environment variables, report contract, probes and signed
  commands as the TypeScript agent, which stays in the repository (tested, no
  longer released) until clusters have moved. The agent also sends the
  release-drift fields: values fingerprints, Flux suspend / Ready /
  drift-detection status, Argo CD OutOfSync resources and, when the hub's
  drift settings ask for it, the field paths of live objects that differ from
  the release's manifest (paths only, after the built-in and custom ignore
  rules). New optional variables: `HELM_DRIVER`, `HELM_REGISTRY_CONFIG`,
  `GOMEMLIMIT`. The agent chart and `deploy/agent` drop `HELM_BIN`, lower
  the default resources to 10m CPU / 32Mi requested and a 192Mi limit, and
  set `GOMEMLIMIT` from the limit.
- CI sets up Go and runs `go test -race`, govulncheck and a check that the
  agent's JSON Schema (generated from the zod contract) is current.
- The release workflow verifies the cosign binary against a pinned SHA256 and
  pins the Bun version; `compose.yaml` pins SeaweedFS and the OCI registry.
- Examples, mocks and tests use neutral example names.

## [0.3.27] - 2026-12-11

### Changed

- Images, charts and links move to the Astryx-Labs organization
  (`ghcr.io/astryx-labs/charthouse`, `oci://ghcr.io/astryx-labs/charts`).

## [0.3.26] - 2026-12-11

### Added

- Scoped reads: every per-cluster read takes the caller's visible clusters, so
  scoped roles and tokens only see, count and name the clusters in their scope.

## [0.3.25] - 2026-12-05

### Added

- Roles and access: five roles, scoped role bindings, teams, SSO group
  mappings, scoped API tokens and a "Check access" page; capability checks
  replace the old owner/admin role checks.

## [0.3.24] - 2026-12-05

### Fixed

- The setup wizard's continue redirect uses a relative `Location`.

## [0.3.23] - 2026-12-05

### Added

- Setup v2: a driver-first setup wizard with a driver-specific cluster step and a
  generated agent install using a one-time bootstrap token.

## [0.3.22] - 2026-12-05

### Added

- Install charts `charthouse` (hub) and `charthouse-agent`, published as signed
  OCI artifacts, and `compose.full.yaml` to try Charthouse from the published
  images.
- Argo CD as a delivery driver throughout: settings at registration, release
  matching, sync gate and driver-aware copy.
- Direct-driver safety: approval floor, held-wave gate, optional signing key and
  single-operator mode.

### Changed

- Agents report only changed sections, with jitter and `Retry-After` handling;
  issues are materialised per organization and realtime signals are coalesced.

## [0.3.21] - 2026-12-05

### Added

- Keep current: new chart versions plan rollouts automatically on every driver,
  with safety limits, adoption hand-over and a Keep current page.
- The agent reports Flux image automation and Argo CD Image Updater objects
  (read-only).

## [0.3.20] - 2026-12-05

### Fixed

- Rollouts hold releases Charthouse doesn't deliver, and image-automated
  releases are no longer shown as behind.

## [0.3.19] - 2026-12-05

### Fixed

- Adoption no longer re-folds long lines when adding the prune guard.

## [0.3.18] - 2026-12-05

### Fixed

- Adoption keeps a Flux release's `chartRef` form and spec fields across
  upgrades, and treats a renamed or transferred GitOps repo as the same repo.

## [0.3.17] - 2026-12-05

### Added

- One shared filter bar on every list page, with saved views and facet counts;
  no hidden default filters.

## [0.3.16] - 2026-12-05

### Added

- Roll back a release after its rollout, and track GitOps pull request state.
- Storage-version migrations as rollout steps, with a per-cluster opt-in.
- Git chart sources and private Helm repository credentials.
- Draft preview, `helm lint` and values schema validation in the chart editor.
- Email notifications and invitation emails over SMTP, plus transition
  notifications (KEV found, agent offline, CRD drift).
- The image version a release runs is shown next to its chart version.

## [0.3.15] - 2026-12-05

### Added

- Adopt an existing release into Charthouse, with pre-filled imports.
- Slide-in panels for charts, CRDs, rollouts and issues; search across CVEs,
  images, releases and issues; fix a CVE from where you see it.

## [0.3.14] - 2026-12-05

### Added

- Prometheus `/metrics` behind `METRICS_TOKEN`, data retention jobs, cluster
  edit/deregister and chart archive/delete.
- Agent and hub version reporting with skew detection; agent health probes.

## [0.3.13] - 2026-12-04

### Added

- Chart secrets on direct drivers, delivered in the signed `helm-upgrade`.

### Changed

- Consistent numbers, names, times and tooltips across pages.

## [0.3.12] - 2026-12-04

### Added

- Exceptions: accept a finding with a reason.
- SSRF guard for user-supplied URLs, Content-Security-Policy with per-request
  nonces, CSRF origin guard and explicit rate limits.

### Security

- Registry credentials are bound to hosts and organizations; reading Helm release
  Secrets is an agent opt-in.

## [0.3.11] - 2026-12-04

### Security

- Helm repository fetches allow http(s) only, cap streamed bodies and check
  redirects; repository and OCI imports need owner or admin.
- The agent image ships a pinned helm.

## [0.3.10] - 2026-12-04

### Fixed

- Navigation fits small windows without a sideways scrollbar.

## [0.3.9] - 2026-12-04

### Fixed

- Wording fixes on Promotions and Misconfigurations.

## [0.3.8] - 2026-12-04

### Added

- Images, Misconfigurations, Topology and Promotions pages.

## [0.3.7] - 2026-12-04

### Added

- Live updates over Postgres `NOTIFY` and `GET /api/stream`.

## [0.3.6] - 2026-12-04

### Added

- New navigation with stacked slide-in detail panels and a redesigned cluster
  page.

## [0.3.5] - 2026-12-04

### Added

- The `/setup` first-run wizard with a setup code and hot-reloaded GitHub App key.
- Remove a chart's release from clusters, on all four drivers.
- An in-page confirmation dialog replaces native browser dialogs.

## [0.3.4] - 2026-12-04

### Added

- Solo-owner approval for single-member organizations.

## [0.3.3] - 2026-12-04

### Added

- Rollouts can optionally install a chart where it isn't running yet.

## [0.3.2] - 2026-12-04

### Added

- One Flux index per cluster so a single bootstrap Kustomization applies every
  chart; Flux artifact digests are kept apart from chart versions.

## [0.3.1] - 2026-12-04

### Changed

- Chart names may start with a digit, as Helm allows.
- Images use the validated FIPS base image tags.

## [0.3.0] - 2026-12-04

### Added

- Scan the images that actually run in each cluster.

## [0.2.0] - 2026-12-04

### Added

- Import charts from OCI registries, list their versions and keep them in sync.

## [0.1.0] - 2026-12-04

First release.

### Added

- Chart catalog: import from Helm repositories and packaged archives, subcharts,
  archive export and blob storage (Postgres or S3-compatible).
- CRDs as versioned objects: extraction from `crds/` and templates, and a
  severity-graded CRD diff (safe, warning, breaking).
- Chart authoring in an in-browser editor, publishing to OCI registries.
- Spoke agent, fleet inventory and CRD drift.
- Rollout plans, approvals and waves delivered as GitOps pull requests (GitHub,
  GitLab, Gitea/Forgejo) or as signed commands run by the agent (`helm`,
  `managed`); rollbacks, locks and failure budgets.
- Values layers per environment, label group and cluster; environment pipeline,
  promotions, freezes and version policy.
- Sandboxed Helm renderer for rendered checks and object diffs.
- Image scanner (Trivy), KEV/EPSS feeds and per-environment security gates.
- Chart secrets as External Secrets references or browser-encrypted SOPS.
- Better Auth sign-in, organizations and invitations; API tokens,
  notifications, image watches, audit log, Issues inbox and a fleet overview.
- OpenAPI document and API reference; handbook rendered at `/docs`.

[Unreleased]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.27...HEAD
[0.3.27]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.26...v0.3.27
[0.3.26]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.25...v0.3.26
[0.3.25]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.24...v0.3.25
[0.3.24]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.23...v0.3.24
[0.3.23]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.22...v0.3.23
[0.3.22]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.21...v0.3.22
[0.3.21]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.20...v0.3.21
[0.3.20]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.19...v0.3.20
[0.3.19]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.18...v0.3.19
[0.3.18]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.17...v0.3.18
[0.3.17]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.16...v0.3.17
[0.3.16]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.15...v0.3.16
[0.3.15]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.14...v0.3.15
[0.3.14]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.13...v0.3.14
[0.3.13]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.12...v0.3.13
[0.3.12]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.11...v0.3.12
[0.3.11]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.10...v0.3.11
[0.3.10]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.9...v0.3.10
[0.3.9]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.8...v0.3.9
[0.3.8]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.7...v0.3.8
[0.3.7]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.6...v0.3.7
[0.3.6]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/Astryx-Labs/charthouse/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Astryx-Labs/charthouse/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Astryx-Labs/charthouse/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Astryx-Labs/charthouse/releases/tag/v0.1.0
