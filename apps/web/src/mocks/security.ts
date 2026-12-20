import "server-only";

import type { Contract, FleetVulnerabilities, ImageInventory, InventoryImage, VersionSecurity } from "@charthouse/contracts";
import { ORPCError } from "@orpc/client";
import type { ContractRouterClient } from "@orpc/contract";

import { sampleMisconfigurations } from "./exceptions";
import { mockImages, mockMisconfigurations, mockVulnerabilities } from "./lists";
import { checkFor, CHECKS, D_CILIUM, D_ESO } from "./signatures";

/** Security scanning in MOCK_API=1 mode: illustrative fixtures (CVE IDs are made up); writes need the API. */
const needsApi = async (): Promise<never> => {
  throw new ORPCError("FORBIDDEN", { status: 403, message: "Security scanning needs the API (not available with MOCK_API=1)" });
};

const now = new Date().toISOString();
const feeds: VersionSecurity["feeds"] = [
  { name: "kev", status: "ok", message: null, source: "mock", version: "2026.12.03", entries: 1400, refreshedAt: now, checkedAt: now },
  { name: "epss", status: "ok", message: null, source: "mock", version: "2026-12-03", entries: 280000, refreshedAt: now, checkedAt: now },
  { name: "trivy-db", status: "ok", message: null, source: "scanner", version: "2026-12-03T06:00:00Z", entries: null, refreshedAt: now, checkedAt: now },
];

const counts = (critical: number, high: number) => ({ critical, high, medium: 0, low: 0, unknown: 0 });

function version(chartVersionId: string): VersionSecurity {
  return {
    chartVersion: { id: chartVersionId, version: "43.0.0", chartId: "00000000-0000-4000-8000-000000000001", chart: "traefik" },
    scan: { status: "done", message: null, requestedAt: now, finishedAt: now, dbUpdatedAt: "2026-12-03T06:00:00.000Z" },
    feeds,
    summary: { images: 2, findings: 3, kev: 1, kevFixable: 1, critical: 1, high: 2, mediumLow: 0, signed: 1, unsigned: 1, misconfigurations: 1, notAffected: 0 },
    comparedTo: { id: "00000000-0000-4000-8000-000000000002", version: "42.0.0", fixed: 1, new: 1 },
    images: [
      { ref: "traefik:v3.4.0", display: "traefik:v3.4.0", repository: "docker.io/library/traefik", digest: `sha256:${"a".repeat(64)}`, status: "scanned", error: null, hook: false, usedBy: [{ kind: "Deployment", name: "traefik", container: "traefik", init: false, hook: false }], signed: true, signature: CHECKS[D_CILIUM]!, counts: counts(1, 1), scannedAt: now },
      { ref: "busybox:1.36", display: "busybox:1.36", repository: "docker.io/library/busybox", digest: `sha256:${"b".repeat(64)}`, status: "scanned", error: null, hook: true, usedBy: [{ kind: "Job", name: "migrate", container: "init", init: false, hook: true }], signed: false, signature: CHECKS[D_ESO]!, counts: counts(0, 1), scannedAt: now },
    ],
    findings: [
      { cve: "CVE-2026-31337", pkg: "golang.org/x/net", installed: "0.38.0", fixedIn: "0.41.0", severity: "critical", title: null, kev: true, epss: 0.94, images: ["traefik:v3.4.0"], change: "new", notAffected: null },
      { cve: "CVE-2026-22914", pkg: "openssl", installed: "3.3.1-r0", fixedIn: "3.3.2-r1", severity: "high", title: null, kev: false, epss: 0.31, images: ["traefik:v3.4.0"], change: "unchanged", notAffected: null },
      { cve: "CVE-2026-19022", pkg: "busybox", installed: "1.36.1-r29", fixedIn: null, severity: "high", title: null, kev: false, epss: 0.12, images: ["busybox:1.36"], change: "unchanged", notAffected: null },
    ],
    findingsMatching: 3,
    fixedByThisVersion: [{ cve: "CVE-2026-08812", pkg: "golang.org/x/crypto", installed: "0.30.0", fixedIn: "0.31.0", severity: "critical", title: null, kev: true, epss: null, images: ["traefik:v3.3.6"], change: null, notAffected: null }],
    misconfigurations: [{ rule: "run-as-root", severity: "high", message: "Container traefik can run as root", object: { apiVersion: "apps/v1", kind: "Deployment", name: "traefik", namespace: "default" }, container: "traefik", fix: "securityContext.runAsNonRoot: true" }],
    policies: [
      { environment: "dev", decision: "pass", summary: "warn only", blocking: [], warnings: [], excepted: 0 },
      { environment: "staging", decision: "pass", summary: "block-critical-without-fix", blocking: [], warnings: [], excepted: 0 },
      { environment: "prod", decision: "block", summary: "block-kev", blocking: ["prod: CVE-2026-31337 in golang.org/x/net 0.38.0 is known to be exploited (CISA KEV)"], warnings: [], excepted: 0 },
    ],
    runningOverrides: [{ environment: "prod", clusters: 6, images: ["ghcr.io/acme/traefik-fips:v3.4.0-fips"] }],
  };
}

