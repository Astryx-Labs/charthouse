## What and why

<!-- What does this change, and why? Link the issue it closes (Closes #123). -->

## How it was tested

<!-- Tests added or updated; manual checks (UI, agent, a real cluster). -->

## Checklist

- [ ] `bun run typecheck`, `bun run test` and `bun run build` pass at the root
- [ ] Contract changed first (`packages/contracts`), then the handler and domain
- [ ] Schema changes come with the generated migration (`bun run db:generate`)
- [ ] Delivery changes work on every driver (`flux`, `argocd`, `helm`, `managed`)
- [ ] The rules in `AGENTS.md` still hold (tenant scoping, no credentials in the database, sandboxed rendering)
- [ ] User-facing changes are documented in `docs/handbook` and noted in `CHANGELOG.md`

By opening this pull request I agree that my contribution is licensed under the Apache License 2.0.
