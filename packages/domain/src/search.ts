/**
 * Global search for the command palette: case-insensitive substring matches
 * over chart names, rollout refs (and the chart they roll out), CRD names,
 * cluster names and releases the agents report (catalog or not), prefix
 * matches over CVE ids and running images (repository, tag or digest), and
 * issue titles. Scoped to one organization and capped per kind.
 */
import { inventoryKey } from "@charthouse/core/image-inventory";
import { issueSeverity, type IssueKind, type IssueSeverity } from "@charthouse/core/issues";
import { sortVersionsDesc } from "@charthouse/core/semver";
import { displayImage } from "@charthouse/core/vulnerabilities";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, desc, eq, ilike, inArray, ne, or, sql } from "drizzle-orm";

import { readIssues } from "./issues";
import { inVisibleFleet, visibleIn, type OrgId, type Visible } from "./scope";

const { charts, chartSources, chartVersions, clusters, crds, rollouts, rolloutTargets, observedReleases, observedReleaseImages, imageScans, imageScanFindings, clusterVulnerabilities } = schema;

/** Issue titles come from the issue snapshot (issues.cachedIssues), searched only from this many characters. */
export const ISSUE_SEARCH_MIN = 3;
/** Rows read per kind before de-duplicating (images and CVEs repeat across releases and clusters). */
const ROW_CAP = 200;
const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, unknown: 4 };

/** Hard cap per kind, whatever the caller asks for. */
export const SEARCH_MAX_LIMIT = 20;
/** Longest query we pass to the database. */
const MAX_QUERY = 100;

/** `%`, `_` and the escape character itself match literally (Postgres' default LIKE escape is `\`). */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export type SearchHits = {
  charts: { id: string; name: string; description: string | null; latestVersion: string | null; source: string | null; archived: boolean }[];
  rollouts: { ref: string; chart: string; toVersion: string; status: "planned" | "approved" | "running" | "paused" | "done" | "aborted" }[];
  crds: { name: string; kind: string; group: string }[];
  clusters: { id: string; name: string; environment: string | null; region: string | null; driver: "flux" | "argocd" | "helm" | "managed" }[];
  /** CVE ids in what the organization's clusters run (agent-reported images, scanned by digest, and Trivy Operator reports). */
  cves: { id: string; severity: "critical" | "high" | "medium" | "low" | "unknown"; title: string | null }[];
  /** Running images; `key` is the Images page's panel key (core/image-inventory inventoryKey). */
  images: { key: string; display: string; digest: string | null; releases: number }[];
  /** Releases the agents report, in the catalog or not. */
  releases: { clusterId: string; cluster: string; managedBy: "helm" | "flux" | "argocd"; namespace: string; name: string; chart: string; version: string; inCatalog: boolean }[];
  /** Issue titles (the inbox derives them on read; snoozed ones included). */
  issues: { key: string; title: string; kind: IssueKind; severity: IssueSeverity }[];
};

const EMPTY: SearchHits = { charts: [], rollouts: [], crds: [], clusters: [], cves: [], images: [], releases: [], issues: [] };

/**
 * `issueMaxAgeMs`: how old the issue snapshot may be (issues.cachedIssues; the API passes ISSUE_CACHE_FRESH_MS, default 0 derives now).
 * `visible` (scope.ts): clusters, releases, images and CVEs only from clusters the caller sees, rollouts with a
 * target on one of them, issues as the inbox shows them (issues.readIssues); charts and CRDs are catalog.
 */
