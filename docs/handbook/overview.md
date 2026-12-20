---
title: Overview and architecture
order: 1
---

# Overview and architecture

Charthouse manages Helm charts and their CustomResourceDefinitions (CRDs) for a
fleet of Kubernetes clusters. It imports and authors charts, records every CRD
revision a chart ships, shows what an upgrade changes, and rolls changes out
to the right clusters through each cluster's delivery driver.

The problem it exists for: **Helm installs a chart's `crds/` once and never
upgrades or deletes them.** Charthouse treats CRDs as first-class, versioned
objects with their own diff and their own delivery path.

## The pieces

| Component | What it is | Where it runs |
| --- | --- | --- |
| **Hub API** (`apps/api`) | Hono on Bun. Serves the app API (oRPC at `/api/rpc`, plain JSON at `/api/v1`), Better Auth at `/api/auth`, agent endpoints at `/api/agent/*`, `/health` and `/ready`. Owns the database. | Your platform cluster, on the cluster network |
| **Web app** (`apps/web`) | Next.js 16. No database access: server components call the API. Proxies `/api/auth`, `/api/v1`, `/api/openapi.json` and `/api/reference` on its own origin, so session cookies are first-party. | Next to the API; the only thing you expose to people |
| **Spoke agent** (`apps/agent-go`, Go) | A small program in each managed cluster, read-only by default. Reads Helm releases, Flux HelmReleases, Argo CD Applications, live CRDs and workload health, and reports them **outbound** to the hub with a per-cluster token. On `helm` / `managed` clusters that opt in, it also runs Helm commands Charthouse signs. | Every managed cluster |
| **Postgres** | Catalog, CRD revisions, fleet inventory, rollouts, policies, auth tables. Extracted chart text lives here. | Managed Postgres or in-cluster |
| **Blob store** | Original chart archives, keyed by sha256. Postgres by default, S3-compatible storage (e.g. SeaweedFS) with `BLOB_STORE=s3`. | Postgres or S3 |

```
               people ──HTTPS──▶  web (Next.js)  ──cluster network──▶  API (Hono/Bun) ──▶ Postgres / S3
                                                                         ▲      │
                       agents report outbound (bearer token)             │      │ branches + PRs
   cluster A: spoke agent ───────────────────────────────────────────────┘      ▼
   cluster B: spoke agent ─────────────────────────────────────────────────▶ GitOps repo (Flux / Argo CD)
```

The hub **never connects into clusters**. Agents connect out to it; GitOps
controllers in each cluster pull from Git as they already do.

## Delivery drivers

Every cluster has a delivery driver. Everything before delivery (catalog, CRD
diff, rollout plan, values, approvals, policies) is the same for every driver;
only the last step differs.

| Driver | How a change reaches the cluster | Status |
| --- | --- | --- |
| `flux` | Charthouse writes a `charthouse/<ref>/wave-<n>` branch to the cluster's GitOps repo and opens a pull request. Merging it is the deploy. | Available |
| `argocd` | Same branch and pull request; the files are a multi-source Argo CD Application. | Available |
| `helm` | The spoke agent server-side applies CRDs, then runs `helm upgrade --install`, from commands Charthouse signs. Needs per-cluster opt-in, an approved plan, signed commands and an audit entry. | Available |
| `managed` | Same opt-in rules and commands as `helm`. Today it behaves exactly like `helm`; the fuller lifecycle the agent is meant to run (health-driven upgrade and rollback on the cluster) isn't built yet. | Available (as `helm`) |

GitOps is the default. **Charthouse never commits to a GitOps repo's base
branch**; it refuses to push it. The PR is the review.

## What lives where in Git

For Flux, a rollout writes:

- a base per chart version, `apps/<chart>/<version>/`: a HelmRelease with
  Helm's CRD handling off, plus the CRDs;
- per cluster, a Kustomize overlay `clusters/<cluster>/<chart>/` with the
  merged values, and `clusters/<cluster>/<chart>.flux.yaml` with two Flux
  Kustomizations: CRDs first (never pruned), then the release (`dependsOn`);
- per cluster, the index `clusters/<cluster>/kustomization.yaml`, which lists
  every `<chart>.flux.yaml` Charthouse delivers to that cluster. Charthouse
  keeps it up to date and merges it with what's already there, so entries you
  add by hand stay.

You point one Flux Kustomization at `clusters/<cluster>` once (see
[GitOps repositories](gitops.md#flux-bootstrap-one-kustomization-per-cluster)).
After that, every chart Charthouse delivers is picked up with no more repo
edits. The index never lists the overlay directories. Each overlay is applied
by its chart's own Flux Kustomization, so each HelmRelease has exactly one
owner. Only the overlays reference the shared `apps/` bases; nothing applies
a base directly.

Bases are pinned to a version, so moving one cluster never moves another.
For Argo CD, a rollout writes one value file per values layer under
`apps/<chart>/values/` and a multi-source Application per cluster: the chart
(`skipCrds`), the CRDs in sync wave -1, and the value files. A repo's
`pathPrefix` is prepended to every path.

## Monorepo

| Path | Package | Rule |
| --- | --- | --- |
| `apps/api` | `api` | Thin handlers: call `@charthouse/domain`, map `DomainError` codes to contract errors. |
| `apps/web` | `web` | No database, no `DATABASE_URL`. |
| `apps/agent-go` | `agent-go` | The spoke agent in Go. Its report contract is a JSON Schema generated from `@charthouse/contracts`; never sends release values. |
| `packages/core` | `@charthouse/core` | Pure functions: chart, CRD, SemVer, rollout and health rules, with tests. |
| `packages/contracts` | `@charthouse/contracts` | The API contract (oRPC + Zod). Client-safe. |
| `packages/domain` | `@charthouse/domain` | Server-only operations over the database. |
| `packages/db` | `@charthouse/db` | Drizzle schema, migrations, migrator. |

## API reference

The whole contract is described as OpenAPI at `/api/openapi.json` and rendered
by Scalar at `/api/reference` (user menu → **API reference**). Every procedure
can be called as plain JSON: `POST /api/v1/<namespace>/<procedure>` with the
input as the body. Calls need a signed-in member of an organization; see
[Authentication](auth.md).
