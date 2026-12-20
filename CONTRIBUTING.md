# Contributing to Charthouse

Thanks for your interest in Charthouse. Bug reports, fixes, docs and features
are all welcome. Charthouse is pre-1.0, so open an issue to discuss larger
changes before you start; it saves rework on both sides.

By participating you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
To report a security problem, don't open an issue: see [SECURITY.md](SECURITY.md).

## Licence of contributions

Charthouse is licensed under the [Apache License 2.0](LICENSE). Contributions
are accepted under the same licence (inbound = outbound): by submitting a pull
request you agree that your contribution is licensed under Apache-2.0, as
described in section 5 of the licence. There is no CLA.

## Development setup

You need [Bun](https://bun.sh) (the version in `.bun-version`) and Docker (for
Postgres). The repository is a Bun workspaces + Turborepo monorepo with one
`bun.lock` at the root; always install from the root.

```sh
bun install
cp .env.example .env
docker compose up -d          # Postgres on localhost:55434
bun run db:migrate
bun run --cwd apps/api auth:create-owner -- --email you@example.com --name "Your Name" --org Platform
bun run dev                   # api on :3001, web on :3000
```

UI work without the API or a database: `MOCK_API=1 bun run web dev` serves the
contract from fixtures in `apps/web/src/mocks`.

Read [AGENTS.md](AGENTS.md) before changing code: it describes the layout of the
monorepo and the rules every change must keep (tenant scoping, no credentials in
the database, the sandboxed renderer, untrusted chart archives, delivery
drivers, and so on). The [handbook](docs/handbook/) covers how Charthouse
behaves for its users.

## Making a change

- **Contract first.** API changes start in `packages/contracts` (the oRPC
  contract), then the handler in `apps/api`, then the domain operation in
  `packages/domain`. Handlers stay thin and map `DomainError` codes to contract
  errors.
- **Pure rules in `packages/core`**, with tests next to them. CRD severity rules
  (`packages/core/src/crd.ts`) and their tests change together.
- **Schema changes:** edit `packages/db/src/schema`, run `bun run db:generate`,
  and commit the generated migration in `packages/db/drizzle`. CI fails if the
  schema and the migrations disagree.
- **Every delivery feature works on all drivers** (`flux`, `argocd`, `helm`,
  `managed`), not just one.
- Keep pull requests small and focused, with tests for behaviour changes and
  docs updates in `docs/handbook` when users would notice.

## Before you open a pull request

Typecheck, tests and build must pass at the root:

```sh
bun run typecheck
bun run test
bun run build
```

- Database tests run against a real Postgres: set
  `TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55434/charthouse_test`
  with the compose database running (`bun run test:db` sets it up).
- Chart and renderer integration tests run when `HELM_BIN` points at a helm
  binary: `HELM_BIN=$(which helm) bun run test`.
- One package: `bunx turbo run test --filter=@charthouse/core`.

CI runs the same checks plus a secret scan and a migration check.

## Commit messages

Write a short imperative summary line ("Rollouts: hold releases Charthouse
doesn't deliver"), then a body explaining why when it isn't obvious.
