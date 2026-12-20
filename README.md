# Charthouse

Helm chart and CRD management for Kubernetes clusters.

> **Status: pre-1.0.** Charthouse is under active development. Minor releases
> may change the API, the database schema (migrations run automatically) and
> configuration; read the [changelog](CHANGELOG.md) before upgrading.

Building charts by hand is fine. Keeping a dozen of them versioned, updated
and deployed is not, and CRDs are worse: Helm installs a chart's `crds/` once
and then **never upgrades or deletes them**. Charthouse is the place where
charts and their CRDs live as versioned objects, so you can:

- **Import charts** from a Helm repository, an OCI registry or a packaged `.tgz` (Git sources next)
- **Author charts** in Charthouse, publish new versions and push them to OCI registries
- **Track every CRD revision** a chart ships and see exactly what an upgrade changes:
  safe, warning or breaking (removed fields, narrowed enums, storage version moves, ...)
- **Deploy** chart and CRD changes across a fleet in waves, through each cluster's delivery driver: Flux or Argo CD pull requests by default, or signed Helm commands run by the in-cluster agent (`helm`; `managed` behaves like `helm` for now)
- **Catch drift**: releases that no longer match what Charthouse delivered (version moved, values changed, edited in Git, objects edited, paused or out of sync), with Restore, Accept or Snooze
- **Secure what runs**: image vulnerability scans (Trivy), misconfigurations in rendered charts, and cosign signature verification with Off / Warn / Require per environment, enforced at rollout time and optionally in the cluster

## Screenshots

![Overview: fleet posture across security and chart health](docs/images/overview.png)

