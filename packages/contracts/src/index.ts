import { oc } from "@orpc/contract";
import { z } from "zod";

import { accessContract, AccessDecision } from "./access";
import { adoptionContract, ReleaseOrigin } from "./adoption";
import { AgentArgoApp, ArgoClusterSettings, HelmReleaseId } from "./argocd";
import { auditContract } from "./audit";
import { automationContract } from "./automation";
import { CommandSummary, commandsContract, MigrationProgress } from "./commands";
import { searchContract } from "./search";
import { fleetTableProcedures, LabelKey, LabelValue } from "./fleet-table";
import { secretsContract } from "./secrets";
import { setupContract } from "./setup";
import { exceptionsContract } from "./exceptions";
import { issuesContract } from "./issues";
import { ListFilter, ListMeta, viewsContract } from "./lists";
import { overviewContract } from "./overview";
import { AgentArgoResource, AgentFluxStatus, AgentObjectDrift, driftContract, DriftKind, DriftSeverity } from "./drift";
import { AgentAdmissionEngines, PlanSignatures, signaturesContract } from "./signatures";
import { AgentVulnerabilityReports, securityContract } from "./security";
import { ChartCurrency, ReleaseHealth, RolloutPreflight, RunningImageVersion, WorkloadHealth } from "./live";
import { RenderedChecks, renderingContract, TargetObjectDiff } from "./rendering";
import { ReleaseResource, relationsContract } from "./relations";
import { KeepCurrentOrigin, keepCurrentContract } from "./keep-current";
import { systemContract } from "./system";
import { topologyContract } from "./topology";

export * from "./adoption";
export * from "./argocd";
export * from "./audit";
export * from "./automation";
export * from "./keep-current";
export * from "./fleet-table";
export * from "./commands";
export * from "./search";
export * from "./secrets";
export * from "./exceptions";
export * from "./issues";
export * from "./lists";
export * from "./overview";
export * from "./drift";
export * from "./signatures";
export * from "./security";
export * from "./setup";
export * from "./live";
export * from "./rendering";
export * from "./relations";
export * from "./system";
export * from "./topology";

// ---------------------------------------------------------------------------
// Shared shapes

export const Severity = z.enum(["safe", "warning", "breaking"]);

export const Problem = z.object({ field: z.string(), message: z.string() });

export const ChartSummary = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  type: z.enum(["application", "library"]),
  /** null for charts authored in Charthouse */
  source: z.object({ id: z.uuid(), name: z.string(), kind: z.enum(["helm_repo", "oci", "git", "upload"]) }).nullable(),
  latestVersion: z.string().nullable(),
  latestAppVersion: z.string().nullable(),
  /** Published (and deprecated) versions; drafts aren't counted. */
  versionCount: z.number().int(),
  /** An authored chart with an unpublished draft. */
  hasDraft: z.boolean(),
  crdCount: z.number().int(),
  /** Hidden from the catalog list (unless asked for), promotions and automation; nothing is removed. */
  archived: z.boolean(),
  updatedAt: z.iso.datetime(),
});
export type ChartSummary = z.infer<typeof ChartSummary>;

/** How a version's CRDs differ from the version it's compared with. */
export const CrdChangeSummary = z.object({
  added: z.number().int(),
  changed: z.number().int(),
  unchanged: z.number().int(),
  removed: z.number().int(),
  breaking: z.number().int(),
  warning: z.number().int(),
  /** Worst severity among changed CRDs (removals count as warning); null when nothing changed. */
  worst: Severity.nullable(),
});
export type CrdChangeSummary = z.infer<typeof CrdChangeSummary>;

export const ChartVersionSummary = z.object({
  id: z.uuid(),
  version: z.string(),
  appVersion: z.string().nullable(),
  status: z.enum(["draft", "published", "deprecated"]),
  createdAt: z.iso.datetime(),
  /** Against the previous version by SemVer (`comparedTo` null for the first version). */
  crdChanges: CrdChangeSummary.extend({ comparedTo: z.string().nullable() }).nullable(),
});

export const ChartFile = z.object({ path: z.string(), role: z.string() });

/** A subchart of the latest version, flattened: `path` is its full location, `depth` 0 for direct dependencies. */
export const Subchart = z.object({
  name: z.string(),
  version: z.string(),
  appVersion: z.string().nullable(),
  path: z.string(),
  /** Shipped as a .tgz inside the chart (vs an unpacked charts/<name>/ directory). */
  packaged: z.boolean(),
  /** The parent's dependency condition (e.g. `redis.enabled`); Helm skips the subchart's CRDs when it's false. */
  condition: z.string().nullable(),
  crdCount: z.number().int(),
  depth: z.number().int(),
});
export type Subchart = z.infer<typeof Subchart>;

export const ChartDetail = ChartSummary.extend({
  versions: z.array(ChartVersionSummary),
  /** Files of the latest version (paths only; contents come from charts.file). Subchart files sit under charts/<name>/. */
  files: z.array(ChartFile),
  valuesYaml: z.string(),
  subcharts: z.array(Subchart),
  /** The chart's draft (authored charts only), edited in the editor and published as the next version. */
  draft: z.object({ id: z.uuid(), createdAt: z.iso.datetime() }).nullable(),
  /** Why the chart can't be deleted (it was rolled out, or releases run it); null when it can be. */
  deleteBlocker: z.string().nullable(),
});
export type ChartDetail = z.infer<typeof ChartDetail>;

export const CrdChange = z.object({ severity: Severity, path: z.string(), message: z.string() });

// Authoring (Phase 2)

export const ChartTemplate = z.enum(["web", "worker", "cron", "operator", "library", "blank"]);
export const Bump = z.enum(["patch", "minor", "major"]);
export const DraftFile = z.object({ path: z.string(), role: z.string(), content: z.string() });

export const Draft = z.object({
  draftId: z.uuid(),
  chartId: z.uuid(),
  chartName: z.string(),
  /** Every file with its content, values.yaml included. */
  files: z.array(DraftFile),
  /** Published versions, newest first. */
  history: z.array(z.object({ id: z.uuid(), version: z.string(), createdAt: z.iso.datetime() })),
});
export type Draft = z.infer<typeof Draft>;

/** source: what found it. Absent: Charthouse's own checks; schema: values.yaml against values.schema.json (blocks publish, as Helm refuses to install). */
export const LintProblem = z.object({ path: z.string(), severity: z.enum(["error", "warning"]), message: z.string(), line: z.number().int().optional(), source: z.enum(["schema", "helm"]).optional() });
export type LintProblem = z.infer<typeof LintProblem>;

export const DraftChanges = z.object({
  comparedTo: z.string().nullable(),
  nextVersion: z.string(),
  suggestedBump: Bump.nullable(),
  reasons: z.array(z.string()),
  files: z.object({ added: z.array(z.string()), removed: z.array(z.string()), changed: z.array(z.string()) }),
  crdSeverity: Severity.nullable(),
});
export type DraftChanges = z.infer<typeof DraftChanges>;

const DraftRenderObject = z.object({ apiVersion: z.string(), kind: z.string(), name: z.string(), namespace: z.string().nullable() });

/** A draft rendered by the sandboxed renderer before publishing, with helm lint and the checks that need no cluster state. */
export const DraftRender = z.object({
  /** ok: rendered. failed: the chart (Helm would fail too) or the renderer. not_configured: no renderer (schema checks still ran). invalid: the draft can't be packaged or its values don't parse. */
  status: z.enum(["ok", "failed", "not_configured", "invalid"]),
  message: z.string().nullable(),
  errors: z.array(z.string()),
  cluster: z.object({ id: z.uuid(), name: z.string(), kubeVersion: z.string().nullable() }).nullable(),
  release: z.object({ name: z.string(), namespace: z.string() }),
  /** The Capabilities sent: kube version (null: helm's default) and how many API group/versions. */
  capabilities: z.object({ kubeVersion: z.string().nullable(), apiVersions: z.number().int() }),
  /** values.yaml, then each values layer for the cluster in merge order. */
  valuesSources: z.array(z.string()),
  /** The version written into the preview's Chart.yaml. */
  version: z.string(),
  /** One per rendered object; Secret data/stringData values are digests. */
  documents: z.array(DraftRenderObject.extend({ source: z.string().nullable(), yaml: z.string(), redacted: z.boolean() })),
  yamlTruncated: z.boolean(),
  crdsOmitted: z.boolean(),
  /** values-schema errors per values source (line: in values.yaml only). */
  schema: z.array(z.object({ source: z.string(), path: z.string(), message: z.string(), line: z.number().int().nullable() })),
  lint: z.object({
    status: z.enum(["ok", "failed", "not_configured"]),
    messages: z.array(z.object({ severity: z.enum(["error", "warning", "info"]), path: z.string(), message: z.string(), line: z.number().int().nullable() })),
    errors: z.array(z.string()),
  }),
  misconfigurations: z.array(
    z.object({
      rule: z.string(),
      severity: z.enum(["critical", "high", "medium", "low"]),
      message: z.string(),
      object: DraftRenderObject,
      container: z.string().nullable(),
      fix: z.string(),
    }),
  ),
  removedApis: z.array(DraftRenderObject.extend({ removedIn: z.string(), replacement: z.string().nullable(), removed: z.boolean() })),
  unservedApis: z.array(DraftRenderObject),
});
export type DraftRender = z.infer<typeof DraftRender>;

const filePath = z.string().min(1).max(255);

/** One chart version and what it changes in CRDs compared with another version of the same chart. */
export const ChartVersionDetail = z.object({
  id: z.uuid(),
  version: z.string(),
  appVersion: z.string().nullable(),
  status: z.enum(["draft", "published", "deprecated"]),
  digest: z.string().nullable(),
  /** For a version imported from a Git source: where its files came from (the commit is what was imported). */
  provenance: z.object({ kind: z.literal("git"), repo: z.string(), ref: z.string(), path: z.string(), commit: z.string() }).nullable(),
  createdAt: z.iso.datetime(),
  chart: z.object({ id: z.uuid(), name: z.string(), source: ChartSummary.shape.source }),
  /** What it was compared with: the previous version by default; null for a first version. */
  comparedTo: z.object({ id: z.uuid(), version: z.string() }).nullable(),
  versions: z.array(z.object({ id: z.uuid(), version: z.string() })),
  crds: z.array(
    z.object({
      name: z.string(),
      kind: z.string(),
      revisionId: z.uuid(),
      subchart: z.string().nullable(),
      templated: z.boolean(),
      status: z.enum(["added", "changed", "unchanged"]),
      severity: Severity,
      changes: z.array(CrdChange),
    }),
  ),
  /** Shipped by the compared version, not this one. Helm leaves them on clusters. */
  removed: z.array(z.object({ name: z.string(), kind: z.string(), subchart: z.string().nullable() })),
  summary: CrdChangeSummary,
});
export type ChartVersionDetail = z.infer<typeof ChartVersionDetail>;

