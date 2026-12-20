---
title: Security model
order: 16
---

# Security model

## Trust boundaries

| Boundary | Rule |
| --- | --- |
| People → web | HTTPS at your ingress. Every page except sign-in and invitation links needs a session cookie; the app layout re-checks the session with the API. |
| Web → API | Cluster network. The web app has no database access and no secrets; it forwards the session cookie and the API decides. |
| API surfaces | Every RPC procedure (`/api/rpc`, `/api/v1`) and the archive download require a **signed-in member of an organization**; mutating procedures also check the owner/admin role. The OpenAPI document and the Scalar page are public on the API (they describe the contract, no data). |
| Organizations | Data is scoped per organization: charts, CRDs, clusters, rollouts, registries, GitOps repos, image watches, values layers, policies, environments, freezes, notification channels, tokens and the automation log belong to one. A call acts in the caller's active organization (re-checked against membership on every request); another organization's rows are reported as not found, and references across organizations (a rollout of one organization's chart to another's clusters) are refused. Agents act in their cluster's organization, image-watch webhooks in their watch's. Only content-addressed archive blobs and job schedules are shared. |
| Agents → API | Outbound from each cluster, `Bearer` per-cluster token; only its hash is stored, rotatable, revoked at once. Agents can only report and read preflight targets for their own cluster. |
| API → clusters | None. The hub never connects into a cluster. |
| API → Git | Branches and pull requests only; the base branch is never pushed. Only `api.github.com` and allow-listed GitHub Enterprise hosts are called. |

## Credentials

- **Never in the database.** Kubeconfigs, registry passwords, Git tokens and
  keys live in Kubernetes / SOPS secrets; Charthouse stores a reference
  (`credentialsRef`) and reads the mounted file when it needs it.
