---
title: Configuration reference
order: 4
---

# Configuration reference

Every component is configured through its environment. With the Helm chart
(`charts/charthouse`, see [Installing on Kubernetes](kubernetes.md)) the
variables marked **chart** are set from values; anything else goes in
`<component>.env` (a map), or `api.extraEnv` / `api.extraEnvFrom` for values
from Secrets.

## API (`apps/api/src/env.ts`)

The API validates its environment at start and refuses to run with an invalid
one, listing every problem.

| Variable | Default | Description |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `test` or `production`. |
| `PORT` | `3001` | Listen port. |
| `HOST` | `0.0.0.0` | Listen address. |
| `DATABASE_URL` | **required** | Postgres connection string. **chart**: bundled Postgres, or `postgres.external`. |
| `PUBLIC_URL` | `http://localhost:3000` | The web app's public origin: allowed by CORS, Better Auth's base URL, the trusted origin for invitation acceptance and for every cookie-authenticated write to `/api/rpc` and `/api/v1` (CSRF guard; API-token calls are exempt). **chart**: `publicUrl`. |
| `TRUSTED_PROXY_HOPS` | `1` | Proxies in front of the web app that append to `X-Forwarded-For` (an ingress controller: 1). The client address for rate limits and the audit log is that many entries from the right; entries further left are whatever the client sent. **chart**: `api.trustedProxyHops`. |
| `BETTER_AUTH_SECRET` | **required** | Signing/encryption secret, at least 32 characters (`openssl rand -base64 32`). From a secret. **chart**: generated (or `secrets.existingSecret`). |
| `AUTH_ALLOW_SIGNUP` | `false` | `true` opens email sign-up. Leave off: access is by invitation. |
| `CHARTHOUSE_INSECURE_DEV_SECRETS` | `0` | With `NODE_ENV=production` the API refuses to start when a secret (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `OIDC_CLIENT_SECRET`, `S3_SECRET_ACCESS_KEY`, `SMTP_URL`, `METRICS_TOKEN`, `RENDERER_TOKEN`, `SCANNER_TOKEN`) contains `dev-only`, the marker of the development defaults. `1` allows them; only `compose.full.yaml` sets it. |
| `OIDC_DISCOVERY_URL` | unset | SSO over OIDC. Set all three `OIDC_*` or none. **chart**: `oidc.*`. |
| `OIDC_CLIENT_ID` | unset | |
| `OIDC_CLIENT_SECRET` | unset | From a secret. |
| `BLOB_STORE` | `postgres` | Where original chart archives go: `postgres` or `s3`. **chart**: `s3.enabled`. |
| `S3_ENDPOINT` | unset | Required with `BLOB_STORE=s3` (e.g. SeaweedFS). |
| `S3_BUCKET` | unset | Required with `BLOB_STORE=s3`. |
| `S3_REGION` | unset | Optional. |
| `S3_ACCESS_KEY_ID` | unset | Required with `BLOB_STORE=s3`. From a secret, never the database. |
| `S3_SECRET_ACCESS_KEY` | unset | Required with `BLOB_STORE=s3`. From a secret. |
| `GITOPS_SECRETS_DIR` | `/var/run/secrets/charthouse/gitops` | GitOps tokens at `<dir>/<credentialsRef>/token`. |
| `GITOPS_GITHUB_API_HOSTS` | empty | Extra GitHub Enterprise API hosts (comma-separated). `api.github.com` is always allowed; no other host is ever called. |
| `GITOPS_GITLAB_API_HOSTS` | empty | Self-managed GitLab API hosts (comma-separated). `gitlab.com` is always allowed; no other host is ever called. |
| `GITOPS_GITEA_API_HOSTS` | empty | Gitea / Forgejo API hosts (comma-separated). None is allowed by default. |
| `OCI_SECRETS_DIR` | `/var/run/secrets/charthouse/oci` | Registry credentials at `<dir>/<credentialsRef>/{username,password}` (or the provider's keys), plus optional `hosts` and `orgs` binding the secret to registry hosts and organizations ([registries](registries.md#where-a-secret-may-be-used-hosts-and-orgs)). |
| `SOURCE_SECRETS_DIR` | `/var/run/secrets/charthouse/sources` | Chart source credentials at `<dir>/<credentialsRef>/`: private Helm repos `username` + `password` or `token` (bearer), optionally `ca.crt` (a PEM bundle for a private CA); Git sources `token` (a read-only forge token). Every source secret needs a `hosts` key listing the hosts its credentials may go to (none: never used) and may have `orgs`. Credentials go only to the source's own host over https, never across a redirect. Git sources are read only from `github.com`, `gitlab.com` and the `GITOPS_*_API_HOSTS` lists. |
| `NOTIFY_SECRETS_DIR` | `/var/run/secrets/charthouse/notify` | Notification channel URLs at `<dir>/<secretRef>/url`, and the HMAC key for generic webhooks at `<dir>/<secretRef>/secret`. |
| `SMTP_URL` | unset | SMTP for email notifications and invitation emails: `smtp://user:pass@host:587` (STARTTLS, required) or `smtps://user:pass@host:465` (TLS). It can carry the password, so set it from a secret. Unset (and no `SMTP_HOST`): no email; invite links are copied by hand. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER` | unset, `587`, unset | Instead of `SMTP_URL`. |
| `SMTP_PASSWORD_FILE` | unset | The SMTP password from a mounted secret, re-read on every send (rotation needs no restart). Never stored in the database or logged. |
| `SMTP_TLS` | from the scheme / port | `tls`, `starttls` or `none`. `none` is refused when credentials would go in the clear (except to localhost). |
| `SMTP_FROM` | unset | Required with SMTP: `Charthouse <charthouse@example.com>`. Shown in Settings. |
| `GITHUB_APP_ID` | unset | Numeric GitHub App ID. Optional: it can be saved per organization in Setup (this wins when set). |
| `GITHUB_APP_PRIVATE_KEY_FILE` | `/var/run/secrets/charthouse/github-app/private-key.pem` | The App's private key (mounted secret). Read on first use and re-read when it changes; missing means not configured yet. |
| `RENDERER_URL` | unset | The sandboxed renderer (`http://charthouse-renderer:8090`). Unset: no rendered checks or object diffs; plans say so. Set together with `RENDERER_TOKEN`. |
| `RENDERER_TOKEN` | unset | Shared with the renderer, at least 32 characters. From a secret. **chart**: generated, one key read by both sides. |
| `SCANNER_URL` | unset | The image scanner (`http://charthouse-scanner:8091`). Unset: chart versions list their images and misconfigurations, nothing is scanned. Set together with `SCANNER_TOKEN`. **chart**: `scanner.enabled` (default on). |
| `SCANNER_TOKEN` | unset | Shared with the scanner, at least 32 characters. From a secret. **chart**: generated, one key read by both sides. |
| `SECURITY_KEV_URL` | CISA's feed | Air-gapped installs: an internal copy of the CISA Known Exploited Vulnerabilities JSON. **chart**: `securityFeeds.kevUrl`. |
| `SECURITY_EPSS_URL` | FIRST's feed | Air-gapped installs: an internal copy of the FIRST EPSS CSV (`.csv` or `.csv.gz`). **chart**: `securityFeeds.epssUrl`. |
| `SECURITY_FEEDS_DIR` | unset | Instead of the URLs: a mounted directory with `kev.json` and `epss.csv.gz` (or `epss.csv`); nothing is downloaded then. |
| `IMAGE_WATCH_POLL` | `true` | Poll image watches every minute (one replica at a time). `false` leaves only webhooks and **Check now**. |
| `JOBS` | `on` | Periodic jobs (image watches, scans, feeds, notifications, auto-advance, GitOps PRs, retention, backups): `off` runs none in this process. Never run with `NODE_ENV=test`. |
| `NODE_EXTRA_CA_CERTS` | unset | A PEM bundle of extra CA certificates for outbound TLS (private Helm repos, registries, OIDC, S3, Postgres). Read by Bun at start. **chart**: `caBundle` (also set on the `migrate` container). |
| `CHARTHOUSE_FETCH_ALLOW_PRIVATE` | empty | **chart**: `internalEndpoints[].allow` (which also opens the API's NetworkPolicy). The SSRF guard's allow-list: comma-separated host names (`charts.corp.example`, `*.corp.example` for subdomains), IPs and CIDRs (`10.20.0.0/16`, `fd00::/8`) that Helm repo, registry and webhook URLs may reach although they resolve to private, loopback or link-local addresses. Empty: public addresses only (plus localhost outside production). An unreadable item stops the API at start. See [security](security.md#outbound-requests-to-user-supplied-urls-ssrf-guard). |
| `COMMAND_SIGNING_KEY_FILE` | unset | Ed25519 private key (PKCS#8 PEM, mounted secret `charthouse-command-signing`, see [the command signing key](#the-command-signing-key)) that signs direct-driver agent commands. Re-read when the file changes (no restart). Missing, unreadable or not an Ed25519 key: the API still starts, logs a warning, and holds direct deliveries with "command signing key not configured". Unset outside production: a dev key is generated into `.dev/`. Unset in production: signing is off and direct deliveries are held. **chart**: `signingKey.generate` or `signingKey.existingSecret` (Secret `charthouse-command-signing`, key `private-key.pem`, mounted at `/var/run/secrets/charthouse/command-signing/private-key.pem`). |
| `AGENT_HUB_URL` | `PUBLIC_URL` | Where agents reach `/api/agent/*`: the generated agent install (setup → Agent) points them here, and its `kubectl apply` URL uses it. The web app proxies `/api/agent/*`, so `PUBLIC_URL` works. **chart**: `agentHubUrl` (else `publicUrl`). |
| `AGENT_INTERNAL_URL` | `http://charthouse-api.<POD_NAMESPACE or charthouse>.svc.cluster.local:3001` | The API's in-cluster address, for an agent in the cluster Charthouse runs in ("Charthouse runs in this cluster" in setup). **chart**: set from the API Service. |
| `AGENT_IMAGE` | `ghcr.io/astryx-labs/charthouse:v<hub version>-agent` | The agent image the generated install uses (set it for development builds or a mirror). |
| `GITOPS_LOCAL_ROOT` | unset | Development only: bare repos under this directory can be GitOps repos (provider `local`). Refused with `NODE_ENV=production`. |
| `METRICS_TOKEN` | unset | Enables `GET /metrics` (Prometheus) for callers presenting `Authorization: Bearer <token>`; at least 32 characters, from a secret. Unset: `/metrics` is 404. See [operations](operations.md#metrics). **chart**: `metrics.enabled` (generated). |
| `RETENTION_ROLLOUT_DAYS` | `180` | Rollout events and finished agent commands (with their results) of rollouts that ended this many days ago. `0` keeps them. See [operations](operations.md#data-retention). |
| `RETENTION_SCAN_DAYS` | `90` | Image scans no chart version or running release uses any more, scanned this many days ago. `0` keeps them. |
| `RETENTION_ISSUE_SNAPSHOT_DAYS` | `90` | The Overview's daily issue counts. `0` keeps them. |
| `RETENTION_AUDIT_DAYS` | unset | Unset: the audit log (`audit_events`, `command_audit`) is kept forever. Set: entries older than this many days are deleted. |
| `RETENTION_BLOB_GC` | `dry-run` | Blob store garbage collection of archives no chart version references: `dry-run` logs what it would delete, `delete` deletes (after 7 days unreferenced), `off`. |

### The command signing key

Direct delivery (the `helm` and `managed` drivers) sends the spoke agent commands
the hub signs with an Ed25519 key; each agent verifies them with the public half
(`COMMAND_PUBLIC_KEY`). Only the API holds the private key, in memory.

**Set it up.** Generate the key (the setup wizard can do it in the browser, or
`openssl genpkey -algorithm ed25519 -out command-signing-key.pem`), store it as the
Secret `charthouse-command-signing` (key `private-key.pem`, see
`deploy/charthouse/secrets.example.yaml`), and mount it into the API: the
`charthouse-secrets` projected volume in `deploy/charthouse/api.yaml` has an
`optional: true` source for it, and the commented
`COMMAND_SIGNING_KEY_FILE=/var/run/secrets/charthouse/command-signing/private-key.pem`
env entry next to the GitHub App's. Because the source is optional, a missing
Secret never stops the pod: the API logs a warning, holds direct deliveries
("command signing key not configured"), answers agents' leases with 503, and
picks the key up within seconds of the file appearing.

**Back it up.** Keep the private key in your secret store (SOPS-encrypted in the
infrastructure repo, Vault, or similar), not only in the cluster. Losing it is
recoverable but disruptive: a new key means every direct agent needs the new
public key before it runs anything again.

**Rotate it.**

1. Pause running rollouts with direct targets, or wait until none has commands
   queued or leased (cluster page → Commands).
2. Replace the Secret's `private-key.pem`. The API re-reads the file when the
   kubelet updates the mount (usually within a minute); it logs `command signing
   key <id> loaded`, and the cluster page shows the new public key and key ID.
3. Update `COMMAND_PUBLIC_KEY` on every helm/managed cluster's agent to the new
   value and restart it. An agent accepts exactly one key.
4. Resume the rollouts and re-deliver held or failed waves.

What happens to commands in flight: commands are signed when an agent leases
them, not when they're queued. Queued commands are signed with the new key at the
next lease, so an agent still on the old public key **rejects** them (recorded as
`rejected`; the target fails and can be re-delivered once the agent has the new
key). Commands already leased keep their old signature and stay valid for the old
key until they expire. Nothing signed with the old key is accepted by an agent
that already has the new one.

### Development fallbacks for secrets

When a secret file isn't mounted, the API also reads (for local development):

| File | Env fallback |
| --- | --- |
| `$GITOPS_SECRETS_DIR/<ref>/token` | `GITOPS_TOKEN_<REF>` |
| `$OCI_SECRETS_DIR/<ref>/username` | `OCI_USERNAME_<REF>` |
| `$OCI_SECRETS_DIR/<ref>/password` | `OCI_PASSWORD_<REF>` |
| `$OCI_SECRETS_DIR/<ref>/hosts` | `OCI_HOSTS_<REF>` |
| `$OCI_SECRETS_DIR/<ref>/orgs` | `OCI_ORGS_<REF>` |
| `$SOURCE_SECRETS_DIR/<ref>/<key>` | `SOURCE_<KEY>_<REF>` (not with `NODE_ENV=production`) |

`<REF>` is the credentialsRef in upper case with non-alphanumerics as `_`
(`gh-infra` → `GITOPS_TOKEN_GH_INFRA`).

### Scripts

| Variable | Used by |
| --- | --- |
| `OWNER_PASSWORD` | `auth:create-owner`: the first owner's password (otherwise prompted). |
| `MIGRATIONS_DIR` | The migrator (set to `/app/drizzle` in the `migrate` image). |
| `MIGRATE_LOCK_TIMEOUT` | The migrator: Postgres `lock_timeout` for migration statements (default `5s`; `0` waits forever). A migration that can't get its table lock in time rolls back and the init container retries, instead of queueing every query on that table behind it. |

The API image also contains the create-owner CLI as `create-owner.js`
(`bun create-owner.js --email … --name … [--org …]`, with `DATABASE_URL`,
`BETTER_AUTH_SECRET`, `PUBLIC_URL` and `OWNER_PASSWORD`): the chart's
`owner.*` Job runs it.

## Web app (`apps/web`)

| Variable | Default | Description |
| --- | --- | --- |
| `API_URL` | `http://localhost:3001` | Where server components and the proxies reach the API. |
| `PUBLIC_URL` | unset | The web app's public origin (the API's `PUBLIC_URL`). Sent as `Origin` on server-side API calls, which the API's CSRF guard checks. Unset: the origin the browser used, from `X-Forwarded-Host`/`Host` and `X-Forwarded-Proto`. |
| `AGENT_HUB_URL` | `API_URL` | The hub URL shown in agent install instructions (Fleet). Set it when agents reach the API on a different hostname. |
| `MOCK_API` | unset | `1` serves fixtures instead of calling the API (UI development; refused in production). |
| `HANDBOOK_DIR` | `docs/handbook` | Where the handbook served at `/docs` is read from. |
| `CHARTHOUSE_VERSION` | the release tag | Set in the image (`VERSION` build arg); shown next to the API's version in Settings. |
| `PORT`, `HOSTNAME` | `3000`, `0.0.0.0` | Set in the image. |

The web app has no database access and needs no secrets. **chart**: `API_URL`
points at the API Service; `PUBLIC_URL` and `AGENT_HUB_URL` come from
`publicUrl` / `agentHubUrl`.

## Renderer (`apps/renderer`)

| Variable | Default | Description |
| --- | --- | --- |
| `RENDERER_TOKEN` | **required** | Shared with the API, at least 32 characters; every `/render` needs `Authorization: Bearer <token>`. From a secret. |
| `PORT`, `HOST` | `8090`, `0.0.0.0` | Listen address. |
| `HELM_BIN` | `helm` (`/usr/local/bin/helm` in the image) | The helm binary. |
| `RENDER_TMP_DIR` | `/tmp` | Private per-render directories (a memory-backed emptyDir in the pod). |
| `RENDER_TIMEOUT_MS` | `20000` | Wall-clock limit per render; the process group is killed past it. |
| `RENDER_MAX_OUTPUT_BYTES` | 16 MiB | helm output past this is a failed render. |
| `RENDER_MAX_YAML_BYTES` | 2 MiB | How much rendered YAML is returned (manifests are always listed in full). |
| `RENDER_MAX_ARCHIVE_BYTES` | 20 MiB | The packaged chart, as uploaded. |
| `RENDER_MAX_VALUES_BYTES` | 1 MiB | Merged values. |
| `RENDER_CONCURRENCY`, `RENDER_QUEUE` | `2`, `16` | helm processes at once, and how many requests wait before the renderer answers 503. |

## Image scanner (`apps/scanner`)

| Variable | Default | Description |
| --- | --- | --- |
| `SCANNER_TOKEN` | **required** | Shared with the API, at least 32 characters; every request but `/health` needs `Authorization: Bearer <token>`. From a secret. |
| `PORT`, `HOST` | `8091`, `0.0.0.0` | Listen address. |
| `TRIVY_BIN` | `trivy` (`/usr/local/bin/trivy` in the image) | The Trivy binary; never downloaded at runtime. |
| `SCANNER_DB_DIR` | `/var/lib/charthouse-scanner` | The mirrored Trivy DB (a PVC or emptyDir; **chart**: `scanner.persistence`, on a PVC with `profile=small`). |
| `TRIVY_DB_REPOSITORY` | Trivy's default | Air-gapped installs: an internal OCI copy of the Trivy DB. **chart**: `securityFeeds.trivyDbRepository`. |
| `SCAN_TMP_DIR` | `/tmp` | Private per-scan directories (layers pulled for one scan, removed afterwards). |
| `SCAN_TIMEOUT_MS` | `300000` | Wall-clock limit per scan. |
| `DB_UPDATE_TIMEOUT_MS` | `900000` | Wall-clock limit for a DB download. |
| `SCAN_MAX_OUTPUT_BYTES` | 32 MiB | Trivy output past this is a failed scan. |
| `SCAN_MAX_SBOM_BYTES` | 8 MiB | Larger CycloneDX SBOMs are dropped (findings still come back). |
| `SCAN_CONCURRENCY`, `SCAN_QUEUE` | `2`, `16` | Trivy processes at once, and how many requests wait before the scanner answers 503. |

Trivy runs with a minimal environment (no inherited variables), so extra CA
certificates for internal registries go where Go looks by default: every file
in `/etc/pki/tls/certs` (the chart mounts `caBundle` there).

## Spoke agent (`apps/agent-go`)

| Variable | Default | Description |
| --- | --- | --- |
| `CHARTHOUSE_URL` | **required** | The hub's API URL. |
| `CHARTHOUSE_AGENT_TOKEN` | **required** | This cluster's token, shown once at registration. From a Secret. |
| `REPORT_INTERVAL_SECONDS` | `60` | Report interval (minimum 15), jittered ±20% per report. A busy hub answers `429` with `Retry-After`, and the agent waits that long. |
| `COLLECT_HELM_SECRETS` | `true` (the agent) / `false` (`deploy/agent/deployment.yaml`) | `true` also reports releases installed with plain Helm, from their release Secrets; it needs `deploy/agent/opt-in/rbac-helm-secrets.yaml`, which grants listing Secrets cluster-wide. `false`: only Flux / Argo CD releases are seen, and the agent needs no Secret access. |
| `WORKLOAD_HEALTH` | `true` | `false` skips Deployments / StatefulSets / DaemonSets / pods (no health gates for that cluster). |
| `RUNNING_IMAGES` | `true` | `false` skips the images each release runs (spec image reference + pod status digest). Without them, security views judge that cluster's releases by their chart's default images. |
| `RESOURCE_TREE` | `true` | `false` skips each release's owned objects (status and Warning events only; ConfigMaps metadata only, never Secrets). |
| `COUNT_CUSTOM_RESOURCES` | `true` | `false` skips counting objects per CRD. |
| `VULNERABILITY_REPORTS` | `true` | `false` skips Trivy Operator VulnerabilityReports (read only when that CRD exists; CVE IDs and image digests only). |
| `PREFLIGHT` | `true` | `false` skips validating live custom resources against upcoming CRD revisions. |
| `KUBE_API_URL` | unset | Local runs only (e.g. `kubectl proxy`); in-cluster config otherwise. |
| `COMMAND_PUBLIC_KEY` | unset | Direct drivers only: the hub's command signing public key (base64 SPKI, from the cluster page). Unset: the agent never polls for commands. |
| `CHARTHOUSE_CLUSTER_ID` | unset | Optional pin: refuse commands unless the hub says this token is this cluster. |
| `HELM_DRIVER` | `secret` | Helm's release storage for direct-driver commands (`secret`, `configmap`), as for the helm CLI. |
| `HELM_REGISTRY_CONFIG` | unset | A Docker-style registry config for pulling OCI charts on direct drivers (the hub's charts come as archives in the command, so this is rarely needed). |
| `NODE_EXTRA_CA_CERTS` | unset | A PEM bundle added to the system roots for the hub's TLS (the name is kept from the TypeScript agent; the chart's `caBundle` sets it). |
| `GOMEMLIMIT` | the container's memory limit (chart, `deploy/agent`) | The Go GC's soft memory limit. |
| `GODEBUG` | `fips140=on` (compiled in) | `fips140=only` refuses non-approved algorithms, which SOPS chart secrets need; see [Kubernetes](kubernetes.md#images). |
| `STATE_DIR` | `/var/lib/charthouse-agent` | Where executed command ids and nonces are remembered, so a command runs at most once. |
| `SOPS_AGE_KEY_FILE` | unset | Direct delivery of SOPS chart secrets: the age key file (the `charthouse-sops-age` Secret, mounted). Read per command, decrypts in memory only, never logged or sent. Without it, commands carrying SOPS secrets fail before anything is applied (and Charthouse holds those targets once the agent reports no key). |
| `HEALTH_PORT` | `8080` | Probe endpoints `GET /healthz` and `/readyz` ([operations](operations.md#health-and-readiness)). `0` turns them off. |
| `HEALTH_HOST` | `0.0.0.0` | Probe listen address. |
| `READY_AFTER_INTERVALS` | `3` | `/readyz` fails when no report reached the hub within this many report intervals. |

`charthouse-agent --once` sends one report (and handles leased commands) and
exits; `--version` prints the version. `HELM_BIN` is no longer read: Helm runs
in the agent through the Helm SDK.

With the agent chart (`charts/charthouse-agent`): `CHARTHOUSE_URL` is
`hubUrl`, the token comes from `token.existingSecret` (or `token.value`),
`COMMAND_PUBLIC_KEY` is `commandPublicKey`, `CHARTHOUSE_CLUSTER_ID` is
`clusterId`, `COLLECT_HELM_SECRETS` follows `helmSecrets` (with its RBAC), the
collection switches are `features.*`, `NODE_EXTRA_CA_CERTS` comes from
`caBundle`, and `GOMEMLIMIT` follows `resources.limits.memory`.
