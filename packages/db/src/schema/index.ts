/**
 * The Charthouse data model.
 *
 *   chart_sources ─┐
 *                  ├─< charts ─< chart_versions ─< chart_files
 *                  │                   │
 *                  │                   └─< crd_revisions >─ crds
 *   clusters ─< releases ─< deployments ─> chart_versions
 *                  └─> charts
 *
 * A chart is either imported (it has a source and is read-only here; new
 * versions arrive by re-import) or authored (no source; edited in Charthouse,
 * every save that's published becomes a new chart_version).
 *
 * CRDs are first-class: a crd row is the identity (`<plural>.<group>`), each
 * crd_revision is the exact manifest a chart version ships. Deployments record
 * the CRD plan they applied, because Helm itself never upgrades CRDs.
 */
import { relations, sql } from "drizzle-orm";
import { boolean, customType, index, integer, jsonb, pgEnum, pgTable, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { organizationId } from "./tenant";

const id = () => uuid("id").primaryKey().defaultRandom();

/** clusters.report_digests: one sha256 per section of an agent report (domain clusters.ingestReport). */
export type ReportDigests = Partial<Record<"meta" | "releases" | "crds" | "trees" | "images" | "apiResources" | "vulnerabilities", string>>;
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => sql`now()`);

// ---------------------------------------------------------------------------
// Sources and charts

export const chartSourceKind = pgEnum("chart_source_kind", ["helm_repo", "oci", "git", "upload"]);

