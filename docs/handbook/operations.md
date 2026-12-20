---
title: Operations
order: 15
---

# Operations

## Health and readiness

| Endpoint | Meaning | Use as |
| --- | --- | --- |
| `GET /health` | The process is up: always `200 {"status":"ok"}`. | Liveness probe |
| `GET /ready` | `200` when the database answers; `503` `database unavailable` when it doesn't, `503` `draining` during shutdown. | Readiness probe |

On `SIGTERM` the API drains: `/ready` turns `503` so the Service stops routing
to it, in-flight requests get 5 seconds to finish, then the server stops and
the database pool closes. Keep `terminationGracePeriodSeconds` above 10 s.

The web app has no health endpoint; probe its port.

The spoke agent serves two probe endpoints on `HEALTH_PORT` (default `8080`,
bound to `0.0.0.0`; `0` turns them off). Nothing else is served there: the
agent has no inbound control surface and still only connects out to the hub.

| Endpoint | Meaning | Use as |
| --- | --- | --- |
| `GET /healthz` | The process is up. | Liveness probe |
| `GET /readyz` | `200` when the hub accepted a report within `READY_AFTER_INTERVALS` (default 3) × `REPORT_INTERVAL_SECONDS`; `503` before the first report or when reports keep failing. | Readiness probe |

`deploy/agent/deployment.yaml` wires both. No Service is needed: only the
kubelet calls them.

## Backups

Two things hold state:

1. **Postgres:** the catalog (charts, versions, files, CRD revisions), fleet
   inventory, rollouts and their activity logs, values layers, policies, and
   the auth tables (users, sessions, organizations, invitations). Back it up
   with your usual tooling: managed snapshots with point-in-time recovery, or
   `pg_dump`:

   ```sh
   pg_dump --format=custom --file=charthouse-$(date +%F).dump "$DATABASE_URL"
   pg_restore --clean --if-exists --dbname="$DATABASE_URL" charthouse-2026-01-01.dump
   ```

   With `BLOB_STORE=postgres` (the default) the original chart archives are in
   Postgres too, so the dump is complete.
2. **The blob store** with `BLOB_STORE=s3`: original archives, keyed by their
   sha256 and never modified. Replicate or back up the bucket (e.g. SeaweedFS
   replication, or `aws s3 sync` / `rclone sync` to another bucket). Restore
   the bucket and the database from the same point in time.