| | |
| --- | --- |
| ![A CRD's revisions and what an upgrade changes](docs/images/crd.png) | ![A rollout with signature gates per wave](docs/images/rollout.png) |
| **CRDs**: every revision a chart ships, and whether an upgrade is safe, a warning or breaking. | **Rollouts**: wave by wave through each cluster's driver, with approvals and signature gates. |
| ![Release drift across the fleet](docs/images/drift.png) | ![A cluster's overview](docs/images/cluster.png) |
| **Drift**: releases that no longer match what Charthouse delivered, on every driver. | **Clusters**: releases, CRDs, upgrades and vulnerabilities on one page. |
| ![Topology: clusters by environment and driver](docs/images/topology.png) | |
| **Topology**: which clusters serve which environment, and how charts reach them. | |

Screenshots use the sample data the web app serves with `MOCK_API=1`.

## Stack

The stack:

| Path                 | Package                 | What |
| -------------------- | ----------------------- | ---- |
| `apps/api`           | `api`                   | Hono on Bun serving the oRPC procedures; health and readiness. |
| `apps/web`           | `web`                   | Next.js 16 + Tailwind 4. No database: all data comes from the API. |
| `apps/agent-go`      | `agent-go`              | The spoke agent, in Go (client-go, the Helm v4 SDK; FIPS 140-3 mode): runs in each cluster, reports releases and CRDs outbound; applies signed commands on `helm` / `managed` clusters. The released `-agent` image. |
| `apps/renderer`      | `renderer`              | The sandboxed Helm renderer (`helm template`, no network). |
| `apps/scanner`       | `scanner`               | The image scanner (Trivy on images pinned by digest). |
| `packages/core`      | `@charthouse/core`      | Pure rules: Chart.yaml validation, SemVer, manifest splitting, **CRD extraction and diff**. |
| `packages/contracts` | `@charthouse/contracts` | oRPC contract (Zod schemas, typed errors). Client-safe. |
| `packages/domain`    | `@charthouse/domain`    | Server-only operations over the DB: imports, CRD tracking, rollouts, GitOps writers, agent commands. |
| `packages/db`        | `@charthouse/db`        | Drizzle schema, Drizzle Kit migrations, the migrator. |
| `packages/tsconfig`  | `@charthouse/tsconfig`  | Shared TypeScript settings. |

Bun workspaces + Turborepo, Postgres 17, Docker images on the FIPS Bun base.

## Try it

From the published images, with nothing to build or configure (development secrets, `127.0.0.1` only):

```sh
docker compose -f compose.full.yaml up -d                     # Postgres, API, web, renderer
docker compose -f compose.full.yaml --profile scanner up -d   # ... plus the image scanner
docker compose -f compose.full.yaml logs api | grep "setup code"
open http://localhost:3000/setup
```

`CHARTHOUSE_VERSION=v0.3.33` picks the release. `docker compose -f compose.full.yaml down -v` removes it all.

On Kubernetes, one command (bundled Postgres, generated secrets, renderer, scanner, an Ingress for `publicUrl`):

```sh
helm install charthouse oci://ghcr.io/astryx-labs/charts/charthouse \
  --namespace charthouse --create-namespace \
  --set publicUrl=https://charthouse.example.com
```

`--set profile=small` for small clusters; `--set signingKey.generate=true` for Helm or agent-managed delivery.
The enterprise values (external Postgres, S3, OIDC, CA bundle, mirrors, internal endpoints) and the agent chart
are in the [Kubernetes handbook](docs/handbook/kubernetes.md).

## Getting started (development)

```sh
bun install
cp .env.example .env
docker compose up -d          # Postgres on localhost:55434
bun run db:migrate
# First account (sign-up is off by default; the password is asked for, or OWNER_PASSWORD):
bun run --cwd apps/api auth:create-owner -- --email you@example.com --name "Your Name" --org Platform
bun run dev                   # api on :3001, web on :3000
```

UI work without the API or a database: `MOCK_API=1 bun run web dev` serves the
contract from fixtures (`apps/web/src/mocks`). The web app has light, dark and system themes (switcher in the header,
stored in the `theme` cookie).

Import a chart (from the web app, or with curl and your session cookie: the API requires a signed-in member):

```sh
# from a Helm repository
curl -s localhost:3001/api/rpc/charts/importFromRepo -H 'content-type: application/json' -H "cookie: $CHARTHOUSE_COOKIE" \
  -d '{"json":{"repoUrl":"https://charts.jetstack.io","chart":"cert-manager"}}'

# from a packaged chart
curl -s localhost:3001/api/rpc/charts/importArchive -H 'content-type: application/json' -H "cookie: $CHARTHOUSE_COOKIE" \
  -d "{\"json\":{\"filename\":\"my-chart-1.0.0.tgz\",\"base64\":\"$(base64 -w0 my-chart-1.0.0.tgz)\"}}"
```

## Checks

```sh
bun run typecheck && bun run test && bun run build
```

See [docs/roadmap.md](docs/roadmap.md) for what comes next.

## Documentation

- Handbook: [docs/handbook/](docs/handbook/) (installing, configuration, clusters, GitOps, rollouts, operations, security), also rendered in the web app at `/docs`.
- API reference: `/api/reference` (Scalar) over the OpenAPI document at `/api/openapi.json`; every procedure is callable as plain JSON at `POST /api/v1/<namespace>/<procedure>`.
- Helm charts: [charts/charthouse/](charts/charthouse/) (hub) and [charts/charthouse-agent/](charts/charthouse-agent/) (spoke agent), published to `oci://ghcr.io/astryx-labs/charts`. Plain manifests (kustomize): [deploy/charthouse/](deploy/charthouse/), [deploy/agent/](deploy/agent/).

## Clusters (spoke agent)

Register a cluster under **Fleet → Register cluster** (owners and admins). You
get an agent token once; install the agent with it (`charts/charthouse-agent` or `deploy/agent/`, read-only
RBAC) and the cluster's releases and live CRDs show up within a minute, with
CRD drift against what each chart version ships.

Try it without a cluster: `apps/agent-go/dev/fake-cluster.ts` serves a fake
Kubernetes API from CRD YAML files and the releases you list:

```sh
bun apps/agent-go/dev/fake-cluster.ts --crds ./some-crds --release helm:edge/traefik=traefik@43.0.0 &
cd apps/agent-go && CHARTHOUSE_URL=http://localhost:3001 CHARTHOUSE_AGENT_TOKEN=<token> \
  KUBE_API_URL=http://127.0.0.1:18001 go run ./cmd/agent --once
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md).
Report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

Copyright 2026 Astryx Labs. Licensed under the [Apache License, Version 2.0](LICENSE);
see [NOTICE](NOTICE) for third-party attributions.