const fleet: FleetVulnerabilities = {
  totals: { topEnvironment: "prod", exploitedInTop: 1, exploitedInTopClusters: 6, exploited: 1, criticalWithFix: 1, criticalWithFixCharts: 1, distinctImages: 3, unsignedImages: 1, clustersNotReporting: 0, clusters: 10, releases: 10, releasesOnRunningImages: 6, runningImages: 2, runningImagesScanned: 2 },
  environments: ["dev", "prod", "staging"],
  charts: ["external-secrets"],
  rows: [
    {
      cve: "CVE-2026-31337",
      severity: "critical",
      kev: true,
      epss: 0.94,
      pkg: "golang.org/x/net",
      installed: "0.38.0",
      title: null,
      environments: [{ name: "prod", clusters: 6 }, { name: "staging", clusters: 2 }, { name: "dev", clusters: 2 }],
      drivers: [{ driver: "flux", clusters: 6 }, { driver: "argocd", clusters: 2 }, { driver: "helm", clusters: 1 }, { driver: "managed", clusters: 1 }],
      clusters: 10,
      sources: [
        // The fixture catalog's external-secrets chart, so the panel's affected releases resolve (mock blast radius).
        { kind: "running", chart: "external-secrets", chartId: "00000000-0000-4000-8000-000000000202", version: "1.1.0", chartVersionId: "00000000-0000-4000-8000-000000000311", images: ["ghcr.io/acme/external-secrets:v1.1.0"] },
        { kind: "pre-deploy", chart: "external-secrets", chartId: "00000000-0000-4000-8000-000000000202", version: "0.20.4", chartVersionId: "00000000-0000-4000-8000-000000000312", images: ["ghcr.io/external-secrets/external-secrets:v0.20.4"] },
      ],
      fix: null,
      fixedIn: "0.41.0",
      notAffected: false,
    },
    // More illustrative rows (made-up CVE IDs) so filters, counts and grouping have something to show.
    {
      cve: "CVE-2026-45447",
      severity: "high",
      kev: false,
      epss: 0.04,
      pkg: "libssl3t64",
      installed: "3.0.13-0ubuntu3.5",
      title: null,
      environments: [{ name: "prod", clusters: 1 }],
      drivers: [{ driver: "flux", clusters: 1 }],
      clusters: 1,
      sources: [{ kind: "running", chart: "cilium", chartId: null, version: "1.18.1", chartVersionId: null, images: ["quay.io/cilium/cilium-envoy:v1.34.4"] }],
      fix: null,
      fixedIn: "3.0.13-0ubuntu3.11",
      notAffected: false,
    },
    {
      cve: "CVE-2025-15467",
      severity: "medium",
      kev: false,
      epss: 0.75,
      pkg: "libssl3t64",
      installed: "3.0.13-0ubuntu3.5",
      title: null,
      environments: [{ name: "prod", clusters: 1 }],
      drivers: [{ driver: "flux", clusters: 1 }],
      clusters: 1,
      sources: [{ kind: "running", chart: "cilium", chartId: null, version: "1.18.1", chartVersionId: null, images: ["quay.io/cilium/cilium-envoy:v1.34.4", "quay.io/cilium/cilium:v1.18.1"] }],
      fix: null,
      fixedIn: "3.0.13-0ubuntu3.7",
      notAffected: false,
    },
    {
      cve: "CVE-2026-17734",
      severity: "high",
      kev: false,
      epss: null,
      pkg: "libexpat",
      installed: "2.6.2",
      title: null,
      environments: [{ name: "staging", clusters: 1 }],
      drivers: [{ driver: "argocd", clusters: 1 }],
      clusters: 1,
      sources: [{ kind: "in-cluster", chart: "monitoring/grafana", chartId: null, version: null, chartVersionId: null, images: ["grafana/grafana:11.0.0"] }],
      fix: null,
      fixedIn: null,
      notAffected: false,
    },
    {
      cve: "CVE-2026-22914",
      severity: "high",
      kev: false,
      epss: 0.31,
      pkg: "openssl",
      installed: "3.3.1-r0",
      title: null,
      environments: [{ name: "dev", clusters: 1 }],
      drivers: [{ driver: "helm", clusters: 1 }],
      clusters: 1,
      sources: [{ kind: "pre-deploy", chart: "traefik", chartId: null, version: "33.2.1", chartVersionId: null, images: ["docker.io/traefik:v3.1.2"] }],
      fix: null,
      fixedIn: "3.3.2-r1",
      notAffected: true,
    },
  ],
  rowsMatching: 5,
  feeds,
  facets: {},
  groups: null,
};

