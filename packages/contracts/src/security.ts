/**
 * Contract for security scanning: a chart version's vulnerabilities (images from its rendered manifests,
 * scanned by apps/scanner, enriched with CISA KEV and FIRST EPSS), version-against-version diffs, the
 * fleet rollup by CVE, "not affected" decisions, per-environment scan policies (rollout gates, the same
 * for every delivery driver) and feed status. Plus the optional in-cluster reports the agent sends.
 * Merged into the main contract in ./index.ts.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

import { ListFilter, ListMeta } from "./lists";
import { SignatureCheck } from "./signatures";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  CONFLICT: { status: 409, message: "Conflict" },
  INVALID_CHART: { status: 422, message: "Invalid input", data: z.object({ problems: z.array(z.object({ field: z.string(), message: z.string() })) }) },
});

const DriverEnum = z.enum(["flux", "argocd", "helm", "managed"]);
export const VulnSeverity = z.enum(["critical", "high", "medium", "low", "unknown"]);
export type VulnSeverity = z.infer<typeof VulnSeverity>;
export const ScanRule = z.enum(["block-kev", "block-critical-without-fix", "block-critical", "block-epss", "block-misconfig-high"]);
const CveId = z.string().min(3).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9:._-]*$/);

// ---------------------------------------------------------------------------
// Agent report (optional, additive): Trivy Operator VulnerabilityReports seen in the cluster

export const AgentVulnerabilityReports = z.object({
  /** Reports listed (before the per-report and total caps). */
  reports: z.number().int().min(0),
  truncated: z.boolean(),
  items: z
    .array(
      z.object({
        namespace: z.string().max(253),
        workloadKind: z.string().max(63).nullable(),
        workloadName: z.string().max(253).nullable(),
        container: z.string().max(253).nullable(),
        image: z.string().max(512).nullable(),
        digest: z.string().max(128).nullable(),
        vulnerabilities: z
          .array(z.object({ cve: CveId, severity: VulnSeverity, pkg: z.string().max(256).nullable(), installed: z.string().max(128).nullable(), fixedIn: z.string().max(256).nullable() }))
          .max(500),
      }),
    )
    .max(2000),
});
export type AgentVulnerabilityReports = z.infer<typeof AgentVulnerabilityReports>;

// ---------------------------------------------------------------------------
// Shapes

export const NotAffected = z.object({ id: z.uuid(), scope: z.enum(["chart", "image"]), reason: z.string(), decidedBy: z.string(), decidedAt: z.iso.datetime() });

export const SecurityFinding = z.object({
  cve: z.string(),
  pkg: z.string(),
  installed: z.string(),
  fixedIn: z.string().nullable(),
  severity: VulnSeverity,
  title: z.string().nullable(),
  kev: z.boolean(),
  epss: z.number().nullable(),
  /** Display names of the images it's in. */
  images: z.array(z.string()),
  /** Against the compared version: new here, or there before too. Null when nothing is compared. */
  change: z.enum(["new", "unchanged"]).nullable(),
  notAffected: NotAffected.nullable(),
});
export type SecurityFinding = z.infer<typeof SecurityFinding>;

const Counts = z.object({ critical: z.number().int(), high: z.number().int(), medium: z.number().int(), low: z.number().int(), unknown: z.number().int() });

export const SecurityImage = z.object({
  ref: z.string(),
  display: z.string(),
  /** registry/repository, what "not affected" decisions scoped to an image name. */
  repository: z.string(),
  digest: z.string().nullable(),
  status: z.enum(["pending", "scanned", "failed", "unresolved"]),
  error: z.string().nullable(),
  hook: z.boolean(),
  usedBy: z.array(z.object({ kind: z.string(), name: z.string(), container: z.string(), init: z.boolean(), hook: z.boolean() })),
  /** Kept for older clients: true when signed (verified or untrusted), false unsigned, null not checked. */
  signed: z.boolean().nullable(),
  /** Signature verification against the trust policy; null before the first check. */
  signature: SignatureCheck.nullable().default(null),
  counts: Counts,
  scannedAt: z.iso.datetime().nullable(),
});

export const Misconfiguration = z.object({
  rule: z.string(),
  severity: z.enum(["critical", "high", "medium", "low"]),
  message: z.string(),
  object: z.object({ apiVersion: z.string(), kind: z.string(), name: z.string(), namespace: z.string().nullable() }),
  container: z.string().nullable(),
  fix: z.string(),
});

