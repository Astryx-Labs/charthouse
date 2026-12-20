/**
 * Security scanning (apps/scanner, packages/domain/src/scanning.ts):
 *
 *   image_scans                 one Trivy scan of an image digest: a global cache (content-addressed, so the same
 *                               bytes give the same findings for every organization). No image names or org data.
 *   image_scan_findings         the findings of a scan.
 *   chart_version_scans         a chart version's scan state (queued, done, failed) and its misconfigurations;
 *                               scoped through the chart version.
 *   chart_version_images        images a chart version deploys (from its rendered manifests), pinned to digests,
 *                               each pointing at its image scan; scoped through the chart version.
 *   kev_entries, epss_scores    CISA KEV and FIRST EPSS, mirrored by the security-feeds job. Public data, global.
 *   security_feeds              when each feed (and the scanner's Trivy DB) was last refreshed.
 *   vulnerability_exceptions    an organization's "not affected" decisions (reason required; revocable, kept).
 *   scan_policies               per environment of an organization: warn or block, and which rules.
 *   cluster_vulnerabilities     what Trivy Operator reports inside a cluster (via the agent), per org and cluster.
 *   observed_release_images     the images each release runs (agent: spec ref + pod status digest), per cluster.
 */
import { boolean, index, integer, jsonb, pgTable, real, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { chartVersions, charts, clusters } from "./index";
import { organizationId } from "./tenant";


export const imageScans = pgTable(
  "image_scans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** sha256:<hex> of the manifest (or index) scanned. */
    digest: text("digest").notNull(),
    status: text("status", { enum: ["ok", "failed"] }).notNull(),
    error: text("error"),
    os: text("os"),
    /** The Trivy DB's UpdatedAt the scan ran against. */
    dbUpdatedAt: timestamp("db_updated_at", { withTimezone: true }),
    /** CycloneDX JSON (capped); null when too large or the scan failed. Re-matched on feed updates. */
    sbom: text("sbom"),
    findingsTotal: integer("findings_total").notNull().default(0),
    truncated: boolean("truncated").notNull().default(false),
    /** cosign signature present (a `sha256-<hex>.sig` tag); null: not checked. */
    signed: boolean("signed"),
    scannedAt: timestamp("scanned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("image_scans_digest_key").on(t.digest)],
);

export const imageScanFindings = pgTable(
  "image_scan_findings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scanId: uuid("scan_id")
      .notNull()
      .references(() => imageScans.id, { onDelete: "cascade" }),
    cve: text("cve").notNull(),
    pkg: text("pkg").notNull(),
    installed: text("installed").notNull(),
    fixedIn: text("fixed_in"),
    severity: text("severity", { enum: ["critical", "high", "medium", "low", "unknown"] }).notNull(),
    title: text("title"),
    target: text("target"),
  },
  (t) => [index("image_scan_findings_scan_idx").on(t.scanId), index("image_scan_findings_cve_idx").on(t.cve)],
);

export const chartVersionScans = pgTable("chart_version_scans", {
  chartVersionId: uuid("chart_version_id")
    .primaryKey()
    .references(() => chartVersions.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["queued", "running", "done", "failed", "not_configured"] }).notNull(),
  message: text("message"),
  /** core/misconfig findings on the version rendered with its defaults. */
  misconfigurations: jsonb("misconfigurations").$type<unknown[]>().notNull().default([]),
  requestedBy: text("requested_by"),
  requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});

export const chartVersionImages = pgTable(
  "chart_version_images",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chartVersionId: uuid("chart_version_id")
      .notNull()
      .references(() => chartVersions.id, { onDelete: "cascade" }),
    /** As the rendered manifest writes it. */
    ref: text("ref").notNull(),
    registry: text("registry").notNull(),
    repository: text("repository").notNull(),
    tag: text("tag"),
    digest: text("digest"),
    /** Workloads using it: [{ kind, name, container, init, hook }]. */
    usedBy: jsonb("used_by").$type<{ kind: string; name: string; container: string; init: boolean; hook: boolean }[]>().notNull().default([]),
    status: text("status", { enum: ["pending", "scanned", "failed", "unresolved"] }).notNull().default("pending"),
    error: text("error"),
    scanId: uuid("scan_id").references(() => imageScans.id, { onDelete: "set null" }),
  },
  (t) => [uniqueIndex("chart_version_images_key").on(t.chartVersionId, t.ref), index("chart_version_images_scan_idx").on(t.scanId)],
);