export const ImportResult = z.object({
  chartId: z.uuid(),
  chartVersionId: z.uuid(),
  name: z.string(),
  version: z.string(),
  /** false when this exact chart version was already imported */
  created: z.boolean(),
  crds: z.array(z.object({ name: z.string(), severity: Severity, subchart: z.string().nullable(), templated: z.boolean() })),
  /** CRDs the previous version shipped and this one doesn't. Helm never deletes CRDs, so they stay on clusters. */
  removedCrds: z.array(z.string()),
  /** The chart version the CRDs were compared against; null for a chart's first version. */
  comparedTo: z.string().nullable(),
  problems: z.array(Problem),
});
export type ImportResult = z.infer<typeof ImportResult>;

/** An import from a Git source: the commit the ref resolved to, and the source's name (host/owner/repo[/path]@ref). */
export const GitImportResult = ImportResult.extend({ commit: z.string(), source: z.string() });
export type GitImportResult = z.infer<typeof GitImportResult>;

/** A source secret's name (a mounted Kubernetes/SOPS secret): never the credential itself. */
export const SourceSecretRef = z
  .string()
  .max(253)
  .regex(/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/, "a Kubernetes secret name: lowercase letters, digits, - and .");

/** An import from an OCI registry: the reference pulled (with its tag) and its manifest digest. */
export const OciImportResult = ImportResult.extend({ ref: z.string(), digest: z.string() });
export type OciImportResult = z.infer<typeof OciImportResult>;

/** A chart's versions in an OCI registry (SemVer tags, newest first; Helm's `_` in tags read back as `+`). */
export const OciChartVersions = z.object({
  ref: z.string(),
  chart: z.string(),
  /** The organization registry (Settings → Registries) whose credentials were used; null when anonymous. */
  registry: z.string().nullable(),
  versions: z.array(z.object({ version: z.string(), tag: z.string(), prerelease: z.boolean() })),
  total: z.number().int(),
  truncated: z.boolean(),
});
export type OciChartVersions = z.infer<typeof OciChartVersions>;

export const CrdSummary = z.object({
  id: z.uuid(),
  name: z.string(),
  group: z.string(),
  kind: z.string(),
  scope: z.enum(["Namespaced", "Cluster"]),
  storageVersion: z.string().nullable(),
  servedVersions: z.array(z.string()),
  revisionCount: z.number().int(),
  charts: z.array(z.string()),
});
export type CrdSummary = z.infer<typeof CrdSummary>;

/** One CRD as shipped by one chart version (or imported on its own: chart and chartVersion null). */
export const CrdRevision = z.object({
  id: z.uuid(),
  chart: z.string().nullable(),
  chartVersion: z.string().nullable(),
  /** The subchart that ships it ("redis", "operator/crds"); null when the chart itself does. */
  subchart: z.string().nullable(),
  /** Extracted from a Helm template (best effort: values-dependent parts are placeholders) rather than crds/. */
  templated: z.boolean(),
  servedVersions: z.array(z.string()),
  storageVersion: z.string().nullable(),
  digest: z.string(),
  createdAt: z.iso.datetime(),
});
export type CrdRevision = z.infer<typeof CrdRevision>;

export const CrdDetail = CrdSummary.extend({
  /** Newest first. */
  revisions: z.array(CrdRevision),
  /** The newest revision's manifest as YAML; null when there are no revisions. */
  manifest: z.string().nullable(),
});
export type CrdDetail = z.infer<typeof CrdDetail>;

export const CrdDiff = z.object({
  name: z.string(),
  severity: Severity,
  changes: z.array(z.object({ severity: Severity, path: z.string(), message: z.string() })),
});
export type CrdDiff = z.infer<typeof CrdDiff>;

/** How changes reach a cluster (AGENTS.md): GitOps drivers open PRs; direct drivers go through the spoke agent. */
export const Driver = z.enum(["flux", "argocd", "helm", "managed"]);
export type Driver = z.infer<typeof Driver>;

/** A live CRD against the revision the running chart version ships (packages/core/src/drift.ts). */
export const DriftStatus = z.enum(["in_sync", "behind", "ahead", "modified", "untracked"]);
export type DriftStatus = z.infer<typeof DriftStatus>;
export const DriftCounts = z.object({ in_sync: z.number().int(), behind: z.number().int(), ahead: z.number().int(), modified: z.number().int(), untracked: z.number().int() });

/** Where the agents report a CRD: one row per cluster, with its drift against what the running chart version ships. */
export const CrdOnCluster = z.object({
  clusterId: z.uuid(),
  cluster: z.string(),
  environment: z.string().nullable(),
  driver: Driver,
  drift: DriftStatus,
  storageVersion: z.string().nullable(),
  storedVersions: z.array(z.string()),
  /** Custom resources of this CRD on the cluster; null when the agent didn't count them. */
  objects: z.number().int().nullable(),
  /** The release whose chart version ships this CRD, when one does. */
  ownedBy: z.object({ release: z.string(), namespace: z.string(), chart: z.string(), version: z.string(), managedBy: z.enum(["helm", "flux", "argocd"]) }).nullable(),
  observedAt: z.iso.datetime(),
});
export type CrdOnCluster = z.infer<typeof CrdOnCluster>;

export const ClusterSummary = z.object({
  id: z.uuid(),
  name: z.string(),
  environment: z.string().nullable(),
  region: z.string().nullable(),
  labels: z.record(z.string(), z.string()),
  driver: Driver,
  kubeVersion: z.string().nullable(),
  agentVersion: z.string().nullable(),
  /** Last agent report; null when the agent has never reported. */
  lastSeenAt: z.iso.datetime().nullable(),
  releaseCount: z.number().int(),
  /** Releases running an older version than the newest one Charthouse has of their chart. */
  releasesBehind: z.number().int(),
  drift: DriftCounts,
});
export type ClusterSummary = z.infer<typeof ClusterSummary>;

/**
 * How a running release got to its cluster: a Charthouse rollout delivered it (the newest one that reached it),
 * the cluster's GitOps controller manages it from a repo outside Charthouse, or neither (installed outside Git).
 */
export const DeliveredBy = z.object({ kind: z.enum(["charthouse", "gitops", "outside"]), rolloutRef: z.string().optional() });
export type DeliveredBy = z.infer<typeof DeliveredBy>;

/** A release to adopt (the adopt page's query): set where Charthouse holds a target because it doesn't deliver the release. */
export const AdoptRef = z.object({ clusterId: z.uuid(), namespace: z.string(), name: z.string(), managedBy: z.enum(["helm", "flux", "argocd"]) });
export type AdoptRef = z.infer<typeof AdoptRef>;

/** Whether a running release can be rolled back from Charthouse (core/rollback releaseRollback), and why not. */
export const ReleaseRollback = z.object({ available: z.boolean(), rolloutRef: z.string().nullable(), toVersion: z.string().nullable(), reason: z.string() });
export type ReleaseRollback = z.infer<typeof ReleaseRollback>;

/** Findings in the images a release runs (agent-reported, scanned by digest; "not affected" decisions applied). */
export const RunningSecurity = z.object({ kev: z.number().int(), critical: z.number().int(), high: z.number().int(), medium: z.number().int(), low: z.number().int() });
export type RunningSecurity = z.infer<typeof RunningSecurity>;

/** Something on a cluster that needs a person, derived from its detail (domain cluster-page.ts). */
export const ClusterAttentionItem = z.object({
  kind: z.enum(["coverage", "stability", "security", "drift", "agent"]),
  tone: z.enum(["breaking", "warning", "info"]),
  message: z.string(),
  /** stability: the release it's about. */
  release: z.object({ namespace: z.string(), name: z.string(), managedBy: z.enum(["helm", "flux", "argocd"]) }).optional(),
  /** coverage: the chart names running here that aren't in the catalog. */
  charts: z.array(z.string()).optional(),
});
export type ClusterAttentionItem = z.infer<typeof ClusterAttentionItem>;

/** Where a live CRD comes from: the tracked release, a catalog chart that ships it, a running chart not imported (by API group), or a known installer. */
export const CrdShippedBy = z.object({
  kind: z.enum(["release", "catalog", "running", "source"]),
  name: z.string(),
  version: z.string().nullable(),
  chartId: z.uuid().nullable(),
});
export type CrdShippedBy = z.infer<typeof CrdShippedBy>;

export const ClusterDetail = ClusterSummary.extend({
  /** Argo CD clusters: the cluster's Argo CD settings, defaults filled in (null for other drivers). */
  argocd: ArgoClusterSettings.nullable().default(null),
  /** Flux / Argo CD: the repo rollouts propose changes to, and this cluster's directory in it. */
  gitopsRepo: z.object({ id: z.uuid(), name: z.string(), url: z.string(), baseBranch: z.string(), clusterPath: z.string() }).nullable(),
  /** The bootstrap pull request (setup wizard), when one was opened for this cluster. */
  bootstrap: z.object({ name: z.string(), prUrl: z.string().nullable(), mergedAt: z.string().nullable(), readyAt: z.string().nullable() }).nullable(),
  releases: z.array(
    z.object({
      namespace: z.string(),
      name: z.string(),
      chart: z.string(),
      version: z.string(),
      /** The artifact Flux deployed (OCI digest or Git revision prefix), for provenance; null otherwise. */
      artifact: z.string().nullable(),
      appVersion: z.string().nullable(),
      status: z.string(),
      managedBy: z.enum(["helm", "flux", "argocd"]),
      /** Workload health (core/health releaseHealth). */
      health: ReleaseHealth,
      /** The chart in Charthouse's catalog, when there is one with this name. */
      catalog: z
        .object({
          chartId: z.uuid(),
          chartVersionId: z.uuid().nullable(),
          latestVersion: z.string().nullable(),
          /** The newest catalog version's id (the planner's `to`). */
          latestVersionId: z.uuid().nullable().default(null),
          /** Counted as behind (core/chart-currency isBehind): false for a release that's app-current via image automation. */
          behind: z.boolean(),
          currency: ChartCurrency.nullable().default(null),
        })
        .nullable(),
      /** The image version it runs (agent-reported images), next to the chart version; null when no images were reported. */
      runningImages: RunningImageVersion.nullable().default(null),
      deliveredBy: DeliveredBy,
      /** "Roll back to <version>": only after a done Charthouse upgrade it still runs; null from older APIs. */
      rollback: ReleaseRollback.nullable().default(null),
      /** From the images it runs; null until they're scanned. */
      security: RunningSecurity.nullable(),
      /** How it's delivered, as the agent reports it (chart source URL, the Flux Kustomization / Argo CD Application that applies it); null from older agents. */
      origin: ReleaseOrigin.nullable().default(null),
      /** Release drift against what Charthouse delivered (not snoozed); null when none or not compared. */
      drift: z.object({ kinds: z.array(DriftKind), severity: DriftSeverity }).nullable().default(null),
    }),
  ),
  crds: z.array(
    z.object({
      name: z.string(),
      group: z.string(),
      kind: z.string(),
      scope: z.string(),
      servedVersions: z.array(z.string()),
      storageVersion: z.string().nullable(),
      storedVersions: z.array(z.string()),
      drift: DriftStatus,
      /** Custom resources of this CRD on the cluster; null when the agent didn't count them. */
      objects: z.number().int().nullable(),
      /** The release whose chart version ships this CRD, when one does. */
      ownedBy: z.object({ release: z.string(), namespace: z.string(), chart: z.string(), version: z.string() }).nullable(),
      expectedRevisionId: z.uuid().nullable(),
      shippedBy: CrdShippedBy.nullable(),
    }),
  ),
  /** Summed over releases whose running images are scanned; null when none is. */
  vulnerabilities: RunningSecurity.extend({ releasesScanned: z.number().int() }).nullable(),
  attention: z.array(ClusterAttentionItem),
  /** This cluster's rollout targets, newest rollout first (at most 50). */
  rollouts: z.array(
    z.object({
      ref: z.string(),
      kind: z.enum(["upgrade", "remove", "adopt", "rollback"]),
      status: z.enum(["planned", "approved", "running", "paused", "done", "aborted"]),
      chart: z.string(),
      chartId: z.uuid(),
      toVersion: z.string(),
      fromVersion: z.string().nullable(),
      releaseNamespace: z.string(),
      releaseName: z.string(),
      wave: z.number().int(),
      targetStatus: z.enum(["pending", "delivered", "held", "healthy", "failed", "skipped"]),
      prUrl: z.string().nullable(),
      /** The PR's state as last polled from the forge (null: not checked, or no PR). */
      prState: z.enum(["open", "merged", "closed"]).nullable().default(null),
      createdAt: z.iso.datetime(),
      updatedAt: z.iso.datetime(),
    }),
  ),
  /** Rollout events of rollouts that target this cluster and audit events about it, newest first (at most 40). */
  activity: z.array(
    z.object({
      at: z.iso.datetime(),
      source: z.enum(["rollout", "audit"]),
      actor: z.string(),
      message: z.string(),
      tone: z.enum(["info", "breaking", "safe"]),
      rolloutRef: z.string().nullable(),
    }),
  ),
});
export type ClusterDetail = z.infer<typeof ClusterDetail>;

