# Smart without AI: deterministic planning for fleets

Charthouse should feel smart because it **knows more facts** than anyone else in the
room and **applies explicit rules** to them, never because a model guessed. Every
decision it makes (hold this cluster, insert this step, size this wave, require this
approval) must name the rule and the facts behind it, the way plans already say
"held back: still stores v1alpha1, which 43.0.0 stops serving".

"Agent" in this document always means the **spoke agent** (`apps/agent`): the
small read-only program Charthouse runs in each cluster to report releases and
CRDs. It's ordinary code with no AI. Everything it does here is deterministic
(list objects, run a JSON Schema validator, count results).

Three ingredients, in order of leverage:

1. **Facts**: what the catalog, the agents and Git can tell us.
2. **Rules**: pure functions in `packages/core`, unit-tested, versioned with the code.
3. **History**: outcomes of past rollouts, used as counted statistics, not training data.

## What we know today, and what new facts unlock

| Fact | Source | Have it? | Unlocks |
| --- | --- | --- | --- |
| CRD schemas per chart version | catalog | yes | severity diff, stranded versions |
| Live CRDs: served, storage, `storedVersions`, spec digest | agent | yes | drift, migration need |
| Releases per cluster (version, status, driver) | agent | yes | upgrade paths, health gate |
| Merged values per cluster, `values.schema.json` | catalog + layers | yes | schema hold, values diff |
| **Count of custom resources per CRD and version** | agent (list, metadata only) | no | "breaks 0 vs 1,240 objects", migration sizing |
| **Live CRs validated against the new schema** | agent, locally | no | exact breakage before upgrade (counts and paths only, no values leave) |
| **Workload health of a release's objects** (ready replicas, restarts, CrashLoopBackOff, events) | agent | no | real health gates, automatic pause |
| **API resources and OpenAPI of the cluster** | agent (`/openapi/v3`) | no | removed-API detection, manifest validation |
| **Rendered manifests** | Helm render (see decision below) | no | API deprecation, ownership conflicts, chart dependency graph |
| **What Charthouse wrote to Git, by digest** | rollout targets | partly (files kept) | detect hand edits, three-way merge |
| **Outcome of every target, per upgrade path** | rollouts | yes, not aggregated | confidence per path, adaptive canaries |
| Metrics (error rate, latency) | Prometheus, optional | no | SLO gates, canary vs baseline |

Everything the agent adds stays **read-only and metadata-only** (AGENTS.md): counts,
versions, field paths and statuses, never object contents or release values.

---

## 1. CRD planning

What exists: a schema diff graded safe / warning / breaking, plus stranded-version holds.
What makes it enterprise-grade:

**Find a safe path instead of refusing.** Today a cluster that still stores
`v1alpha1` is held back when the target stops serving it. Instead, treat catalog
versions as a graph and search for a path where every hop keeps the cluster's stored
versions served, inserting the storage-version migration where it's needed:

```
33.0.0 ──▶ 38.2.0 ──[migrate storage to v1, prune storedVersions]──▶ 43.0.0
```