/** Where imported charts come from: a classic Helm repo (index.yaml), an OCI registry, a Git path, or a one-off upload. */
export const chartSources = pgTable(
  "chart_sources",
  {
    id: id(),
    organizationId: organizationId(),
    name: text("name").notNull(),
    kind: chartSourceKind("kind").notNull(),
    /** https://charts.example.com, oci://ghcr.io/org/charts, https://github.com/org/repo.git */
    url: text("url"),
    /** Git ref or sub-path, OCI namespace, etc. */
    options: jsonb("options").$type<Record<string, string>>().notNull().default({}),
    /** Name of a Kubernetes/SOPS secret holding credentials. Never the credential itself. */
    credentialsRef: text("credentials_ref"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("chart_sources_org_name_key").on(t.organizationId, t.name)],
);

export const charts = pgTable(
  "charts",
  {
    id: id(),
    organizationId: organizationId(),
    name: text("name").notNull(),
    /** Null for charts authored in Charthouse. */
    sourceId: uuid("source_id").references(() => chartSources.id, { onDelete: "restrict" }),
    description: text("description"),
    type: text("type", { enum: ["application", "library"] }).notNull().default("application"),
    icon: text("icon"),
    archived: boolean("archived").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [unique("charts_org_source_name_key").on(t.organizationId, t.sourceId, t.name).nullsNotDistinct()],
);

/** chart_versions.provenance of a version imported from a Git source. */
export type ChartVersionProvenance = { kind: "git"; repo: string; ref: string; path: string; commit: string; contentDigest: string };

export const chartVersionStatus = pgEnum("chart_version_status", ["draft", "published", "deprecated"]);

export const chartVersions = pgTable(
  "chart_versions",
  {
    id: id(),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => charts.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    appVersion: text("app_version"),
    status: chartVersionStatus("status").notNull().default("published"),
    /** The parsed Chart.yaml. */
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull(),
    /** values.yaml as written (comments kept). */
    valuesYaml: text("values_yaml").notNull().default(""),
    /** sha256 of the packaged .tgz, when there is one. */
    digest: text("digest"),
    /**
     * Where an imported version's files came from when the source isn't a published package: for a Git
     * source the repo, ref, chart path, commit and a digest of the chart directory's files (a same-version
     * import with other content is refused: published versions are immutable). Null for every other import.
     */
    provenance: jsonb("provenance").$type<ChartVersionProvenance>(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("chart_versions_chart_version_key").on(t.chartId, t.version), index("chart_versions_chart_idx").on(t.chartId)],
);

/** Every file of a chart version except Chart.yaml/values.yaml (kept on the version) and packaged subcharts. */
export const chartFiles = pgTable(
  "chart_files",
  {
    id: id(),
    chartVersionId: uuid("chart_version_id")
      .notNull()
      .references(() => chartVersions.id, { onDelete: "cascade" }),
    /** Relative to the chart root: templates/deployment.yaml, crds/widgets.yaml */
    path: text("path").notNull(),
    role: text("role").notNull(),
    content: text("content").notNull(),
  },
  (t) => [uniqueIndex("chart_files_version_path_key").on(t.chartVersionId, t.path)],
);

// ---------------------------------------------------------------------------
// CRDs

export const crds = pgTable(
  "crds",
  {
    id: id(),
    organizationId: organizationId(),
    /** metadata.name: `<plural>.<group>` */
    name: text("name").notNull(),
    group: text("group").notNull(),
    kind: text("kind").notNull(),
    plural: text("plural").notNull(),
    scope: text("scope", { enum: ["Namespaced", "Cluster"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("crds_org_name_key").on(t.organizationId, t.name)],
);

/** One CRD as shipped by one chart version (or imported on its own: chartVersionId null). */
export const crdRevisions = pgTable(
  "crd_revisions",
  {
    id: id(),
    crdId: uuid("crd_id")
      .notNull()
      .references(() => crds.id, { onDelete: "cascade" }),
    chartVersionId: uuid("chart_version_id").references(() => chartVersions.id, { onDelete: "cascade" }),
    /** The subchart that ships it ("redis", "operator/crds"); null when the chart itself does. */
    subchart: text("subchart"),
    /** Extracted from a Helm template (best effort) rather than crds/. */
    templated: boolean("templated").notNull().default(false),
    /** API versions served by this revision, e.g. ["v1alpha1", "v1"] */
    servedVersions: jsonb("served_versions").$type<string[]>().notNull(),
    storageVersion: text("storage_version"),
    /** The full CRD manifest as YAML. */
    manifest: text("manifest").notNull(),
    /** sha256 of the normalized manifest: identical CRDs across chart versions share a digest. */
    digest: text("digest").notNull(),
    /**
     * core/drift crdSpecDigest of the manifest's spec (what live CRDs are compared with), computed at import so
     * cluster state never loads or parses manifests. Null only on revisions from before it existed, until the
     * crd-spec-digests job backfills them (readers compute it from the manifest meanwhile).
     */
    specDigest: text("spec_digest"),
    createdAt: createdAt(),
  },
  (t) => [index("crd_revisions_crd_idx").on(t.crdId), index("crd_revisions_digest_idx").on(t.digest), index("crd_revisions_version_idx").on(t.chartVersionId)],
);

// ---------------------------------------------------------------------------
// Values layers (Phase 4)

/**
 * Overrides for a chart's values at one scope, merged low to high:
 * chart defaults → environment → label (`key=value`) → cluster (cluster id).
 * Never secrets: those are referenced (ExternalSecret / SOPS).
 */
export const valuesLayers = pgTable(
  "values_layers",
  {
    id: id(),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => charts.id, { onDelete: "cascade" }),
    scopeKind: text("scope_kind", { enum: ["environment", "label", "cluster"] }).notNull(),
    scopeValue: text("scope_value").notNull(),
    valuesYaml: text("values_yaml").notNull().default(""),
    updatedBy: text("updated_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("values_layers_scope_key").on(t.chartId, t.scopeKind, t.scopeValue)],
);

// ---------------------------------------------------------------------------
// Rollouts (Phase 4)

export const rolloutStatus = pgEnum("rollout_status", ["planned", "approved", "running", "paused", "done", "aborted"]);

/** One chart version change across a fleet slice, delivered wave by wave through each cluster's driver. */
export const rollouts = pgTable(
  "rollouts",
  {
    id: id(),
    organizationId: organizationId(),
    /** Human reference: R-0001, R-0002, … (numbered per organization) */
    ref: text("ref").notNull(),
    /**
     * upgrade: move the slice to `toVersionId` (first installs included). remove: take the chart's release off
     * the slice's clusters; `toVersionId` is then a reference version (the newest catalog version the targets
     * run) and each target's `fromVersion` is what it runs. rollback: take the clusters of a done rollout back to
     * the version they ran before it (`toVersionId`); each target's `fromVersion` is the version rolled back from.
     */
    kind: text("kind", { enum: ["upgrade", "remove", "adopt", "rollback"] }).notNull().default("upgrade"),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => charts.id, { onDelete: "restrict" }),
    toVersionId: uuid("to_version_id")
      .notNull()
      .references(() => chartVersions.id, { onDelete: "restrict" }),
    /** The slice it was planned for: { environment?, driver?, label?, clusterIds? }. */
    slice: jsonb("slice").$type<Record<string, unknown>>().notNull().default({}),
    status: rolloutStatus("status").notNull().default("planned"),
    /** Worst CRD severity across the upgrade paths at plan time. */
    severity: text("severity", { enum: ["safe", "warning", "breaking"] }).notNull(),
    approvalsRequired: integer("approvals_required").notNull(),
    /** Breaking CRD changes need an explicit acknowledgement before approval. */
    acknowledgedBy: text("acknowledged_by"),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    /** The plan as computed: paths, excluded clusters, CRD changes. */
    plan: jsonb("plan").$type<Record<string, unknown>>().notNull(),
    currentWave: integer("current_wave").notNull().default(0),
    createdBy: text("created_by").notNull(),
    createdByName: text("created_by_name").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("rollouts_org_ref_key").on(t.organizationId, t.ref), index("rollouts_chart_idx").on(t.chartId)],
);

export const rolloutTargets = pgTable(
  "rollout_targets",
  {
    id: id(),
    rolloutId: uuid("rollout_id")
      .notNull()
      .references(() => rollouts.id, { onDelete: "cascade" }),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    wave: integer("wave").notNull(),
    fromVersion: text("from_version"),
    releaseName: text("release_name").notNull(),
    releaseNamespace: text("release_namespace").notNull(),
    /**
     * pending → delivered (change proposed on a GitOps branch) → healthy | failed (from agent reports).
     * held: the driver can't deliver yet (no GitOps repo, version unpublished, direct apply not opted into or not ready).
     * skipped: held, and a person chose to skip it in its wave (rollouts.skipHeld); never delivered, recorded on the rollout.
     */
    status: text("status", { enum: ["pending", "delivered", "held", "healthy", "failed", "skipped"] }).notNull().default("pending"),
    /** Where the change went: a Git branch, or a queued agent command. */
    deliveryRef: text("delivery_ref"),
    /** The files the driver received (rendered values, overlays), as delivered. */
    files: jsonb("files").$type<{ path: string; content: string; note?: string }[]>(),
    /** The pull request the change was proposed in, when the provider has them. */
    prUrl: text("pr_url"),
    /**
     * The pull request's state, as last polled from the forge (pull-requests.ts): open, merged (prMergeCommit
     * set) or closed without merging. Null: not checked yet, or no PR.
     */
    prState: text("pr_state", { enum: ["open", "merged", "closed"] }),
    prMergeCommit: text("pr_merge_commit"),
    /** Checks on the PR head, where the forge reports them cheaply: passing, failing, pending, or conflict (can't merge). */
    prChecks: text("pr_checks", { enum: ["passing", "failing", "pending", "conflict"] }),
    prCheckedAt: timestamp("pr_checked_at", { withTimezone: true }),
    /** The forge's ETag for the last PR response (If-None-Match: a 304 doesn't count against the rate limit). */
    prEtag: text("pr_etag"),
    note: text("note"),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("rollout_targets_key").on(t.rolloutId, t.clusterId), index("rollout_targets_rollout_idx").on(t.rolloutId), index("rollout_targets_cluster_status_idx").on(t.clusterId, t.status)],
);

export const rolloutApprovals = pgTable(
  "rollout_approvals",
  {
    id: id(),
    rolloutId: uuid("rollout_id")
      .notNull()
      .references(() => rollouts.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    userName: text("user_name").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("rollout_approvals_key").on(t.rolloutId, t.userId)],
);

/** Append-only audit trail of a rollout. */
export const rolloutEvents = pgTable(
  "rollout_events",
  {
    id: id(),
    rolloutId: uuid("rollout_id")
      .notNull()
      .references(() => rollouts.id, { onDelete: "cascade" }),
    actor: text("actor").notNull(),
    message: text("message").notNull(),
    tone: text("tone", { enum: ["info", "breaking", "safe"] }).notNull().default("info"),
    /** What happened, for metrics. Null on events from before kinds were recorded. */
    kind: text("kind", {
      enum: ["planned", "held_back", "acknowledged", "approved", "ready", "delivered", "delivery_failed", "healthy", "failed", "done", "paused", "resumed", "aborted", "superseded", "auto_paused", "revert_proposed", "pr_merged", "pr_closed", "pr_reopened", "skipped"],
    }),
    createdAt: createdAt(),
  },
  (t) => [index("rollout_events_rollout_idx").on(t.rolloutId), index("rollout_events_created_idx").on(t.createdAt)],
);

// ---------------------------------------------------------------------------
// OCI registries: where chart versions are published for clusters to pull

/** A registry Charthouse publishes charts to (oci://host/path; each chart lands at <path>/<chart>:<version>). */
export const ociRegistries = pgTable(
  "oci_registries",
  {
    id: id(),
    organizationId: organizationId(),
    name: text("name").notNull(),
    /** oci://ghcr.io/acme/charts (charts are pushed under the path); for image watches the path may be empty. */
    url: text("url").notNull(),
    /** How credentials are obtained: generic/ghcr/chainguard/dockerhub/harbor/quay/acr use a username + token secret; gar a service-account key; ecr an AWS exchange. */
    provider: text("provider").notNull().default("generic"),
    /** Provider settings that aren't secrets (e.g. ECR region, account). */
    options: jsonb("options").$type<Record<string, unknown>>().notNull().default({}),
    /** Secret with `username` and `password` for pushing. Never the credentials. Null for an open (development) registry. */
    credentialsRef: text("credentials_ref"),
    /** The pull secret clusters use for this registry (rendered into Flux HelmRepository / Argo CD), if private. */
    pullSecretName: text("pull_secret_name"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("oci_registries_org_name_key").on(t.organizationId, t.name)],
);

/** A chart version pushed to a registry. Tags are immutable: same version, same digest. */
export const chartPublications = pgTable(
  "chart_publications",
  {
    id: id(),
    chartVersionId: uuid("chart_version_id")
      .notNull()
      .references(() => chartVersions.id, { onDelete: "cascade" }),
    registryId: uuid("registry_id")
      .notNull()
      .references(() => ociRegistries.id, { onDelete: "cascade" }),
    /** oci://host/path/chart:tag */
    ref: text("ref").notNull(),
    /** Manifest digest the registry returned. */
    digest: text("digest").notNull(),
    publishedBy: text("published_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("chart_publications_key").on(t.chartVersionId, t.registryId)],
);

// ---------------------------------------------------------------------------
// Blobs

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (v) => Buffer.from(v),
  fromDriver: (v) => new Uint8Array(v),
});

/**
 * Binary artifacts (original chart archives) for the Postgres blob store, the
 * default for local development. Production can use S3-compatible storage
 * (SeaweedFS) instead; see packages/domain/src/blobs.ts. Keyed by sha256, so
 * identical archives are stored once.
 */
export const blobs = pgTable("blobs", {
  digest: text("digest").primaryKey(),
  contentType: text("content_type").notNull(),
  size: integer("size").notNull(),
  bytes: bytea("bytes").notNull(),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------------------
// Clusters, releases, deployments

/**
 * A GitOps repository Charthouse proposes changes to (Flux / Argo CD drivers).
 * Charthouse pushes branches and opens pull requests; it never commits to the
 * base branch. The token lives in a Kubernetes/SOPS secret named by
 * `credentialsRef`, never here.
 */
export const gitopsRepos = pgTable(
  "gitops_repos",
  {
    id: id(),
    organizationId: organizationId(),
    name: text("name").notNull(),
    /** github: GitHub or GitHub Enterprise REST API. gitlab: GitLab (gitlab.com or self-managed). gitea: Gitea/Forgejo. local: a bare repo on disk (development only). */
    provider: text("provider", { enum: ["github", "gitlab", "gitea", "local"] }).notNull(),
    /** https://github.com/<owner>/<repo>, https://gitlab.com/<group>/<project>, https://gitea.example.com/<owner>/<repo>, or file:///path/to/repo.git for local. */
    url: text("url").notNull(),
    /** GitHub Enterprise API base (https://ghe.example.com/api/v3); null for github.com. */
    apiUrl: text("api_url"),
    baseBranch: text("base_branch").notNull().default("main"),
    /** Where Charthouse writes inside the repo, e.g. "fleet". Empty for the root. */
    pathPrefix: text("path_prefix").notNull().default(""),
    /**
     * app: Charthouse's GitHub App mints a short-lived token scoped to this repo (recommended; no stored secret per repo).
     * token: a token in the secret named by credentialsRef.
     */
    auth: text("auth", { enum: ["app", "token"] }).notNull().default("token"),
    /** Name of the secret holding the token (auth=token). Never the token. */
    credentialsRef: text("credentials_ref"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("gitops_repos_org_name_key").on(t.organizationId, t.name)],
);

export const clusters = pgTable(
  "clusters",
  {
    id: id(),
    organizationId: organizationId(),
    name: text("name").notNull(),
    /** e.g. prod, staging, homelab */
    environment: text("environment"),
    apiServer: text("api_server"),
    /**
     * Legacy (pre-driver): how Charthouse reached the cluster. Nothing reads it and nothing writes it any more;
     * `driver` replaced it. Kept until a follow-up migration drops it.
     */
    connection: text("connection", { enum: ["kubeconfig", "agent", "gitops"] }).notNull().default("gitops"),
    /** Secret name / GitOps repo path. Never a credential. */
    connectionRef: text("connection_ref"),
    kubeVersion: text("kube_version"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    /** How changes reach the cluster (see AGENTS.md): flux | argocd | helm | managed. Replaces `connection`. */
    driver: text("driver", { enum: ["flux", "argocd", "helm", "managed"] }).notNull().default("flux"),
    region: text("region"),
    /** Free-form labels for RBAC and fleet slices (team=payments, tier=edge). */
    labels: jsonb("labels").$type<Record<string, string>>().notNull().default({}),
    /** sha256 of the spoke agent's token. The token itself is shown once and never stored. */
    agentTokenHash: text("agent_token_hash"),
    agentVersion: text("agent_version"),
    /** Flux / Argo CD clusters: the repo their changes are proposed to. */
    gitopsRepoId: uuid("gitops_repo_id").references(() => gitopsRepos.id, { onDelete: "set null" }),
    /**
     * Deregistered (soft-deleted): the agent token is revoked, observed state is cleared and the cluster leaves
     * every list, slice and page. The row stays so rollout targets and audit entries keep pointing at it; its
     * name is free for a new registration.
     */
    deregisteredAt: timestamp("deregistered_at", { withTimezone: true }),
    deregisteredBy: text("deregistered_by"),
    /**
     * Flux image automation objects as the agent last reported them (ImagePolicies with the image they resolved,
     * ImageUpdateAutomations with their path, GitRepository and branches): names, URLs and image references only. Null when the agent didn't report
     * them (older agent, or no read rights on image.toolkit.fluxcd.io): then nothing is detected.
     */
    imageAutomation: jsonb("image_automation").$type<{ policies: { namespace: string; name: string; image: string | null }[]; automations: { namespace: string; name: string; path: string | null; source?: { kind: string; namespace: string; name: string; url: string | null } | null; checkoutBranch?: string | null; pushBranch?: string | null }[] }>(),
    /** Flux GitRepositories as the agent last reported them (namespace, name, URL without credentials). Null: not reported. */
    fluxSources: jsonb("flux_sources").$type<{ namespace: string; name: string; url: string | null }[]>(),
    /**
     * sha256 per section of the agent's last applied report (domain clusters.ingestReport): a section whose digest
     * matches leaves its rows untouched, and an unchanged report only moves last_seen_at. Null or a missing key:
     * not applied yet, so the next report rewrites that section.
     */
    reportDigests: jsonb("report_digests").$type<ReportDigests>(),
    /**
     * Argo CD clusters: Argo CD's namespace, the AppProject, the destination and the sync policy Charthouse renders
     * Applications with (core/argocd ArgoClusterSettings). Null: the defaults (argocd, default, in-cluster, automated).
     */
    argocd: jsonb("argocd").$type<{
      namespace: string;
      project: string;
      destination: { kind: "in-cluster" } | { kind: "name"; name: string } | { kind: "server"; server: string };
      sync: { automated: boolean; prune: boolean; selfHeal: boolean };
    }>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("clusters_org_name_key").on(t.organizationId, t.name).where(sql`${t.deregisteredAt} is null`),
    uniqueIndex("clusters_agent_token_key").on(t.agentTokenHash),
  ],
);

/**
 * Releases as the spoke agent last saw them (Helm, Flux HelmReleases, Argo
 * CD Applications). Replaced on every report. Only metadata: the agent never
 * sends release values, which may hold secrets.
 *
 * Two identities: `namespace`/`name` is the controller object (the Helm release itself, the HelmRelease, or the
 * Argo CD Application), `release_namespace`/`release_name` the Helm release it manages. Charthouse plans and
 * matches Argo CD releases on the Helm release (domain release-key.ts); Flux and Helm on the object.
 */
export const observedReleases = pgTable(
  "observed_releases",
  {
    id: id(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    namespace: text("namespace").notNull(),
    name: text("name").notNull(),
    chart: text("chart").notNull(),
    version: text("version").notNull(),
    /**
     * The artifact Flux recorded with the chart version (the hex after `+`: the
     * OCI digest or Git revision prefix), kept for provenance; null for plain
     * Helm or Argo CD releases. `version` holds the chart version alone.
     */
    artifact: text("artifact"),
    appVersion: text("app_version"),
    status: text("status").notNull(),
    revision: integer("revision"),
    managedBy: text("managed_by", { enum: ["helm", "flux", "argocd"] }).notNull(),
    /** The Helm release the object manages (Flux: spec.releaseName / <targetNamespace>-<name>; Argo CD: helm.releaseName or the Application name). */
    releaseName: text("release_name").notNull(),
    /** Where that Helm release lives (Flux: storage / target namespace; Argo CD: destination.namespace). */
    releaseNamespace: text("release_namespace").notNull(),
    /** Argo CD Applications: sync state, live revision, destination, project, generating ApplicationSet (contracts AgentArgoApp); null otherwise or from older agents. */
    argo: jsonb("argo").$type<{
      project: string | null;
      destination: { server: string | null; name: string | null; namespace: string | null };
      syncStatus: string | null;
      healthStatus: string | null;
      targetRevision: string | null;
      liveRevision: string | null;
      automated: boolean;
      applicationSet: string | null;
    }>(),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
    /** Workload counts the agent observed (core/health WorkloadHealth); null from older agents. */
    health: jsonb("health").$type<{ workloads: number; ready: number; restarts: number; crashLooping: number; imagePullBackOff: number }>(),
    /**
     * How the release is delivered, as the agent reports it (contracts ReleaseOrigin): the chart's source URL, the
     * Flux Kustomization / Argo CD Application that applies it, the prune guard and finalizer facts adoption checks.
     * URLs and names only; null from older agents.
     */
    origin: jsonb("origin").$type<{
      chartUrl: string | null;
      owner: { kind: "Kustomization" | "Application"; name: string; namespace: string; path: string | null; prune: boolean | null; sourceUrl: string | null } | null;
      pruneDisabled?: boolean;
      deletesResources?: boolean;
      helmRelease?: { name: string; namespace: string };
      imageUpdater?: Record<string, string>;
    }>(),
    /** Release drift inputs, sent by newer (Go) agents; null from older ones. Keyed values fingerprint (never values). */
    valuesFingerprint: text("values_fingerprint"),
    /** Flux HelmReleases: suspend, Ready (and its reason), drift detection mode. */
    flux: jsonb("flux").$type<{ suspended: boolean; ready: boolean | null; reason: string | null; driftDetection: "enabled" | "warn" | "disabled" | null }>(),
    /** Live objects that differ from the release manifest: kinds, names and field paths only. */
    objectDrift: jsonb("object_drift").$type<{ revision: number | null; objects: { kind: string; namespace: string | null; name: string; fieldPaths: string[]; pathsTruncated?: boolean }[]; truncated?: boolean; compared: number; skipped?: number }>(),
    /** Argo CD: resources the Application reports OutOfSync (names only). */
    argoOutOfSync: jsonb("argo_out_of_sync").$type<{ kind: string; namespace: string | null; name: string }[]>(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("observed_releases_key").on(t.clusterId, t.managedBy, t.namespace, t.name), index("observed_releases_chart_idx").on(t.chart)],
);

/**
 * How Charthouse renders one Flux release on a cluster beyond the defaults (core/flux-release.ts), kept so the
 * form never changes under helm-controller: written when a release is adopted, from the HelmRelease (and the
 * OCIRepository its chartRef points at) as they were. A release without a row is Charthouse's own: spec.chart with
 * a HelmRepository. Names, URLs and Flux settings only, never values or credentials.
 */
export const fluxReleaseSettings = pgTable(
  "flux_release_settings",
  {
    id: id(),
    organizationId: organizationId(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => charts.id, { onDelete: "cascade" }),
    releaseNamespace: text("release_namespace").notNull(),
    releaseName: text("release_name").notNull(),
    /** spec.chart + HelmRepository, or spec.chartRef → OCIRepository. Never switched for a release. */
    chartForm: text("chart_form", { enum: ["chart", "chartRef"] }).notNull(),
    /** chartRef: the OCIRepository as adopted (its spec without ref; ref kind kept, the version filled in per upgrade). */
    ociRepository: jsonb("oci_repository").$type<{ name: string; namespace: string; refKind: "semver" | "tag"; tagPrefix: string; spec: Record<string, unknown> }>(),
    /** HelmRelease spec fields carried into every render (interval, timeout, install, upgrade, …). */
    carriedSpec: jsonb("carried_spec").$type<Record<string, unknown>>().notNull().default({}),
    /** Where the settings came from (e.g. "adoption R-12"). */
    source: text("source"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("flux_release_settings_key").on(t.clusterId, t.releaseNamespace, t.releaseName)],
);

/**
 * How Charthouse renders one adopted Argo CD release on a cluster (core/argocd ArgoReleaseSettings): the
 * Application's own name, namespace, project, destination, syncPolicy and other spec fields, written when the
 * release is adopted so every later upgrade renders the same Application with new sources. Keyed by the Helm release
 * (what Charthouse plans on). A release without a row is Charthouse's own: the cluster's Argo CD settings apply.
 * Names and settings only, never values or credentials.
 */
export const argocdReleaseSettings = pgTable(
  "argocd_release_settings",
  {
    id: id(),
    organizationId: organizationId(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => charts.id, { onDelete: "cascade" }),
    releaseNamespace: text("release_namespace").notNull(),
    releaseName: text("release_name").notNull(),
    applicationName: text("application_name").notNull(),
    applicationNamespace: text("application_namespace").notNull(),
    project: text("project").notNull(),
    /** spec.destination without namespace: server or name. */
    destination: jsonb("destination").$type<{ server?: string; name?: string }>().notNull(),
    /** spec.syncPolicy as adopted; null: none (manual sync). */
    syncPolicy: jsonb("sync_policy").$type<Record<string, unknown>>(),
    /** Other spec fields carried as they are (ignoreDifferences, revisionHistoryLimit, info, …). */
    carriedSpec: jsonb("carried_spec").$type<Record<string, unknown>>().notNull().default({}),
    labels: jsonb("labels").$type<Record<string, string>>().notNull().default({}),
    annotations: jsonb("annotations").$type<Record<string, string>>().notNull().default({}),
    /** Where the settings came from (e.g. "adoption R-12"). */
    source: text("source"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("argocd_release_settings_key").on(t.clusterId, t.releaseNamespace, t.releaseName)],
);

/**
 * Who moves one release's image tags (packages/domain/src/keep-current.ts): "automation" (Flux image automation
 * or Argo CD Image Updater, as adopted) or "charthouse" (the images were handed over: chart and images move as
 * one version). For Flux, `markers` are the `$imagepolicy` setter markers read from the HelmRelease at adoption,
 * written back into Charthouse's own values patch while automation owns the images; for Argo CD,
 * `annotations` are the Application's argocd-image-updater.argoproj.io/* annotations, carried the same way.
 * No row: nothing detected or handed over. Names and image references only, never values or credentials.
 */
export const releaseImageOwnership = pgTable(
  "release_image_ownership",
  {
    id: id(),
    organizationId: organizationId(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    releaseNamespace: text("release_namespace").notNull(),
    releaseName: text("release_name").notNull(),
    owner: text("owner", { enum: ["automation", "charthouse"] }).notNull(),
    automation: text("automation", { enum: ["flux", "argocd-image-updater"] }),
    markers: jsonb("markers").$type<{ path: string; policy: string }[]>().notNull().default([]),
    annotations: jsonb("annotations").$type<Record<string, string>>().notNull().default({}),
    updatedBy: text("updated_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("release_image_ownership_key").on(t.clusterId, t.releaseNamespace, t.releaseName)],
);

/** CRDs installed on a cluster as the agent last saw them, with a digest of their normalized spec (core/drift). */
export const observedCrds = pgTable(
  "observed_crds",
  {
    id: id(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    group: text("group").notNull(),
    kind: text("kind").notNull(),
    scope: text("scope").notNull(),
    servedVersions: jsonb("served_versions").$type<string[]>().notNull(),
    storageVersion: text("storage_version"),
    /** status.storedVersions: what etcd may still hold. A version here can't be removed safely. */
    storedVersions: jsonb("stored_versions").$type<string[]>().notNull(),
    specDigest: text("spec_digest").notNull(),
    /** Custom resources of this CRD; null when the agent didn't count them. */
    objectCount: integer("object_count"),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("observed_crds_key").on(t.clusterId, t.name), index("observed_crds_name_idx").on(t.name)],
);

/** A chart installed into a cluster namespace under a release name (what `helm list` shows). */
export const releases = pgTable(
  "releases",
  {
    id: id(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => charts.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    namespace: text("namespace").notNull(),
    /** What's deployed now, per the last successful deployment or observation. */
    currentVersionId: uuid("current_version_id").references(() => chartVersions.id, { onDelete: "set null" }),
    /** Values layered over the chart's values.yaml for this release. */
    valuesYaml: text("values_yaml").notNull().default(""),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("releases_cluster_ns_name_key").on(t.clusterId, t.namespace, t.name)],
);

export const deploymentStatus = pgEnum("deployment_status", ["planned", "approved", "running", "succeeded", "failed", "cancelled"]);

export const deployments = pgTable(
  "deployments",
  {
    id: id(),
    releaseId: uuid("release_id")
      .notNull()
      .references(() => releases.id, { onDelete: "cascade" }),
    fromVersionId: uuid("from_version_id").references(() => chartVersions.id, { onDelete: "set null" }),
    toVersionId: uuid("to_version_id")
      .notNull()
      .references(() => chartVersions.id, { onDelete: "restrict" }),
    status: deploymentStatus("status").notNull().default("planned"),
    /** The CRD diff computed at plan time (@charthouse/core/crd CrdDiff[]). */
    crdPlan: jsonb("crd_plan").$type<unknown[]>().notNull().default([]),
    log: text("log").notNull().default(""),
    attempt: integer("attempt").notNull().default(1),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("deployments_release_idx").on(t.releaseId)],
);

// ---------------------------------------------------------------------------
// Relations

export const chartSourcesRelations = relations(chartSources, ({ many }) => ({ charts: many(charts) }));
export const chartsRelations = relations(charts, ({ one, many }) => ({
  source: one(chartSources, { fields: [charts.sourceId], references: [chartSources.id] }),
  versions: many(chartVersions),
  releases: many(releases),
}));
export const chartVersionsRelations = relations(chartVersions, ({ one, many }) => ({
  chart: one(charts, { fields: [chartVersions.chartId], references: [charts.id] }),
  files: many(chartFiles),
  crdRevisions: many(crdRevisions),
}));
export const chartFilesRelations = relations(chartFiles, ({ one }) => ({
  version: one(chartVersions, { fields: [chartFiles.chartVersionId], references: [chartVersions.id] }),
}));
export const crdsRelations = relations(crds, ({ many }) => ({ revisions: many(crdRevisions) }));
export const crdRevisionsRelations = relations(crdRevisions, ({ one }) => ({
  crd: one(crds, { fields: [crdRevisions.crdId], references: [crds.id] }),
  chartVersion: one(chartVersions, { fields: [crdRevisions.chartVersionId], references: [chartVersions.id] }),
}));
export const clustersRelations = relations(clusters, ({ many }) => ({ releases: many(releases), observedReleases: many(observedReleases), observedCrds: many(observedCrds) }));
export const observedReleasesRelations = relations(observedReleases, ({ one }) => ({ cluster: one(clusters, { fields: [observedReleases.clusterId], references: [clusters.id] }) }));
export const observedCrdsRelations = relations(observedCrds, ({ one }) => ({ cluster: one(clusters, { fields: [observedCrds.clusterId], references: [clusters.id] }) }));
export const releasesRelations = relations(releases, ({ one, many }) => ({
  cluster: one(clusters, { fields: [releases.clusterId], references: [clusters.id] }),
  chart: one(charts, { fields: [releases.chartId], references: [charts.id] }),
  currentVersion: one(chartVersions, { fields: [releases.currentVersionId], references: [chartVersions.id] }),
  deployments: many(deployments),
}));
export const deploymentsRelations = relations(deployments, ({ one }) => ({
  release: one(releases, { fields: [deployments.releaseId], references: [releases.id] }),
}));
export * from "./auth";
export * from "./lifecycle";
export * from "./preflight";
export * from "./rollbacks";
export * from "./drift";
export * from "./images";
export * from "./automation";
export * from "./rendering";
export * from "./commands";
export * from "./gitops-providers";
export * from "./backup";
export * from "./issues";
export * from "./resource-tree";
export * from "./audit";
export * from "./security";
export * from "./setup";
export * from "./exceptions";
export * from "./retention";
export * from "./views";
export * from "./access";
export * from "./signatures";
