---
title: Installing on Kubernetes
order: 3
---

# Installing on Kubernetes

The Helm chart is the supported install: one command, working defaults, and
every path ends at the same setup page. The kustomize base in
`deploy/charthouse/` stays for GitOps-managed installs that want plain
manifests (see [Plain manifests](#plain-manifests-kustomize)).

| Chart | OCI reference | What |
| --- | --- | --- |
| `charts/charthouse` | `oci://ghcr.io/astryx-labs/charts/charthouse` | The hub: API (with its `migrate` init container), web app, renderer, scanner, optional bundled Postgres |
| `charts/charthouse-agent` | `oci://ghcr.io/astryx-labs/charts/charthouse-agent` | The spoke agent, one per managed cluster |

Each release publishes both charts with **version `X.Y.Z`** (the tag without
`v`) and **appVersion `vX.Y.Z`**: a chart version always runs the images of
the same release. Charts and images are cosign-signed (keyless, GitHub OIDC):

```sh
cosign verify ghcr.io/astryx-labs/charts/charthouse:0.4.0 \
  --certificate-identity-regexp 'https://github.com/Astryx-Labs/charthouse/.github/workflows/release.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

## Quick install

```sh
helm install charthouse oci://ghcr.io/astryx-labs/charts/charthouse \
  --namespace charthouse --create-namespace \
  --set publicUrl=https://charthouse.example.com
```

`publicUrl` is the one value you must set. It is the single source for the
API's `PUBLIC_URL` (CORS, auth callbacks, invitation links), the web app's
`PUBLIC_URL`, the Ingress host, and the hub URL agents are told to report to
(`AGENT_HUB_URL`). Included by default:

- **Postgres**, bundled: one replica with a 10 Gi PersistentVolumeClaim.
- **Generated secrets** in `<release>-secrets` (`BETTER_AUTH_SECRET`,
  `RENDERER_TOKEN`, `SCANNER_TOKEN`, the Postgres password), created once and
  kept on every upgrade. Each token is **one key** that both sides read, so the
  API and the renderer (or scanner) can't drift apart.
- **The renderer and the scanner.** Rendered checks, object diffs and image
  scans work out of the box; turn either off with `renderer.enabled=false` /
  `scanner.enabled=false` (plans then say what they couldn't check).
- **An Ingress** for `publicUrl`'s host: `/` to the web app and `/api/agent/*`
  to the API (agents in other clusters report there; the web app doesn't
  proxy it).
- **NetworkPolicies**: API egress limited to DNS, Postgres, the renderer and
  scanner, and public addresses; the renderer with no egress at all; the
  scanner and Postgres reachable only from the API.

Common switches:

| Value | Effect |
| --- | --- |
| `profile=small` | One replica of each component, lower requests, no PodDisruptionBudgets, and the Trivy database on a 5 Gi PVC instead of an emptyDir (no 1 GB re-download per restart). |
| `signingKey.generate=true` | Generates the Ed25519 command-signing key into the Secret `charthouse-command-signing` (key `private-key.pem`) for the `helm` and `managed` delivery drivers. Flux and Argo CD clusters don't need it. |
| `ingress.className=nginx`, `ingress.tls.enabled=true` | Ingress class and TLS (`ingress.tls.secretName`, default `<release>-tls`; add your cert-manager annotation under `ingress.annotations`). |
| `ingress.enabled=false`, `gateway.enabled=true`, `gateway.parentRefs[0].name=…` | A Gateway API HTTPRoute instead of the Ingress. |
| `agentHubUrl=https://charthouse-agents.example.com` | Agents reach the hub on a separate host; it gets its own Ingress / HTTPRoute rule carrying only `/api/agent/*`. |

Then open `publicUrl`. On a fresh install the API prints a one-time **setup
code**; `helm status charthouse` shows the command to find it:

```sh
kubectl -n charthouse logs deploy/charthouse-api -c api | grep "setup code"
```

### What the chart generates, and where it lives

Generated values (the hub Secret and, with `signingKey.generate`, the signing
key) are created with Helm's `lookup`, so upgrades keep them, and they carry
`helm.sh/resource-policy: keep`, so an uninstall leaves them (and therefore the
bundled database's password and the agents' trusted signing key) in place.
They are part of Helm's release record in the cluster. If that is not
acceptable, or if you render with `helm template` (Argo CD: `lookup` returns
nothing there, so values would change on every sync), create the Secrets
yourself and name them:

| Value | Secret keys |
| --- | --- |
| `secrets.existingSecret` | `BETTER_AUTH_SECRET`, `RENDERER_TOKEN`, `SCANNER_TOKEN`; `POSTGRES_PASSWORD` with the bundled Postgres; `METRICS_TOKEN` with `metrics.enabled` |
| `signingKey.existingSecret` | `private-key.pem` (Ed25519, PKCS#8 PEM: `openssl genpkey -algorithm ed25519 -out private-key.pem`) |

## Enterprise install (values file)

External HA Postgres, S3, OIDC, a private CA, mirrored images and security
feeds, internal endpoints, the signing key from your secret manager, and the
first owner created by a Job instead of the setup code. Every Secret named here
exists beforehand (External Secrets, SOPS, Vault); none of their values pass
through Helm. The full file is `charts/charthouse/ci/enterprise-values.yaml`
(rendered by the chart tests).

```yaml
publicUrl: https://charthouse.corp.example
agentHubUrl: https://charthouse-agents.corp.example

image:
  repository: registry.corp.example/mirror/charthouse   # all five images, same tags

secrets:
  existingSecret: charthouse-hub          # BETTER_AUTH_SECRET, RENDERER_TOKEN, SCANNER_TOKEN, METRICS_TOKEN

postgres:
  bundled: false
  external:
    existingSecret: charthouse-database   # DATABASE_URL (CloudNativePG: the <cluster>-app secret, key uri)
    existingSecretKey: DATABASE_URL

s3:
  enabled: true
  endpoint: https://s3.corp.example
  bucket: charthouse
  existingSecret: charthouse-s3           # S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY

oidc:
  enabled: true
  discoveryUrl: https://sso.corp.example/.well-known/openid-configuration
  clientId: charthouse
  existingSecret: charthouse-oidc         # OIDC_CLIENT_SECRET

signingKey:
  existingSecret: charthouse-command-signing

caBundle:
  configMap: corp-ca-bundle               # key ca.crt (PEM)

securityFeeds:
  kevUrl: https://mirror.corp.example/cisa/known_exploited_vulnerabilities.json
  epssUrl: https://mirror.corp.example/first/epss_scores-current.csv.gz
  trivyDbRepository: registry.corp.example/mirror/aquasecurity/trivy-db:2

internalEndpoints:
  - { allow: charts.corp.example, cidr: 10.20.30.0/24 }
  - { allow: registry.corp.example, cidr: 10.20.40.0/24, ports: [443], scanner: true }

networkPolicies:
  databasePeers:
    - ipBlock: { cidr: 10.60.0.0/24 }

metrics:
  enabled: true

owner:
  email: platform-lead@corp.example
  name: Platform Lead
  existingSecret: charthouse-owner        # password (12+ characters)

ingress:
  className: nginx
  annotations: { cert-manager.io/cluster-issuer: corp-ca }
  tls: { enabled: true }
```

```sh
helm install charthouse oci://ghcr.io/astryx-labs/charts/charthouse \
  -n charthouse --create-namespace -f enterprise-values.yaml --timeout 10m
```

Notes on the pieces:

- **Postgres.** The bundled StatefulSet is for trying Charthouse and small
  installs. For production run an HA Postgres (CloudNativePG, a managed
  database) and back it up ([Backup](backup.md)). With an external database
  the API's NetworkPolicy allows port 5432 to `networkPolicies.databasePeers`
  (default: any address).
- **`internalEndpoints`** is one list for both halves of the SSRF guard: each
  `allow` (host name, `*.suffix`, IP or CIDR) goes into
  `CHARTHOUSE_FETCH_ALLOW_PRIVATE`, and each entry becomes an egress rule in
  the API's NetworkPolicy. A NetworkPolicy can't name hosts, so a host name
  needs `cidr` (its address range) or `to` (pod / namespace selectors for an
  in-cluster service); an IP or CIDR `allow` is used as is. The chart refuses
  to render a host name it can't let through. `ports` defaults to `[443, 80]`;
  `scanner: true` also lets the scanner reach it (an internal registry).
  Self-hosted Git servers also go in `api.env` (`GITOPS_GITHUB_API_HOSTS`,
  `GITOPS_GITLAB_API_HOSTS`, `GITOPS_GITEA_API_HOSTS`).
- **`caBundle`** (a ConfigMap or Secret key in PEM) is mounted into the API and
  its `migrate` container as `NODE_EXTRA_CA_CERTS`, and into the scanner where
  Trivy looks for extra roots (`/etc/pki/tls/certs`). The renderer has no
  network, so it gets none.
- **The owner Job** runs the `auth:create-owner` CLI (bundled into the API
  image as `create-owner.js`) once, after install, after its own `migrate`
  init container. Nobody needs the setup code. With OIDC, people sign in with
  SSO and are invited from **Settings → Members** as usual.
- **Credential Secrets** the API reads by `credentialsRef` (GitOps tokens,
  registry and source credentials, notification URLs) are mounted with
  `api.secretMounts`, laid out as in [Secrets layout](#secrets-layout). The
  GitHub App key Secret (`charthouse-github-app`, `private-key.pem`) is always
  mounted optionally: create it whenever, no restart needed.
- **Everything else** in the [configuration reference](configuration.md)
  goes in `api.env` (a map) or `api.extraEnv` / `api.extraEnvFrom` (for
  example SMTP from a Secret). With SMTP, add its port to
  `networkPolicies.apiPublicPorts`.
- Group-to-role mapping for OIDC isn't supported yet: roles are set per
  member in Charthouse.

## Values reference

The full list, with comments, is `charts/charthouse/values.yaml`. Highlights:

| Value | Default | Description |
| --- | --- | --- |
| `publicUrl` | **required** | The web app's public origin. |
| `agentHubUrl` | `publicUrl` | Where agents reach the hub. |
| `profile` | `default` | `default` or `small` (see above). |
| `image.repository` / `image.tag` / `image.digests.<component>` | `ghcr.io/astryx-labs/charthouse` / appVersion / none | Images are `<repository>:<tag>-api`, `-migrate`, `-renderer`, `-scanner`, and `<repository>:<tag>` for the web app. A digest wins over the tag. |
| `<component>.replicas`, `<component>.resources` | from the profile | `api`, `web`, `renderer`, `scanner`; `postgres.resources`. |
| `<component>.env` | `{}` | Extra environment per component (`RENDER_*`, `SCAN_*`, retention, …). |
| `postgres.bundled` | `true` | `false`: set `postgres.external.existingSecret` (or `.url`). |
| `postgres.persistence.size` / `.storageClass` | `10Gi` / default | The bundled database's volume. |
| `scanner.persistence.enabled` | profile (`small`: PVC) | The Trivy DB on a PVC (`scanner.persistence.size`, 5 Gi). |
| `networkPolicies.enabled` | `true` | Your CNI must enforce NetworkPolicy for them to hold. `dnsPodSelector` if your DNS pods aren't `k8s-app: kube-dns`. |
| `<component>.podDisruptionBudget` | `true` | A PDB (`maxUnavailable: 1`) for each component running more than one replica; topology spread over nodes and zones then too. |
| `metrics.enabled` | `false` | A generated `METRICS_TOKEN`: `GET /metrics` on the API Service ([Operations](operations.md#metrics)). |
| `podSecurityContext`, `containerSecurityContext` | non-root 1001, read-only root fs, no privilege escalation, all capabilities dropped, RuntimeDefault seccomp | Every pod also runs without a service account token. The namespace can enforce Pod Security `restricted`. |

## The agent chart

Register the cluster in Charthouse (the setup wizard or **Fleet → Register
cluster**) to get its token, then in that cluster:

```sh
kubectl create namespace charthouse-agent
kubectl -n charthouse-agent create secret generic charthouse-agent-token --from-literal=token=<token>
helm install charthouse-agent oci://ghcr.io/astryx-labs/charts/charthouse-agent \
  -n charthouse-agent \
  --set hubUrl=https://charthouse.example.com \
  --set token.existingSecret=charthouse-agent-token
```

It is **read-only** by default (the same rules as `deploy/agent/rbac.yaml`).
Each write right is a separate value, and each also needs its opt-in on the
cluster's page in Charthouse:

| Value | Grants | Matches |
| --- | --- | --- |
| `direct.enabled`, `direct.namespaces` | `admin` in each listed namespace (one RoleBinding each), plus ExternalSecrets there (`direct.externalSecrets`) | `deploy/agent/direct/rbac-direct.yaml` |
| `applyCrds` | create/patch CustomResourceDefinitions (cluster-scoped) | `deploy/agent/direct/rbac-crds.yaml` |
| `helmSecrets` | list Secrets cluster-wide, to report plain-Helm releases; sets `COLLECT_HELM_SECRETS=true` | `deploy/agent/opt-in/rbac-helm-secrets.yaml` |
| `storageMigration.enabled`, `.groups`, `.crdNames` | get/list/update on the listed API groups, patch CRD status | `deploy/agent/opt-in/rbac-storage-migration.yaml` |
| `customResourceGroups` | list on those groups (custom resource counts, preflight) | the commented rule in `deploy/agent/rbac.yaml` |

Direct delivery and storage migrations also need `commandPublicKey` (the
hub's public key, from the cluster page) and, for SOPS chart secrets, the age
key Secret in the agent's namespace (`sopsAgeKey.existingSecret`, default
`charthouse-sops-age`, mounted optionally). `clusterId` pins the token to its
cluster; `caBundle` adds a private CA for the hub's TLS and for private chart
repositories and OCI registries;
`features.*` turn off what the agent collects. See
[Clusters and the spoke agent](clusters.md).

## Upgrades

```sh
helm upgrade charthouse oci://ghcr.io/astryx-labs/charts/charthouse -n charthouse --version 0.4.1 --reuse-values
```

A chart version moves **all** the hub's images together (API, migrate, web,
renderer, scanner); the `migrate` init container applies pending migrations
before the new API starts. Back up the database first: migrations are
forward-only ([Operations](operations.md#upgrades)). Agents upgrade
separately, at your pace, with their own chart (`helm upgrade
charthouse-agent …`); upgrade the hub first.

### With Flux

```yaml
apiVersion: source.toolkit.fluxcd.io/v1
kind: OCIRepository
metadata:
  name: charthouse
  namespace: charthouse
spec:
  interval: 1h
  url: oci://ghcr.io/astryx-labs/charts/charthouse
  ref: { semver: "0.4.x" }
  verify:
    provider: cosign
    matchOIDCIdentity:
      - issuer: https://token.actions.githubusercontent.com
        subject: ^https://github.com/Astryx-Labs/charthouse/.github/workflows/release.yml@refs/tags/v.*$
---
apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: charthouse
  namespace: charthouse
spec:
  interval: 30m
  chartRef: { kind: OCIRepository, name: charthouse }
  install: { timeout: 10m }
  values:
    publicUrl: https://charthouse.example.com
    secrets: { existingSecret: charthouse-hub }   # SOPS-encrypted beside this file
```

Flux's helm-controller runs real installs and upgrades, so the chart's
`lookup` works and generated secrets are kept. Keep the HelmRelease's chart
name stable: changing it uninstalls and reinstalls the release.

### With Argo CD

Argo CD renders with `helm template`, where `lookup` returns nothing: set
`secrets.existingSecret` (and `signingKey.existingSecret` if you use direct
drivers) so nothing is regenerated on sync. Argo CD runs the owner Job's
`post-install` hook as a PostSync hook on every sync, so use the setup code
instead, or remove `owner.*` after the first sync.

## Images

| Image | Runs | Port | Notes |
| --- | --- | --- | --- |
| `vX.Y.Z` (web) | `bun apps/web/server.js` (Next.js standalone) | 3000 | No database, no secrets |
| `vX.Y.Z-api` | `bun index.js` (bundled API); also `create-owner.js` | 3001 | Distroless FIPS Bun base, user 1001 |
| `vX.Y.Z-migrate` | `bun dist/migrate.js` | none | Applies `packages/db/drizzle`; exits when done |
| `vX.Y.Z-renderer` | `bun index.js` + a pinned, checksum-verified `helm` | 8090 | The only place chart templates run; see [Security](security.md#the-sandboxed-renderer) |
| `vX.Y.Z-scanner` | `bun index.js` + a pinned, checksum-verified `trivy` | 8091 | Image scans against a mirrored Trivy DB |
| `vX.Y.Z-agent` | `/usr/local/bin/charthouse-agent` (one static Go binary) | none (probes on 8080) | Installed in each managed cluster, on `ghcr.io/astryx-labs/debian-fips-base`, user 1001. Helm is linked in as the Helm v4 Go SDK and used only for signed commands on `helm` / `managed` clusters; there is no helm binary. FIPS 140-3 mode, see below |

All are `ghcr.io/astryx-labs/charthouse:<tag>`, built for `linux/amd64` by
`.github/workflows/release.yml`, gated by Trivy, and cosign-signed. To build
them yourself, from the **repository root**:

```sh
docker build -f apps/api/Dockerfile --target runner  -t charthouse-api .
docker build -f apps/api/Dockerfile --target migrate -t charthouse-migrate .
docker build -f apps/web/Dockerfile                  -t charthouse-web .
docker build -f apps/agent-go/Dockerfile             -t charthouse-agent .
docker build -f apps/renderer/Dockerfile             -t charthouse-renderer \
  --build-arg HELM_VERSION=v4.3.3 --build-arg HELM_COMMIT=<commit the tag points at> .
docker build -f apps/scanner/Dockerfile              -t charthouse-scanner \
  --build-arg TRIVY_VERSION=0.77.0 --build-arg TRIVY_COMMIT=<commit the tag points at> \
  --build-arg COSIGN_VERSION=v3.1.7 --build-arg COSIGN_COMMIT=<commit the tag points at> .
```

helm, Trivy and cosign are built from source at the pinned commit with the
digest-pinned Go image (`GO_IMAGE`), plus any dependency bumps the image scan
needs (`HELM_BUMPS`, `TRIVY_BUMPS`, `COSIGN_BUMPS`); `release.yml` pins the
versions and commits.

The base images default to `ghcr.io/astryx-labs/debian-fipsbase-bun` and can
be overridden with the `BUN_IMAGE` / `BUN_DEV_IMAGE` build args. The agent
builds with the official Go image pinned by digest (`GO_IMAGE`) onto
`ghcr.io/astryx-labs/debian-fips-base` (`RUNTIME_IMAGE`).

**The agent's FIPS mode.** The agent is built with Go's native FIPS 140-3
module (`GOFIPS140=v1.0.0`, CGO off, so no OpenSSL) and runs with
`GODEBUG=fips140=on` by default: TLS to the hub and the Kubernetes API, the
signed-command checks (Ed25519, SHA-256) and HMAC fingerprints use the
validated module, and its self-tests run at start. The first log line says
`FIPS 140-3 mode: true`. It is `on`, not `only`: decrypting SOPS chart secrets
needs X25519 and ChaCha20-Poly1305 (age) and AES-GCM with SOPS's 256-bit
nonces, which the module does not approve, so `only` would refuse them.
Clusters that don't use SOPS chart secrets could set `GODEBUG=fips140=only`
through `env` in the agent chart.

## Plain manifests (kustomize)

`deploy/charthouse/` is the same hub as plain manifests, for GitOps repos that
prefer them. Copy it into your GitOps repo, set
the release's image tags (pin digests), and create the Secrets from
`secrets.example.yaml` with real values (SOPS or your secret manager).

| File | What |
| --- | --- |
| `kustomization.yaml` | Namespace `charthouse`; lists the resources below |
| `namespace.yaml` | The namespace, Pod Security `restricted` |
| `api.yaml` | API Deployment with the `migrate` init container, probes on `/ready` and `/health`, the secrets volume; Service on 3001; the API's egress NetworkPolicy |
| `web.yaml` | Web Deployment (`API_URL` points at the API Service); Service on 3000 |
| `renderer.yaml` | The sandboxed renderer: Deployment (read-only root FS, memory-backed `/tmp` with a size limit, no service account token, CPU/memory limits), Service on 8090, and a NetworkPolicy that denies all egress and admits only the API pods |
| `scanner.yaml` | The image scanner: Deployment (one replica, the Trivy DB on a volume), Service on 8091, and a NetworkPolicy admitting only the API pods, egress DNS and HTTPS |
| `secrets.example.yaml` | Placeholder Secrets: **not** in the kustomization |

The renderer and scanner are **part of the base, and the API is configured to
use them** (`RENDERER_URL`, `SCANNER_URL` in `api.yaml`). Their tokens must
match on both sides: the same `RENDERER_TOKEN` in `charthouse-api-env` and
`charthouse-renderer`, the same `SCANNER_TOKEN` in `charthouse-api-env` and
`charthouse-scanner` (`openssl rand -base64 32`). To run without one, remove
its file from `kustomization.yaml` **and** its `*_URL` / `*_TOKEN` from the
API (the API refuses a URL without a token and vice versa).

Upgrading the kustomize base means bumping **all** image tags together:
`-api`, `-migrate`, the web image, `-renderer` and `-scanner`.

Renderer settings: `RENDER_TIMEOUT_MS` (20000), `RENDER_MAX_OUTPUT_BYTES`
(16 MiB), `RENDER_MAX_YAML_BYTES` (2 MiB returned), `RENDER_MAX_ARCHIVE_BYTES`
(20 MiB), `RENDER_MAX_VALUES_BYTES` (1 MiB), `RENDER_CONCURRENCY` (2),
`RENDER_QUEUE` (16). Scanner settings are in the
[configuration reference](configuration.md#image-scanner-appsscanner).
Clusters' Capabilities come from their agents: the Kubernetes version always,
and the served API group/versions once the agent reports `apiResources`
(otherwise the group/versions of its CRDs).

With Flux, reconcile the directory with a Kustomization and SOPS decryption:

```yaml
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: charthouse
  namespace: flux-system
spec:
  interval: 10m
  path: ./apps/charthouse
  prune: true
  wait: true
  sourceRef:
    kind: GitRepository
    name: infrastructure
  decryption:
    provider: sops
    secretRef:
      name: sops-age
```

## Migrations

The `migrate` init container runs before every API pod starts and applies any
pending migration (an advisory lock keeps replicas from migrating at once). It
only needs `DATABASE_URL`. Migrations are forward-only; take a database backup
before upgrading across releases (see [Operations](operations.md)).

## Exposure

- Expose the **web Service** to people (Ingress or Gateway API route, TLS
  terminated there). The web app proxies `/api/auth`, `/api/v1`,
  `/api/openapi.json` and `/api/reference` to the API on its own origin.
- Agents in **other** clusters must reach the API's `/api/agent/*` endpoints,
  and only those. The chart routes them on `publicUrl`'s host, or on
  `agentHubUrl`'s host when that differs; with plain manifests, expose those
  paths yourself and set the web app's `AGENT_HUB_URL` so install instructions
  show the right URL.
- The API's `PUBLIC_URL` is the web app's public origin (CORS, Better Auth
  callbacks, invitation links). The chart sets it from `publicUrl`.

## Secrets layout

Charthouse never stores credentials in its database, only the **name**
(`credentialsRef`) of a secret. The API reads them from files:

```
/var/run/secrets/charthouse/
├── gitops/<credentialsRef>/token                 GitOps repo token (fallback to the GitHub App)
├── oci/<credentialsRef>/username                 registry push credentials
├── oci/<credentialsRef>/password
├── github-app/private-key.pem                    GitHub App private key (GITHUB_APP_PRIVATE_KEY_FILE)
└── command-signing/private-key.pem               direct-driver command signing key (COMMAND_SIGNING_KEY_FILE)
```

The GitHub App key is read on first use and re-read whenever the file
changes (mtime or size), so creating or rotating the `charthouse-github-app`
Secret takes effect without restarting the API (Kubernetes refreshes mounted
Secrets within a minute or so). A missing file means "not configured yet";
the API starts fine without it.

One projected volume builds this tree: in the chart, add Secrets with
`api.secretMounts`; in `api.yaml`, add one `secret` source per repo or
registry. `credentialsRef` must be a DNS-style name (lowercase letters, digits,
`-` and `.`). The base directories can be changed with `GITOPS_SECRETS_DIR` and
`OCI_SECRETS_DIR`.

## First account: the setup code

Sign-up is off. On a fresh install (no user at all) each API replica prints a
**one-time setup code** once at start:

```
[api] No users yet. Open https://charthouse.example.com/setup and enter this one-time setup code: CHS-XXXX-XXXX-XXXX-XXXX
```

```sh
kubectl -n charthouse logs deploy/charthouse-api -c api | grep "setup code"
```

Open `/setup` (sign-in also sends you there while no user exists) and enter
the code with your name, email, password and organization. That creates the
first owner and organization and signs you in. The code has 80 random bits;
only its sha256 is stored (any replica's code works), attempts are
rate-limited per client and in total, and it works **once**: after the first
owner exists, `/setup` never offers the form again and the API refuses every
attempt. `AUTH_ALLOW_SIGNUP` stays `false`; the owner is created server-side
through Better Auth, like an accepted invitation. `GET /api/auth/setup/status`
is public and reveals only `{ needsOwner }`.

Scripted installs skip the code: the chart's `owner.*` values run the
create-owner CLI in a Job, or run it yourself from a machine that can reach
the database:

```sh
DATABASE_URL=... BETTER_AUTH_SECRET=... PUBLIC_URL=https://charthouse.example.com \
  bun run --cwd apps/api auth:create-owner -- --email you@example.com --name "Your Name" --org Platform
```

## The setup wizard

After the first owner, `/setup` walks through the rest, each step ending in a
live check: Git provider (the GitHub App from a manifest, or a token secret),
GitOps repo, first cluster and its delivery driver (with the one-time
bootstrap pull request for Flux and Argo CD, see [GitOps](gitops.md)), the
agent's first report, registries and secrets, and an optional first chart.
Step states come from real data; skipping a step or hiding the wizard is
recorded per organization. Owners and admins land on `/setup` after signing
in until it's complete or hidden; it stays at **Settings → Setup**, and every
step also lives on its normal settings page. Invite everyone else from
**Settings → Members**.