/** Most distinct images the agent reports per release. */
export const AGENT_IMAGES_PER_RELEASE = 50;

/** One image a release runs: the container spec's image reference, the sha256 its pods run (pod status imageID; null before it starts), which containers use it. */
export const AgentReleaseImage = z.object({
  image: z.string().min(1).max(512),
  digest: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .nullable(),
  containers: z.array(z.string().max(253)).max(20),
  init: z.boolean(),
});
export type AgentReleaseImage = z.infer<typeof AgentReleaseImage>;

/**
 * Flux image automation objects (image.toolkit.fluxcd.io), read only with the agent's read rules on imagepolicies
 * and imageupdateautomations: names, the image each policy resolved (status), each automation's update path, the
 * GitRepository it writes to (its URL without credentials) and the branches it checks out and pushes to.
 */
export const AgentImageAutomation = z.object({
  policies: z.array(z.object({ namespace: z.string().max(253), name: z.string().max(253), image: z.string().max(512).nullable() })).max(500),
  automations: z
    .array(
      z.object({
        namespace: z.string().max(253),
        name: z.string().max(253),
        /** spec.update.path (null: unset, the repository root). */
        path: z.string().max(1024).nullable(),
        /** spec.sourceRef and that GitRepository's URL (url null when the agent can't read GitRepositories). Absent from older agents. */
        source: z.object({ kind: z.string().max(64), namespace: z.string().max(253), name: z.string().max(253), url: z.string().max(2048).nullable() }).nullable().optional(),
        /** spec.git.checkout.ref.branch, else the GitRepository's spec.ref.branch (null: unknown). */
        checkoutBranch: z.string().max(253).nullable().optional(),
        /** spec.git.push.branch (null: pushes to the branch it checked out). */
        pushBranch: z.string().max(253).nullable().optional(),
      }),
    )
    .max(200),
});
export type AgentImageAutomation = z.infer<typeof AgentImageAutomation>;

/** What the spoke agent sends (POST /api/agent/report). Metadata only: never release values or secrets. */
export const AgentReport = z.object({
  agentVersion: z.string().max(64),
  kubeVersion: z.string().max(64),
  releases: z
    .array(
      z.object({
        namespace: z.string().max(253),
        name: z.string().max(253),
        chart: z.string().max(253),
        version: z.string().max(128),
        appVersion: z.string().max(128).nullable(),
        status: z.string().max(64),
        revision: z.number().int().nullable(),
        managedBy: z.enum(["helm", "flux", "argocd"]),
        updatedAt: z.iso.datetime().nullable(),
        /** The release's workloads; absent from agents older than workload health. */
        health: WorkloadHealth.optional(),
        /** Objects the release owns (status, Warning events, owner links; never data, env or logs); absent from older agents. */
        resources: z.array(ReleaseResource).max(150).optional(),
        /** The release had more objects than the agent sends. */
        resourcesTruncated: z.boolean().optional(),
        /** Images its pods run (spec image ref + digest from pod status); absent from older agents. Never env, args or anything else from the spec. */
        images: z.array(AgentReleaseImage).max(AGENT_IMAGES_PER_RELEASE).optional(),
        /** How it's delivered (chart source, the object that applies it); absent from older agents. URLs and names only. */
        origin: ReleaseOrigin.optional(),
        /**
         * The Helm release the controller object (namespace/name above: the HelmRelease or Application) manages. Flux:
         * spec.releaseName or <targetNamespace>-<name>, in the storage namespace; Argo CD: helm.releaseName or the
         * Application's name, in destination.namespace; Helm: the release itself. Absent from older agents.
         */
        release: HelmReleaseId.optional(),
        /** Argo CD Applications: sync state, live revision, destination, project, generating ApplicationSet. Absent from older agents. */
        argo: AgentArgoApp.optional(),
        /**
         * Drift: HMAC-SHA256 of the release's values (canonical JSON) keyed from the agent's own token
         * (core/release-drift valuesFingerprint), as `<keyId>:<hmac>`. The hub only compares it for equality; it can't
         * be reversed. Sent by the Go agent; absent from older agents or when the values can't be read.
         */
        valuesFingerprint: z
          .string()
          .regex(/^[0-9a-f]{16}:[0-9a-f]{64}$/)
          .optional(),
        /** Flux HelmReleases: suspend, Ready, drift detection mode. Sent by the Go agent; absent from older agents. */
        flux: AgentFluxStatus.optional(),
        /** Live objects that differ from the release manifest (field paths only). Sent by the Go agent; absent from older agents or when comparing is off. */
        objectDrift: AgentObjectDrift.optional(),
        /** Argo CD: the resources the Application reports OutOfSync (names only). Sent by the Go agent; absent from older agents. */
        argoOutOfSync: z.array(AgentArgoResource).max(50).optional(),
      }),
    )
    .max(5000),
  crds: z
    .array(
      z.object({
        name: z.string().max(253),
        group: z.string().max(253),
        kind: z.string().max(253),
        scope: z.enum(["Namespaced", "Cluster"]),
        servedVersions: z.array(z.string().max(64)).max(64),
        storageVersion: z.string().max(64).nullable(),
        storedVersions: z.array(z.string().max(64)).max(64),
        /** core/drift crdSpecDigest of the live spec. */
        specDigest: z.string().regex(/^[0-9a-f]{64}$/),
        /** Custom resources of this CRD (metadata-only list); absent from older agents. */
        objects: z.number().int().min(0).optional(),
      }),
    )
    .max(2000),
  /** Group/versions the cluster serves ("v1", "apps/v1", "cert-manager.io/v1"); absent from older agents. Rendered checks read it. */
  apiResources: z.array(z.string().max(253)).max(1000).optional(),
  /** Trivy Operator VulnerabilityReports (optional; only when the CRD exists). Absent from older agents. */
  vulnerabilityReports: AgentVulnerabilityReports.optional(),
  /** Flux image automation objects (image.toolkit.fluxcd.io; only with the read rules). Absent: not readable or older agent. */
  imageAutomation: AgentImageAutomation.optional(),
  /** Flux GitRepositories (namespace, name, URL without credentials): setup's Flux source default. Absent from older agents. */
  fluxSources: z
    .array(z.object({ namespace: z.string().max(253), name: z.string().max(253), url: z.string().max(2048).nullable() }))
    .max(200)
    .optional(),
  /** Admission engines found in the cluster (Sigstore policy-controller, Kyverno), by their CRDs. Sent by the Go agent; absent from older agents. */
  admission: AgentAdmissionEngines.optional(),
});
export type AgentReport = z.infer<typeof AgentReport>;

export const FleetOverview = z.object({
  totals: z.object({ clusters: z.number().int(), environments: z.number().int(), crdsAhead: z.number().int(), crdsBehind: z.number().int(), crdsModified: z.number().int(), notSeen: z.number().int() }),
  /** Charts running somewhere in the fleet, for the chart filter. */
  charts: z.array(z.string()),
  chart: z.string().nullable(),
  /** Newest version of the chart in Charthouse's catalog. */
  latest: z.string().nullable(),
  /** Versions of the chart running across the matching clusters, with the CRD severity of upgrading each to `latest`. */
  spread: z.array(z.object({ version: z.string(), clusters: z.number().int(), severity: Severity.nullable(), inCatalog: z.boolean() })),
  clusters: z.array(ClusterSummary.extend({ chartVersion: z.string().nullable() })),
});
export type FleetOverview = z.infer<typeof FleetOverview>;

// ---------------------------------------------------------------------------
// Values layers (Phase 4)

export const LayerScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("environment"), value: z.string().min(1).max(63) }),
  z.object({ kind: z.literal("label"), value: z.string().min(3).max(127) }),
  z.object({ kind: z.literal("cluster"), value: z.uuid() }),
]);
export type LayerScope = z.infer<typeof LayerScope>;

export const ValuesLayer = z.object({
  id: z.uuid(),
  scope: LayerScope,
  /** "environment prod", "label tier=edge", "cluster prod-use1-a" */
  label: z.string(),
  valuesYaml: z.string(),
  updatedBy: z.string().nullable(),
  updatedAt: z.iso.datetime(),
});
export type ValuesLayer = z.infer<typeof ValuesLayer>;

/** How a target's chart secrets reach its cluster (core/secrets secretDelivery). */
export const SecretDelivery = z.object({ via: z.enum(["git", "agent"]), summary: z.string() });
export type SecretDelivery = z.infer<typeof SecretDelivery>;

export const EffectiveValues = z.object({
  chartVersion: z.object({ id: z.uuid(), version: z.string() }),
  cluster: z.object({ id: z.uuid(), name: z.string(), driver: Driver, environment: z.string().nullable() }),
  /** The cluster's GitOps repo (Flux / Argo CD), when connected. */
  repo: z.object({ id: z.uuid(), name: z.string(), url: z.string(), baseBranch: z.string() }).nullable(),
  /** Where clusters pull this chart version from (registry or Helm repo); null when it's published nowhere. */
  chartSource: z.string().nullable(),
  release: z.object({ name: z.string(), namespace: z.string() }),
  /** Layers that apply to the cluster, lowest precedence first. */
  layers: z.array(z.object({ label: z.string(), valuesYaml: z.string() })),
  /** The layers merged (what a deploy passes over the chart's defaults). */
  overridesYaml: z.string(),
  /** Chart defaults + overrides: what the release actually gets. */
  mergedYaml: z.string(),
  hasSchema: z.boolean(),
  schemaErrors: z.array(z.object({ path: z.string(), message: z.string() })),
  /** Why chart secrets hold delivery to this cluster (empty: fine), and notes. */
  secretHolds: z.array(z.string()).default([]),
  secretNotes: z.array(z.string()).default([]),
  /** How chart secrets reach the cluster: in the Git change (flux, argocd) or applied by the agent before helm upgrade (helm, managed). */
  secretDelivery: SecretDelivery.nullable().default(null),
  /** The files the cluster's delivery driver would receive. */
  delivery: z.array(z.object({ path: z.string(), content: z.string(), note: z.string().optional() })),
});
export type EffectiveValues = z.infer<typeof EffectiveValues>;

