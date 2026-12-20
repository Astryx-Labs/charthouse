# Roadmap

Deterministic planning features (CRD path search, rollback tables, health gates, promotion evidence, risk scoring) are designed in [smart-planning.md](smart-planning.md); its suggested order feeds the phases below.

## Phase 0: foundation

- [x] Monorepo (Bun, Turborepo, Hono + oRPC, Next.js 16, Drizzle + Postgres)
- [x] Data model: sources, charts, versions, files, CRDs, CRD revisions, clusters, releases, deployments
- [x] Import a packaged chart (`.tgz`) and pull from a classic Helm repo (`index.yaml`)
- [x] CRD extraction from `crds/` and a severity-graded CRD diff (safe / warning / breaking)
- [x] Overview and CRD pages in the web app
- [x] CI gate: secret scan, migration check, typecheck, tests, build, audit

## Phase 1: import charts from every source

- [x] Web UI for imports (repo URL + chart name, `.tgz` upload)
- [x] Subcharts: packaged `charts/*.tgz` and unpacked `charts/<name>/`, nested; their files, values and CRDs (tagged with the subchart and its condition)
- [x] Keep original archives in a blob store (Postgres for dev, S3-compatible such as SeaweedFS for production)
- [x] Export: download any chart version as a .tgz (the original archive, or rebuilt from stored files for older imports)
- [x] Flag CRDs a new version stops shipping (Helm never deletes them)
- [ ] Chart picker: browse a repo's index.yaml before importing
- [x] OCI registries (`oci://ghcr.io/...`) as a source kind: import, Load versions, the org's registry credentials for that host
- [ ] Git sources: charts that live in a repo path (in-house charts, a GitOps repository)
- [ ] Private Helm repositories (repo credentials by secret reference)
- [x] CRDs shipped in `templates/` (cert-manager, Argo CD style), extracted best effort without rendering
- [ ] Standalone CRD bundles (vendor `install.yaml`)
- [x] Source sync: re-check sources on a schedule and import new versions (Helm repos and OCI tags)
- [x] Chart detail page: versions, file browser, values, CRDs
- [x] CRD page: revision history (`crds.get`) and the diff against the previous revision
- [ ] CRD diff between any two revisions (picker)

## Phase 2: author charts

- [x] Create a chart from a template (web service, worker, CronJob, operator with CRDs, library; our defaults, HTTPRoute)
- [x] Edit files and values in a VS Code-style editor (Monaco); one draft per chart → published versions with a suggested SemVer bump
- [x] Lint on save: Chart.yaml rules, YAML/JSON, CRDs, template braces
- [ ] Validate values against values.schema.json in the editor; copy an existing chart into a new authored chart; self-host Monaco (loads from a CDN today)
- [ ] Render the draft and lint the rendered output (published versions already render in the sandboxed renderer)
- [x] Package and push to our OCI registry (Publish on a version page; auto-publish per chart)

## Phase 3: fleet visibility (hub and spoke, read-only)

Charthouse is the hub; each cluster runs a small spoke agent that connects outbound to it.

- [x] Auth (Better Auth): email + password, optional OIDC SSO, organizations and roles, session guard on every procedure
- [x] Invitations: invite by email and role, copy the link, accept as a new user (sets a password) or an existing one
- [x] Audit log: people, automation, agents and API tokens in one append-only timeline, sanitized, with CSV / JSON export
- [ ] Invitation emails, and email as a notification channel
- [ ] RBAC scoped by cluster labels (e.g. `team=payments, env in (dev, staging)`), not by cluster name
- [ ] A read-only viewer role; API tokens scoped to fewer rights than their creator
- [x] Solo-owner approval: an organization's only member may approve their own GitOps-only plan (never helm / managed, never by token)
- [x] First-run setup wizard: Git access (GitHub App or token), GitOps repo, first cluster with its bootstrap PR, agent, registries and secrets, first chart; each step ends in a live check
- [x] Hardening: SSRF guard on user-supplied URLs (public addresses only, pinned per hop, allow-list), registry credentials bound to hosts and organizations, Content-Security-Policy with a per-request nonce, CSRF origin guard on cookie-authenticated writes
- [x] Spoke agent, read-only (apps/agent): per-cluster token (hash stored, rotatable), reports every 60 s over an outbound connection
- [ ] Agent: short-lived bootstrap token, mTLS, watch + deltas instead of full reports
- [x] Inventory: Helm releases (metadata only), Flux HelmReleases, Argo CD Applications, live CRDs with `status.storedVersions`
- [x] Drift: live CRD spec vs. the revision the running chart version ships (in sync / behind / ahead / modified / untracked)
- [x] Fleet view: filter by chart, environment, driver; chart version spread with upgrade severity per version
- [ ] Saved slices, label selectors, paging for hundreds of clusters
- [x] Delivery driver per cluster (`flux | argocd | helm | managed`), region and labels
- [ ] Drop the old `clusters.connection` column; GitOps repo reference per cluster

## Smart planning (no AI): see [smart-planning.md](smart-planning.md)