export async function search(db: Db, orgId: OrgId, query: string, limit = 5, opts: { issueMaxAgeMs?: number } = {}, visible?: Visible): Promise<SearchHits> {
  const q = query.trim().slice(0, MAX_QUERY);
  if (!q) return EMPTY;
  const n = Math.max(1, Math.min(SEARCH_MAX_LIMIT, Math.floor(limit) || 1));
  const pattern = `%${escapeLike(q)}%`;
  // Exact and prefix matches first, then alphabetical.
  const rank = (col: Parameters<typeof ilike>[0]) => sql`case when lower(${col}) = lower(${q}) then 0 when ${col} ilike ${`${escapeLike(q)}%`} then 1 else 2 end`;

  const prefix = `${escapeLike(q)}%`;
  // Registered clusters only: a deregistered cluster's releases, images and CVEs don't show.
  const orgClusterIds = db.select({ id: clusters.id }).from(clusters).where(inVisibleFleet(orgId, visible));
  // A rollout is the caller's to find when any of its targets is on a cluster it sees.
  const visibleRollouts = visible ? inArray(rollouts.id, db.select({ id: rolloutTargets.rolloutId }).from(rolloutTargets).where(visibleIn(rolloutTargets.clusterId, visible))) : undefined;

  const [chartRows, rolloutRows, crdRows, clusterRows, cveRows, inClusterCveRows, imageRows, releaseRows, issueRows] = await Promise.all([
    db
      .select({ id: charts.id, name: charts.name, description: charts.description, archived: charts.archived, source: chartSources.name })
      .from(charts)
      .leftJoin(chartSources, eq(chartSources.id, charts.sourceId))
      .where(and(eq(charts.organizationId, orgId), ilike(charts.name, pattern)))
      .orderBy(asc(charts.archived), rank(charts.name), asc(charts.name))
      .limit(n),
    db
      .select({ ref: rollouts.ref, chart: charts.name, toVersion: chartVersions.version, status: rollouts.status })
      .from(rollouts)
      .innerJoin(charts, eq(charts.id, rollouts.chartId))
      .innerJoin(chartVersions, eq(chartVersions.id, rollouts.toVersionId))
      .where(and(eq(rollouts.organizationId, orgId), eq(charts.organizationId, orgId), or(ilike(rollouts.ref, pattern), ilike(charts.name, pattern)), visibleRollouts))
      .orderBy(rank(rollouts.ref), desc(rollouts.createdAt))
      .limit(n),
    db
      .select({ name: crds.name, kind: crds.kind, group: crds.group })
      .from(crds)
      .where(and(eq(crds.organizationId, orgId), or(ilike(crds.name, pattern), ilike(crds.kind, pattern))))
      .orderBy(rank(crds.name), asc(crds.name))
      .limit(n),
    db
      .select({ id: clusters.id, name: clusters.name, environment: clusters.environment, region: clusters.region, driver: clusters.driver })
      .from(clusters)
      .where(and(inVisibleFleet(orgId, visible), ilike(clusters.name, pattern)))
      .orderBy(rank(clusters.name), asc(clusters.name))
      .limit(n),
    // CVEs: prefix of the id, in images the organization's releases run (the scan cache is shared, so only through them).
    db
      .selectDistinct({ id: imageScanFindings.cve, severity: imageScanFindings.severity, title: imageScanFindings.title })
      .from(imageScanFindings)
      .innerJoin(imageScans, eq(imageScans.id, imageScanFindings.scanId))
      .innerJoin(observedReleaseImages, eq(observedReleaseImages.digest, imageScans.digest))
      .where(and(inArray(observedReleaseImages.clusterId, orgClusterIds), ilike(imageScanFindings.cve, prefix)))
      .orderBy(asc(imageScanFindings.cve))
      .limit(ROW_CAP),
    db
      .selectDistinct({ id: clusterVulnerabilities.cve, severity: clusterVulnerabilities.severity })
      .from(clusterVulnerabilities)
      .where(and(eq(clusterVulnerabilities.organizationId, orgId), inArray(clusterVulnerabilities.clusterId, orgClusterIds), ilike(clusterVulnerabilities.cve, prefix)))
      .orderBy(asc(clusterVulnerabilities.cve))
      .limit(ROW_CAP),
    // Images: prefix of the repository (with or without its registry, or of any path segment), the tag or the digest.
    db
      .select({ image: observedReleaseImages.image, registry: observedReleaseImages.registry, repository: observedReleaseImages.repository, tag: observedReleaseImages.tag, digest: observedReleaseImages.digest, clusterId: observedReleaseImages.clusterId, namespace: observedReleaseImages.namespace, name: observedReleaseImages.name })
      .from(observedReleaseImages)
      .where(
        and(
          inArray(observedReleaseImages.clusterId, orgClusterIds),
          or(
            ilike(observedReleaseImages.repository, prefix),
            ilike(observedReleaseImages.repository, `%/${escapeLike(q)}%`),
            ilike(sql`${observedReleaseImages.registry} || '/' || ${observedReleaseImages.repository}`, prefix),
            ilike(observedReleaseImages.image, prefix),
            ilike(observedReleaseImages.tag, prefix),
            ilike(observedReleaseImages.digest, prefix),
            ilike(observedReleaseImages.digest, `sha256:${escapeLike(q)}%`),
          ),
        ),
      )
      .orderBy(asc(observedReleaseImages.repository), asc(observedReleaseImages.tag))
      .limit(ROW_CAP),
    // Releases: what the agents report, whether or not the chart is in the catalog.
    db
      .select({ clusterId: observedReleases.clusterId, cluster: clusters.name, managedBy: observedReleases.managedBy, namespace: observedReleases.namespace, name: observedReleases.name, chart: observedReleases.chart, version: observedReleases.version, catalogId: charts.id })
      .from(observedReleases)
      .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
      .leftJoin(charts, and(eq(charts.organizationId, orgId), eq(charts.name, observedReleases.chart)))
      .where(and(inVisibleFleet(orgId, visible), or(ilike(observedReleases.name, pattern), ilike(observedReleases.chart, pattern))))
      .orderBy(rank(observedReleases.name), asc(observedReleases.name), asc(clusters.name))
      .limit(n),
    q.length >= ISSUE_SEARCH_MIN ? readIssues(db, orgId, new Date(), opts.issueMaxAgeMs ?? 0, visible).then((r) => r.seen) : Promise.resolve([]),
  ]);

  const ids = chartRows.map((c) => c.id);
  const versions = ids.length
    ? await db
        .select({ chartId: chartVersions.chartId, version: chartVersions.version })
        .from(chartVersions)
        .where(and(inArray(chartVersions.chartId, ids), ne(chartVersions.status, "draft")))
    : [];
  const latest = new Map<string, string | null>();
  for (const id of ids) latest.set(id, sortVersionsDesc(versions.filter((v) => v.chartId === id).map((v) => v.version))[0] ?? null);

  // One hit per CVE, its worst severity; the exact id first.
  const cves = new Map<string, SearchHits["cves"][number]>();
  for (const r of [...cveRows, ...inClusterCveRows.map((r) => ({ ...r, title: null }))]) {
    const id = r.id.toUpperCase();
    const had = cves.get(id);
    if (!had || SEVERITY_RANK[r.severity]! < SEVERITY_RANK[had.severity]!) cves.set(id, { id: r.id, severity: r.severity, title: had?.title ?? r.title ?? null });
    else if (!had.title && r.title) had.title = r.title;
  }
  const qUpper = q.toUpperCase();
  const cveHits = [...cves.values()].sort((a, b) => Number(b.id.toUpperCase() === qUpper) - Number(a.id.toUpperCase() === qUpper) || a.id.localeCompare(b.id)).slice(0, n);

  // One hit per running image (its digest, else the reference), with how many releases run it.
  const images = new Map<string, { hit: SearchHits["images"][number]; seen: Set<string> }>();
  for (const r of imageRows) {
    const key = inventoryKey(r);
    const display = r.registry && r.repository ? displayImage({ registry: r.registry, repository: r.repository, tag: r.tag, digest: r.digest }) : r.image;
    const acc = images.get(key) ?? { hit: { key, display, digest: r.digest, releases: 0 }, seen: new Set<string>() };
    acc.seen.add(`${r.clusterId}/${r.namespace}/${r.name}`);
    acc.hit.releases = acc.seen.size;
    images.set(key, acc);
  }
  const imageHits = [...images.values()].slice(0, n).map((a) => a.hit);

  const needle = q.toLowerCase();
  const issueHits = issueRows
    .filter((i) => i.title.toLowerCase().includes(needle))
    .map((i) => ({ key: i.key, title: i.title, kind: i.kind, severity: issueSeverity(i.facts) }))
    .sort((a, b) => SEVERITY_RANK[a.severity]! - SEVERITY_RANK[b.severity]! || a.title.localeCompare(b.title))
    .slice(0, n);

  return {
    charts: chartRows.map((c) => ({ ...c, latestVersion: latest.get(c.id) ?? null })),
    rollouts: rolloutRows,
    crds: crdRows,
    clusters: clusterRows,
    cves: cveHits,
    images: imageHits,
    releases: releaseRows.map(({ catalogId, ...r }) => ({ ...r, inCatalog: !!catalogId })),
    issues: issueHits,
  };
}