// ---------------------------------------------------------------------------
// Overview metrics

const DriftTotals = z.object({ in_sync: z.number().int(), behind: z.number().int(), ahead: z.number().int(), modified: z.number().int(), untracked: z.number().int() });
export const OverviewMetrics = z.object({
  generatedAt: z.string(),
  clusters: z.object({
    total: z.number().int(),
    /** Reported within the last hour. */
    reporting: z.number().int(),
    freshness: z.object({ live: z.number().int(), recent: z.number().int(), stale: z.number().int(), silent: z.number().int() }),
  }),
  environments: z.array(
    z.object({
      name: z.string(),
      clusters: z.number().int(),
      drift: DriftTotals,
      releases: z.number().int(),
      releasesBehind: z.number().int(),
      drivers: z.object({ flux: z.number().int(), argocd: z.number().int(), helm: z.number().int(), managed: z.number().int() }),
    }),
  ),
  drift: DriftTotals,
  releases: z.object({ total: z.number().int(), tracked: z.number().int(), onLatest: z.number().int() }),
  currency: z.array(
    z.object({ chart: z.string(), latest: z.string().nullable(), onLatest: z.number().int(), minorBehind: z.number().int(), majorBehind: z.number().int(), unknown: z.number().int() }),
  ),
  rollouts: z.object({
    total: z.number().int(),
    byStatus: z.object({ planned: z.number().int(), approved: z.number().int(), running: z.number().int(), paused: z.number().int(), done: z.number().int(), aborted: z.number().int() }),
    active: z.number().int(),
    awaiting: z.number().int(),
    targetsHealthy: z.number().int(),
    targetsFailed: z.number().int(),
    successRate: z.number().nullable(),
    medianHoursToDone: z.number().nullable(),
  }),
  activity: z.array(z.object({ day: z.string(), delivered: z.number().int(), healthy: z.number().int(), failed: z.number().int() })),
  catalog: z.object({ upgrades: z.number().int(), bySeverity: z.object({ breaking: z.number().int(), warning: z.number().int(), safe: z.number().int(), none: z.number().int() }) }),
});
export type OverviewMetrics = z.infer<typeof OverviewMetrics>;

// ---------------------------------------------------------------------------
// OCI registries

/** How credentials for a registry are obtained (see @charthouse/core/registry for the secret keys each needs). */
export const RegistryProvider = z.enum(["generic", "ghcr", "chainguard", "dockerhub", "harbor", "quay", "acr", "gar", "ecr"]);
export type RegistryProvider = z.infer<typeof RegistryProvider>;

/** Non-secret provider settings (e.g. ECR `region`). Credentials never go here. */
export const RegistryOptions = z.record(z.string().max(40), z.string().max(100));

export const OciRegistry = z.object({
  id: z.uuid(),
  name: z.string(),
  url: z.string(),
  provider: z.string(),
  options: z.record(z.string(), z.unknown()),
  /** Secret with the provider's keys (username/password, key.json, AWS keys); never the credentials. */
  credentialsRef: z.string().nullable(),
  /** Pull secret clusters use for this registry, rendered into delivery files. */
  pullSecretName: z.string().nullable(),
  /** Plain HTTP (a localhost registry, development only). */
  plainHttp: z.boolean(),
  publications: z.number().int(),
  createdAt: z.string(),
});
export type OciRegistry = z.infer<typeof OciRegistry>;

export const ChartPublication = z.object({
  chartVersionId: z.uuid(),
  version: z.string(),
  registryId: z.uuid(),
  registry: z.string(),
  ref: z.string(),
  digest: z.string(),
  publishedBy: z.string(),
  publishedAt: z.string(),
});
export type ChartPublication = z.infer<typeof ChartPublication>;

// ---------------------------------------------------------------------------
// GitOps repos

/** github: GitHub / GitHub Enterprise. gitlab: gitlab.com or self-managed. gitea: Gitea or Forgejo. local: development only. */
export const GitopsProvider = z.enum(["github", "gitlab", "gitea", "local"]);

export const GitopsRepo = z.object({
  id: z.uuid(),
  name: z.string(),
  provider: GitopsProvider,
  url: z.string(),
  apiUrl: z.string().nullable(),
  baseBranch: z.string(),
  pathPrefix: z.string(),
  /** app: Charthouse's GitHub App mints short-lived repo-scoped tokens. token: a token in the secret named by credentialsRef. */
  auth: z.enum(["app", "token"]),
  /** Name of the Kubernetes/SOPS secret holding the token; never the token. */
  credentialsRef: z.string().nullable(),
  clusters: z.number().int(),
  createdAt: z.string(),
});
export type GitopsRepo = z.infer<typeof GitopsRepo>;

// ---------------------------------------------------------------------------
// Rollouts (Phase 4)

export const RolloutSlice = z.object({
  /** Deprecated single environment; prefer `environments`. */
  environment: z.string().max(63).optional(),
  /** Any of these environments (empty or absent: all). */
  environments: z.array(z.string().max(63)).max(50).optional(),
  /** How waves are cut: by environment (default), canary then the rest, all at once, or one cluster at a time. */
  waves: z.enum(["environments", "canary", "single", "each"]).optional(),
  driver: Driver.optional(),
  /** key=value */
  label: z.string().max(127).optional(),
  clusterIds: z.array(z.uuid()).max(1000).optional(),
});
export type RolloutSlice = z.infer<typeof RolloutSlice>;

/**
 * First install: clusters in the slice that don't run the chart get it as a new release here.
 * The namespace must already exist (Charthouse never creates namespaces; they're platform-owned).
 */
export const RolloutInstall = z.object({
  /** A DNS-1123 label. */
  namespace: z
    .string()
    .min(1)
    .max(63)
    .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "a Kubernetes namespace: lowercase letters, digits and dashes"),
  /** Helm release name rules: at most 53 characters, DNS-1123 (lowercase letters, digits and dashes). */
  releaseName: z
    .string()
    .min(1)
    .max(53)
    .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "a Helm release name: lowercase letters, digits and dashes"),
});
export type RolloutInstall = z.infer<typeof RolloutInstall>;

const ValuesChange = z.object({ path: z.string(), kind: z.enum(["added", "removed", "changed"]), before: z.unknown().optional(), after: z.unknown().optional() });
const Wave = z.object({ n: z.number().int(), name: z.string(), clusterIds: z.array(z.uuid()), gate: z.string() });
const PlanPath = z.object({
  /** The starting version; "new install" for the install path. */
  from: z.string(),
  /** A new install: every CRD the version ships counts as added. */
  install: z.boolean().optional(),
  clusters: z.number().int(),
  inCatalog: z.boolean(),
  severity: Severity,
  crds: z.array(
    z.object({
      name: z.string(),
      status: z.enum(["added", "changed"]),
      severity: Severity,
      changes: z.array(z.object({ severity: Severity, path: z.string(), message: z.string() })),
    }),
  ),
  removedCrds: z.array(z.string()),
  irreversible: z.string().nullable(),
});
/** A safe way through the catalog: hops that keep stored CRD versions served, with storage migrations where needed. */
export const UpgradePath = z.object({
  ok: z.boolean(),
  steps: z.array(
    z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("upgrade"), from: z.string(), to: z.string(), severity: Severity, reason: z.string() }),
      z.object({ kind: z.literal("migrate"), version: z.string(), crds: z.array(z.object({ crd: z.string(), from: z.array(z.string()), to: z.string() })), reason: z.string() }),
    ]),
  ),
  hops: z.number().int(),
  breakingHops: z.number().int(),
  migrations: z.number().int(),
  blocking: z.object({ crd: z.string(), version: z.string(), reason: z.string() }).nullable(),
  summary: z.string(),
});
export type UpgradePath = z.infer<typeof UpgradePath>;

/** A storage-version migration a target runs before its upgrade (core/storage-migration.ts). */
export const StorageMigrationStep = z.object({
  crd: z.string(),
  /** status.storedVersions now. */
  from: z.array(z.string()),
  /** The storage version objects are rewritten in; storedVersions is trimmed to it. */
  to: z.string(),
  group: z.string(),
  resource: z.string(),
  scope: z.enum(["Namespaced", "Cluster"]),
  /** Objects the agent last counted; null when it didn't count. */
  objects: z.number().int().nullable(),
});
export type StorageMigrationStep = z.infer<typeof StorageMigrationStep>;

/** A migration step on the rollout page: where it is, live. */
export const StorageMigrationState = StorageMigrationStep.extend({
  /** pending: not started; held: the opt-in or the agent isn't ready; running: the agent is on it (or a continuation is queued); done: trimmed; failed. */
  status: z.enum(["pending", "held", "running", "done", "failed"]),
  progress: MigrationProgress.nullable(),
  /** Commands run for it so far (a run stops after its time budget and the next continues). */
  runs: z.number().int(),
});
export type StorageMigrationState = z.infer<typeof StorageMigrationState>;

const Excluded = z.object({
  clusterId: z.uuid(),
  name: z.string(),
  fromVersion: z.string().nullable(),
  reason: z.string(),
  blocked: z.boolean().default(false),
  /** For a cluster held back by stored versions the target stops serving: the suggested safe path. */
  path: UpgradePath.optional(),
  /** Held because Charthouse doesn't deliver the release (repo-delivered or installed outside Git): adopt it first. */
  adopt: AdoptRef.optional(),
});

/**
 * upgrade: move a slice to one version (first installs included). remove: take the chart's release off the slice's
 * clusters. adopt: move one running release Charthouse didn't deliver under Charthouse (adoption.ts), unchanged. rollback: take the clusters of a done rollout back to
 * the version they ran before it (rollback-release.ts).
 */
export const RolloutKind = z.enum(["upgrade", "remove", "adopt", "rollback"]);
export type RolloutKind = z.infer<typeof RolloutKind>;

/** What a remove rollout leaves behind (also in `notes`, in words). */
export const RolloutRemoval = z.object({
  /** CRDs of the versions the targets run: Helm never deletes them, so they and their custom resources stay. */
  crdsLeft: z.array(z.string()),
});
export type RolloutRemoval = z.infer<typeof RolloutRemoval>;

