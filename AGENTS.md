# Charthouse

## What it is

Charthouse manages Helm charts and their CustomResourceDefinitions across
Kubernetes clusters: import charts (Helm repos, packaged archives, later OCI
and Git), author new charts, track every CRD revision a chart ships, show what
an upgrade changes, and eventually deploy those changes to the right clusters.

The core problem it exists for: **Helm never upgrades or deletes CRDs** after
first install. Charthouse treats CRDs as first-class, versioned objects with
their own diff and apply path.

## Monorepo layout

Bun workspaces + Turborepo. One `bun.lock` at the root; install from the root only.

| Path                 | Package                 | Rules |
| -------------------- | ----------------------- | ----- |
| `apps/api`           | `api`                   | Hono on Bun. Owns HTTP: oRPC at `/api/rpc`, `/health`, `/ready`. Handlers stay thin: they call `@charthouse/domain` and map `DomainError` codes to contract errors. |
| `apps/web`           | `web`                   | Next.js 16. **No database access, no `DATABASE_URL`.** Server components call the API through `src/lib/rpc.ts`. **Never `window.confirm`, `alert` or `prompt`** (embedded browsers dismiss them silently): use `ConfirmSubmit` / `useConfirm` from `src/components/confirm-dialog.tsx`. |
| `apps/agent-go`      | `agent-go`              | The spoke agent, in Go (module `github.com/Astryx-Labs/charthouse/apps/agent-go`): runs in each cluster, reads releases and CRDs (read-only), reports to `/api/agent/report` with a per-cluster token. Never sends release values. client-go + the Helm v4 SDK; built with Go's FIPS 140-3 module. The report contract is `schema/agent-contract.schema.json`, generated from `@charthouse/contracts` (`bun run --cwd apps/agent-go schema`; CI checks it is current); signing, digest and fingerprint helpers are checked against vectors from `@charthouse/core` (`testdata/vectors.json`, `bun run --cwd apps/agent-go vectors`). Change the contract, then regenerate both. |
| `apps/renderer`      | `renderer`              | The sandboxed Helm renderer: `POST /render` runs `helm template`, `POST /lint` runs `helm lint` (private temp dir, minimal env, time/output/concurrency limits, no network). Called only by the API (`packages/domain/src/render.ts`) with `RENDERER_TOKEN`. Imports only `@charthouse/core`. |
| `apps/scanner`       | `scanner`               | The image scanner: `POST /scan` runs Trivy on one image pinned by digest (or re-matches a stored SBOM), `POST /db/update` refreshes the mirrored Trivy DB. Private temp dir, minimal env, time/output/concurrency limits, egress to registries only. Called only by the API (`packages/domain/src/scanner-client.ts`) with `SCANNER_TOKEN`; pull credentials per request, never stored. Imports only `@charthouse/core`. |
| `packages/core`      | `@charthouse/core`      | Pure functions only: no DB, no network, no framework. Chart/CRD/SemVer rules and their tests live here. |
| `packages/contracts` | `@charthouse/contracts` | The API contract. Client-safe: `@orpc/contract` + `zod` only. Change the contract first, then the handler. |
| `packages/domain`    | `@charthouse/domain`    | Server-only operations over `@charthouse/db`. Throws `DomainError`, never HTTP errors. |
| `packages/db`        | `@charthouse/db`        | Drizzle schema (`src/schema`), migrations (`drizzle/`), migrator. |

## Commands

- Install: `bun install` (root)
- Everything: `bun run typecheck`, `bun run test`, `bun run build`
- One package: `bunx turbo run test --filter=@charthouse/core`
- Schema change: edit `packages/db/src/schema`, then `bun run db:generate` and commit the new file in `packages/db/drizzle`. CI fails if they disagree.
- Local DB: `docker compose up -d` then `bun run db:migrate`

**Before finishing any change:** typecheck, test and build must pass.

## Rules

