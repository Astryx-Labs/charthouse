---
title: Charts and CRDs
order: 9
---

# Charts and CRDs

## Import

**Charts → Import**:

- **From a Helm repository:** the repo URL (`https://…`, with an `index.yaml`)
  and chart name; optionally a version (default: the newest non-prerelease).
- **From an OCI registry:** a chart reference such as
  `oci://ghcr.io/acme/charts/storefront` (the `oci://` is optional) and
  optionally a version. **Load versions** lists the repository's SemVer tags,
  newest first; empty means the newest non-prerelease version.
- **A packaged chart:** a `.tgz` as `helm package` produces.

Git repositories as chart sources, and browsing a repo's index before
importing, are planned.

### OCI registries

Charthouse pulls charts in the format `helm push` (Helm 3.8+) writes: an OCI
image manifest whose config is `application/vnd.cncf.helm.config.v1+json` and
whose single chart layer is `application/vnd.cncf.helm.chart.content.v1.tar+gzip`.
Anything else is refused with a reason: an image index (a multi-platform
container image), a container image, or a chart pushed by the experimental
pre-3.8 format. The chart layer's sha256 must match the manifest, and the chart
inside must have the name and version the reference and tag say.

- **Versions** are the repository's SemVer tags. Helm can't put `+` (build
  metadata) in an OCI tag, so it pushes `1.2.0+build.5` as `1.2.0_build.5`;
  Charthouse reads such tags back as the SemVer version. Other tags (`latest`,
  signatures) are ignored.
- **Public packages** (for example on ghcr.io) pull anonymously.
- **Private registries:** add the registry in
  [Settings → Registries](registries.md) with a `credentialsRef`. An import
  uses the credentials of the organization's registry on the same host (the
  one whose path best matches the reference). Credentials stay in the
  Kubernetes/SOPS secret; nothing is stored with the chart, and nothing is
  logged.
- **Limits:** HTTPS only (plain HTTP only for a registry on localhost); a
  30-second timeout per request; the manifest and each tag-list page at most
  1 MiB, tag lists at most 20 pages and 10,000 tags; the chart layer at most the
  20 MiB archive limit. Registries that redirect blob downloads (ghcr.io sends
  them to `pkg-containers.githubusercontent.com`) are followed for at most 3
  redirects, HTTPS only, and the registry token is never sent to another host.

The chart gets an `oci` source (the registry path above the chart, e.g.
`oci://ghcr.io/acme/charts`), so [source sync](automation.md#source-sync)
imports new tags as they're pushed. The audit log records the reference and
manifest digest of each import. Signature verification (cosign, Notation) is
not done yet.

### Limits

Chart archives are untrusted input. Imports enforce hard limits (shared across
nested subcharts): 20 MiB archive, 2,000 files, 4 MiB per file, 32 MiB in
total, 64 archives, subcharts nested at most 4 deep; every gunzip is bounded.
Nothing from a chart is ever executed or written to disk. Fetching from a
Helm repository has a 30-second timeout and the same size cap.

> Repository URLs and OCI references are fetched server-side, behind the
> SSRF guard: every host (and redirect hop, and chart URL in an index) must
> resolve to a public address. A repo or registry on your private network
> needs `CHARTHOUSE_FETCH_ALLOW_PRIVATE`
> ([security](security.md#outbound-requests-to-user-supplied-urls-ssrf-guard)).

The original archive is kept in the blob store (keyed by sha256); the chart's
text (files, values, CRDs) is extracted into Postgres.

## What a chart page shows

- **Versions** with their CRD change summary against the previous version.
- **Files** of the latest version, `values.yaml`, and **subcharts**: packaged
  `charts/*.tgz` and unpacked `charts/<name>/`, nested, with their CRDs tagged
  by subchart and condition (Helm skips a subchart's CRDs when its condition
  is false).
- **Values** layers and **policy** tabs (see [Values layers](values.md) and
  [Lifecycle](lifecycle.md)).

## CRDs

CRDs are extracted from `crds/` and, best effort without rendering, from
`templates/` (cert-manager and Argo CD style). Each distinct CRD spec becomes a
**revision**. The **CRDs** page lists every CRD with its served and storage
versions and the charts that ship it; a CRD's page shows its revision
history and the diff against the previous revision.

### Severity

Every CRD change is graded (rules and tests in `packages/core/src/crd.ts`):

| Severity | Examples |
| --- | --- |
| **breaking** | A served version removed; a field removed; an enum narrowed; a field became required; the storage version moved; pruning turned on (`x-kubernetes-preserve-unknown-fields` off). |
| **warning** | Validation tightened (`pattern`, `minimum`, `maxLength`, …); CEL rules added; a `default` changed; lossy conversion between served versions; a conversion webhook (ordering constraint). |
| **safe** | Additive changes: new optional fields, new served versions. |

A version that **stops shipping** a CRD is flagged: Helm never deletes CRDs,
so the old one stays in clusters.

### Upgrade paths

When a cluster still stores a CRD version the target chart version stops
serving, a direct upgrade would strand those objects. Charthouse searches the
catalog for a **safe path** through intermediate versions, inserting
storage-version migration steps where needed (fewest breaking hops, then
fewest hops). Use **Plan an upgrade from…** on a version page, or let a
rollout plan suggest it for held-back clusters.

## Author

**Charts → New chart** creates a chart from a template: web service, worker,
CronJob, operator (with CRDs) or library, with optional HTTPRoute, HPA, PDB,
ServiceMonitor and ExternalSecret.

- Each authored chart has **one draft**, edited in a Monaco editor (files and
  values).
- **Lint** on save: Chart.yaml rules, YAML/JSON, CRDs, template braces.
- **Changes** shows added / removed / changed files, the CRD severity and a
  **suggested SemVer bump**.
- **Publish** freezes the draft as the next version (`0.1.0` for the first);
  **Discard** drops it.

Published versions render in the [sandboxed renderer](security.md#the-sandboxed-renderer)
like imported ones: a version page shows the rendered manifests for a chosen
cluster. A chart can also **auto-publish** each new version to registries you
pick in **Settings → Automation** (see [Automation](automation.md#auto-publish)).
Rendering the draft itself and checking values against `values.schema.json`
in the editor aren't built yet.

## Download

Every version downloads as an installable `.tgz` (**Download** on its page,
or `GET /api/charts/versions/<id>/archive` with a session). It is the
original archive, or rebuilt from stored files for older imports (the
`x-charthouse-archive` response header says which).