/** A rollback rollout: the done rollout it rolls back, and what it can't undo (core/rollback rollbackReleasePlan). */
export const RollbackInfo = z.object({
  rollsBack: z.string(),
  fromVersion: z.string(),
  toVersion: z.string(),
  /** CRDs that stay, storage-version migrations, values that stop applying. Empty: a clean rollback. */
  irreversible: z.array(z.string()),
  actions: z.array(z.object({ name: z.string(), driver: Driver, action: z.string() })),
});
export type RollbackInfo = z.infer<typeof RollbackInfo>;

/** A GitOps pull request as last polled: open, merged (with its merge commit) or closed without merging, and checks where cheap. */
export const PullRequestState = z.object({
  state: z.enum(["open", "merged", "closed"]),
  mergeCommit: z.string().nullable(),
  checks: z.enum(["passing", "failing", "pending", "conflict"]).nullable(),
  checkedAt: z.string().nullable(),
});
export type PullRequestState = z.infer<typeof PullRequestState>;

export const RolloutPlan = z.object({
  kind: RolloutKind.default("upgrade"),
  chart: z.object({ id: z.uuid(), name: z.string() }),
  /** Upgrades: the target version. Removals: a reference version (the newest catalog version the targets run); each target's fromVersion is what it runs. */
  toVersion: z.object({ id: z.uuid(), version: z.string() }),
  /** Removals only (null for upgrades). */
  removal: RolloutRemoval.nullable().default(null),
  slice: RolloutSlice,
  /** First install where the chart isn't running (null: the rollout only upgrades). */
  install: RolloutInstall.nullable().default(null),
  severity: Severity,
  approvalsRequired: z.number().int(),
  inSlice: z.number().int(),
  /** Clusters in the slice that don't run the chart (install targets included). */
  notRunning: z.number().int(),
  paths: z.array(PlanPath),
  targets: z.array(
    z.object({
      clusterId: z.uuid(),
      name: z.string(),
      environment: z.string().nullable(),
      region: z.string().nullable(),
      driver: Driver,
      /** null: a new install. */
      fromVersion: z.string().nullable(),
      release: z.object({ name: z.string(), namespace: z.string() }),
      wave: z.number().int(),
      valuesChanges: z.array(ValuesChange),
      valuesChangesTotal: z.number().int(),
      overrideWarnings: z.array(z.string()),
      /** How chart secrets reach this cluster (Git, or the agent before helm upgrade); absent: none. */
      secrets: SecretDelivery.nullable().optional(),
      /** Rendered objects now vs. after the upgrade (sandboxed renderer); absent when not computed. */
      objectDiff: TargetObjectDiff.optional(),
      /** Storage-version migrations that run first (irreversible); absent or empty: none. */
      migrations: z.array(StorageMigrationStep).optional(),
    }),
  ),
  excluded: z.array(Excluded),
  waves: z.array(Wave),
  notes: z.array(z.string()),
  /** Checks on rendered manifests per cluster (removed APIs, ownership conflicts, missing dependencies). */
  renderedChecks: RenderedChecks.optional(),
  /** Lifecycle policies that refuse this plan (freezes, promotion evidence, version policy); empty: it can be saved. */
  blockedBy: z.array(z.string()).default([]),
  /** Rollbacks: what it rolls back and what it can't undo (null for other kinds). */
  rollback: RollbackInfo.nullable().default(null),
  /** Signature verification of every image (and OCI chart) the version runs, per wave environment; null: not judged (removals, older plans). */
  signatures: PlanSignatures.nullable().default(null),
});
export type RolloutPlan = z.infer<typeof RolloutPlan>;

export const RolloutStatus = z.enum(["planned", "approved", "running", "paused", "done", "aborted"]);
export const TargetStatus = z.enum(["pending", "delivered", "held", "healthy", "failed", "skipped"]);

export const RolloutSummary = z.object({
  id: z.uuid(),
  ref: z.string(),
  kind: RolloutKind.default("upgrade"),
  chart: z.string(),
  toVersion: z.string(),
  slice: z.string(),
  status: RolloutStatus,
  severity: Severity,
  targets: z.number().int(),
  healthy: z.number().int(),
  failed: z.number().int(),
  currentWave: z.number().int(),
  waves: z.number().int(),
  /** Removals: how many CRDs Helm leaves on the clusters; null for upgrades. */
  crdsLeft: z.number().int().nullable().default(null),
  createdByName: z.string(),
  createdAt: z.string(),
});
export type RolloutSummary = z.infer<typeof RolloutSummary>;

/** What rolling a wave back can undo (core/rollback). */
export const RollbackRow = z.object({
  wave: z.number().int(),
  name: z.string(),
  clusters: z.array(z.string()),
  class: z.enum(["reversible", "crds-stay", "irreversible"]),
  reasons: z.array(z.string()),
  action: z.string(),
  /** Per cluster: the version a revert goes back to (null: none recorded). */
  lastKnownGood: z.array(z.object({ cluster: z.string(), version: z.string().nullable() })),
});
export type RollbackRow = z.infer<typeof RollbackRow>;

export const RolloutDetail = z.object({
  id: z.uuid(),
  ref: z.string(),
  kind: RolloutKind.default("upgrade"),
  chart: z.object({ id: z.uuid(), name: z.string() }),
  toVersion: z.object({ id: z.uuid(), version: z.string() }),
  /** Removals only (null for upgrades). */
  removal: RolloutRemoval.nullable().default(null),
  slice: z.string(),
  status: RolloutStatus,
  severity: Severity,
  approvalsRequired: z.number().int(),
  acknowledged: z.object({ by: z.string(), at: z.string() }).nullable(),
  currentWave: z.number().int(),
  createdBy: z.object({ id: z.string(), name: z.string() }),
  createdAt: z.string(),
  paths: z.array(PlanPath),
  excluded: z.array(Excluded),
  notRunning: z.number().int(),
  install: RolloutInstall.nullable().default(null),
  waves: z.array(Wave),
  notes: z.array(z.string()),
  rollbackPlan: z.array(RollbackRow),
  /** Rollbacks: what it rolls back and what it can't undo (null for other kinds). */
  rollback: RollbackInfo.nullable().default(null),
  /** Signature verification per wave environment, as last checked (null: not judged). */
  signatures: PlanSignatures.nullable().default(null),
  /** Done upgrades: whether "Roll back" can be planned from here (null otherwise). */
  rollbackOffer: z.object({ available: z.boolean(), toVersion: z.string().nullable(), reason: z.string() }).nullable().default(null),
  targets: z.array(
    z.object({
      id: z.uuid(),
      clusterId: z.uuid(),
      name: z.string(),
      environment: z.string().nullable(),
      region: z.string().nullable(),
      driver: Driver,
      wave: z.number().int(),
      /** null: a new install. */
      fromVersion: z.string().nullable(),
      release: z.object({ name: z.string(), namespace: z.string() }),
      status: TargetStatus,
      deliveryRef: z.string().nullable(),
      prUrl: z.string().nullable(),
      /** The PR's state as last polled from the forge (pull-requests.ts); null: not checked yet, or no PR. */
      pr: PullRequestState.nullable().default(null),
      note: z.string().nullable(),
      /** Held because Charthouse doesn't deliver the release: the release to adopt first (null otherwise). */
      adopt: AdoptRef.nullable().default(null),
      /** false: Charthouse doesn't deliver the running release, so it doesn't know its values; the values diff can't be trusted. */
      valuesKnown: z.boolean().default(true),
      files: z.array(z.object({ path: z.string(), content: z.string(), note: z.string().optional() })),
      valuesChanges: z.array(ValuesChange),
      valuesChangesTotal: z.number().int(),
      overrideWarnings: z.array(z.string()),
      objectDiff: TargetObjectDiff.optional(),
      secrets: SecretDelivery.nullable().optional(),
      /** Direct drivers: the agent commands for this target, newest first. */
      commands: z.array(CommandSummary).optional(),
      /** Storage-version migrations this target runs before its upgrade, with live progress. */
      migrations: z.array(StorageMigrationState).optional(),
    }),
  ),
  /** As planned (null for rollouts planned before rendered checks). */
  renderedChecks: RenderedChecks.nullable().default(null),
  approvals: z.array(z.object({ userId: z.string(), name: z.string(), at: z.string() })),
  /**
   * For the viewer: may they approve their own plan as the organization's only member (owner)? `confirm`: a
   * single-operator approval of a direct-driver plan, which needs `phrase` (the direct cluster names) typed and
   * the password re-entered (`password`), or a sign-in in the last 10 minutes when the account has no password.
   */
  soloApproval: z
    .object({ allowed: z.boolean(), reason: z.string().nullable(), confirm: z.object({ phrase: z.string(), password: z.boolean() }).nullable().default(null) })
    .default({ allowed: false, reason: null, confirm: null }),
  /** A solo-owner (or single-operator) approval completed this plan: one approval stood in for all `approvalsRequired`. */
  soloApproved: z.boolean().default(false),
  /**
   * The viewer's access on this rollout's clusters (every target), with the reason: shown on disabled buttons.
   * approve also applies the approval rules (nobody approves their own plan, tokens never approve).
   */
  viewerAccess: z.object({ approve: AccessDecision, deliver: AccessDecision, plan: AccessDecision }).nullable().default(null),
  /** Single-operator mode is on and this plan has direct-driver clusters: the page shows a warning banner. */
  singleOperator: z.boolean().default(false),
  /** Direct delivery raised the approvals the environments ask for to at least one. */
  directApprovalFloor: z.boolean().default(false),
  /** Held clusters a person skipped, per wave ("Skip held clusters in wave N"). */
  skipped: z.array(z.object({ wave: z.number().int(), clusters: z.array(z.string()), by: z.string(), at: z.string() })).default([]),
  /** Done rollouts: plain done, or done with clusters a person skipped (never delivered). Null until done. */
  outcome: z.enum(["done", "done_with_skipped"]).nullable().default(null),
  /** Planned by keep-current (keep-current.ts): what triggered it and whether it was auto-approved; null for other rollouts. */
  keepCurrent: KeepCurrentOrigin.nullable().default(null),
  events: z.array(z.object({ actor: z.string(), message: z.string(), tone: z.enum(["info", "breaking", "safe"]), at: z.string() })),
});
export type RolloutDetail = z.infer<typeof RolloutDetail>;

// ---------------------------------------------------------------------------
// Lifecycle staging: environment pipeline, freezes, fleet version policy

export const PromotionPolicy = z.object({
  /** Environment the evidence comes from; null: the previous stage. */
  from: z.string().max(63).nullable(),
  minClusters: z.number().int().min(1).max(1000),
  minHours: z.number().int().min(0).max(24 * 90),
  noFailures: z.boolean(),
});
export type PromotionPolicy = z.infer<typeof PromotionPolicy>;

export const EnvironmentStage = z.object({
  id: z.uuid(),
  name: z.string(),
  rank: z.number().int(),
  /** null: the default rule (1, or 2 for breaking). Breaking always adds one to an override. */
  approvalsRequired: z.number().int().nullable(),
  bakeMinutes: z.number().int(),
  /** null: every driver allowed. */
  allowedDrivers: z.array(Driver).nullable(),
  promotion: PromotionPolicy.nullable(),
  /** Where evidence comes from, resolved; null for the first stage or no policy. */
  promotionSource: z.string().nullable(),
  /** Keep current: Charthouse may merge its own keep-current PRs here once the forge reports the required checks passing (default off). */
  autoMergeKeepCurrent: z.boolean().default(false),
  clusters: z.number().int(),
  updatedBy: z.string().nullable(),
  updatedAt: z.string(),
});
export type EnvironmentStage = z.infer<typeof EnvironmentStage>;