export const PolicyVerdict = z.object({
  environment: z.string(),
  decision: z.enum(["pass", "warn", "block"]),
  summary: z.string(),
  blocking: z.array(z.string()),
  warnings: z.array(z.string()),
  excepted: z.number().int(),
});
export type PolicyVerdict = z.infer<typeof PolicyVerdict>;

export const FeedStatus = z.object({
  name: z.enum(["kev", "epss", "trivy-db"]),
  status: z.enum(["ok", "failed", "never"]),
  message: z.string().nullable(),
  source: z.string().nullable(),
  version: z.string().nullable(),
  entries: z.number().int().nullable(),
  refreshedAt: z.iso.datetime().nullable(),
  checkedAt: z.iso.datetime().nullable(),
});

export const VersionSecurity = z.object({
  chartVersion: z.object({ id: z.uuid(), version: z.string(), chartId: z.uuid(), chart: z.string() }),
  scan: z
    .object({
      status: z.enum(["queued", "running", "done", "failed", "not_configured"]),
      message: z.string().nullable(),
      requestedAt: z.iso.datetime(),
      finishedAt: z.iso.datetime().nullable(),
      dbUpdatedAt: z.iso.datetime().nullable(),
    })
    .nullable(),
  feeds: z.array(FeedStatus),
  summary: z.object({
    images: z.number().int(),
    findings: z.number().int(),
    kev: z.number().int(),
    kevFixable: z.number().int(),
    critical: z.number().int(),
    high: z.number().int(),
    mediumLow: z.number().int(),
    signed: z.number().int(),
    unsigned: z.number().int(),
    misconfigurations: z.number().int(),
    notAffected: z.number().int(),
  }),
  comparedTo: z.object({ id: z.uuid(), version: z.string(), fixed: z.number().int(), new: z.number().int() }).nullable(),
  images: z.array(SecurityImage),
  /** Filtered and ranked (KEV, EPSS, severity); `findingsMatching` is the count before `limit`. */
  findings: z.array(SecurityFinding),
  findingsMatching: z.number().int(),
  /** In the compared version, gone in this one. */
  fixedByThisVersion: z.array(SecurityFinding),
  misconfigurations: z.array(Misconfiguration),
  /** Per environment with a scan policy (and every environment that has clusters). */
  policies: z.array(PolicyVerdict),
  /** Per environment: images releases of this version run that aren't among its defaults (values overrides, image automation). */
  runningOverrides: z.array(z.object({ environment: z.string().nullable(), clusters: z.number().int(), images: z.array(z.string()) })).default([]),
});
export type VersionSecurity = z.infer<typeof VersionSecurity>;

export const FindingFilter = z.object({
  exploited: z.boolean().optional(),
  epssAtLeast: z.number().min(0).max(1).optional(),
  hasFix: z.boolean().optional(),
  newOnly: z.boolean().optional(),
  minSeverity: VulnSeverity.optional(),
  includeNotAffected: z.boolean().optional(),
});
export type FindingFilter = z.infer<typeof FindingFilter>;

export const VersionDiff = z.object({
  from: z.object({ id: z.uuid(), version: z.string() }),
  to: z.object({ id: z.uuid(), version: z.string() }),
  fixed: z.array(SecurityFinding),
  new: z.array(SecurityFinding),
  unchanged: z.number().int(),
});
export type VersionDiff = z.infer<typeof VersionDiff>;

export const FleetVulnerability = z.object({
  cve: z.string(),
  severity: VulnSeverity,
  kev: z.boolean(),
  epss: z.number().nullable(),
  pkg: z.string().nullable(),
  installed: z.string().nullable(),
  title: z.string().nullable(),
  environments: z.array(z.object({ name: z.string(), clusters: z.number().int() })),
  drivers: z.array(z.object({ driver: DriverEnum, clusters: z.number().int() })),
  clusters: z.number().int(),
  sources: z.array(
    z.object({
      /** running: images releases actually run (agent-reported, scanned by digest); pre-deploy: the chart version's defaults (releases whose running images aren't known yet); in-cluster: Trivy Operator. */
      kind: z.enum(["running", "pre-deploy", "in-cluster"]),
      chart: z.string().nullable(),
      chartId: z.uuid().nullable(),
      version: z.string().nullable(),
      chartVersionId: z.uuid().nullable(),
      images: z.array(z.string()),
    }),
  ),
  /** The newest imported version of the chart that was scanned and doesn't have it. */
  fix: z.object({ chartId: z.uuid(), chart: z.string(), version: z.string(), chartVersionId: z.uuid() }).nullable(),
  fixedIn: z.string().nullable(),
  notAffected: z.boolean(),
});
export type FleetVulnerability = z.infer<typeof FleetVulnerability>;