Shortest path by (number of breaking hops, number of hops), over versions already in
the catalog. Deterministic, explainable ("38.2.0 is the last version that serves both
v1alpha1 and v1"), and something no other Helm tool does.

**Measure breakage, don't just predict it.** The schema diff says "field became
required". The spoke agent can list the CRs of that kind, validate each against the new
structural schema locally (the same ajv validation values layers already use), and
report `{crd, version, invalid: 3, total: 1240, paths: ["spec.tls.secretName"]}`. A
breaking change that hits zero live objects is reclassified "breaking, no impact here";
one that hits 3 objects names them by namespace/name. Values never leave the cluster.

**Close the gaps in the diff** (`packages/core/src/crd.ts`, tests alongside):
- Validation that tightens: `pattern` added or changed, `minimum`, `maximum`,
  `maxLength`, `maxItems`, `format` narrowed. Breaking when live objects fail it.
- CEL rules (`x-kubernetes-validations`) added. Warning; breaking only when live
  objects fail them. Note Kubernetes 1.30+ ratcheting, which lets unchanged fields
  through.
- `default` changed: safe for the API but a behavior change, so a warning.
- `x-kubernetes-preserve-unknown-fields` turned off: pruning, so breaking.
- Conversion: several served versions with different schemas and `strategy: None`
  (lossy round-trips) is a warning. A `Webhook` strategy means the webhook Service
  must exist **before** the CRD, which becomes an ordering constraint in the plan.

**Shared CRDs need an arbiter.** Gateway API CRDs ship with Traefik, Istio, Envoy
Gateway and Cilium, so two charts can own one CRD. Rules:
- Never let a rollout downgrade a CRD another release on the cluster is newer for.
- When several charts ship it, the highest-graded version wins.
- Show who else depends on it.

Today drift flags this as `ahead`; this turns it into a rule.

**Storage migration as a first-class step.** Generate the
`StorageVersionMigration` (or a migration Job, opt-in write action), wait for it,
patch `status.storedVersions`, and only then allow the release that drops the old
version. Each step is marked irreversible in the plan.

## 2. Conflict resolution

**One active rollout per (cluster, release).** A lock taken at plan time.
- A second plan touching the same pair shows the conflict and offers to supersede
  the first.
- Two rollouts of different charts that share a CRD get the same check.

**Hand edits in the GitOps repo.** Store the digest of every file Charthouse writes.
At the next delivery, a file whose content on the base branch differs from what we
last wrote was edited by a person.
- Do a three-way merge: the base is what we wrote, theirs is what's in the repo,
  ours is the new render.
- Clean merges go through, with a note in the PR.
- Real conflicts hold that cluster and show the two sides. They never get overwritten.

**Values layers vs new chart defaults.** When an upgrade removes or renames a key
that a layer overrides, today it's flagged. Make it actionable:
- **Rename detection:** a removed key plus an added key with the same type, a
  compatible value, and a close name or path (edit distance, same parent). For
  example, "`image.tag` looks like it moved to `image.version`; apply to 4 layers?"
- **Type changes:** an override that's a string where the new schema wants an object
  is caught by the schema hold, with the exact layer named.

**Resource ownership** (needs rendered manifests): two releases rendering the same
`kind/namespace/name`. Helm refuses this at install time, and we can catch it at plan
time. The agent can also report live objects whose `meta.helm.sh/release-name`
annotation disagrees with the release that will render them.

**Change freezes and concurrency limits.** Calendars per environment ("prod frozen
Dec 20 – Jan 3") and a cap on concurrent waves fleet-wide. Plans scheduled into a
freeze say so at plan time, not at 2am.

## 3. Rollbacks

**Compute the rollback plan at plan time, per wave.** For each target, classify the
step:
- **Reversible:** release only, or additive CRDs. Rollback is a revert PR or
  `helm rollback`.
- **Reversible, CRDs stay:** new CRD versions remain, which is safe when additive.
- **Irreversible:** storage version moved, or a field was pruned. Roll forward only.

The plan already names irreversible steps. This makes it a per-wave table, so the
approver sees exactly where the point of no return is.

**Last known good, not "previous".** Record per (cluster, release) the chart version
and values digest that were last healthy. Rolling back targets LKG, which can differ
from the version before this rollout (a half-finished earlier rollout, a hotfix).

**Automatic actions, by policy:**
- **Failure budget per wave**, e.g. pause at 10% failed or any failure in prod.
  Pausing already exists; this triggers it automatically.
- **GitOps revert:** on failure, open a revert PR of the merged wave commit, scoped
  to the failed clusters' overlays. Never revert shared files other waves depend on.
  The version-pinned bases make this safe: reverting an overlay moves only that
  cluster.
- **Roll-forward suggestion** when the rollback is irreversible: the next patch
  version of the chart, if the catalog has one.

## 4. Deployment testing

**Before anything ships (preflight):**
- Merged values against `values.schema.json`: done.
- Rendered manifests against the **cluster's own** OpenAPI. The agent reports the
  served API resources, so removed APIs are caught (`policy/v1beta1` on 1.25+,
  `flowcontrol/v1beta2` on 1.29+) from a static table versioned in `packages/core`.
  This is what pluto and kubent do, but per cluster and per plan.
- Chart `kubeVersion` constraint against each cluster's version: a hard hold.
- Opt-in server-side dry run through the agent (`dryRun=All`). Admission webhooks,
  Kyverno and OPA Gatekeeper policies run for real and persist nothing. It needs
  create rights, so it's a separate, visible opt-in.

**After delivery (verification gates), replacing "release says deployed":**
- **Workload readiness:** every Deployment, StatefulSet and DaemonSet in the release
  fully rolled out, with no CrashLoopBackOff or restart spike within the bake time.
- **Bake time per environment:** 10 min in dev, 1 h in prod, and wave N+1 can't
  start before it elapses.
- **`helm test` hooks** run by the agent (opt-in write action).
- **HTTP smoke checks** declared per chart (path, expected status), probed from
  inside the cluster by the agent.
- **SLO gates (optional Prometheus):** compare canary clusters with the rest of the
  same environment on error rate and p95 latency. Use a Mann-Whitney U test with a
  fixed threshold, the deterministic approach Kayenta popularized. The gate result
  shows the numbers.

## 5. Lifecycle staging: dev → staging → production

Waves today follow environment rank inside one rollout. Enterprises want
**promotion across rollouts** with evidence:

- **Environments as an ordered pipeline**, configured per organization:
  `dev → staging → prod-canary → prod`.
- **Promotion policy per environment.** For example: prod may only receive a chart
  version that has been healthy in staging on at least 3 clusters for at least 24 h,
  with no failed target and no open hold.
  - Charthouse proposes the prod rollout automatically when the evidence is met, with
    the evidence attached.
  - Approvals still come from people; Charthouse just assembles the evidence.
- **Release trains:** several charts promoted together in dependency order
  (cert-manager, then Gateway API CRDs, then Traefik, then apps), as one plan with
  gates between charts.
- **Policy per environment:**
  - approvals required (dev 0, staging 1, prod 2, plus 1 more for breaking changes);
  - who may approve (label-based RBAC, already on the roadmap);
  - freeze calendars;
  - allowed drivers.
- **Fleet version policy:** allowed and blocked versions, maximum skew ("no prod
  cluster more than 2 minors behind latest approved"), end-of-life dates per chart.
  Violations show on the overview, and Charthouse can propose the rollout that fixes
  them.

### Dependency graph between charts (derived, not declared)

A chart that renders `kind: Certificate` (`cert-manager.io/v1`) depends on the chart
that ships that CRD. Scanning rendered manifests (or template text, as a fallback)
for `apiVersion` and `kind` against the CRDs in the catalog gives the graph for free.
That graph drives:
- release-train order;
- "this upgrade removes `v1alpha1` of a CRD that billing-api still renders";
- holds when a dependency isn't on the cluster.

## 6. Risk scoring and adaptive waves

One explainable score per plan replaces fixed rules of thumb:

```
risk = severity weight (safe 0, warning 2, breaking 5)
     + 3 × irreversible steps
     + log2(clusters) + 2 × prod share
     + values keys changed / 20
     + novelty: 4 if this upgrade path has never run in the fleet, 0 after 20 healthy runs
     + 2 per open drift (ahead / modified) on targets
```

The score sets defaults the drafter can override, and overrides are logged:
- **wave sizing**: exponential (1, 5%, 25%, rest) for risky plans, environment
  waves for routine ones;
- **canary choice**: the cluster whose upgrade path is least proven;
- **bake time** and **approvals required**.

**Topology-aware waves:** never two clusters of an HA pair, or two from the same
failure domain, in one wave. These come from labels such as
`charthouse.io/pair=edge-eu` and region.

**History as counted evidence:**
- "38.2.0 → 43.0.0 succeeded on 37 of 37 clusters; median time to healthy 6 min."
- Paths with failures show the failure notes.

This is a `GROUP BY` over rollout targets, not a model.

---

## Decision needed: rendering Helm templates

Five of the features above need rendered manifests:
- removed-API detection;
- ownership conflicts;
- the derived dependency graph;
- server-side dry run;
- validating against cluster OpenAPI.

AGENTS.md says *never execute anything from a chart*. Helm templates aren't arbitrary
code (`lookup` returns empty in template mode, no exec, no network), but rendering
them does evaluate chart-supplied logic. Options:

| Option | Accuracy | Isolation | Notes |
| --- | --- | --- | --- |
| **A. Sandboxed render on the hub** (helm library in a separate process or container: no network, CPU / memory / time limits, read-only FS) | good; Capabilities come from the agent's report (kube version, API resources) | strong | Values are already on the hub. Simplest to operate. **Recommended.** |
| B. Render in the agent, inside each cluster | exact Capabilities | runs in customer clusters | Widens the agent beyond read-only reporting; heavier agent image |
| C. No rendering, regex over template text | weak | n/a | A fallback for the dependency graph only |

Recommendation: **A**, with the rule in AGENTS.md amended to "never execute chart
content outside the sandboxed renderer; the renderer has no network, credentials or
writable storage, and enforces CPU, memory, time and output limits".

## Suggested order

| # | Feature | Why first | Size |
| --- | --- | --- | --- |
| 1 | CR counts and live-object validation in the agent | turns every CRD warning into a measured fact | M |
| 2 | Workload health gates and bake time | rollouts can't be trusted on "deployed" alone | M |
| 3 | Rollout locks and Git hand-edit detection (three-way merge) | prevents the two worst operational accidents | S–M |
| 4 | Per-wave rollback table, last known good, automatic pause | approvers see the point of no return | M |
| 5 | CRD diff gaps (CEL, tightened validation, defaults, conversion) | cheap, pure core with tests | S |
| 6 | Sandboxed renderer (decision above), then removed-API checks and ownership conflicts | unlocks a whole class of checks | L |
| 7 | Safe-path search with storage migration steps | the signature feature; nobody else does it | M–L |
| 8 | Environment pipeline with promotion evidence and freezes | what enterprises buy | M |
| 9 | Derived chart dependency graph and release trains | multi-chart upgrades in the right order | M |
| 10 | Risk score, adaptive waves, path history, SLO gates | ties it together; needs history from 1–4 | M |