export const Pipeline = z.object({
  stages: z.array(EnvironmentStage),
  /** Environments clusters use that aren't in the pipeline (no policy applies there). */
  unstaged: z.array(z.object({ name: z.string(), clusters: z.number().int() })),
});
export type Pipeline = z.infer<typeof Pipeline>;

export const FreezeWindow = z.object({
  id: z.uuid(),
  /** null: every environment. */
  environment: z.string().nullable(),
  startsAt: z.string(),
  endsAt: z.string(),
  reason: z.string(),
  createdBy: z.string(),
  createdAt: z.string(),
  state: z.enum(["active", "upcoming", "past"]),
});
export type FreezeWindow = z.infer<typeof FreezeWindow>;

export const VersionPolicy = z.object({
  /** SemVer ranges (`^1.4`, `>=1.2 <2`, `1.x`); a version must match one. Empty allows all. */
  allowed: z.array(z.string().max(200)).max(50),
  blocked: z.array(z.string().max(200)).max(50),
  /** No cluster more than this many minor versions behind the newest approved; null: no limit. */
  maxMinorSkew: z.number().int().min(0).max(100).nullable(),
  /** Environments the skew rule applies to; empty: all. */
  skewEnvironments: z.array(z.string().max(63)).max(50),
  /** End of life per version line (`1` or `1.4`), ISO date. */
  eol: z.array(z.object({ line: z.string().max(32), date: z.string().max(32) })).max(100),
});
export type VersionPolicy = z.infer<typeof VersionPolicy>;

export const PolicyViolation = z.object({
  chartId: z.uuid(),
  chart: z.string(),
  clusterId: z.uuid(),
  cluster: z.string(),
  environment: z.string().nullable(),
  release: z.string(),
  namespace: z.string(),
  version: z.string(),
  rule: z.enum(["blocked", "not_allowed", "eol", "skew"]),
  message: z.string(),
});
export type PolicyViolation = z.infer<typeof PolicyViolation>;

export const ChartPolicy = z.object({
  chart: z.object({ id: z.uuid(), name: z.string() }),
  policy: VersionPolicy,
  configured: z.boolean(),
  updatedBy: z.string().nullable(),
  updatedAt: z.string().nullable(),
  /** Newest catalog version that's allowed, not blocked, not past EOL and not a prerelease. */
  newestApproved: z.string().nullable(),
  versions: z.array(z.object({ version: z.string(), allowed: z.boolean(), reason: z.string().nullable(), eol: z.string().nullable(), eolPassed: z.boolean() })),
  violations: z.array(PolicyViolation),
});
export type ChartPolicy = z.infer<typeof ChartPolicy>;

export const PromotionEvidence = z.object({
  environment: z.string(),
  from: z.string().nullable(),
  allowed: z.boolean(),
  reasons: z.array(z.string()),
  policy: z.object({ minClusters: z.number().int(), minHours: z.number().int(), noFailures: z.boolean() }).nullable(),
  needed: z.number().int(),
  qualified: z.number().int(),
  readyAt: z.string().nullable(),
  clusters: z.array(z.object({ clusterId: z.uuid(), name: z.string(), version: z.string().nullable(), healthySince: z.string().nullable(), failed: z.boolean(), failure: z.string().nullable() })),
});
export type PromotionEvidence = z.infer<typeof PromotionEvidence>;

export const PolicyCheck = z.object({
  blocked: z.array(z.string()),
  warnings: z.array(z.string()),
  approvalsRequired: z.number().int().optional(),
  bakeMinutesByEnvironment: z.record(z.string(), z.number().int()),
  heldTargets: z.array(z.object({ clusterId: z.uuid(), reason: z.string() })),
  evidence: z.array(PromotionEvidence),
});
export type PolicyCheck = z.infer<typeof PolicyCheck>;

const envName = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "lowercase letters, digits and dashes");

// ---------------------------------------------------------------------------
// Image watches

export const ImagePolicy = z.discriminatedUnion("kind", [
  /** The highest tag satisfying a SemVer range; prereleases only when the range names one. */
  z.object({ kind: z.literal("semver"), range: z.string().min(1).max(200) }),
  /** One fixed tag (main, latest): a new digest behind it is the change. */
  z.object({ kind: z.literal("track"), tag: z.string().min(1).max(128) }),
]);
export type ImagePolicy = z.infer<typeof ImagePolicy>;

const valuesPath = z.string().min(1).max(200);

export const ImageWatch = z.object({
  id: z.uuid(),
  chartId: z.uuid(),
  chartName: z.string(),
  registryId: z.uuid(),
  registry: z.string(),
  /** host/repository */
  image: z.string(),
  repository: z.string(),
  policy: ImagePolicy,
  tagPath: z.string(),
  digestPath: z.string().nullable(),
  mode: z.enum(["inline", "split"]),
  setAppVersion: z.boolean(),
  bump: z.enum(["patch", "minor"]),
  publishRegistryId: z.uuid().nullable(),
  publishRegistry: z.string().nullable(),
  enabled: z.boolean(),
  intervalMinutes: z.number().int(),
  webhookConfigured: z.boolean(),
  lastCheckedAt: z.string().nullable(),
  lastTag: z.string().nullable(),
  lastDigest: z.string().nullable(),
  lastResult: z.string().nullable(),
  lastChartVersion: z.object({ id: z.uuid(), version: z.string() }).nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
});
export type ImageWatch = z.infer<typeof ImageWatch>;

const ImageWatchFields = z.object({
  registryId: z.uuid(),
  /** acme/billing-api (or host/acme/billing-api, matching the registry). */
  repository: z.string().min(1).max(300),
  policy: ImagePolicy,
  tagPath: valuesPath.optional(),
  digestPath: valuesPath.nullable().optional(),
  mode: z.enum(["inline", "split"]).optional(),
  setAppVersion: z.boolean().optional(),
  bump: z.enum(["patch", "minor"]).optional(),
  publishRegistryId: z.uuid().nullable().optional(),
  enabled: z.boolean().optional(),
  intervalMinutes: z.number().int().min(5).max(1440).optional(),
});

export const ImageCheckOutcome = z.object({
  result: z.enum(["published", "unchanged", "waiting", "failed", "busy"]),
  message: z.string(),
  tag: z.string().nullable(),
  digest: z.string().nullable(),
  chartVersionId: z.uuid().nullable(),
  version: z.string().nullable(),
});
export type ImageCheckOutcome = z.infer<typeof ImageCheckOutcome>;

export const ImageWatchEvent = z.object({
  id: z.uuid(),
  tag: z.string().nullable(),
  digest: z.string().nullable(),
  chartVersionId: z.uuid().nullable(),
  version: z.string().nullable(),
  result: z.enum(["published", "waiting", "failed"]),
  message: z.string(),
  actor: z.string(),
  at: z.string(),
});
export type ImageWatchEvent = z.infer<typeof ImageWatchEvent>;

// ---------------------------------------------------------------------------
// Errors

const errors = {
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  INVALID_CHART: { status: 422, message: "Invalid chart", data: z.object({ problems: z.array(Problem) }) },
  SOURCE_UNREACHABLE: { status: 502, message: "Could not reach the chart source" },
  CONFLICT: { status: 409, message: "Already exists" },
} as const;

const base = oc.errors(errors);

// ---------------------------------------------------------------------------
// Procedures

/** 20 MiB of base64: well past any sane chart archive. */
const MAX_ARCHIVE_BASE64 = 20 * 1024 * 1024 * (4 / 3);