const PROD = "00000000-0000-4000-8000-000000000601";
const KNOWN_CLUSTERS = new Set([PROD, "00000000-0000-4000-8000-000000000602", "00000000-0000-4000-8000-000000000603"]);

const use = (name: string, namespace: string, chart: string, version: string, managedBy: "helm" | "flux", specImage: string): InventoryImage["uses"][number] => ({
  clusterId: PROD,
  cluster: "prod-use1-a",
  environment: "prod",
  managedBy,
  namespace,
  name,
  chart,
  version,
  specImage,
  containers: [name],
  init: false,
  fix: { kind: "chart-not-imported", chart },
});

/** Running images (sample data: digests and CVE IDs are made up). */
export const sampleImages: InventoryImage[] = [
  {
    key: `sha256:${"c".repeat(64)}`,
    display: "quay.io/cilium/cilium:v1.18.1",
    repository: "quay.io/cilium/cilium",
    tag: "v1.18.1",
    digest: `sha256:${"c".repeat(64)}`,
    pinned: false,
    status: "scanned",
    reason: null,
    signed: true,
    signature: checkFor(`sha256:${"c".repeat(64)}`),
    os: "ubuntu 24.04",
    counts: { kev: 0, critical: 0, high: 1, medium: 2, low: 0 },
    criticalWithFix: 0,
    notAffected: 0,
    scannedAt: now,
    dbUpdatedAt: now,
    uses: [use("cilium", "kube-system", "cilium", "1.18.1", "helm", "quay.io/cilium/cilium:v1.18.1")],
    fixable: [{ cve: "CVE-2026-22914", severity: "high", kev: false, epss: 0.31, pkg: "openssl", installed: "3.3.1-r0", fixedIn: "3.3.2-r1", title: null }],
    fixableMatching: 1,
  },
  {
    key: `sha256:${"e".repeat(64)}`,
    display: "ghcr.io/acme/external-secrets:v1.1.0",
    repository: "ghcr.io/acme/external-secrets",
    tag: "v1.1.0",
    digest: `sha256:${"e".repeat(64)}`,
    pinned: false,
    status: "scanned",
    reason: null,
    signed: false,
    signature: checkFor(`sha256:${"e".repeat(64)}`),
    os: "debian 12",
    counts: { kev: 1, critical: 1, high: 0, medium: 0, low: 0 },
    criticalWithFix: 1,
    notAffected: 0,
    scannedAt: now,
    dbUpdatedAt: now,
    uses: [use("external-secrets", "external-secrets", "external-secrets", "0.20.4", "flux", "ghcr.io/acme/external-secrets:v1.1.0")],
    fixable: [{ cve: "CVE-2026-31337", severity: "critical", kev: true, epss: 0.94, pkg: "golang.org/x/net", installed: "0.38.0", fixedIn: "0.41.0", title: null }],
    fixableMatching: 1,
  },
];

