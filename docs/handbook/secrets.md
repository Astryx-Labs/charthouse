---
title: Secrets
order: 10.5
---

# Secrets

Values layers never hold secrets (literal credentials are refused). Each
**chart** owns its secrets instead, on the chart's **Secrets** tab:

- **Keys**: the secret keys the chart needs, as KEY names (`MAPBOX_TOKEN`) or
  dotted paths (`auth.password`). A key is also the data key in the Kubernetes
  Secret. Each key says how the chart consumes it:
  - **chart reads the Secret** (`secret` mode): Charthouse sets a non-secret
    value path you name (e.g. `auth.existingSecret`) to the Secret's name.
  - **into Helm values** (`values` mode): the value is merged into the Helm
    values at its value path (default: the key).
- **Scopes**: per environment, label group or cluster (same precedence as
  values layers: environment → label → cluster, the most specific wins), each
  key comes from one of two backends.

Charthouse never sees a secret value and never holds a private key.

## Backends

### External Secrets (ESO)

The scope lists KEY names; the External Secrets Operator in the cluster fetches
them from the secret manager. Charthouse stores the names and naming templates
only, and renders one `ExternalSecret` per release (target Secret
`<release>-secrets`, `creationPolicy: Owner`, `deletionPolicy: Retain`).

Each cluster (or its environment) has a **store reference** (Settings →
Secrets): kind (`SecretStore` by default), name template (default
`{namespace}-secret-store`) and provider. Charthouse references stores, it never
creates them. Template variables: `{chart}`, `{environment}`, `{namespace}`,
`{release}`, `{key}`.

| Provider | Remote name | ExternalSecret |
| --- | --- | --- |
| AWS Secrets Manager | prefix + KEY, prefix default `{chart}/{environment}/` (`storefront/prod/MAPBOX_TOKEN`) | one `dataFrom.find` by regexp `^<prefix>(KEY1\|KEY2)$` with a rewrite to the bare KEY |
| Azure Key Vault | name template, default `{chart}-{environment}-{key}`, lowercased, `_` → `-` (Key Vault names can't hold `/` or `_`) | one `data` entry per KEY |
| Vault, GCP Secret Manager | prefix + KEY | one `data` entry per KEY |

A key pinned to a remote name, property or version always gets its own `data`
entry.

**AWS Secrets Manager (one store per namespace).** Each app namespace has a
`SecretStore` named `<namespace>-secret-store`, provider AWS Secrets Manager with
JWT auth through a service account in that namespace (IRSA or EKS Pod Identity
grants it read access to `<app>/<env>/*`). Register the store reference once
per environment: `SecretStore` / `{namespace}-secret-store` / AWS Secrets Manager.

**Azure Key Vault.** A `SecretStore` (or `ClusterSecretStore`) with the
`azurekv` provider and workload identity: a user-assigned managed identity
federated with the store's service account, granted *Key Vault Secrets User*
on the vault. Register it with provider Azure Key Vault and its name template.

### SOPS (age)

Values are encrypted **in your browser** into a SOPS-encrypted Secret manifest
(`<release>-secrets-<scope>`, only `stringData` encrypted) to the age public
keys of every cluster the scope covers plus the chart's **editors**. The hub
stores and ships the ciphertext; it accepts nothing else (a document with any
plaintext value is refused). The format is sops 3.x (AES-256-GCM per value,
MAC, age-wrapped data key): `sops -d` reads it.

- **Keys**: one age key pair per environment by default (all its clusters share
  it), or per cluster. Create it where it's used (`age-keygen -o key.txt`), keep
  the private key in the cluster, register only the `age1…` public key in
  Settings → Secrets. Pasting a private key is refused.
- **Editing**: without a key you can only replace values (all of a scope's SOPS
  values at once). With an editor key, paste your `AGE-SECRET-KEY-…` on the
  Secrets tab to decrypt in the browser (never sent, never stored, gone when you
  leave), edit, and save: it's encrypted again to the current recipients.
- **Re-encryption**: when a scope's recipients change (a cluster joins the
  environment, a key is rotated, an editor is added), the scope is flagged
  *needs re-encryption* and clusters whose key isn't a recipient are held with
  "Secrets not encrypted for this cluster". The hub can't re-encrypt: an
  editor decrypts and saves again (or values are re-entered).

## Per driver