export const contract = {
  charts: {
    list: base.input(z.object({ includeArchived: z.boolean().default(false) }).default({ includeArchived: false })).output(z.array(ChartSummary)),
    /** The catalog list page: every chart (archived too), filtered with core/list-pages CHARTS, with facet counts. */
    browse: base
      .input(z.object({ filter: ListFilter.default({ facets: {}, ranges: {} }) }).default({ filter: { facets: {}, ranges: {} } }))
      .output(z.object({ rows: z.array(ChartSummary.extend({
                /** Clusters running it. */
                deployed: z.number().int(),
                /** Releases of it agents report, and how many are behind the newest (core/chart-currency: app-current via image automation doesn't count). */
                releases: z.number().int(),
                behindReleases: z.number().int(),
                /** Releases on an older chart whose images are already the newest version's and whose newer chart changes only image tags. */
                appCurrentReleases: z.number().int().default(0),
                /** Versions releases run, newest first, with how many releases run each (behind: any of them counts as behind; appCurrent: how many are app-current). */
                running: z.array(z.object({ version: z.string(), releases: z.number().int(), behind: z.boolean(), appCurrent: z.number().int().default(0) })),
                behind: z.boolean(),
              })), matching: z.number().int(), total: z.number().int(), ...ListMeta })),
    get: base.input(z.object({ id: z.uuid() })).output(ChartDetail),
    /** One version and its CRD changes; against the previous version unless `againstVersionId` names another. */
    version: base.input(z.object({ chartVersionId: z.uuid(), againstVersionId: z.uuid().optional() })).output(ChartVersionDetail),
    /** The safe path from `fromVersion` to a version; with `clusterId`, that cluster's live storedVersions count. */
    upgradePath: base
      .input(z.object({ chartId: z.uuid(), fromVersion: z.string().min(1).max(64), toVersionId: z.uuid(), clusterId: z.uuid().optional() }))
      .output(UpgradePath.extend({ assumed: z.boolean() })),
    file: base
      .input(z.object({ chartVersionId: z.uuid(), path: z.string().min(1) }))
      .output(z.object({ path: z.string(), role: z.string(), content: z.string() })),
    /** Import a packaged chart (.tgz), as `helm package` produces. */
    importArchive: base
      .input(z.object({ filename: z.string().max(255), base64: z.string().min(1).max(MAX_ARCHIVE_BASE64) }))
      .output(ImportResult),
    /** Author a new chart from a template; returns its first draft. */
    create: base
      .input(
        z.object({
          template: ChartTemplate,
          name: z
            .string()
            .min(1)
            .max(53)
            .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "lowercase letters, digits and dashes"),
          description: z.string().max(300).optional(),
          appVersion: z.string().max(64).optional(),
          image: z.string().max(255).optional(),
          port: z.number().int().min(1).max(65535).optional(),
          include: z.array(z.enum(["httproute", "hpa", "pdb", "servicemonitor", "externalsecret"])).optional(),
        }),
      )
      .output(z.object({ chartId: z.uuid(), draftId: z.uuid() })),
    /** The chart's draft, started from a published version (default the newest) if there isn't one. */
    newDraft: base.input(z.object({ chartId: z.uuid(), fromVersionId: z.uuid().optional() })).output(z.object({ draftId: z.uuid() })),
    draft: base.input(z.object({ draftId: z.uuid() })).output(Draft),
    saveFile: base.input(z.object({ draftId: z.uuid(), path: filePath, content: z.string().max(1024 * 1024) })).output(z.object({ ok: z.literal(true) })),
    deleteFile: base.input(z.object({ draftId: z.uuid(), path: filePath })).output(z.object({ ok: z.literal(true) })),
    lint: base.input(z.object({ draftId: z.uuid() })).output(z.array(LintProblem)),
    changes: base.input(z.object({ draftId: z.uuid() })).output(DraftChanges),
    /**
     * Render the draft in the sandboxed renderer, with the chart's defaults (optionally against a kube
     * version) or a cluster's values layers and Capabilities; runs helm lint, values-schema validation,
     * misconfiguration and removed-API checks on the result. Nothing is stored.
     */
    renderDraft: base
      .input(
        z.object({
          draftId: z.uuid(),
          clusterId: z.uuid().optional(),
          kubeVersion: z
            .string()
            .max(64)
            .regex(/^v?\d+\.\d+(\.\d+)?$/, "a Kubernetes version like 1.30 or v1.30.2")
            .optional(),
        }),
      )
      .output(DraftRender),
    /**
     * Freeze the draft as the next SemVer version (0.1.0 for a chart's first). Lint errors (values-schema
     * errors included), helm lint errors and a failed render with the defaults block it (INVALID_CHART);
     * `notes` says what couldn't be checked (no renderer, or it was unavailable).
     */
    publish: base.input(z.object({ draftId: z.uuid(), bump: Bump })).output(z.object({ chartVersionId: z.uuid(), version: z.string(), notes: z.array(z.string()) })),
    discard: base.input(z.object({ draftId: z.uuid() })).output(z.object({ chartDeleted: z.boolean() })),
    /** Archive or unarchive a chart (owners/admins). Archiving only hides it; `runningReleases` says how many releases still run it. */
    archive: base.input(z.object({ id: z.uuid(), archived: z.boolean() })).output(z.object({ changed: z.boolean(), runningReleases: z.number().int() })),
    /** Delete a chart that was never deployed (owners/admins): no rollout references it and no release runs it. `confirmName` must be its name. */
    delete: base.input(z.object({ id: z.uuid(), confirmName: z.string().max(253) })).output(z.object({ ok: z.literal(true) })),
    /** Pull a chart from a classic Helm repository (index.yaml) and import it. */
    importFromRepo: base
      .input(
        z.object({
          repoUrl: z.url({ protocol: /^https?$/ }),
          chart: z.string().min(1),
          /** Omit for the newest non-prerelease version. */
          version: z.string().optional(),
          /**
           * A private repo: the source secret holding username/password or token (and optionally ca.crt), bound
           * to the repo's host by its `hosts` key. Saved on the source for sync; omit to keep the saved one.
           */
          credentialsRef: SourceSecretRef.optional(),
        }),
      )
      .output(ImportResult),
    /**
     * Import the chart directory at `path` of a Git repository at `ref` (GitHub, GitLab or Gitea, over https),
     * fetched as the forge's archive. The commit is recorded; new versions arrive by re-import or source sync.
     */
    importFromGit: base
      .input(
        z.object({
          repoUrl: z.string().min(1).max(512),
          /** Branch, tag or commit SHA. */
          ref: z.string().min(1).max(255),
          /** The chart directory relative to the repo root; "" for the root. */
          path: z.string().max(512).default(""),
          /** none: a public repo. token: the forge token in the secret `credentialsRef`. app: Charthouse's GitHub App (GitHub only). */
          auth: z.enum(["none", "token", "app"]).optional(),
          credentialsRef: SourceSecretRef.optional(),
        }),
      )
      .output(GitImportResult),
    /** A chart's versions in an OCI registry, for the version picker. Private registries use the organization's registry credentials. */
    ociVersions: base.input(z.object({ ref: z.string().min(1).max(512) })).output(OciChartVersions),
    /** Pull a chart from an OCI registry (helm push format) and import it. */
    importFromOci: base
      .input(
        z.object({
          /** oci://ghcr.io/acme/charts/podinfo (the scheme is optional). */
          ref: z.string().min(1).max(512),
          /** Omit for the newest non-prerelease SemVer tag. */
          version: z.string().max(128).optional(),
        }),
      )
      .output(OciImportResult),
  },
  crds: {
    list: base.output(z.array(CrdSummary)),
    /** The CRD list page, filtered with core/list-pages CRDS: with what the clusters report (drift, stored versions). */
    browse: base
      .input(z.object({ filter: ListFilter.default({ facets: {}, ranges: {} }) }).default({ filter: { facets: {}, ranges: {} } }))
      .output(
        z.object({
          rows: z.array(CrdSummary.extend({ /** Clusters reporting it live. */ clusters: z.number().int(), /** Of those, drifted from the revision their chart ships. */ drifted: z.number().int(), storedVersions: z.array(z.string()) })),
          matching: z.number().int(),
          total: z.number().int(),
          ...ListMeta,
        }),
      ),
    /** One CRD by metadata.name (`<plural>.<group>`), with every revision. */
    get: base.input(z.object({ name: z.string().min(1).max(253) })).output(CrdDetail),
    /** Compare two revisions of a CRD; omit fromRevisionId to compare against the revision before toRevisionId. */
    diff: base.input(z.object({ toRevisionId: z.uuid(), fromRevisionId: z.uuid().optional() })).output(CrdDiff),
    /** The organization's clusters running a CRD (agent reports), with drift, stored versions and object counts. */
    clusters: base.input(z.object({ name: z.string().min(1).max(253) })).output(z.array(CrdOnCluster)),
  },
  clusters: {
    list: base.output(z.array(ClusterSummary)),
    get: base.input(z.object({ id: z.uuid() })).output(ClusterDetail),
    /** Register a cluster (owners/admins). The agent token is returned once and never stored. */
    create: base
      .input(
        z.object({
          name: z
            .string()
            .min(1)
            .max(63)
            .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "lowercase letters, digits and dashes"),
          environment: z.string().max(63).optional(),
          region: z.string().max(63).optional(),
          labels: z.record(z.string().max(63), z.string().max(63)).optional(),
          driver: Driver,
          /** Argo CD: the cluster's Argo CD settings (omitted: the defaults). Ignored for other drivers. */
          argocd: ArgoClusterSettings.optional(),
        }),
      )
      .output(z.object({ cluster: ClusterSummary, agentToken: z.string() })),
    /** Issue a new agent token (owners/admins); the old one stops working. */
    rotateToken: base.input(z.object({ id: z.uuid() })).output(z.object({ agentToken: z.string() })),
    /**
     * Edit environment, region, labels or the delivery driver (owners/admins). Driver and environment changes
     * are refused (CONFLICT) while a rollout targets the cluster. A change to flux / argocd needs `gitopsRepoId`;
     * a change to helm / managed starts with direct apply off (commands.setOptIn turns it on).
     */
    update: base
      .input(
        z.object({
          id: z.uuid(),
          /** null or "" clears it. */
          environment: z.string().max(63).nullable().optional(),
          region: z.string().max(63).nullable().optional(),
          setLabels: z.record(LabelKey, LabelValue).optional(),
          removeLabels: z.array(LabelKey).max(100).optional(),
          driver: Driver.optional(),
          gitopsRepoId: z.uuid().nullable().optional(),
          /** Argo CD: the cluster's Argo CD settings (null: back to the defaults). Refused for other drivers. */
          argocd: ArgoClusterSettings.nullable().optional(),
        }),
      )
      .output(ClusterSummary),
    /**
     * Deregister a cluster (owners/admins): revokes the agent token and removes it from the fleet; rollout and
     * audit history stay. Refused (CONFLICT) while a rollout targets it. `confirmName` must be its name.
     */
    deregister: base.input(z.object({ id: z.uuid(), confirmName: z.string().max(63) })).output(z.object({ ok: z.literal(true) })),
  },
  values: {
    list: base.input(z.object({ chartId: z.uuid() })).output(z.array(ValuesLayer)),
    /** Create or replace the layer for a scope (owners/admins). Literal credentials are refused. */
    save: base.input(z.object({ chartId: z.uuid(), scope: LayerScope, valuesYaml: z.string().max(256 * 1024) })).output(z.object({ id: z.uuid() })),
    delete: base.input(z.object({ id: z.uuid() })).output(z.object({ ok: z.literal(true) })),
    /** What one cluster gets: layers, merged values, schema check, and the driver's files. */
    effective: base.input(z.object({ chartId: z.uuid(), clusterId: z.uuid(), chartVersionId: z.uuid().optional() })).output(EffectiveValues),
  },
  registries: {
    list: base.output(z.array(OciRegistry)),
    /** Add a registry (owners/admins). credentialsRef names a secret; credentials never pass through here. */
    create: base
      .input(
        z
          .object({
            name: z.string().min(1).max(63),
            url: z.string().min(1).max(300),
            /** Omitted: suggested from the host. */
            provider: RegistryProvider.optional(),
            options: RegistryOptions.optional(),
            credentialsRef: z.string().max(253).optional(),
            pullSecretName: z.string().max(253).optional(),
          })
          .refine((v) => v.options?.region === undefined || /^[a-z]{2}(?:-[a-z]+)+-\d$/.test(v.options.region), { path: ["options", "region"], message: "An AWS region such as eu-west-1" }),
      )
      .output(z.object({ id: z.uuid() })),
    /** Can Charthouse reach the registry with its credentials? With a repository, also lists its tags. */
    check: base.input(z.object({ id: z.uuid(), repository: z.string().max(255).optional() })).output(z.object({ ok: z.boolean(), message: z.string() })),
    /** A repository's tags, newest first (SemVer-sorted where possible), at most 200. */
    tags: base
      .input(z.object({ id: z.uuid(), repository: z.string().min(1).max(255) }))
      .output(z.object({ repository: z.string(), tags: z.array(z.string()), total: z.number().int(), truncated: z.boolean() })),
    /** The digest a tag points at now (null when the tag doesn't exist). */
    resolve: base
      .input(z.object({ id: z.uuid(), repository: z.string().min(1).max(255), tag: z.string().min(1).max(128) }))
      .output(z.object({ repository: z.string(), tag: z.string(), digest: z.string().nullable() })),
    delete: base.input(z.object({ id: z.uuid() })).output(z.object({ ok: z.literal(true) })),
    /** Push a published chart version to a registry (owners/admins). Tags are immutable. */
    publish: base
      .input(z.object({ chartVersionId: z.uuid(), registryId: z.uuid() }))
      .output(z.object({ ref: z.string(), digest: z.string(), existed: z.boolean(), rebuilt: z.boolean() })),
    /** Where a chart's versions have been published. */
    publications: base.input(z.object({ chartId: z.uuid() })).output(z.array(ChartPublication)),
  },
  gitops: {
    list: base.output(z.array(GitopsRepo)),
    /** How the API can authenticate to GitHub: whether a GitHub App is configured. */
    config: base.output(z.object({ githubApp: z.boolean(), localRepos: z.boolean() })),
    /** Connect a repo (owners/admins). credentialsRef names a secret; the token is never sent here. */
    create: base
      .input(
        z.object({
          name: z.string().min(1).max(63),
          provider: GitopsProvider,
          url: z.string().min(1).max(500),
          apiUrl: z.string().max(500).optional(),
          baseBranch: z.string().max(100).optional(),
          pathPrefix: z.string().max(200).optional(),
          auth: z.enum(["app", "token"]).optional(),
          credentialsRef: z.string().max(253).optional(),
        }),
      )
      .output(z.object({ id: z.uuid() })),
    delete: base.input(z.object({ id: z.uuid() })).output(z.object({ ok: z.literal(true) })),
    /** Can Charthouse reach the repo and push branches? */
    check: base.input(z.object({ id: z.uuid() })).output(z.object({ ok: z.boolean(), message: z.string() })),
    /** Point a Flux / Argo CD cluster at a repo, or detach it (owners/admins). */
    assign: base.input(z.object({ clusterId: z.uuid(), repoId: z.uuid().nullable() })).output(z.object({ ok: z.literal(true) })),
    /** Start the GitHub App manifest flow (owners): the manifest to post to `postUrl`, with a single-use state that expires in 10 minutes. */
    githubAppManifest: base
      .input(z.object({ githubOrg: z.string().max(39).optional(), name: z.string().max(34).optional(), /** Where GitHub sends the owner back: Settings → GitOps repos (default) or the setup wizard. */ returnTo: z.enum(["settings", "setup"]).optional() }))
      .output(z.object({ postUrl: z.string(), manifest: z.string(), state: z.string() })),
    /** Finish it (owners): exchange GitHub's code. The private key is returned once and never stored by Charthouse; the App ID (not a secret) is saved for the organization. */
    githubAppConvert: base
      .input(z.object({ code: z.string().min(1).max(100), state: z.string().min(1).max(100) }))
      .output(z.object({ appId: z.number().int(), slug: z.string(), name: z.string(), htmlUrl: z.string(), installUrl: z.string(), owner: z.string().nullable(), pem: z.string() })),
  },
  rollouts: {
    list: base.output(z.array(RolloutSummary)),
    /** The rollouts list page, filtered with core/list-pages ROLLOUTS. */
    browse: base
      .input(z.object({ filter: ListFilter.default({ facets: {}, ranges: {} }) }).default({ filter: { facets: {}, ranges: {} } }))
      .output(z.object({ rows: z.array(RolloutSummary.extend({ environments: z.array(z.string()) })), matching: z.number().int(), total: z.number().int(), ...ListMeta })),
    get: base.input(z.object({ ref: z.string().max(16) })).output(RolloutDetail),
    /** Compute a plan without storing it. */
    plan: base.input(z.object({ chartId: z.uuid(), toVersionId: z.uuid(), slice: RolloutSlice, install: RolloutInstall.optional() })).output(RolloutPlan),
    /** Store the plan as a rollout (owners/admins). Refused when it overlaps an active rollout, unless `supersede` (only while that one hasn't delivered anything). */
    create: base
      .input(z.object({ chartId: z.uuid(), toVersionId: z.uuid(), slice: RolloutSlice, install: RolloutInstall.optional(), supersede: z.boolean().optional(), autoAdvance: z.boolean().optional(), autoStart: z.boolean().optional() }))
      .output(z.object({ ref: z.string() })),
    /**
     * Compute a removal plan without storing it: the slice's clusters where the agents report a release of the
     * chart, each with its observed release and version. No target version; always needs an approval.
     */
    planRemove: base.input(z.object({ chartId: z.uuid(), slice: RolloutSlice })).output(RolloutPlan),
    /** Store a removal plan as a rollout (owners/admins), with the same locks, freezes and approvals as upgrades. */
    createRemove: base.input(z.object({ chartId: z.uuid(), slice: RolloutSlice, supersede: z.boolean().optional() })).output(z.object({ ref: z.string() })),
    /** Acknowledge a plan's breaking CRD changes (owners/admins). */
    acknowledge: base.input(z.object({ ref: z.string().max(16) })).output(z.object({ ok: z.literal(true) })),
    /**
     * Approve (owners/admins; never the drafter, except a solo owner). `confirm`: a single-operator approval of a
     * direct-driver plan: the password re-entered (never stored or logged) and the cluster names typed.
     */
    approve: base
      .input(z.object({ ref: z.string().max(16), confirm: z.object({ password: z.string().max(1024).optional(), phrase: z.string().max(2000) }).optional() }))
      .output(z.object({ ok: z.literal(true) })),
    /** Skip the current wave's held clusters so the rollout can go on without them (owners/admins; audited; never automatic). */
    skipHeld: base.input(z.object({ ref: z.string().max(16), wave: z.number().int().min(1) })).output(z.object({ ok: z.literal(true), skipped: z.array(z.string()) })),
    /** Start an approved rollout, or promote a running one past its gate (owners/admins). */
    advance: base.input(z.object({ ref: z.string().max(16) })).output(z.object({ ok: z.literal(true) })),
    /** Deliver the current wave again to its clusters that aren't healthy (owners/admins). */
    redeliver: base.input(z.object({ ref: z.string().max(16) })).output(z.object({ ok: z.literal(true) })),
    pause: base.input(z.object({ ref: z.string().max(16), paused: z.boolean() })).output(z.object({ ok: z.literal(true) })),
    abort: base.input(z.object({ ref: z.string().max(16) })).output(z.object({ ok: z.literal(true) })),
    /** Live object check: target CRD schemas validated by each cluster's agent (counts and field paths only). */
    preflight: base.input(z.object({ ref: z.string().max(16) })).output(RolloutPreflight),
    /** Propose a revert of one delivered wave's GitOps clusters to their last known good version (owners/admins). */
    revertWave: base.input(z.object({ ref: z.string().max(16), wave: z.number().int().min(1) })).output(z.object({ ok: z.literal(true) })),
    /**
     * Compute the rollback of a done rollout without storing it: its clusters (or `clusterIds`) back to the version they
     * ran before it, with what the rollback can't undo (CRDs stay, storage-version migrations, removed values).
     */
    planRollback: base.input(z.object({ ref: z.string().max(16), clusterIds: z.array(z.uuid()).max(500).optional() })).output(RolloutPlan),
    /** Store it as a rollout of kind rollback (owners/admins), through the same locks, freezes, policies and approvals as an upgrade. */
    createRollback: base.input(z.object({ ref: z.string().max(16), clusterIds: z.array(z.uuid()).max(500).optional(), supersede: z.boolean().optional() })).output(z.object({ ref: z.string() })),
  },
  lifecycle: {
    /** The environment pipeline (seeded from the fleet's environments when none is configured). */
    environments: base.output(Pipeline),
    /** Create (appended last) or update a stage (owners/admins). */
    saveEnvironment: base
      .input(
        z.object({
          id: z.uuid().optional(),
          name: envName,
          approvalsRequired: z.number().int().min(0).max(10).nullable(),
          bakeMinutes: z.number().int().min(0).max(7 * 24 * 60),
          allowedDrivers: z.array(Driver).min(1).nullable(),
          promotion: PromotionPolicy.nullable(),
          /** Omitted: unchanged (off for a new stage). */
          autoMergeKeepCurrent: z.boolean().optional(),
        }),
      )
      .output(z.object({ id: z.uuid() })),
    moveEnvironment: base.input(z.object({ id: z.uuid(), direction: z.enum(["up", "down"]) })).output(z.object({ ok: z.literal(true) })),
    deleteEnvironment: base.input(z.object({ id: z.uuid() })).output(z.object({ ok: z.literal(true) })),
    freezes: base.input(z.object({ includePast: z.boolean().default(false) }).default({ includePast: false })).output(z.array(FreezeWindow)),
    /** Schedule a change freeze (owners/admins). environment null freezes all. */
    createFreeze: base
      .input(z.object({ environment: envName.nullable(), startsAt: z.iso.datetime({ offset: true }), endsAt: z.iso.datetime({ offset: true }), reason: z.string().min(1).max(300) }))
      .output(z.object({ id: z.uuid() })),
    deleteFreeze: base.input(z.object({ id: z.uuid() })).output(z.object({ ok: z.literal(true) })),
    chartPolicy: base.input(z.object({ chartId: z.uuid() })).output(ChartPolicy),
    /** Replace a chart's version policy (owners/admins); an empty policy removes it. */
    saveChartPolicy: base.input(z.object({ chartId: z.uuid(), policy: VersionPolicy })).output(z.object({ ok: z.literal(true) })),
    /** Clusters violating any chart's version policy. */
    violations: base.output(z.array(PolicyViolation)),
    /** Overview: freezes in force or starting within 48 h, and policy violations. */
    attention: base.output(z.object({ freezes: z.array(FreezeWindow), violations: z.array(PolicyViolation) })),
    /** May this version enter that environment yet? The evidence, per its promotion policy. */
    evidence: base.input(z.object({ chartId: z.uuid(), chartVersionId: z.uuid(), environment: envName })).output(PromotionEvidence),
    /** Freezes, promotion, drivers, fleet policy and approvals for moving a chart to a version in some environments. */
    check: base.input(z.object({ chartId: z.uuid(), toVersionId: z.uuid(), environments: z.array(z.string().max(63).nullable()).max(50) })).output(PolicyCheck),
  },
  metrics: {
    /** Dashboard numbers: fleet, drift, version currency, rollouts, catalog risk. */
    overview: base.output(OverviewMetrics),
  },
  fleet: {
    overview: base.input(z.object({ chart: z.string().optional(), environment: z.string().optional(), driver: Driver.optional() }).default({})).output(FleetOverview),
    ...fleetTableProcedures,
  },
  images: {
    list: base.input(z.object({ chartId: z.uuid().optional() }).default({})).output(z.array(ImageWatch)),
    /** Watch an image for an authored chart (owners/admins). New images build new chart versions; nothing is deployed. */
    create: base.input(ImageWatchFields.extend({ chartId: z.uuid() })).output(z.object({ id: z.uuid() })),
    update: base.input(ImageWatchFields.partial().extend({ id: z.uuid() })).output(z.object({ ok: z.literal(true) })),
    delete: base.input(z.object({ id: z.uuid() })).output(z.object({ ok: z.literal(true) })),
    /** Check now (owners/admins): resolve the image and build a version if it moved. */
    check: base.input(z.object({ id: z.uuid() })).output(ImageCheckOutcome),
    events: base.input(z.object({ id: z.uuid() })).output(z.array(ImageWatchEvent)),
    /** A new webhook token (owners/admins), returned once; only its hash is stored. */
    rotateWebhookToken: base.input(z.object({ id: z.uuid() })).output(z.object({ token: z.string() })),
  },
  ...automationContract,
  ...renderingContract,
  ...commandsContract,
  ...secretsContract,
  ...searchContract,
  ...issuesContract,
  ...viewsContract,
  ...overviewContract,
  ...driftContract,
  ...relationsContract,
  ...auditContract,
  ...securityContract,
  ...exceptionsContract,
  ...setupContract,
  ...topologyContract,
  ...adoptionContract,
  ...keepCurrentContract,
  ...systemContract,
  ...accessContract,
  ...signaturesContract,
};

export type Contract = typeof contract;

export * from "./access";
