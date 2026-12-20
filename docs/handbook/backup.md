---
title: Backup
order: 16.5
---

# Backup

Settings → Backup mirrors what lives only in Charthouse to Git: one of the
organization's GitOps repos (a private repo of its own is best), a folder, and
how often. A job writes a snapshot as **one commit on the `charthouse/backup`
branch**, never the base branch and never merged. The branch is replaced by
each run (its history is the history of changes); unchanged data makes no
commit. **Back up now** runs it immediately and shows the result.

## What's in it

```
<folder>/
  README.md
  charts/<chart>/<version>/…        authored charts, unpacked (draft/ is the open draft)
  values/<chart>/<scope>.yaml       values layers, as written
  secrets/<chart>/keys.yaml         secret keys and editors' age public keys
  secrets/<chart>/<scope>.external.yaml   External Secrets KEYs and templates
  secrets/<chart>/<scope>.sops.yaml       SOPS ciphertext, byte for byte
  rollouts/<ref>.json               plan summary, approvals, targets, events
  policy/environments.yaml, freezes.yaml, charts.yaml
  config/clusters.yaml, gitops-repos.yaml, registries.yaml, secrets.yaml
```

No credentials: repos and registries appear with the *names* of their secrets,
age keys are public keys, and secrets are names or ciphertext. Imported charts'
archives aren't copied (re-import them from their source); archives stay in the
blob store.

## Reading it back

Restore is manual for now:

1. Recreate GitOps repos, registries, environments, freezes, age keys and store
   references from `config/` and `policy/`.
2. `helm package charts/<chart>/<version>` and import each archive.
3. Paste values layers from `values/`.
4. Chart secrets: declare the keys from `keys.yaml`; External Secrets scopes from
   the `.external.yaml` files; for SOPS, an editor decrypts the `.sops.yaml`
   (`sops -d` with their age identity) and saves the values again from the
   Secrets tab, which re-encrypts them in the browser.

The GitHub and local providers support the mirror today (GitHub through the
REST API with the repo's token or the GitHub App, `contents: write` only).