| Driver | External Secrets | SOPS |
| --- | --- | --- |
| **Flux** | ExternalSecret in the Git change; ESO creates the Secret | encrypted Secret in the Git change; the release's Flux Kustomization gets `decryption: {provider: sops, secretRef: {name: sops-age}}` |
| Flux, values mode | HelmRelease `valuesFrom` the Secret (`valuesKey` = key, `targetPath` = value path). Until ESO has created it, the HelmRelease retries | HelmRelease `valuesFrom` each scope's Secret, in precedence order |
| **Argo CD** | ExternalSecret in Git as an extra Application source; Argo syncs it, ESO creates the Secret. **Secret mode only** | with the cluster flag *Argo CD SOPS plugin*: KSOPS generates the Secrets and helm-secrets reads encrypted values files (`secrets://`). **Held without the flag** (Charthouse only hands SOPS secrets to the agent in signed commands, which Argo CD clusters don't get) |
| Argo CD, values mode | held: Argo CD can't read a Secret into Helm values | held unless the plugin flag is set |
| **Helm / Managed** | the agent applies the ExternalSecret from the signed command; values mode: the agent reads the Secret ESO creates (opt-in *read secrets in-cluster*) and passes it to Helm on stdin | the agent decrypts in-cluster (opt-in *decrypt in-cluster*) and applies the Secret; values mode: the decrypted values go to Helm on stdin |

Flux needs its key once per cluster:

```sh
kubectl -n flux-system create secret generic sops-age --from-file=age.agekey=key.txt
```

### Helm and managed: the agent

On the direct drivers the chart's secrets travel **in the signed
`helm-upgrade` command** (a `secrets` part of the payload, so the Ed25519
signature and the payload digest cover it): the ExternalSecret manifest, and
each applicable scope's SOPS-encrypted Secret manifest byte for byte as the
browser produced it. References and ciphertext only: the hub never has a
plaintext value, and both the hub (before signing) and the agent (before
running) refuse a secrets part with any unencrypted value, a namespace other
than the release's, or more than 1 MiB.

Before running helm, the agent, in the release namespace:

1. decrypts every SOPS document **in memory** with its own age key (pure
   TypeScript, sops 3.x compatible; no `sops` binary). No key, the wrong key or
   a tampered document fails the command **before anything is applied**, and
   helm doesn't run: the target goes `failed` with the reason;
2. server-side applies the ExternalSecret as-is (field manager `charthouse`,
   never forced), then the decrypted Secrets;
3. for values-mode keys, reads each value from its Secret (from memory for
   SOPS; from the API for ESO-created ones, waiting up to a minute for ESO to
   sync) and hands them to helm on **stdin** (`--values -`), after the values
   file so they win.

Plaintext goes only to the Kubernetes API and helm's stdin: never to disk,
never to the agent's logs or the command result (each value, and its base64,
is redacted from everything reported). The age key is read per command from
`SOPS_AGE_KEY_FILE` and never logged or sent; the agent's capability report
says only *whether* one is mounted.

The agent's key lives in the agent's namespace, created by the operator and
never sent to Charthouse (register only its public key in Settings →
Secrets). `deploy/agent/deployment.yaml` mounts it (optional) and sets
`SOPS_AGE_KEY_FILE`:

```sh
kubectl -n charthouse-agent create secret generic charthouse-sops-age --from-file=age.agekey=key.txt
```

RBAC is part of the direct-delivery opt-in
(`deploy/agent/direct/rbac-direct.yaml`, bound per release namespace): the
built-in `admin` role covers Secrets (Helm needs them too), and the
`charthouse-agent-secrets` ClusterRole, bound by a RoleBinding in the same
namespaces, adds `get`/`create`/`patch` on `externalsecrets`. The cluster page
warns when the agent has no age key or predates secrets delivery. The
per-cluster opt-ins *decrypt in-cluster* and *read secrets in-cluster* are in
Settings → Secrets.

## Holds

A rollout target is held, with the reason on the plan, in the values preview
and on the rollout page, the same way for **every driver**, when:

- a declared secret key has no value for the cluster (no scope that covers it
  sets the key, with either backend);
- the scope has External Secrets keys but no store reference covers the
  cluster (or a template needs `{environment}` and the cluster has none);
- a SOPS document isn't encrypted to the cluster's key, or the cluster has no key;
- a SOPS document's namespace isn't the release namespace;
- Helm / Managed need the agent to decrypt and *decrypt in-cluster* is off;
- SOPS on Argo CD without the plugin flag;
- values mode on Argo CD (External Secrets always; SOPS without the plugin flag);
- values mode with External Secrets on Helm / Managed without *read secrets in-cluster*;
- two keys share a value path but come from different Secrets;
- Helm / Managed only, from the agent's capability report: it predates secrets
  delivery, has no age key mounted (SOPS), or lacks RBAC on `externalsecrets`
  in the release namespace.

The plan holds such clusters back; delivery checks again before each wave (a
secret deleted after planning holds the target then). A target held for its
secrets never passes the wave's gate, unlike a direct cluster held because
direct apply is off: fix the cause, then **Redeliver**. A revert isn't held:
it re-applies today's secrets when they're ready, and otherwise relies on the
Secrets already in the cluster.

The Git backup (Settings → Backup) copies keys, External Secrets names and the
SOPS ciphertext, never values.