- [x] Agent: custom resource counts per CRD; live objects validated against upcoming rollouts' CRD schemas in the cluster (counts and field paths only)
- [x] Health gates from workload readiness, CrashLoopBackOff and image pull errors; bake time per environment; automatic pause on a failure budget
- [x] One active rollout per (cluster, release), shared CRDs included, with supersede; hand edits in GitOps repos detected by digest and three-way merged (conflicts hold the cluster)
- [x] Per-wave rollback table, last known good per release, "Revert wave N" PRs scoped to that wave's clusters
- [x] CRD diff: CEL rules, tightened validation, default changes, pruning, conversion strategy and webhook ordering
- [x] Sandboxed Helm renderer, removed-API checks, ownership conflicts
- [ ] Server-side dry run against the live cluster
- [x] Safe upgrade-path search through intermediate versions, with storage-version migration steps (suggested for held-back clusters; "Plan an upgrade from…" on version pages)
- [x] Environment pipeline (approvals, bake time, drivers, promotion evidence per stage), change freezes, fleet version policy per chart; enforced at plan time (per wave, so targeting can't skip promotion) and before each wave
- [x] Chart dependencies derived from rendered kinds (hold clusters missing a CRD another chart ships)
- [ ] Release trains
- [ ] Risk score, adaptive and topology-aware waves, upgrade-path history, SLO gates

## Registries, image watches, docs and automation

- [x] Container registry manager: GHCR, Google Artifact Registry, Azure Container Registry, Amazon ECR (SigV4 token exchange), Chainguard, Docker Hub, Harbor, Quay, any OCI registry; credentials by secret reference per provider; access checks and tag/digest browsing (owners/admins)
- [x] Image watches: a new image (highest tag in a SemVer range, or a tracked tag's new digest) builds a new chart version with `tag@sha256` (or split tag/digest) in values.yaml and appVersion set, optionally pushed to a chart registry; polling job + token-checked webhook; one version per digest; never deploys
- [x] Docs: OpenAPI generated from the contract, Scalar API reference at /api/reference, the same procedures as JSON at /api/v1; the handbook (install, configuration, auth, clusters, GitOps, registries, rollouts, policies, image watches, automation, operations, security) at /docs; Kubernetes manifests in deploy/charthouse
- [x] Automation engine: jobs on one replica (advisory locks); API tokens for CI (Bearer chk_…); Slack / signed webhook notifications with retries; opt-in auto-advance of waves; promotion proposals (planned, never approved by automation); Helm repo source sync; auto-publish to chart registries; policy-violation alerts
- [x] Auto-advance / auto-start checkboxes on the plan form
- [x] Per-organization data scoping across the data model (organization_id on every tenant root, names unique per org, cross-org references NOT_FOUND, existing data backfilled); automation switches per organization
- [x] Database-backed tests on real Postgres (bun run test:db; CI service): delivery through a real git repo, health gates and auto-pause, bake time, locks and supersede, rollback and revert, policies and freezes, image watches, automation jobs, notifications, values layers, org isolation
- [x] GitHub App manifest flow; GitLab and Gitea/Forgejo GitOps providers
- [x] Sandboxed Helm renderer (removed APIs, ownership conflicts, dependency graph, rendered object diff in plans)
- [x] Signed command channel for Helm/Managed clusters (verified end to end on OrbStack Kubernetes with real Helm v4)
- [x] helm in the agent image (pinned, checksum-verified; Helm 3 and 4)
- [ ] Cosign signing of published charts

## Chart distribution, backup and secrets

- [x] Publish chart versions to OCI registries (Settings → Registries; Publish on a version page): Helm's OCI format, registry token auth, immutable tags (same bytes no-op, different bytes refused), push credentials by secret reference; deliveries render Flux `HelmRepository type: oci` (with pull secret) and Argo CD OCI sources from the publication; unpublished versions are flagged by the plan and held at delivery
- [x] Auto-publish on authoring publish (per chart, to several registries)
- [ ] Signing (cosign) and provenance; verifying image signatures (the Images page's signed badge only checks for a cosign `.sig` tag, it doesn't verify the signature)
- [x] Git mirror as a backup (Settings → Backup): authored chart sources (unpacked), values layers, chart secrets (names and ciphertext only), rollout history, policies and config without credentials, as one commit on a `charthouse/backup` branch per run (deterministic: no change, no commit). Archives stay in the BlobStore. GitHub and local providers; restore is manual (handbook)
- [x] Chart secrets without plaintext (chart → Secrets tab): per key and scope, External Secrets (ExternalSecret per release, store reference per cluster/environment, AWS find-by-regexp / Azure Key Vault templates) or SOPS encrypted in the browser to age public keys (cluster/environment keys + editors; sops 3.x compatible); per-driver delivery (Flux native, Argo CD via ESO / KSOPS, Helm and Managed via the agent) with precise holds
- [x] Agent side of chart secrets (helm / managed): the signed helm-upgrade carries ExternalSecret manifests and SOPS ciphertext; the agent applies ExternalSecrets, decrypts SOPS in memory with `SOPS_AGE_KEY_FILE` and applies the Secrets before helm (values-mode keys on stdin), and reports whether an age key is mounted; rollout plans and delivery hold targets on missing secrets for every driver (and the hold blocks the wave gate)
- [ ] Argo CD without a SOPS plugin: agent-side SOPS decryption (today such targets are held; use KSOPS / helm-secrets or External Secrets)

## Phase 4: rollouts through delivery drivers

One plan, delivered per cluster by that cluster's driver. A rollout can span clusters with different drivers.

- [x] Values layers per chart: chart defaults → environment → label group (e.g. `tier=edge`) → cluster, merged with Helm semantics; per-cluster preview validated against `values.schema.json`; literal credentials refused (reference ExternalSecret / SOPS)
- [x] Delivery preview per driver: Flux base HelmRelease + per-cluster Kustomize overlay; Argo CD layered value files in a multi-source Application; Helm / Managed merged values
- [x] Diff values in the rollout plan: each cluster's merged values, from-version vs to-version; layer overrides of keys the new version dropped are flagged
- [x] Monaco for layer editing
- [ ] Kustomize patches for what values can't express (sidecars, untemplated fields), applied as a post-render step
- [ ] Kustomize post-render patches delivered per driver (Flux `postRenderers.kustomize`, Helm `--post-renderer` through the agent)
- [x] Rollout plan for a fleet slice (environment, driver, label): upgrade paths by starting version with graded CRD changes, waves (canary, then by environment, large environments split by region), gates between waves, irreversible steps and `helm rollback` limits called out
- [x] Clusters held back by the plan: stored versions the new CRDs stop serving (needs a storage-version migration), merged values that fail the new `values.schema.json`; downgrades and clusters already current left out
- [x] Approvals enforced by Charthouse for every driver: breaking plans need an acknowledgement and two approvers, others one; the drafter never approves their own plan; owners/admins only; every step in the rollout's activity log
- [x] Wave delivery: GitOps targets get their rendered files on a `charthouse/<ref>/wave-<n>` branch (never `main`); health from agent reports (failed targets re-checked); pause, resume, abort
- [x] Rollouts to any environments or hand-picked clusters, with a wave strategy: by environment, canary then the rest, all at once, or one cluster at a time
- [ ] Saved slices; RBAC by label for who may roll out where
- [x] GitOps repos (Settings → GitOps repos): GitHub / GitHub Enterprise through the REST API (allow-listed API hosts), local bare repos for development; token from the secret named by `credentialsRef`, never the database; access check; one repo per Flux / Argo CD cluster
- [x] Flux driver: one `charthouse/<ref>/wave-<n>` branch and PR per repo per wave; a base pinned per chart version (`apps/<chart>/<version>/`) so a wave only moves its own clusters; CRDs in a Flux Kustomization the release `dependsOn` (never pruned); Helm CRDs set to Skip
- [x] Argo CD driver: same branch + PR; multi-source Application with the chart (`skipCrds`), the CRDs in sync wave -1 and the layered value files from the repo
- [x] Re-deliver a wave (after connecting a repo, fixing credentials, or a failed release); clusters with no repo are held, not silently passed
- [x] GitHub App auth (recommended): App ID + private key from a mounted secret; installation tokens minted per repo with contents / pull-requests write only, cached until near expiry; PRs authored by the App, not a person
- [x] GitHub App manifest flow (create the App from Charthouse in one click); GitLab and Gitea providers
- [ ] PR state (merged / closed) shown on the rollout; ApplicationSet output; sync through the Argo CD API
- [ ] Agent write actions (opt-in per cluster, signed, audited): dry-run CRD preflight against the live cluster; executing storage-version migration jobs (plans suggest the steps today)
- [x] Helm driver: the agent server-side applies CRDs, then runs `helm upgrade --install`, from signed single-use commands; per-cluster Direct apply and Apply CRDs opt-ins; reverts and removals as signed helm commands
- [ ] Managed driver lifecycle: the agent runs CRDs, upgrade, health checks, waves, rollback (CRDs excepted). Today `managed` delivers exactly like `helm`
- [ ] Normalized status across drivers: pending, applying, healthy, failed (rollout targets already track pending, delivered, held, healthy, failed)
- [x] First installs: "Install where it isn't running" adds install targets to an upgrade rollout
- [x] Release removal: remove rollouts per driver (Flux PR deletes the overlay and index entry; Argo CD PR deletes the Application, whose generated form has no finalizer, so workloads stay; helm / managed signed `helm uninstall`)
- [ ] Roll back after a rollout is done (*Revert wave* works while a rollout is running, paused or aborted)
- [ ] Adopt an existing release (one Charthouse didn't install) into management

## Security and fleet pages

- [x] Live updates: realtime signals over Postgres NOTIFY, streamed to the web app over SSE (`GET /api/stream`)
- [x] Images, Misconfigurations, Topology and Promotions pages
- [x] Exceptions: accept a misconfiguration or mark a CVE not affected, with a reason and an expiry (Settings › Exceptions)