export const kevEntries = pgTable("kev_entries", {
  cve: text("cve").primaryKey(),
  vendor: text("vendor"),
  product: text("product"),
  name: text("name"),
  dateAdded: text("date_added"),
  dueDate: text("due_date"),
  ransomware: boolean("ransomware").notNull().default(false),
});

export const epssScores = pgTable("epss_scores", {
  cve: text("cve").primaryKey(),
  epss: real("epss").notNull(),
  percentile: real("percentile").notNull(),
});

export const securityFeeds = pgTable("security_feeds", {
  /** kev | epss | trivy-db */
  name: text("name").primaryKey(),
  status: text("status", { enum: ["ok", "failed"] }).notNull(),
  message: text("message"),
  /** Where it came from (URL, file, or the scanner). */
  source: text("source"),
  /** The feed's own version / date. */
  version: text("version"),
  entries: integer("entries"),
  /**
   * sigstore only: the Sigstore trusted root (trusted_root.json) the scanner mirrored, public data. Signed
   * helm-upgrade commands carry it so the agent re-verifies signatures offline (signatureTrust).
   */
  document: text("document"),
  refreshedAt: timestamp("refreshed_at", { withTimezone: true }),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
});

export const vulnerabilityExceptions = pgTable(
  "vulnerability_exceptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    cve: text("cve").notNull(),
    scope: text("scope", { enum: ["chart", "image"] }).notNull(),
    chartId: uuid("chart_id").references(() => charts.id, { onDelete: "cascade" }),
    /** registry/repository (any tag or digest of it). */
    image: text("image"),
    reason: text("reason").notNull(),
    decidedBy: text("decided_by").notNull(),
    decidedByName: text("decided_by_name").notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedByName: text("revoked_by_name"),
  },
  (t) => [index("vulnerability_exceptions_org_cve_idx").on(t.organizationId, t.cve)],
);

export const scanPolicies = pgTable(
  "scan_policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** clusters.environment */
    environment: text("environment").notNull(),
    mode: text("mode", { enum: ["warn", "block"] }).notNull(),
    rules: jsonb("rules").$type<string[]>().notNull().default([]),
    epssThreshold: real("epss_threshold"),
    blockUnscanned: boolean("block_unscanned").notNull().default(false),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("scan_policies_org_env_key").on(t.organizationId, t.environment)],
);

export const clusterVulnerabilities = pgTable(
  "cluster_vulnerabilities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    namespace: text("namespace").notNull(),
    workloadKind: text("workload_kind"),
    workloadName: text("workload_name"),
    container: text("container"),
    image: text("image"),
    digest: text("digest"),
    cve: text("cve").notNull(),
    severity: text("severity", { enum: ["critical", "high", "medium", "low", "unknown"] }).notNull(),
    pkg: text("pkg"),
    installed: text("installed"),
    fixedIn: text("fixed_in"),
    reportedAt: timestamp("reported_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("cluster_vulnerabilities_cluster_idx").on(t.clusterId), index("cluster_vulnerabilities_org_cve_idx").on(t.organizationId, t.cve)],
);

/**
 * The images a release runs on a cluster, as its agent last reported them (spec image reference and the digest
 * from pod status). Replaced per release by each report that carries images; a report without them keeps the
 * rows while the release still exists. Scoped to the organization through its cluster. The scan job scans these
 * digests into image_scans (the global cache) like chart images; `repository` is null when the spec image isn't
 * a valid reference (then there's nothing to pull and it's skipped).
 */
export const observedReleaseImages = pgTable(
  "observed_release_images",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    managedBy: text("managed_by", { enum: ["helm", "flux", "argocd"] }).notNull(),
    namespace: text("namespace").notNull(),
    name: text("name").notNull(),
    /** The container spec's image reference, as written. */
    image: text("image").notNull(),
    registry: text("registry"),
    repository: text("repository"),
    tag: text("tag"),
    /** sha256:<hex> that runs; null when no pod had started it. */
    digest: text("digest"),
    containers: jsonb("containers").$type<string[]>().notNull().default([]),
    init: boolean("init").notNull().default(false),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("observed_release_images_release_idx").on(t.clusterId, t.managedBy, t.namespace, t.name), index("observed_release_images_digest_idx").on(t.digest)],
);