- Tenant data is scoped by `organization_id`; every domain read/write takes the org (`(db, orgId, …)`, `packages/domain/src/scope.ts`); cross-org references are NOT_FOUND.
- Never store credentials (kubeconfigs, registry passwords, tokens) in the database. Store a reference (`credentials_ref`, `connection_ref`) to a Kubernetes/SOPS secret.
- Server-side fetches of user-supplied URLs (Helm repos) must keep their timeouts, streamed size caps, http(s)-only scheme check and manually followed, re-checked redirects (`packages/domain/src/helm-repo.ts`; Bun's `fetch` opens `file://`). Every server-side fetch of a user-supplied URL (Helm repos, registries incl. token realms, notification webhooks) defaults to `safeFetch` (`packages/domain/src/safe-fetch.ts`, rules in `packages/core/src/net-address.ts`): each hop's host must resolve to public addresses and the request is pinned to the checked IP; internal hosts only via `CHARTHOUSE_FETCH_ALLOW_PRIVATE`, localhost only outside production. Use it for any new such fetch; never for internal service calls (renderer, scanner, S3).
- Auth is Better Auth on the API (`apps/api/src/auth.ts`, tables in `packages/db/src/schema/auth.ts`), proxied by the web app at `/api/auth`. Every RPC procedure and the archive download require a signed-in member of an organization; keep that guard on anything new. Sign-up stays off by default (invitation only); never weaken that or the session check for convenience.
- Chart secrets (`packages/core/src/secrets.ts`, `sops.ts`): the hub stores External Secrets references and SOPS ciphertext encrypted in the browser to age PUBLIC keys, nothing else. Never accept a plaintext secret or an age private key server-side, and never decrypt on the hub; decryption happens in the cluster (Flux, KSOPS, or the spoke agent).
- Chart archives are untrusted input: keep the limits in `packages/domain/src/archive.ts` (they cover nested subchart archives too, and every gunzip is bounded), never write archive paths to disk.
- Chart content (templates) is evaluated **only** inside the sandboxed renderer (`apps/renderer`): a separate process/container with no network egress, no credentials, no writable storage beyond a private tmpfs, and CPU, memory, wall-time and output limits. The API never renders templates itself, and the renderer never gets secrets or cluster access. It receives the packaged chart (one .tgz file, never extracted by us), merged values and the target's Capabilities (kube version, API resources) and returns manifests.
- Publishing to OCI registries (`packages/domain/src/oci.ts`): published tags are immutable (never overwrite a version with different bytes); push credentials come from a secret named by `credentialsRef`; plain HTTP only for a localhost registry.
- Original archives go to the `BlobStore` (`packages/domain/src/blobs.ts`), keyed by sha256: Postgres by default, S3-compatible (SeaweedFS) with `BLOB_STORE=s3`. S3 credentials come from env (a mounted secret), never the database. Extracted chart text stays in Postgres.
- CRD severity rules live in `packages/core/src/crd.ts` and are covered by tests; change both together.
- Deploys go through a per-cluster **delivery driver**: `flux`, `argocd`, `helm` or `managed`. Everything before delivery (catalog, CRD diff, rollout plan, RBAC, approvals) is driver-agnostic; only the last step differs.
  - GitOps (`flux`, `argocd`) is the default. A push to a GitOps repo's `main` is a deploy, so Charthouse proposes changes on a branch and opens a PR, never commits to `main` directly.
  - Git access is a GitHub App (preferred: short-lived installation tokens scoped to one repo) or a token in a secret named by `credentialsRef`. Never a user's OAuth token, never a token in the database.
  - Direct drivers (`helm`, `managed`) apply through the spoke agent in that cluster. They need explicit opt-in per cluster, an approved plan, signed commands from Charthouse (Ed25519; the agent verifies signature, cluster, expiry and single use before acting), and an audit log entry. With no Git review behind them, Charthouse's RBAC and approvals are the only gate: never weaken them for these drivers.
  - The spoke agent connects outbound to Charthouse (never inbound to clusters). It is read-only unless the cluster uses a direct driver or has opted into a specific write action (e.g. a storage-version migration job). Applying CRDs needs cluster-scoped rights on `customresourcedefinitions`; that is a separate opt-in, shown in the UI.
  - Plans must say before an upgrade when it can't be rolled back (`helm rollback` doesn't revert CRDs, and a storage-version migration can't be undone safely).

## Deployment

Images build on the FIPS Bun base; migrations run in an init container
(`apps/api/Dockerfile` target `migrate`). Installing on Kubernetes (Helm
charts, plain manifests, GitOps) is covered in
[docs/handbook/kubernetes.md](docs/handbook/kubernetes.md).