export const FleetVulnerabilities = z.object({
  totals: z.object({
    /** The last environment of the pipeline (e.g. prod), when there is one. */
    topEnvironment: z.string().nullable(),
    exploitedInTop: z.number().int(),
    exploitedInTopClusters: z.number().int(),
    exploited: z.number().int(),
    criticalWithFix: z.number().int(),
    criticalWithFixCharts: z.number().int(),
    distinctImages: z.number().int(),
    unsignedImages: z.number().int(),
    clustersNotReporting: z.number().int(),
    /** Releases in scope, and how many are judged by the images they run (the rest by chart defaults). */
    releases: z.number().int().optional(),
    releasesOnRunningImages: z.number().int().optional(),
    /** Distinct images releases run, and how many are scanned. */
    runningImages: z.number().int().optional(),
    runningImagesScanned: z.number().int().optional(),
    clusters: z.number().int(),
  }),
  environments: z.array(z.string()),
  charts: z.array(z.string()),
  rows: z.array(FleetVulnerability),
  rowsMatching: z.number().int(),
  feeds: z.array(FeedStatus),
  ...ListMeta,
});
export type FleetVulnerabilities = z.infer<typeof FleetVulnerabilities>;

export const ScanPolicy = z.object({
  environment: z.string().min(1).max(63),
  mode: z.enum(["warn", "block"]),
  rules: z.array(ScanRule).max(4),
  epssThreshold: z.number().min(0).max(1).nullable(),
  blockUnscanned: z.boolean(),
});
export type ScanPolicy = z.infer<typeof ScanPolicy>;

export const VulnerabilityException = z.object({
  id: z.uuid(),
  cve: z.string(),
  scope: z.enum(["chart", "image"]),
  chart: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  image: z.string().nullable(),
  reason: z.string(),
  decidedBy: z.string(),
  decidedAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  revokedBy: z.string().nullable(),
});

// ---------------------------------------------------------------------------
// Images releases run (Images page) and misconfigurations by rule (Misconfigurations page)

const ReleaseManager = z.enum(["helm", "flux", "argocd"]);

/** Where a fix for one use of an image would come from (core/image-inventory fixRoute). */
export const ImageFixRoute = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("chart-not-imported"), chart: z.string() }),
  z.object({ kind: z.literal("version-not-imported"), chart: z.string(), chartId: z.uuid(), version: z.string() }),
  z.object({ kind: z.literal("chart-default"), chart: z.string(), chartId: z.uuid(), chartVersionId: z.uuid(), version: z.string() }),
  z.object({ kind: z.literal("values-override"), chart: z.string(), chartId: z.uuid(), chartVersionId: z.uuid(), version: z.string(), sameRepository: z.boolean() }),
  z.object({ kind: z.literal("unknown"), chart: z.string(), chartId: z.uuid(), chartVersionId: z.uuid(), version: z.string() }),
]);
export type ImageFixRoute = z.infer<typeof ImageFixRoute>;

export const InventoryImage = z.object({
  /** The digest that runs, else the reference as written. */
  key: z.string(),
  display: z.string(),
  /** registry/repository, when the reference is valid. */
  repository: z.string().nullable(),
  tag: z.string().nullable(),
  digest: z.string().nullable(),
  /** Every release references it by digest (`@sha256:`), not by a tag that can move. */
  pinned: z.boolean(),
  status: z.enum(["scanned", "failed", "pending", "no_digest", "no_repository"]),
  /** Why it isn't scanned (or the scan's error). */
  reason: z.string().nullable(),
  /** Kept for older clients: true when signed (verified or untrusted), false unsigned, null not checked. */
  signed: z.boolean().nullable(),
  /** Signature verification against the trust policy; null before the first check. */
  signature: SignatureCheck.nullable().default(null),
  os: z.string().nullable(),
  /** Findings by severity and on the KEV list, minus "not affected" decisions. */
  counts: z.object({ kev: z.number().int(), critical: z.number().int(), high: z.number().int(), medium: z.number().int(), low: z.number().int() }),
  criticalWithFix: z.number().int(),
  /** Findings left out by "not affected" decisions. */
  notAffected: z.number().int(),
  scannedAt: z.iso.datetime().nullable(),
  dbUpdatedAt: z.iso.datetime().nullable(),
  uses: z.array(
    z.object({
      clusterId: z.uuid(),
      cluster: z.string(),
      environment: z.string().nullable(),
      managedBy: ReleaseManager,
      namespace: z.string(),
      name: z.string(),
      chart: z.string(),
      version: z.string(),
      /** The reference as the container spec writes it. */
      specImage: z.string(),
      containers: z.array(z.string()),
      init: z.boolean(),
      fix: ImageFixRoute,
    }),
  ),
  /** Findings with a fixed version, ranked (KEV, EPSS, severity); `fixableMatching` is the count before the cap. */
  fixable: z.array(z.object({ cve: z.string(), severity: VulnSeverity, kev: z.boolean(), epss: z.number().nullable(), pkg: z.string(), installed: z.string(), fixedIn: z.string(), title: z.string().nullable() })),
  fixableMatching: z.number().int(),
});
export type InventoryImage = z.infer<typeof InventoryImage>;

