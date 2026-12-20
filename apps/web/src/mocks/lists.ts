import "server-only";

/**
 * MOCK_API=1: the shared list filter over fixture rows, with the same engine the API uses
 * (core/list-filter), so the filter bar, facet counts, chips and grouping work without an API.
 * Accessors are simplified versions of the domain's (packages/domain: scanning, image-inventory, issues…).
 */
import type { ChartSummary, CrdSummary, FleetVulnerability, InventoryImage, Issue, ListFilter, MisconfigRule, RolloutSummary, SavedView } from "@charthouse/contracts";
import { ageDays, byDateDesc, emptyFilter, haystack, runListFilter } from "@charthouse/core/list-filter";
import { CHARTS, CRDS, IMAGES, ISSUES, MISCONFIGURATIONS, ROLLOUTS, VULNERABILITIES } from "@charthouse/core/list-pages";
import { compareFleetRisk } from "@charthouse/core/vulnerabilities";

const SEV: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1, unknown: 0 };
/** The client's input shape (facets and ranges optional). */
export type LooseFilter = Partial<ListFilter> | undefined;
export const or = (f: LooseFilter): ListFilter => ({ ...emptyFilter(), ...f, facets: f?.facets ?? {}, ranges: f?.ranges ?? {} });

export function mockVulnerabilities(rows: FleetVulnerability[], filter: LooseFilter, limit: number) {
  const images = (r: FleetVulnerability) => [...new Set(r.sources.flatMap((s) => s.images))];
  const charts = (r: FleetVulnerability) => [...new Set(r.sources.filter((s) => s.kind !== "in-cluster" && s.chart).map((s) => s.chart!))];
  return runListFilter(
    rows,
    VULNERABILITIES,
    {
      text: (r) => haystack(r.cve, r.pkg, r.title, images(r), charts(r)),
      facets: {
        severity: (r) => r.severity,
        fix: (r) => !!r.fix || !!r.fixedIn,
        kev: (r) => r.kev,
        epss10: (r) => (r.epss ?? 0) >= 0.1,
        exploited: (r) => r.kev || (r.epss ?? 0) >= 0.1,
        chart: charts,
        image: images,
        pkg: (r) => r.pkg,
        environment: (r) => r.environments.map((e) => e.name),
        driver: (r) => r.drivers.map((d) => d.driver),
        fixstatus: (r) => (r.fix ? "chart" : r.fixedIn ? "package" : "none"),
        source: (r) => [...new Set(r.sources.map((s) => s.kind))],
        decision: (r) => (r.notAffected ? "not-affected" : "open"),
      },
      ranges: { epss: (r) => (r.epss === null ? null : Math.round(r.epss * 1000) / 10) },
      sorts: {
        risk: compareFleetRisk,
        severity: (a, b) => SEV[b.severity]! - SEV[a.severity]! || compareFleetRisk(a, b),
        epss: (a, b) => (b.epss ?? -1) - (a.epss ?? -1) || compareFleetRisk(a, b),
        cve: (a, b) => a.cve.localeCompare(b.cve),
      },
      groups: { pkg: (r) => (r.pkg ? [r.pkg] : []), image: images, release: charts, cluster: (r) => r.environments.map((e) => e.name) },
    },
    or(filter),
    { limit },
  );
}

export function mockImages(rows: InventoryImage[], filter: LooseFilter) {
  return runListFilter(
    rows,
    IMAGES,
    {
      text: (r) => haystack(r.display, r.repository, r.digest, r.uses.flatMap((u) => [u.name, u.namespace, u.cluster, u.chart])),
      facets: {
        signature: (r) => r.signature?.status ?? "not_checked",
        critfix: (r) => r.criticalWithFix > 0,
        pinned: (r) => (r.pinned ? "digest" : "tag"),
        registry: (r) => (r.repository ? r.repository.split("/")[0]! : null),
        release: (r) => r.uses.map((u) => `${u.namespace}/${u.name}`),
        cluster: (r) => r.uses.map((u) => u.clusterId),
        namespace: (r) => r.uses.map((u) => u.namespace),
        os: (r) => r.os,
        scan: (r) => r.status,
        kev: (r) => r.counts.kev > 0,
      },
      sorts: { risk: (a, b) => b.counts.kev - a.counts.kev || b.criticalWithFix - a.criticalWithFix, name: (a, b) => a.display.localeCompare(b.display), scanned: byDateDesc((r) => r.scannedAt) },
      labels: { cluster: (id) => rows.flatMap((r) => r.uses).find((u) => u.clusterId === id)?.cluster },
    },
    or(filter),
  );
}

export function mockMisconfigurations(rows: MisconfigRule[], filter: LooseFilter) {
  return runListFilter(
    rows,
    MISCONFIGURATIONS,
    {
      text: (r) => haystack(r.rule, r.title, r.occurrences.flatMap((o) => [o.release.name, o.release.namespace, o.release.cluster, o.object.name])),
      facets: {
        severity: (r) => r.severity,
        fixin: (r) => r.fixIn ?? "unknown",
        accepted: (r) => r.accepted > 0,
        rule: (r) => r.rule,
        release: (r) => r.occurrences.map((o) => `${o.release.namespace}/${o.release.name}`),
        chart: (r) => r.occurrences.map((o) => o.release.chart),
        cluster: (r) => r.occurrences.map((o) => o.release.clusterId),
      },
      sorts: { severity: (a, b) => SEV[b.severity]! - SEV[a.severity]!, releases: (a, b) => b.releases - a.releases, rule: (a, b) => a.rule.localeCompare(b.rule) },
      labels: { cluster: (id) => rows.flatMap((r) => r.occurrences).find((o) => o.release.clusterId === id)?.release.cluster },
    },
    or(filter),
  );
}

