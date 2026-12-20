---
title: Registries
order: 8
---

# Registries

Charthouse talks to OCI registries for three things:

1. **Publishing charts** (available): pushing chart versions in Helm's OCI
   format so Flux and Argo CD can pull them.
2. **Importing charts** (available): pulling charts others pushed, from
   **Charts → Import → OCI registry** and by source sync; see
   [Charts](charts.md#oci-registries). A private registry's pulls use the
   credentials of the registry added here for the same host.
3. **Watching container images** (being added): listing tags and resolving
   digests for [image watches](image-watches.md).

All share one registry client (`packages/domain/src/registry-client.ts`):
the Docker/OCI token handshake, tag listing and digest resolution. HTTPS
only, except a registry on localhost for development; every request times
out and responses are size-capped. Registry hosts, token realms and
redirect targets must resolve to public addresses (localhost is allowed
only outside production); a registry on your private network needs
`CHARTHOUSE_FETCH_ALLOW_PRIVATE`
([security](security.md#outbound-requests-to-user-supplied-urls-ssrf-guard)).

## Chart publishing

**Settings → Registries** (owners and admins) → add a registry:

| Field | Notes |
| --- | --- |
| Name | Unique. |
| URL | `oci://host[:port]/path`, lowercase, e.g. `oci://ghcr.io/acme/charts`. |
| Credentials ref | Name of the secret with push credentials (optional for anonymous registries). |
| Pull secret name | The Secret **in the target clusters** that Flux uses to pull from this registry, if it's private. |

Then publish from a chart version's page (**Publish**). What happens:

- The chart's metadata is pushed as the config blob, the `.tgz` as the single
  layer, then the manifest under the version's tag.
- **Tags are immutable.** Publishing the same bytes again is a no-op; a
  version that already exists with different bytes is refused (publish a new
  version instead).
- Drafts can't be published; publish the draft as a version first.
- Deliveries render Flux `HelmRepository type: oci` (with the pull secret) and
  Argo CD OCI sources from the publication. A rollout plan flags versions that
  aren't published anywhere, and delivery holds them.

Local registry for development: `docker compose --profile oci up -d`, then add
`oci://localhost:5001/charts` (plain HTTP, no auth).

### Credentials

Push credentials live in a secret mounted at
`/var/run/secrets/charthouse/oci/<credentialsRef>/`:

| Key | Value |
| --- | --- |
| `username` | Registry user |
| `password` | Password or token with push rights |

For local development, `OCI_USERNAME_<REF>` / `OCI_PASSWORD_<REF>` work too.
Credentials never pass through the API or the database.

### Where a secret may be used: `hosts` and `orgs`

Two optional, non-secret keys in the same secret bind it:

| Key | Value |
| --- | --- |
| `hosts` | The registry hosts its credentials may be sent to, one per line (or comma-separated). Exact names (`ghcr.io`, `registry.example.com:5000`), or `*.` for any subdomain (`*.registry.example.com`, which doesn't match `registry.example.com` itself). An entry with a port matches only that port. |
| `orgs` | The organizations allowed to use the secret: ids or slugs, one per line (or comma-separated). |

**`hosts`.** Without it, credentials only go to the provider's own
well-known hosts:

| Provider | Default hosts | Token services also allowed |
| --- | --- | --- |
| GitHub Container Registry | `ghcr.io` | `ghcr.io` |
| Docker Hub | `docker.io`, `registry-1.docker.io`, `index.docker.io` | `auth.docker.io` |
| Google Artifact Registry | `*-docker.pkg.dev`, `gcr.io`, `*.gcr.io` | none beyond the registry host itself |
| Amazon ECR | `<account>.dkr.ecr.<region>.amazonaws.com` | none (Basic on the registry) |
| Azure Container Registry | `*.azurecr.io`, `*.azurecr.cn`, `*.azurecr.us` | none beyond the registry host itself |
| Chainguard | `cgr.dev` | `cgr.dev` |
| Quay | `quay.io` | `quay.io` |
| Generic, Harbor | **none**: add `hosts` | |

A registry saved as *Generic* on a well-known host (e.g. `oci://ghcr.io/acme`)
gets that host's provider defaults. Anything else needs `hosts`: a
self-hosted Harbor or generic registry with no `hosts` key gets **no
credentials**, and saving it is refused with a message saying so.

The rule is checked when a registry is saved (a `credentialsRef` whose secret
doesn't allow the registry's host is refused) and again on every use, right
before credentials are sent:

- **Basic** credentials only go to an allowed registry host.
- For a **Bearer** challenge, the username/password only go to a token realm
  on the registry host itself, a known token service of the provider (table
  above) or a host listed in `hosts`; any other realm is refused. Realms must
  be HTTPS (plain HTTP only for a localhost registry). A registry with a
  token service on another host (GitLab: `registry.gitlab.com` with its realm
  on `gitlab.com`) needs both in `hosts`.
- Redirects are followed by Charthouse, not by `fetch`: an `Authorization`
  header never follows a hop to another origin (blob downloads redirected to
  a CDN go there without it), only `http(s)` URLs are followed, and never
  from HTTPS down to HTTP.

**`orgs`.** Without it, any organization on the install may name the secret
in a registry: fine for a single-tenant install. **Multi-organization
installs must set `orgs` on every registry secret.** When it's set, any other
organization is told the secret doesn't exist, both when saving a registry
and on every use (also for registries saved before `orgs` was added).

Example (a Harbor robot for one organization):

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: charthouse-oci-harbor-acme
  namespace: charthouse
type: Opaque
stringData:
  username: "robot$charthouse"
  password: "REPLACE_ME"
  hosts: |
    harbor.example.com
  orgs: |
    acme
```

Mount `hosts` and `orgs` along with the credentials: when the API's projected
volume lists `items`, add them there too (see `deploy/charthouse/api.yaml`). In
development, `OCI_HOSTS_<REF>` and `OCI_ORGS_<REF>` work like the other
fallbacks.

## Container registries per provider

> The secret is named by the registry's `credentialsRef` and mounted under
> `/var/run/secrets/charthouse/oci/<ref>/`. Every provider also takes the
> optional `hosts` and `orgs` keys above.

Providers differ only in how credentials are obtained:

| Provider | Host | Secret keys | Notes |
| --- | --- | --- | --- |
| GitHub Container Registry | `ghcr.io` | `username`, `password` | `password` is a token with `read:packages` (and `write:packages` to publish). |
| Google Artifact Registry | `<region>-docker.pkg.dev` | `key.json` | A service account key; sent as user `_json_key`. Grant the account Artifact Registry Reader (Writer to publish). |
| Azure Container Registry | `<name>.azurecr.io` | `username`, `password` | A service principal (client ID / secret) or a repository-scoped token. |
| Amazon ECR | `<account>.dkr.ecr.<region>.amazonaws.com` | `access_key_id`, `secret_access_key`, optional `session_token` | Exchanged for a registry password with `GetAuthorizationToken`; the IAM principal needs `ecr:GetAuthorizationToken` plus pull (and push) actions on the repositories. |
| Chainguard | `cgr.dev` | `username`, `password` | A pull token (identity and secret). |
| Docker Hub | `registry-1.docker.io` | `username`, `password` | `password` is an access token. Anonymous pulls work for public images but are rate-limited. |

Harbor and Quay use `username` / `password` like GHCR. Harbor (and any
generic registry) also needs `hosts`.