export const ImageInventory = z.object({
  totals: z.object({
    images: z.number().int(),
    unsigned: z.number().int(),
    signatureUnknown: z.number().int(),
    /** Verified by a trusted signer / signed by nobody the trust policy trusts. */
    verified: z.number().int().default(0),
    untrusted: z.number().int().default(0),
    criticalWithFix: z.number().int(),
    criticalWithFixCharts: z.number().int(),
    exploited: z.number().int(),
    tagOnly: z.number().int(),
    releases: z.number().int(),
    clusters: z.number().int(),
    scanned: z.number().int(),
    /** Releases agents report without their images (older agents, RUNNING_IMAGES=false, no pod access). */
    releasesWithoutImages: z.number().int(),
  }),
  images: z.array(InventoryImage),
  /** More distinct images than returned. */
  truncated: z.boolean(),
  /** Images matching `filter` (all of them without one). */
  matching: z.number().int().optional(),
  ...ListMeta,
});
export type ImageInventory = z.infer<typeof ImageInventory>;

const MisconfigSeverity = z.enum(["critical", "high", "medium", "low"]);
const RollupRelease = z.object({ clusterId: z.uuid(), cluster: z.string(), managedBy: ReleaseManager, namespace: z.string(), name: z.string(), chart: z.string(), version: z.string() });

export const MisconfigRule = z.object({
  rule: z.string(),
  title: z.string(),
  why: z.string().nullable(),
  severity: MisconfigSeverity,
  releases: z.number().int(),
  objects: z.number().int(),
  /** chart: the defaults fail it too; values: the defaults pass and your values break it; null: can't be told. */
  fixIn: z.enum(["chart", "values", "both"]).nullable(),
  occurrences: z.array(
    z.object({
      release: RollupRelease,
      object: z.object({ apiVersion: z.string(), kind: z.string(), name: z.string(), namespace: z.string().nullable() }),
      container: z.string().nullable(),
      message: z.string(),
      fix: z.string(),
      fixIn: z.enum(["chart", "values"]).nullable(),
      /** The acceptance that covers it (exceptions): it isn't counted as failing; null: open. */
      exceptionId: z.uuid().nullable(),
    }),
  ),
  /** Objects whose finding is accepted (not counted in `releases` / `objects`). */
  accepted: z.number().int(),
});
export type MisconfigRule = z.infer<typeof MisconfigRule>;

export const MisconfigRollup = z.object({
  view: z.enum(["defaults", "deployed"]),
  /** Some release has been rendered with your values (when a rollout was planned for it). */
  deployedAvailable: z.boolean(),
  totals: z.object({
    failingRules: z.number().int(),
    criticalOrHigh: z.number().int(),
    /** Rules whose fix is in your values everywhere they fail; null in the defaults view (it can't be told). */
    fixableInValues: z.number().int().nullable(),
    releasesFailing: z.number().int(),
    /** Releases checked in this view, of all releases agents report. */
    checked: z.number().int(),
    releases: z.number().int(),
    /** Releases whose chart isn't in the catalog: not checked. */
    notImported: z.object({ releases: z.number().int(), charts: z.array(z.string()) }),
    /** The chart is in the catalog but not the version the release runs. */
    versionNotImported: z.number().int(),
    /** The version is imported, but hasn't been rendered with its defaults (not scanned yet, no renderer, or too large). */
    notScanned: z.number().int(),
    /** Deployed view: releases of imported versions not rendered with your values yet. */
    notRendered: z.number().int(),
    /** Misconfiguration acceptances in force, and how many of them expire within 14 days. */
    accepted: z.object({ exceptions: z.number().int(), expiresSoon: z.number().int(), findings: z.number().int() }),
  }),
  rules: z.array(MisconfigRule),
  /** Rules matching `filter`. */
  matching: z.number().int().optional(),
  ...ListMeta,
});
export type MisconfigRollup = z.infer<typeof MisconfigRollup>;

