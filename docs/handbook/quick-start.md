---
title: Quick start (local)
order: 2
---

# Quick start (local)

Run the whole hub on your machine: Postgres in Docker, the API and the web app
from source.

## Prerequisites

- Bun (the version in the root `package.json`, `packageManager`)
- Docker with Compose

## 1. Install and configure

```sh
bun install                 # from the repository root only (one bun.lock)
cp .env.example .env
```

Set `BETTER_AUTH_SECRET` in `.env` to 32+ random characters:

```sh
openssl rand -base64 32
```

The defaults in `.env.example` point the API at the Compose database
(`localhost:55434`) and the web app at the API (`localhost:3001`).

## 2. Database

```sh
docker compose up -d        # Postgres 17 on 127.0.0.1:55434
bun run db:migrate          # applies packages/db/drizzle
```

Optional services (profiles in `compose.yaml`):

| Profile | Service | Use |
| --- | --- | --- |
| `s3` | SeaweedFS on `:8333` | Blob store with `BLOB_STORE=s3` (dev credentials in `compose/seaweedfs-s3.json`) |
| `oci` | `registry:2` on `:5001` | Publish charts to `oci://localhost:5001/charts` (plain HTTP, no auth, localhost only) |

```sh
docker compose --profile s3 --profile oci up -d
```

## 3. First account

Sign-up is off by default. Either start the API and open
`http://localhost:3000/setup` with the one-time setup code it prints
(`[api] No users yet … setup code: CHS-…`), or create the first user and
organization (as owner) from the command line:

```sh
bun run --cwd apps/api auth:create-owner -- --email you@example.com --name "Your Name" --org Platform
```

The password is read from `OWNER_PASSWORD` or asked for (12+ characters); it
is never taken as an argument. Everyone else is invited from
**Settings → Members** (see [Authentication](auth.md)).

## 4. Run

```sh
bun run dev                 # API on :3001, web on :3000
```

Open http://localhost:3000 and sign in.

## 5. Demo data

Import a chart first (**Charts → Import**: a Helm repository URL and chart
name, an OCI reference such as `oci://ghcr.io/stefanprodan/charts/podinfo`, or
a `.tgz`). Then register a small demo fleet whose releases reference
chart versions in your catalog:

```sh
bun run --cwd apps/api dev:seed-fleet
```

Everything lands in the first organization (the owner's); pass `--org <slug>`
for another one. Data is scoped per organization, so other organizations
don't see it.

It registers clusters and ingests agent reports as if each cluster's agent had
reported. Simulate an agent reporting an upgrade (to move a rollout along):

```sh
bun run --cwd apps/api dev:seed-fleet -- --report dev-use1-a=traefik@43.0.0
bun run --cwd apps/api dev:seed-fleet -- --report stg-euw1-a=traefik@43.0.0:failed
bun run --cwd apps/api dev:seed-fleet -- --report stg-euw1-a=traefik@43.0.0:crashloop
```

With `GITOPS_LOCAL_ROOT` set, it also creates a bare repo
(`<root>/infrastructure.git`), registers it as the `infrastructure` GitOps
repo and connects the Flux and Argo CD clusters to it, so rollouts push real
branches you can inspect with `git`. The script refuses to run with
`NODE_ENV=production`.

## A real agent against a fake cluster

`apps/agent-go/dev/fake-cluster.ts` serves a fake Kubernetes API from CRD YAML
files and the releases you list; the Go agent (`apps/agent-go`, Go from its
`go.mod`) reports from it:

```sh
bun apps/agent-go/dev/fake-cluster.ts --crds ./some-crds --release helm:edge/traefik=traefik@43.0.0 &
cd apps/agent-go && CHARTHOUSE_URL=http://localhost:3001 CHARTHOUSE_AGENT_TOKEN=<token> \
  KUBE_API_URL=http://127.0.0.1:18001 go run ./cmd/agent --once
```

The token comes from **Fleet → Register cluster**.

## UI without the API

```sh
MOCK_API=1 bun run web dev
```

serves the contract from fixtures (`apps/web/src/mocks`). For development only;
the web app refuses `MOCK_API` in production.

## Checks

Before finishing any change:

```sh
bun run typecheck && bun run test && bun run build
```