export function mockIssues(rows: Issue[], filter: LooseFilter) {
  return runListFilter(
    rows,
    ISSUES,
    {
      text: (i) => haystack(i.title, i.summary, i.key, i.resource.label, i.clusters.map((c) => c.name)),
      facets: {
        severity: (i) => i.severity,
        status: (i) => i.status,
        mine: (i) => i.assignee?.id === "mock-user",
        kind: (i) => i.kind,
        cluster: (i) => i.clusters.map((c) => c.id),
        env: (i) => i.environments,
        chart: (i) => i.vulnerability?.sources.map((s) => s.chart).filter((c): c is string => !!c) ?? [],
        owner: (i) => i.assignee?.id ?? "unassigned",
        raised: (i) => (i.scanner?.raisedBy ?? []).map((s) => (s.startsWith("EPSS") ? "EPSS" : s)),
      },
      ranges: { age: (i) => ageDays(i.firstSeenAt) },
      sorts: { priority: (a, b) => SEV[b.severity]! - SEV[a.severity]!, newest: byDateDesc((i) => i.firstSeenAt), oldest: (a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt) },
      labels: { cluster: (id) => rows.flatMap((i) => i.clusters).find((c) => c.id === id)?.name, owner: (id) => (id === "unassigned" ? "Unassigned" : "Mock User") },
    },
    or(filter),
  );
}

type ChartRow = ChartSummary & { deployed: number; releases: number; behindReleases: number; appCurrentReleases: number; running: { version: string; releases: number; behind: boolean; appCurrent: number }[]; behind: boolean };
export function mockCharts(rows: ChartRow[], filter: LooseFilter) {
  return runListFilter(
    rows,
    CHARTS,
    {
      text: (c) => haystack(c.name, c.description, c.source?.name),
      facets: { type: (c) => c.type, deployed: (c) => c.deployed > 0, source: (c) => c.source?.name ?? "Authored in Charthouse", behind: (c) => c.behind, archived: (c) => (c.archived ? "yes" : "no"), crds: (c) => c.crdCount > 0 },
      ranges: { updated: (c) => c.updatedAt },
      sorts: { name: (a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name), updated: byDateDesc((c) => c.updatedAt), deployed: (a, b) => b.deployed - a.deployed },
    },
    or(filter),
  );
}

type CrdRow = CrdSummary & { clusters: number; drifted: number; storedVersions: string[] };
export function mockCrds(rows: CrdRow[], filter: LooseFilter) {
  return runListFilter(
    rows,
    CRDS,
    {
      text: (c) => haystack(c.name, c.kind, c.group),
      facets: { drift: (c) => c.drifted > 0, shipped: (c) => (c.charts.length ? "yes" : "no"), group: (c) => c.group, chart: (c) => c.charts, stored: (c) => c.storedVersions, scope: (c) => c.scope },
      sorts: { name: (a, b) => a.name.localeCompare(b.name), revisions: (a, b) => b.revisionCount - a.revisionCount },
      groups: { chart: (c) => c.charts },
    },
    or(filter),
  );
}

type RolloutRow = RolloutSummary & { environments: string[] };
export function mockRollouts(rows: RolloutRow[], filter: LooseFilter) {
  return runListFilter(
    rows,
    ROLLOUTS,
    {
      text: (r) => haystack(r.ref, r.chart, r.toVersion, r.slice),
      facets: { status: (r) => r.status, mine: () => true, chart: (r) => r.chart, kind: (r) => r.kind, environment: (r) => r.environments },
      ranges: { created: (r) => r.createdAt },
      sorts: { newest: byDateDesc((r) => r.createdAt), oldest: (a, b) => a.createdAt.localeCompare(b.createdAt), chart: (a, b) => a.chart.localeCompare(b.chart) },
    },
    or(filter),
  );
}

/** Saved views in mock mode: a shared sample per page; saving needs the API. */
export function mockViews(page: SavedView["page"]): SavedView[] {
  const sample: Partial<Record<SavedView["page"], { name: string; query: string }>> = {
    vulnerabilities: { name: "Exploited or likely", query: "exploited=1" },
    issues: { name: "Critical and high", query: "severity=critical%2Chigh" },
    fleet: { name: "Production", query: "env=prod" },
    images: { name: "Not verified", query: "signature=untrusted%2Cunsigned%2Cnot_checked" },
  };
  const s = sample[page];
  return s ? [{ id: "00000000-0000-4000-8000-00000000f001", page, name: s.name, query: s.query, shared: true, owner: { id: "mock-admin", name: "Mock Admin" }, mine: false, canEdit: false, isDefault: false, updatedAt: "2026-12-01T10:00:00.000Z" }] : [];
}