- Registry secrets are bound to hosts and organizations: credentials only go
  to the registry hosts the secret's `hosts` key lists (default: the
  provider's well-known hosts, none for generic/Harbor), Basic credentials go
  to a token realm only on the registry, the provider's token service or a
  listed host, and `Authorization` never follows a redirect to another
  origin. An `orgs` key limits which organizations may use the secret;
  multi-organization installs must set it. Checked when a registry is saved
  and on every use ([registries](registries.md#where-a-secret-may-be-used-hosts-and-orgs)).
- `BETTER_AUTH_SECRET`, `OIDC_CLIENT_SECRET` and S3 keys come from env backed by a
  secret. The GitHub App private key is read once from a file and kept in
  memory; installation tokens are scoped to one repo, expire within an hour.
- Values layers refuse literal credentials.
- Agent tokens are shown once; agents never send release values, object
  contents, pod names, env, args or logs (image references and digests of
  what pods run are sent: they are not secrets).

## Auth

- Sign-up is off by default; access is by invitation (or the create-owner
  script). Invitation acceptance checks the request origin. SSO only signs in
  existing accounts; it never creates one.
- Cookie-authenticated writes to `/api/rpc` and `/api/v1` need an `Origin`
  (or `Referer`) equal to `PUBLIC_URL` (CSRF guard); API-token calls are exempt.
- `/api/auth` is rate-limited per client address (5 email sign-ins a minute);
  the address is the `X-Forwarded-For` entry the ingress appended
  (`TRUSTED_PROXY_HOPS`), never one the client wrote. Counters are in memory.
- Web pages send a Content-Security-Policy with a per-request nonce (scripts
  only from Next's nonce'd scripts and what they load; the only external
  origins are `cdn.jsdelivr.net` for the Monaco editor and Google Fonts),
  `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff`, a strict
  referrer policy and a minimal `Permissions-Policy` (`apps/web/src/lib/csp.ts`).
- `?next=` after sign-in only ever goes to a path on the same origin.
- With the GitHub App, a repo belongs to the organization that connected it
  first; installation tokens are cached per organization and App.
- A member's chart publish doesn't push to auto-publish registries (pushing is
  owner/admin); deleting a never-published chart by discarding its draft is
  owner/admin.
- Passwords at least 12 characters; OAuth tokens encrypted at rest; sessions
  7 days.
- The drafter of a rollout can't approve it; breaking plans need an
  acknowledgement and two approvers by default. The one exception is an
  organization with a single member (its owner) on GitOps clusters only:
  solo-owner approval, recorded in the audit log ([Rollouts](rollouts.md)).

## Untrusted input

- **Chart archives:** hard limits on files, sizes, archive count and depth
  (nested subcharts included), bounded gunzip; the API never executes
  anything from a chart or writes archive paths to disk. Templates are only
  evaluated by the sandboxed renderer (below).
- **Helm repository URLs:** server-side fetches with timeouts and size caps,
  behind the SSRF guard (below).
- **Registries:** HTTPS only (plain HTTP only on localhost), timeouts, size
  caps; uploads redirected to another host are refused; behind the SSRF guard.
- **Request bodies:** 30 MiB for RPC (chart uploads), 8 MiB for agent reports,
  1 MiB for preflight results, 16 KiB for invitation acceptance.

## Outbound requests to user-supplied URLs (SSRF guard)

Every server-side request to a URL a user supplied, or that a document they
pointed us at contains, goes through one guarded fetch
(`packages/domain/src/safe-fetch.ts`): Helm repo indexes and the chart URLs
inside them, OCI registries (ping, tags, manifests, blobs, the token realm a
registry names, chart import and publishing, image watches), and
notification webhooks (Slack and generic).

- Before each request **and each redirect hop**, the host is resolved and
  every address it resolves to must be public. Refused: loopback
  (127/8, ::1), private (10/8, 172.16/12, 192.168/16), link-local
  (169.254/16, fe80::/10), CGNAT (100.64/10), unique-local (fc00::/7),
  multicast, 0.0.0.0/8, broadcast and other reserved ranges, cloud metadata
  addresses (169.254.169.254, fd00:ec2::254, 100.100.100.200), and the
  IPv4-mapped, NAT64 and 6to4 IPv6 forms of all of those. Literal IPs in any
  notation (`http://2130706433/`, `http://0x7f.1/`, `http://[::ffff:127.0.0.1]/`)
  are classified the same way, and `localhost`, `*.localhost` and
  `metadata.google.internal` are refused by name.
- The request connects to **the address that was checked**: the URL is
  rewritten to that IP with the original `Host` header, and HTTPS
  certificates are verified against the original name. A DNS answer that
  changes between the check and the connection (DNS rebinding) can't steer
  the request elsewhere.
- Outside production (`NODE_ENV` not `production`), `localhost`,
  `127.0.0.1`, `[::1]` and `host.docker.internal` stay reachable for local
  registries and repos.
- **Internal services you trust** (a Helm repo, registry, self-hosted
  webhook receiver on a private network): list them in
  `CHARTHOUSE_FETCH_ALLOW_PRIVATE`, comma-separated host names
  (`charts.corp.example`, `*.corp.example` for subdomains), IPs or CIDRs
  (`10.20.0.0/16`). A refused request says which host and address, and
  names the variable.

Not behind the guard, because their URLs come from the operator's
configuration and not from users: the renderer and scanner
(`RENDERER_URL`, `SCANNER_URL`), the blob store (`S3_ENDPOINT`), security
feeds (`SECURITY_KEV_URL`, `SECURITY_EPSS_URL`), the ECR token exchange (a
fixed AWS host per validated region), and GitHub/GitLab/Gitea API calls,
which only ever go to `api.github.com`, `gitlab.com` or a host listed in
`GITOPS_*_API_HOSTS`. Agents call in to the API; the API never calls them.

The guard is the application layer. In Kubernetes, also restrict the API's
egress with a NetworkPolicy (`deploy/charthouse/api.yaml` has one: DNS,
Postgres, renderer, scanner, S3, and HTTP(S) to public ranges only).

## The sandboxed renderer

Chart templates are chart-supplied logic. Charthouse evaluates them **only**
in the renderer (`apps/renderer`, `deploy/charthouse/renderer.yaml`), never in
the API:

| Control | How |
| --- | --- |
| Separate process and pod | Its own Deployment; the API calls `POST /render` over the cluster network with a shared token (`RENDERER_TOKEN`, a mounted secret). |
| No network | NetworkPolicy: no egress at all (not even DNS); ingress only from the API pods on 8090. Helm runs with no repo config, no registry config, no plugins, no kubeconfig, and never `--dependency-update`. `helm template` has no cluster, so `lookup` returns nothing. |
| No credentials | No service account token, no secrets besides its own token; helm's environment is `PATH`, `HOME` and helm's cache/config dirs inside the render directory, nothing inherited (no proxies, no tokens). |
| No writable storage | Read-only root filesystem; `/tmp` is a memory-backed emptyDir with a size limit. Each render gets a private `mkdtemp` directory (0700) holding the `.tgz` and `values.yaml` (0600), removed afterwards. The chart is never extracted by us. |
| Limits | Wall-clock timeout per render (the whole process group is killed), stdout cap, archive and values size caps, a concurrency limit with a bounded queue (503 when full), container CPU and memory limits, non-root, all capabilities dropped, seccomp `RuntimeDefault`. |
| What it gets and returns | The packaged chart, merged values and the target's Capabilities (Kubernetes version, served API group/versions); it returns manifests. Values layers refuse credentials, so no secret reaches it. |
| What is kept | Renders are cached per organization by (chart digest, release, values digest, Capabilities digest). The cache keeps object identities and parsed objects with **Secret `data`/`stringData` replaced by digests**; the rendered YAML is not stored. Object diffs show only which Secret keys changed. |

Without `RENDERER_URL` the API runs without rendered checks; plans say
"rendering is not configured" and nothing is blocked by it.

## Vulnerabilities: what gets judged

Values override images: a release can run your own rebuild (a FIPS image
instead of the vendor's) or a tag Flux image automation bumped, so a chart
version's default images aren't necessarily what runs. The Vulnerabilities
page, the Overview's posture and charts by risk, the Issues inbox and the
cluster page therefore judge each release by, in order:

| Source | What it is | Used when |
| --- | --- | --- |
| **running** | The images the release's pods run, as its agent reports them (spec image reference + digest from pod status), scanned by digest. Attributed to the release's chart, with the image named. | The agent reported the release's images, at least one is scanned and none is still waiting for its first scan. |
| **pre-deploy** (chart defaults) | The images the chart version deploys with its default values, scanned when it's imported. | The release's running images aren't known yet (older agent, `RUNNING_IMAGES=false`, scan pending). |
| **in-cluster** | Trivy Operator's VulnerabilityReports, if the cluster runs it. | Always, for workloads Charthouse doesn't manage too. |

Each CVE and image is counted once: a pre-deploy or in-cluster finding for
bytes already counted as running isn't listed again. A chart version's
Security tab covers its defaults; when releases of that version run other
images it says so per environment and links to the Vulnerabilities page for
that chart. A newer chart version is only offered as the fix when the
release runs the chart's own image, not an override.

The security-scan job scans running digests the scan cache doesn't have (a
few per minute), pulling `repository@digest` with the organization's
registry credentials for that host (anonymous otherwise). An image whose
reference isn't valid has no repository to pull from and is skipped, with
the reason shown on the cluster page. Scans are cached per digest, so a
Trivy DB update re-matches running images like chart images. Image
references and digests are not secrets; the agent never sends env, args,
commands or anything else from a pod spec.

## Direct drivers

`helm` and `managed` clusters are changed by the agent with no Git review
behind it. They need explicit opt-in per cluster (**Direct apply**, owners and
admins), an approved, running rollout, commands signed by Charthouse and an
audit log entry; Charthouse's RBAC and approvals are the only gate, and are
never weakened for them: every direct plan needs at least one approval, held
direct clusters block the wave until a person skips them, and the drafter's own
approval counts only in single-operator mode (one-member organizations, the
owner's password and the cluster names each time, recorded as
`soloOperator: true`). Applying
CRDs needs cluster-scoped rights on `customresourcedefinitions`, a separate
opt-in (**Apply CRDs**) shown in the UI.

- Commands are queued unsigned and signed (Ed25519, `COMMAND_SIGNING_KEY_FILE`)
  only when the agent leases them: a 15-minute envelope with a fresh nonce,
  leased at most once.
- The agent runs nothing else: `apply-crds`, `helm-upgrade`, `helm-rollback`
  and `helm-uninstall` only. Before running one it checks the signature
  against `COMMAND_PUBLIC_KEY`, the payload digest, that it's for its own
  cluster and organization, expiry, and that the id and nonce were never seen
  (kept in `STATE_DIR`, so a command runs at most once across restarts).
- Helm runs with a minimal environment, a private `HOME`, a timeout, and
  values in a temp file deleted afterwards (secret values never touch disk:
  they go on stdin). Chart secrets arrive as ExternalSecret manifests and SOPS
  ciphertext, decrypted in memory with `SOPS_AGE_KEY_FILE`. Results carry exit
  codes, timings and redacted output tails, never values.
- Every opt-in change and every command's queueing, lease and result is an
  audit entry.

## Third-party assets

The Scalar API reference page and the Monaco editor load their scripts from
`cdn.jsdelivr.net`, so they need browsers that can reach it. Self-hosting
Monaco is planned; Scalar's `cdn` option can point at a self-hosted copy.

## Reporting

Report vulnerabilities privately to the platform team, not in an issue.
