---
title: Rollouts
order: 11
---

# Rollouts

A rollout moves one chart to one version across a slice of the fleet, in
waves, through each cluster's delivery driver.

## Plan

**Rollouts → New rollout**: pick a chart, a target version and the targets.
The plan is computed without being stored (`rollouts.plan`) until you create
it.

### Targeting

| Option | Effect |
| --- | --- |
| Environments | Any of these environments (none: all). |
| Driver | Only clusters with this driver. |
| Label | `key=value`. |
| Clusters | Hand-picked clusters. |

Clusters in the slice that don't run the chart are counted, not targeted,
unless you ask to [install it there](#first-install). Clusters already on the
target version and downgrades are left out.

### First install

When some clusters in the slice don't run the chart, the plan page offers
**Install where it isn't running**: tick it and give a namespace and a release
name (the release name defaults to the chart's name). Both are Kubernetes
names: the namespace a DNS-1123 label (lowercase letters, digits and dashes, at
most 63 characters), the release name at most 53 characters. They are kept in
the page's URL like the other plan fields and saved with the plan
(`rollouts.plan` / `rollouts.create` take `install: { namespace, releaseName }`).

Those clusters become **install targets**: the targets table shows them as
*new install*, in the same waves, approvals and delivery as the upgrades.

- **Path and severity.** Installs get their own *new install* path. Every CRD
  the version ships counts as added, and new CRDs aren't destructive, so an
  install alone is `safe` and needs the usual approvals.
- **The namespace must exist.** Charthouse creates the release, never the
  namespace: namespaces are platform-owned. The Flux HelmRelease has no
  `install.createNamespace`, the Argo CD Application no `CreateNamespace`, and
  the agent runs `helm upgrade --install` without `--create-namespace`. If the
  namespace is missing, the install fails and the target goes `failed`.
- **Held back:** a cluster where another chart's release already has that
  namespace/name (installing there would replace it), plus the usual holds
  (stored CRD versions the version doesn't serve, values that fail
  `values.schema.json`, policy, rendered checks).
- **Delivery** is the same as an upgrade's: for Flux, the version's release
  base under `apps/<chart>/<version>/release/`, the cluster overlay with the
  install's namespace and name, `clusters/<cluster>/<chart>.flux.yaml`, and the
  entry in the cluster index; for direct drivers, `helm upgrade --install`
  through the agent.
- **Health:** an install is healthy once the cluster's agent reports the
  release at that namespace/name on the target version.
- **Not revertable.** A revert never removes a release, so *Revert wave* skips
  install targets with a note. To take one off, plan a
  [removal](#removing-a-release).

Without the checkbox nothing changes: clusters that don't run the chart are
only counted.

### Wave strategies

| Strategy | Waves |
| --- | --- |
| `environments` (default) | A canary (one cluster from the least critical environment), then one wave per environment, least critical first. A production environment with more than 25 clusters is split by region. |
| `canary` | One canary cluster, then everything else together. |
| `single` | Every cluster in one wave. |
| `each` | One cluster per wave, least critical first. |

Environment order comes from the [environment pipeline](lifecycle.md), or by
name (`dev` → `test`/`qa` → `staging` → `preprod`/`uat` → `prod`; unknown
names sit between staging and prod).

### What the plan tells you

- **Upgrade paths** by starting version, each with its graded CRD changes and
  CRDs the new version stops shipping.
- **Irreversible steps**, before you start: `helm rollback` doesn't revert
  CRDs, and a storage-version migration can't be undone safely.
- **Held-back clusters** and why: stored CRD versions the target stops serving
  (with the suggested [safe upgrade path](charts.md#upgrade-paths)); merged
  values that fail the new `values.schema.json`; policy holds (driver not
  allowed in that environment, version policy); no GitOps repo; **chart
  secrets** that can't reach the cluster (a declared key with no value for it,
  no age key or ExternalSecrets store, ...: see [Secrets](secrets.md#holds)),
  the same for every driver.
- **How secrets arrive** per cluster: in the Git change (Flux, Argo CD), or
  applied by the agent before `helm upgrade` (Helm, managed).
- **Values changes** per cluster.
- A **rollback table** per wave: reversible, reversible with CRDs staying, or
  irreversible (roll forward only).
- The files each cluster's driver will receive.

## Rendered checks and object diff

With the sandboxed renderer configured ([Installing on Kubernetes](kubernetes.md#rendering-optional-recommended)),
every target cluster's release is rendered twice: the version it runs now
and the target version, each with that version's defaults plus the cluster's
values layers, against the cluster's Capabilities (Kubernetes version, served
APIs). Clusters with identical inputs share one cached render.

- **Removed APIs**: an object whose `apiVersion` the cluster's Kubernetes
  version no longer serves (`extensions/v1beta1` Ingress on 1.22+,
  `policy/v1beta1` on 1.25+, `autoscaling/v2beta2` on 1.26+,
  `flowcontrol…/v1beta2` on 1.29+, …) **holds that cluster**. Deprecated
  APIs still served there are listed as a note. When the agent reports the
  cluster's API resources, anything it doesn't serve holds too.
- **Ownership conflicts**: another release on the cluster whose last render
  has the same kind/namespace/name holds the cluster (Helm would refuse).
- **Dependencies**: a kind whose CRD another chart in the catalog ships
  ("billing-api renders Certificate (cert-manager.io/v1): cert-manager must
  be installed first") holds a cluster that doesn't have that CRD.
- **A target version that doesn't render** with a cluster's values holds it.
- **Objects** column in the waves table: added / removed / changed objects,
  expanding to field changes (`spec.template.spec.containers[app].image`),
  containers, env and ports matched by name. Chart-version labels and
  `checksum/*` annotations count as "metadata only"; Secret values are never
  shown, only which keys changed.

Renderer problems (not configured, down, over its limits) never hold a
cluster; the plan says what couldn't be checked. Chart version pages show the
rendered manifests for a chosen cluster and the chart's derived dependencies.

## Locks

Only **one active rollout per (cluster, release)**, and CRDs shared between
charts count too. A plan that overlaps an active rollout is refused, unless you
**supersede** it, which is only allowed while the other rollout hasn't
delivered anything.

## Approvals

Charthouse enforces approvals for every driver; with no Git review behind the
direct drivers, these are the only gate.

- Breaking plans need an **acknowledgement** of the breaking CRD changes.
- Default approvals: **two** for breaking plans, **one** otherwise. The
  [environment pipeline](lifecycle.md) can override this per environment
  (a breaking plan always adds one to an override); a plan needing zero
  approvals is ready to start at once. A plan with any `helm` or `managed`
  cluster always needs at least one ("Direct delivery needs at least one
  approval"), and never starts without a person's approval.
- Owners and admins approve. **The drafter never approves their own plan.**
  One exception, **solo-owner approval**: in an organization whose only member
  is its owner, that owner may approve a plan they drafted, and the one approval
  stands in for every approval the plan requires (there is nobody else to ask).
  It applies only to plans whose clusters all use GitOps drivers (Flux, Argo CD),
  where the pull request is a second review. Never through an API token, and it
  stops applying as soon as a second member joins. The rollout's events and the
  audit log record it as a solo-owner approval. For `helm` or `managed`
  clusters only in **single-operator mode** (Settings → Members, see
  [Clusters](clusters.md#opt-in-direct-delivery-helm-managed)), with the
  owner's password and the cluster names typed for each approval.
- A wave passes its gate when every cluster is healthy. A **held** cluster (on
  any driver) blocks it until it's re-delivered or a person chooses **Skip held
  clusters in wave N**: skipped clusters never get the change, the skip is
  recorded on the rollout and in the audit log, and the rollout ends **done
  with skipped clusters**. Auto-advance never skips.
- Every step is recorded in the rollout's activity log.

## Policies

At plan time, and again before each wave, Charthouse checks change freezes,
promotion evidence, allowed drivers, fleet version policy and approvals (see
[Lifecycle](lifecycle.md)). The check runs per wave, so targeting can't be
used to skip promotion.

## Delivery

**Start** an approved rollout, then **Advance** it past each gate.

- **Flux / Argo CD:** each wave's files go to a `charthouse/<ref>/wave-<n>`
  branch with one pull request per repo per wave. Merge it to deploy. Hand
  edits in the repo are three-way merged; conflicts hold the cluster. For
  Flux, the same pull request adds the chart's `<chart>.flux.yaml` to the
  cluster's index `clusters/<cluster>/kustomization.yaml`. This is merged with
  what's on the base branch, so other entries stay. One bootstrap
  Kustomization per cluster then picks the chart up (see
  [GitOps repositories](gitops.md#flux-bootstrap-one-kustomization-per-cluster)).
- **Helm / managed:** the spoke agent applies signed commands: `apply-crds`
  (when the version ships CRDs and **Apply CRDs** is on), then
  `helm upgrade --install`. The chart's secrets travel in the same signed
  command (ExternalSecret manifests and SOPS ciphertext, never plaintext); the
  agent applies them in the release namespace before running helm (see
  [Secrets](secrets.md#helm-and-managed-the-agent)). Only on clusters with
  **Direct apply** turned on; held with the reason otherwise. See
  [Clusters](clusters.md#opt-in-direct-delivery-helm-managed). `managed`
  behaves like `helm` today.
- **Secrets hold, every driver.** A target whose chart secrets can't reach its
  cluster when the wave goes out is held with the reason (nothing goes to Git
  or the agent). Unlike a direct cluster held because direct apply is off, a
  secrets hold never passes the wave's gate: fix the secrets, then **Redeliver**.
- **Redeliver** sends the current wave again to its clusters that aren't
  healthy (after connecting a repo, fixing credentials, or a failed release).

Target statuses: pending, delivered, held, healthy, failed.

## Health gates

A wave is promoted only when its clusters are healthy, judged from agent
reports (`packages/core/src/health.ts`):

| State | When |
| --- | --- |
| degraded | The release failed, or a pod is in CrashLoopBackOff or can't pull its image |
| progressing | A Helm operation is pending, or workloads aren't all ready |
| healthy | Every Deployment, StatefulSet and DaemonSet of the release is fully rolled out |
| unknown | No workload facts (older agent, or `WORKLOAD_HEALTH=false`) or no workloads |

### Bake time

The current wave must stay healthy for its environment's **bake time** (from
the pipeline) before the next wave can start. Advancing early is refused with
the minutes left.

### Automatic pause

A **failure budget** pauses the rollout automatically: any failure in
production, or more than 10% of a wave's clusters failed.

## Live object check (preflight)

For an active rollout, each cluster's agent validates live custom resources
against the target CRD schemas **in the cluster** and reports counts and
field paths only (e.g. "3 of 1,240 objects fail at `spec.tls.secretName`").
See it on the rollout page. Needs the opt-in RBAC rule for your CRD groups
(see [Clusters](clusters.md#opt-in-reading-custom-resources)).

## Pause, abort, rollback

- **Pause / resume** at any time; **abort** stops the rollout.
- **Last known good:** Charthouse records per (cluster, release) the chart
  version and values that were last healthy. Rollback targets that, which can
  differ from the version before this rollout.
- **Revert wave N** proposes a PR that moves that wave's GitOps clusters back
  to their last known good version, scoped to their overlays (shared files
  other waves depend on are not touched). Direct clusters get a signed
  `helm upgrade` back to their last known good version (or a `helm rollback`
  when none is recorded); CRDs stay at the newer revision. Irreversible steps can only be
  rolled forward. [New installs](#first-install) aren't reverted.

## Removing a release

A **remove rollout** takes a chart's release off the clusters of a slice. Start
it from **Remove from clusters…** on the chart page, or on a release row of a
cluster page (that cluster preselected); the plan page opens in remove mode
(`/rollouts/new?kind=remove`). It is a rollout like any other: plan → approval
→ waves → delivery → health, with the same [locks](#locks) (one active rollout
per cluster and release), freezes, bake times, notifications and audit trail
(audit entries carry `kind: remove`). The rollout list and page mark it
**Remove**.

**Plan.** Pick the chart and a slice, no version. Every cluster in the slice
where the agent reports a release of the chart becomes a target, keeping the
release's namespace/name and the version it runs. A cluster that doesn't run the
chart is simply not a target. If a cluster runs the chart twice, the plan
removes the first release (by namespace, name) and says so.

**Approval.** A removal is at least `warning`, never `safe`: it always needs an
approval from someone other than the drafter, even in an environment whose
pipeline stage needs none for upgrades. Promotion evidence, the fleet version
policy and allowed drivers don't apply (they're about a version arriving).

**What the plan always says** (and every removal PR or command log repeats):

- **CRDs stay.** Helm never deletes CRDs, so the chart's CRDs (listed by name,
  from the CRD sets of the versions the targets run) and every custom resource
  of those kinds stay on the cluster. CRDs a chart *templates* (in
  `templates/`, not `crds/`) are part of the release: helm uninstall deletes
  them, and their objects, unless annotated `helm.sh/resource-policy: keep`.
- **Some PVCs stay.** PersistentVolumeClaims created from a StatefulSet's
  `volumeClaimTemplates` aren't part of the release, so they and their volumes
  stay. PVCs the chart templates directly are deleted with the release, with
  their data unless the storage class retains it.
- **No undo.** Charthouse can't bring a removed release back. Installing the
  chart again is a fresh release (new history, new objects).

### Per driver

| Driver | What Charthouse does | What really happens after merge / run | What stays |
| --- | --- | --- | --- |
| Flux | One PR per wave and repo (`charthouse/<ref>/wave-<n>`, never the base branch) deleting `clusters/<cluster>/<chart>/` (overlay, values patch, secret files) and `clusters/<cluster>/<chart>.flux.yaml`, and dropping `<chart>.flux.yaml` from `clusters/<cluster>/kustomization.yaml` (other entries kept). The shared base `apps/<chart>/<version>/` is deleted only when no other cluster's files in the repo still point at it. | The bootstrap Kustomization (with `prune: true`, as `flux bootstrap` sets it) deletes the release's Flux Kustomization. That one has `prune: true`, so it garbage-collects the HelmRelease (and HelmRepository, secrets), and helm-controller runs helm uninstall. The CRDs' Flux Kustomization (`<release>-crds`) is deleted too, but it has `prune: false`, so its CRDs stay. If your bootstrap Kustomization has `prune: false`, nothing leaves the cluster until you delete the Flux Kustomization by hand. | CRDs, StatefulSet PVCs |
| Argo CD | One PR per wave and repo deleting `clusters/<cluster>/<chart>.application.yaml` (and the cluster's secret files for it), plus layer value files and CRD directories no other Application in the repo uses. | Argo CD deletes the chart's objects only if the live Application has the `resources-finalizer.argocd.argoproj.io` finalizer. **The Applications Charthouse generates don't**, so by default the Application goes and the workloads keep running, unmanaged. Add the finalizer to the live Application before merging if the objects should go; it then also deletes the CRDs that Application syncs (and every custom resource) unless they carry `argocd.argoproj.io/sync-options: Delete=false`. The target's note says which case applies (read from the Application file in the repo). | Without the finalizer: everything but the Application. With it: StatefulSet PVCs |
| Helm, managed | A signed, single-use `helm-uninstall` command for the cluster's agent, only where direct apply is turned on (held with the reason otherwise). The agent verifies signature, cluster, organization, expiry and single use as for every command. | `helm uninstall <release> -n <namespace> --wait --timeout 300s`; hooks always run (never `--no-hooks`). | CRDs, StatefulSet PVCs |

**Done** when the cluster's agent no longer reports the release
(namespace/name of that chart). For helm and managed, a release still reported
15 minutes after the uninstall succeeded fails the target (a stuck hook or
finalizer), with the same failure budget and re-delivery as upgrades. GitOps
targets wait for the merge, however long.

**Not revertable.** *Revert wave* refuses a removal; the rollback plan says so.
To run the chart there again, plan an upgrade rollout with *Install where it
isn't running*.

**Limits.** The shared-base check reads the other clusters' files on the base
branch (the clusters connected to the repo and the files Charthouse wrote
there); an unmerged proposal that would start using a version's base isn't
seen, nor files written by hand for clusters Charthouse doesn't know.

## Planned

Saved slices; label-scoped RBAC for who may roll out where; risk scoring with
adaptive and topology-aware waves; SLO gates; release trains of several
charts.
