---
title: Clusters and the spoke agent
order: 6
---

# Clusters and the spoke agent

Each managed cluster runs the **spoke agent** (`apps/agent-go`, a static Go
binary). It reads what is
installed and reports it to the hub every 60 seconds over an outbound HTTPS
connection. The hub never connects to clusters.

## Register a cluster

**Fleet → Register cluster** (owners and admins):

| Field | Notes |
| --- | --- |
| Name | DNS label: lowercase letters, digits, dashes. |
| Environment | e.g. `dev`, `staging`, `prod`. Drives waves, values layers and the environment pipeline. |
| Region | Used to split large production waves. |
| Labels | `key=value` pairs; values layers and rollouts can target them (e.g. `tier=edge`). |
| Driver | `flux`, `argocd`, `helm` or `managed`; see [Overview](overview.md). |

You get an **agent token once**. Charthouse stores only its hash. Lost it?
Rotate it on the cluster's page (**Rotate token**); the old token stops working
immediately.

## Install the agent

With Helm (the agent chart, read-only by default; its write opt-ins are in
[Installing on Kubernetes](kubernetes.md#the-agent-chart)):

```sh
kubectl create namespace charthouse-agent
kubectl -n charthouse-agent create secret generic charthouse-agent-token --from-literal=token=<token>
helm install charthouse-agent oci://ghcr.io/astryx-labs/charts/charthouse-agent -n charthouse-agent \
  --set hubUrl=https://charthouse-agents.example.com --set token.existingSecret=charthouse-agent-token
```

Or with plain manifests: `deploy/agent/` has them (`deployment.yaml`,
`rbac.yaml`). The Fleet page shows the same steps with your hub URL filled in.

```sh
kubectl create namespace charthouse-agent
kubectl -n charthouse-agent create secret generic charthouse-agent \
  --from-literal=CHARTHOUSE_URL=https://charthouse-agents.example.com \
  --from-literal=CHARTHOUSE_AGENT_TOKEN=<token>
kubectl apply -f deploy/agent/   # RBAC (read-only) + Deployment
```

In a GitOps-managed cluster, commit the manifests and a SOPS-encrypted Secret
instead. Pin the agent image by digest. Releases and live CRDs show up within
a minute. Agent settings are in the
[Configuration reference](configuration.md#spoke-agent-appsagent).

## What the agent reports

| Fact | Notes |
| --- | --- |
| Helm releases | Releases installed with plain Helm, from their release secrets (`helm.sh/release.v1`): chart name, version, status, namespace. **Never values.** Opt-in (see RBAC below). |
| Flux HelmReleases, Argo CD Applications | Skipped when not installed. |
| Live CRDs | Served and storage versions, `status.storedVersions`, a digest of the spec (the spec itself isn't sent). |
| Workload health per release | Ready vs desired workloads, restart counts, pods in CrashLoopBackOff or image pull errors. Pod names, specs and logs are never sent. |
| Running images per release | For each image the release's pods run: the spec image reference, the digest from pod status (`imageID`), container names and whether it's an init container. Deduplicated, at most 50 per release. Never env, args, command or anything else from the spec. Reuses the pod list (no extra RBAC); off with `RUNNING_IMAGES=false`. |
| Custom resource counts | Objects per CRD, where the agent may list them. |
| Preflight results | Live objects validated against the CRD schemas of active rollouts, **inside the cluster**; only counts and field paths are sent. |
| Release drift | Per release: a values fingerprint (an HMAC keyed from the agent's token over the release's values, so the hub can tell values changed without seeing them); Flux `suspend`, `Ready` and drift-detection mode; Argo CD's OutOfSync resource names; and, when the hub's drift settings turn on *compare live objects*, the **field paths** where live objects differ from the manifest of the release's current revision (only fields the manifest sets, after server defaults and the hub's ignore rules; never values, env or data; at most 50 objects and 20 paths each per release, flagged when truncated). See [Drift](drift.md). Uses the objects the agent already lists (no extra RBAC). |

From these, Charthouse computes **drift** per CRD: live spec vs the revision
the running chart version ships (in sync, behind, ahead, modified,
untracked).

## RBAC

`deploy/agent/rbac.yaml` grants a read-only ClusterRole: no create, update or
delete anywhere.

| Rule | Why | Turn off with |
| --- | --- | --- |
| `customresourcedefinitions` get/list | Live CRDs | (required) |
| `helmreleases.helm.toolkit.fluxcd.io`, `applications.argoproj.io` get/list | GitOps releases | (harmless if not installed) |
| `helmrepositories`, `ocirepositories`, `gitrepositories` (`source.toolkit.fluxcd.io`), `kustomizations` (`kustomize.toolkit.fluxcd.io`) get/list | Where a Flux release comes from: the chart's repo URL (pre-filled imports) and the Kustomization that applies it, its path, prune flag and Git URL (adopting a release). URLs and secret names only | Remove: releases report no origin, and adopting a Flux release is refused |
| `imagepolicies`, `imageupdateautomations` (`image.toolkit.fluxcd.io`) get/list | Flux image automation: the image each ImagePolicy resolved and the path each ImageUpdateAutomation rewrites, so keep-current shows "images by Flux image automation" and moves only the chart. Names and image references only | Remove: no image automation is detected |
| `deployments`, `statefulsets`, `daemonsets`, `pods` list | Workload health and running images | Remove and set `WORKLOAD_HEALTH=false` (no running images either) |
| `replicasets`, `services`, `configmaps` (metadata only), `serviceaccounts` (metadata only), `events`, `jobs`, `cronjobs`, `ingresses`, `poddisruptionbudgets`, `horizontalpodautoscalers` list | Resource tree per release (status, owner links, recent Warning events; never data, env values or logs) | Remove and set `RESOURCE_TREE=false` |

### Opt-in: plain-Helm releases (Secrets)

Helm stores each release's history in Secrets (type `helm.sh/release.v1`,
label `owner=helm`). RBAC can't narrow `list secrets` by type or label, so
reading them means the agent's ServiceAccount can read **every Secret in the
cluster**. That's why it's off by default: the default `deployment.yaml` sets
`COLLECT_HELM_SECRETS=false` and `rbac.yaml` has no Secret rule. Flux
HelmReleases and Argo CD Applications are reported either way.

Clusters with releases installed by plain `helm install` (and clusters on the
`helm` / `managed` drivers, whose releases are plain Helm releases) need it:

```sh
kubectl apply -f deploy/agent/opt-in/rbac-helm-secrets.yaml
# then set COLLECT_HELM_SECRETS=true in deployment.yaml
```

The agent lists only helm-owned release Secrets (label and field selectors)
and sends chart metadata, never values. With the flag on and the grant missing
its reports fail with 403, so turn on both together.

### Opt-in: reading custom resources

Custom resource counts and preflight need `list` on each CRD's API group.
RBAC can't say "every custom resource" without also granting core resources,
so the rule is commented out: **name your CRD groups explicitly**.

```yaml
  - apiGroups: ["cert-manager.io", "traefik.io", "gateway.networking.k8s.io"]
    resources: ["*"]
    verbs: ["list"]
```

CRDs the agent can't list are reported as "not counted", never as zero.

### Opt-in: direct delivery (helm, managed)

On a `helm` or `managed` cluster the agent applies changes itself, from
commands Charthouse signs. It stays read-only until all of these are in place:

1. An owner or admin turns on **Direct apply** on the cluster page (and,
   separately, **Apply CRDs** for charts that ship CRDs).
2. The agent gets the hub's public key as `COMMAND_PUBLIC_KEY` (shown on the
   cluster page). Without it, it never polls for commands.
3. You bind the manifests in `deploy/agent/direct/` yourself. Releases on
   these drivers are plain Helm releases, so they also need the Secrets
   opt-in above.
4. The hub has its command signing key (`COMMAND_SIGNING_KEY_FILE`, see
   [Configuration](configuration.md#the-command-signing-key)). Without it the
   API still runs, and direct deliveries are held with "command signing key
   not configured" until the key is mounted (no restart needed). Rotating the
   key means updating every direct agent's `COMMAND_PUBLIC_KEY`.

With no Git review behind these drivers, Charthouse's approvals are the only
gate, so they're never relaxed for them:

- **At least one approval.** A plan with any helm or managed cluster needs one
  approval even where its environment asks for none (a dev stage with 0), and
  a direct rollout never starts, by hand or by auto-start, without a person's
  approval. The plan says "Direct delivery needs at least one approval".
- **Held clusters block the wave.** A direct target that can't be delivered
  (direct apply off, agent not ready, no signing key, chart secrets missing) is
  held, and the wave doesn't pass its gate until it's re-delivered or a person
  chooses **Skip held clusters in wave N** (confirmed in the page, recorded on
  the rollout and in the audit log). Auto-advance stops there and never skips.
  A rollout with skipped clusters ends **done with skipped clusters**. Releases
  Charthouse doesn't deliver (ownership holds: adopt them first) are never sent
  anything and don't block the gate.
- **Single-operator mode.** The drafter never approves their own direct plan.
  A one-person organization can't get a second approver, so its owner can turn
  on single-operator mode (Settings → Members; only while they're the only
  member, never with an API token; audited). Then every direct plan shows a
  warning banner, and the owner approves their own plan only by re-entering
  their password (or, without one, within 10 minutes of signing in) and typing
  the cluster names, each time. Those approvals are recorded in the
  direct-delivery trail and the audit log as `soloOperator: true`. Inviting
  someone, or a second member joining, turns the mode off.

| Manifest | Grants | Needed for |
| --- | --- | --- |
| `rbac-direct.yaml`: RoleBinding `charthouse-agent-direct` per release namespace | built-in `admin` in that namespace | `helm upgrade --install` / `rollback` / `uninstall`, and the chart's decrypted SOPS Secrets |
| `rbac-direct.yaml`: ClusterRole + RoleBinding `charthouse-agent-secrets` per release namespace | `get`/`create`/`patch` on `externalsecrets.external-secrets.io` | the chart's ExternalSecrets |
| `rbac-crds.yaml` (separate opt-in, *Apply CRDs*) | `patch` on `customresourcedefinitions`, cluster-wide | CRDs the chart version ships |

The agent runs Helm through the Helm v4 Go SDK linked into its binary (no
helm binary, no values files: values and decrypted secrets stay in memory).
Releases installed by Helm 3 upgrade the same way. The agent reports, with SelfSubjectAccessReviews, what it may do
(command key, helm, RBAC, and only *whether* an age key is mounted); the
cluster page warns about what's missing, and rollouts hold a target the agent
can't serve rather than fail it.

For each target of a running rollout the agent leases an `apply-crds` command
(server-side apply, field manager `charthouse`, never forced except to adopt
fields only Helm owned) and then the SDK's equivalent of
`helm upgrade --install --skip-crds --wait --rollback-on-failure`. Chart secrets
travel in the signed `helm-upgrade` command and are applied before helm runs;
SOPS ones are decrypted with the age key in the `charthouse-sops-age` Secret
in the agent's namespace, mounted at `SOPS_AGE_KEY_FILE` (see
[Secrets](secrets.md#helm-and-managed-the-agent)). Reverts are a
`helm upgrade` back to the last known good version or a `helm rollback`;
removals are `helm uninstall`. CRDs are never downgraded or deleted. See
[Security](security.md#direct-drivers) for how commands are verified.

`managed` currently behaves exactly like `helm`.

## Agent endpoints (on the API)

| Endpoint | Purpose |
| --- | --- |
| `POST /api/agent/report` | Inventory report (8 MiB cap) |
| `GET /api/agent/preflight` | Target CRD schemas of active rollouts to check live objects against |
| `POST /api/agent/preflight` | Preflight results (counts and field paths) |
| `POST /api/agent/capabilities` | What the agent can do (command key, helm, RBAC) |
| `GET /api/agent/commands` | Lease signed commands for this cluster (direct drivers) |
| `POST /api/agent/commands/:id/result` | A leased command's outcome (exit code, redacted output tails) |
| `GET /api/agent/commands/:id/archive` | The chart archive of a leased `helm-upgrade`, while its lease lasts |

All of them take `authorization: Bearer <agent token>`; an unknown or revoked
token gets `401`.

## Planned

- Short-lived bootstrap tokens and mTLS; watch and deltas instead of full reports.
- More write actions, each a separate per-cluster opt-in shown in the UI,
  signed by Charthouse and audited: server-side dry run and storage-version
  migration jobs.
- A `managed` lifecycle beyond `helm` (health-driven upgrade and rollback run
  by the agent).