function inventory(images: InventoryImage[]): ImageInventory {
  const releases = new Set(images.flatMap((i) => i.uses.map((u) => `${u.clusterId}/${u.namespace}/${u.name}`))).size;
  return {
    totals: {
      images: images.length,
      unsigned: images.filter((i) => i.signed === false).length,
      signatureUnknown: images.filter((i) => i.signed === null).length,
      verified: images.filter((i) => i.signature?.status === "verified").length,
      untrusted: images.filter((i) => i.signature?.status === "untrusted").length,
      criticalWithFix: images.filter((i) => i.criticalWithFix > 0).length,
      criticalWithFixCharts: new Set(images.filter((i) => i.criticalWithFix > 0).flatMap((i) => i.uses.map((u) => u.chart))).size,
      exploited: images.filter((i) => i.counts.kev > 0).length,
      tagOnly: images.filter((i) => !i.pinned).length,
      releases,
      clusters: new Set(images.flatMap((i) => i.uses.map((u) => u.clusterId))).size,
      scanned: images.filter((i) => i.status === "scanned").length,
      releasesWithoutImages: 0,
    },
    images,
    truncated: false,
    facets: {},
    groups: null,
  };
}

/** The sample CVE rows, for the mock search. */
export const sampleCves = fleet.rows.map((r) => ({ id: r.cve, severity: r.severity, title: r.title }));

export function securityMock(): ContractRouterClient<Contract>["security"] {
  return {
    version: async ({ chartVersionId }) => version(chartVersionId),
    diff: async ({ chartVersionId, againstVersionId }) => ({ from: { id: againstVersionId, version: "42.0.0" }, to: { id: chartVersionId, version: "43.0.0" }, fixed: version(chartVersionId).fixedByThisVersion, new: version(chartVersionId).findings.slice(0, 1), unchanged: 2 }),
    rescan: needsApi,
    // One cluster: the fixture fleet's prod-use1-a runs the sample CVE; the other clusters run nothing scanned.
    fleet: async (input) => {
      if (input?.filter) {
        const r = mockVulnerabilities(fleet.rows, input.filter, input.limit ?? 200);
        return { ...fleet, rows: r.rows, rowsMatching: r.matching, facets: r.facets, groups: r.groups };
      }
      if (!input?.clusterId) return fleet;
      if (!KNOWN_CLUSTERS.has(input.clusterId)) throw new ORPCError("NOT_FOUND", { status: 404, message: "Cluster not found" });
      if (input.clusterId !== PROD) return { ...fleet, totals: { ...fleet.totals, exploitedInTop: 0, exploitedInTopClusters: 0, exploited: 0, criticalWithFix: 0, criticalWithFixCharts: 0, distinctImages: 0, unsignedImages: 0, clusters: 1, releases: 0, releasesOnRunningImages: 0, runningImages: 0, runningImagesScanned: 0 }, rows: [], rowsMatching: 0 };
      return { ...fleet, totals: { ...fleet.totals, exploitedInTopClusters: 1, clusters: 1 }, rows: fleet.rows.map((r) => ({ ...r, clusters: 1, environments: [{ name: "prod", clusters: 1 }], drivers: [{ driver: "flux" as const, clusters: 1 }] })) };
    },
    // Sample running images on the fixture fleet's prod-use1-a (agents report them with the API).
    images: async (input) => {
      if (input?.clusterId && !KNOWN_CLUSTERS.has(input.clusterId)) throw new ORPCError("NOT_FOUND", { status: 404, message: "Cluster not found" });
      const inv = inventory(input?.clusterId && input.clusterId !== PROD ? [] : sampleImages);
      if (!input?.filter) return inv;
      const r = mockImages(inv.images, input.filter);
      return { ...inv, images: r.rows, matching: r.matching, facets: r.facets };
    },
    // Rendered releases come from agents and the renderer: a clearly sample release shows the page and "accept with a reason".
    misconfigurations: async (input) => {
      if (!input?.filter) return sampleMisconfigurations;
      const r = mockMisconfigurations(sampleMisconfigurations.rules, input.filter);
      return { ...sampleMisconfigurations, rules: r.rows, matching: r.matching, facets: r.facets, groups: null };
    },
    markNotAffected: needsApi,
    revokeNotAffected: needsApi,
    exceptions: async () => [],
    policies: async () => ({ environments: ["dev", "staging", "prod"], policies: [{ environment: "prod", mode: "block", rules: ["block-kev"], epssThreshold: null, blockUnscanned: false, updatedBy: "mock", updatedAt: now }] }),
    savePolicy: needsApi,
    deletePolicy: needsApi,
    feeds: async () => ({ scanner: { configured: false }, feeds }),
    refreshFeeds: needsApi,
  };
}