const ok = z.object({ ok: z.literal(true) });

export const securityContract = {
  security: {
    /** A chart version's scan: images, ranked findings (filters), misconfigurations, what each environment's policy says. */
    version: base
      .input(z.object({ chartVersionId: z.uuid(), againstVersionId: z.uuid().optional(), filter: FindingFilter.default({}), limit: z.number().int().min(1).max(1000).default(200) }))
      .output(VersionSecurity),
    /** Findings fixed and introduced going from one version to another. */
    diff: base.input(z.object({ chartVersionId: z.uuid(), againstVersionId: z.uuid() })).output(VersionDiff),
    /** Queue a rescan (owners/admins): re-resolves image digests and scans again. */
    rescan: base.input(z.object({ chartVersionId: z.uuid() })).output(ok),
    /** What's running across the fleet, grouped by CVE, exploited first. */
    fleet: base
      .input(
        z
          .object({
            exploited: z.boolean().optional(),
            epssAtLeast: z.number().min(0).max(1).optional(),
            hasFix: z.boolean().optional(),
            /** Only CVEs of this severity (the unique-CVE unit Overview counts in). */
            severity: VulnSeverity.optional(),
            environment: z.string().max(63).optional(),
            chart: z.string().max(253).optional(),
            driver: DriverEnum.optional(),
            /** Only this cluster (one of the organization's; another organization's id is NOT_FOUND). */
            clusterId: z.uuid().optional(),
            includeNotAffected: z.boolean().optional(),
            /** The shared list filter (core/list-pages VULNERABILITIES): facets, search, sort, group. Applied on top of the fields above. */
            filter: ListFilter.optional(),
            limit: z.number().int().min(1).max(1000).default(200),
          })
          .default({ limit: 200 }),
      )
      .output(FleetVulnerabilities),
    /** Every distinct image releases run across the organization's clusters (agent reports), with signature, findings and what fixing takes. */
    images: base
      .input(z.object({ /** Only this cluster's images (another organization's id is NOT_FOUND). */ clusterId: z.uuid().optional(), /** core/list-pages IMAGES; without it every image is returned. */ filter: ListFilter.optional() }).default({}))
      .output(ImageInventory),
    /** Misconfigurations of every release grouped by rule: chart defaults, or rendered with your values where that's been done. */
    misconfigurations: base
      .input(z.object({ view: z.enum(["defaults", "deployed"]).default("defaults"), /** core/list-pages MISCONFIGURATIONS; without it every rule is returned. */ filter: ListFilter.optional() }).default({ view: "defaults" }))
      .output(MisconfigRollup),
    /** Record "not affected" (owners/admins): a reason is required; it's kept (and revocable) for the audit trail. */
    markNotAffected: base
      .input(z.object({ cve: CveId, scope: z.enum(["chart", "image"]), chartId: z.uuid().optional(), image: z.string().min(3).max(512).optional(), reason: z.string().trim().min(10).max(2000) }))
      .output(z.object({ id: z.uuid() })),
    revokeNotAffected: base.input(z.object({ id: z.uuid() })).output(ok),
    exceptions: base.input(z.object({ includeRevoked: z.boolean().default(false) }).default({ includeRevoked: false })).output(z.array(VulnerabilityException)),
    policies: base.input(z.object({}).default({})).output(z.object({ environments: z.array(z.string()), policies: z.array(ScanPolicy.extend({ updatedBy: z.string().nullable(), updatedAt: z.iso.datetime() })) })),
    /** Set an environment's scan policy (owners/admins). */
    savePolicy: base.input(ScanPolicy).output(ok),
    deletePolicy: base.input(z.object({ environment: z.string().min(1).max(63) })).output(ok),
    feeds: base.input(z.object({}).default({})).output(z.object({ scanner: z.object({ configured: z.boolean() }), feeds: z.array(FeedStatus) })),
    /** Refresh KEV, EPSS and the Trivy DB now (owners/admins): brings the security-feeds job forward. */
    refreshFeeds: base.input(z.object({}).default({})).output(ok),
  },
};