Not in either: secrets (they live in your secret manager / SOPS files) and
GitOps history (it's in Git). Back up `BETTER_AUTH_SECRET` with your secrets:
without it, sessions and encrypted OAuth tokens can't be read.

Charthouse also writes a **Git backup mirror** of what lives only in it
(authored charts and drafts, values layers, secret references and SOPS
ciphertext, rollout history, policy and config without credentials) to a
`charthouse/backup` branch of one of your GitOps repos. See
[Backup to Git](backup.md). GitHub and local repos only for now; GitLab and
Gitea aren't supported yet.

## Metrics

The API serves Prometheus metrics at `GET /metrics` (text format) when
`METRICS_TOKEN` is set, to callers presenting `Authorization: Bearer <METRICS_TOKEN>`.
Without the variable the endpoint is `404`. The web app never proxies it, so
it is only reachable on the cluster network (the API's Service).

```yaml
# Prometheus scrape config (or the equivalent ServiceMonitor with a bearer token secret)
- job_name: charthouse-api
  metrics_path: /metrics
  authorization: { type: Bearer, credentials_file: /etc/prometheus/secrets/charthouse-metrics/token }
  static_configs: [{ targets: ["charthouse-api.charthouse.svc:3001"] }]
```

| Metric | Labels | What |
| --- | --- | --- |
| `process_cpu_seconds_total`, `process_resident_memory_bytes`, `process_heap_bytes`, `process_start_time_seconds` | | Runtime basics |
| `charthouse_build_info` | `version` | Always 1; the hub version |
| `charthouse_http_requests_total`, `charthouse_http_request_duration_seconds` | `group` (rpc, v1, agent, auth, stream, hooks, download, docs, probe, metrics, other), `method`, `status` | HTTP traffic |
| `charthouse_job_runs_total`, `charthouse_job_duration_seconds` | `job`, `status` | Periodic jobs run on this replica |
| `charthouse_agent_reports_total` | `result` (ok, invalid, unauthorized) | Agent reports received |
| `charthouse_notifications_total` | `result` (sent, retrying, failed) | Notification delivery attempts |
| `charthouse_rollouts` | `state` | Rollouts by state |
| `charthouse_scan_queue_depth` | `kind` (chart_version, image) | Scan work waiting |
| `charthouse_notification_outbox` | `status` | Deliveries in the outbox |
| `charthouse_clusters` | `agent` (reporting, silent, never) | Agent states |

Metrics are installation-wide: no organization, cluster or user labels. The
database gauges are read at scrape time (cached 15 s). Job counters only count
runs on the replica that took the job's lock, so sum them across replicas.

## Data retention

A daily `retention` job (Settings → Automation; one replica runs it) keeps the
database from growing without bound. Windows are API environment variables
([configuration](configuration.md)); `0` keeps that data forever.

| Data | Default | Removed |
| --- | --- | --- |
| Rollout history | 180 days | Events and finished agent commands (with their results) of rollouts that ended (done or aborted) that long ago; finished commands with no rollout. The rollout itself, its targets and approvals stay. |
| Image scans | 90 days | Scans (and findings) of digests no chart version deploys and no release runs any more: the image moved on and its new digest has its own scan. |
| Issue snapshots | 90 days | The Overview's daily trend rows. |
| Audit log | kept | `audit_events` and `command_audit`, only when `RETENTION_AUDIT_DAYS` is set. |
| Notification outbox | 30 days | Sent or given-up deliveries (the notifications job, unchanged). |

Never removed: anything of a rollout that is planned, approved, running or
paused; a command another queued command depends on; the scan of an image a
release runs now or a chart version deploys.

**Blob garbage collection.** Original archives no chart version references
(an import that failed after storing its archive, a deleted chart) are
collected from the blob store (Postgres or S3). A blob is deleted only after
it has stayed unreferenced for 7 days and was stored over 7 days ago, and its
reference is checked again right before the delete. `RETENTION_BLOB_GC`
defaults to `dry-run`: the job logs `[retention] blob GC dry run: would delete …`
and the count shows on Settings → Automation. Review it, then set `delete`.

## Upgrades

1. Back up the database.
2. Roll out **all** the hub's images of the new release together: `-api`,
   `-migrate`, the web image, `-renderer` and `-scanner` (pin digests). With the
   Helm chart, `helm upgrade` to the new chart version does this (a chart
   version runs its own release's images). The `migrate` init container
   applies pending migrations before the new API starts.
3. Migrations are forward-only. To go back, restore the backup taken in step 1
   and deploy the previous images.

During a rolling update, old API pods keep serving while new ones migrate and
start, so for a short time the previous release runs against the new schema.
If you write migrations, keep them additive within a release.

Upgrading to the release that scopes data per organization: create the owner
first if the installation has none (`auth:create-owner`). Its migration
assigns every existing chart, cluster, rollout, registry, repo, environment
and freeze to the oldest organization, and stops with an explanation if data
exists but no organization does.

Agents are independent: upgrade them at your pace (see below).

### Versions

Every release image has the release tag compiled in (the `VERSION` build arg
in each Dockerfile, set from the tag by `.github/workflows/release.yml`):
the API reports it as the hub version (Settings, the Topology hub card, the
`system.version` procedure) and each agent sends its own with every report.
Local builds report `<package version>-dev` and are never compared.

### Upgrading agents

Agents upgrade by their image only: bump `ghcr.io/astryx-labs/charthouse:vX.Y.Z-agent`
in the cluster's manifests (pin the digest). The token, RBAC, opt-ins and the
`charthouse-agent` Secret stay as they are. With Flux image automation, an
`ImagePolicy` that follows the `-agent` tags (as production does for the
hub's images) keeps every cluster on the latest release:

```yaml
apiVersion: image.toolkit.fluxcd.io/v1beta2
kind: ImagePolicy
metadata: { name: charthouse-agent, namespace: flux-system }
spec:
  imageRepositoryRef: { name: charthouse }
  filterTags: { pattern: '^v(?P<version>[0-9]+\.[0-9]+\.[0-9]+)-agent$', extract: '$version' }
  policy: { semver: { range: '>=0.0.0' } }
```

Older agents keep working; features that need new facts (e.g. workload health)
report `unknown` until the agent is upgraded. Charthouse flags skew on the
cluster page, the Fleet list and the Topology map, and raises an
**Agent version** issue when an agent is **more than one minor version behind**
the hub, or **newer** than it (upgrade the hub first, then agents). Upgrade the
hub before agents, and keep agents within one minor version of it.

On helm/managed clusters, let queued signed commands finish (or expire) before
restarting the agent; executed command ids are remembered in `STATE_DIR`.

## Scaling

- **API:** stateless; run 2+ replicas behind the Service. Each replica has
  its own Postgres pool, so size Postgres `max_connections` accordingly.
  Request bodies are capped at 30 MiB (chart uploads), agent reports at 8 MiB.
- **Web:** stateless; 2+ replicas.
- **Postgres:** the main load is agent reports (one per cluster per
  `REPORT_INTERVAL_SECONDS`). Each report writes only the sections that
  changed (releases, CRDs, trees, images, API resources, vulnerabilities);
  an unchanged report updates one row. Each API replica applies at most 4
  reports at once and answers the rest `429` + `Retry-After`
  (`charthouse_agent_reports_total{result="busy"}`); agents back off and
  retry. Raise the interval for very large fleets.
- **Issues:** the sidebar badge, search, Overview and Issues page read a
  per-organization snapshot (`issue_cache`) that the `issue-cache` job
  re-derives every minute, and within ~15 s of a changed report or rollout
  event.
- **Agents:** one replica per cluster is enough.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| API exits at start with `Invalid environment` | The listed variables; e.g. `BETTER_AUTH_SECRET` shorter than 32, only some `OIDC_*` set, `BLOB_STORE=s3` without `S3_*`, `GITOPS_LOCAL_ROOT` in production. |
| `/ready` is `503 database unavailable` | `DATABASE_URL`, network policy to Postgres, credentials. |
| Signed in but "not a member of an organization" | The user has no membership: invite them to the organization. |
| Sign-in or invitation acceptance fails with an origin error | `PUBLIC_URL` must be exactly the web app's public origin (scheme, host, port). |
| A cluster shows no reports | Agent logs; `CHARTHOUSE_URL` reachable from the cluster; token rotated? (`401 Unknown or revoked agent token`). |
| CRDs show "not counted" | Add the CRD's group to the agent's opt-in RBAC rule. |
| Health stays `unknown` | `WORKLOAD_HEALTH=false`, missing workload RBAC, or an old agent. |
| Rollout targets held: "no GitOps repo" | Assign a repo to the cluster (Settings → GitOps repos), then **Redeliver**. |
| GitOps check: "The GitHub App isn't installed on …" | Install the App on that repository. |
| GitOps check: "can read the repo but not push branches" | The token needs Contents: read and write. |
| Publishing: "not allowed (401/403)" | Registry credentials in the secret, and push rights. |
| Publishing: "already exists with different content" | Tags are immutable: publish a new version. |
| Advance refused: "Wave N is baking" | Wait for the bake time shown. |

API errors carry a code (`UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`,
`INVALID_CHART`, `SOURCE_UNREACHABLE`, `CONFLICT`) and a message; the API
logs unexpected errors with an `[rpc]` or `[v1]` prefix.
