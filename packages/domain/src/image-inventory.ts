/**
 * The Images page: every distinct image the organization's releases run, from agent reports (the spec
 * reference and the digest pods report, observed_release_images), with what the digest scan found
 * (scanning.ts: same global cache by digest), its cosign signature, whether it's pinned by digest, and per
 * use what fixing it takes (core/image-inventory fixRoute). Only images inside Helm releases are listed:
 * that's what agents report.
 */
import { countUniqueCves, type CveFinding } from "@charthouse/core/cve-counts";
import { fixRoute, inventoryKey, inventoryTotals, pinnedByDigest, sortInventory } from "@charthouse/core/image-inventory";
import { byDateDesc, haystack, runListFilter, type ListFilter } from "@charthouse/core/list-filter";
import { IMAGES } from "@charthouse/core/list-pages";
import { compareRisk, displayImage } from "@charthouse/core/vulnerabilities";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray } from "drizzle-orm";

import { DomainError } from "./errors";
import { activeExceptions, exceptionFor } from "./scanning";
import { enrichment } from "./security-feeds";
import { signaturesOf, signedOf } from "./signatures";
import { inOrgFleet, inVisibleFleet, type OrgId, type Visible } from "./scope";

const { clusters, observedReleases, observedReleaseImages, imageScans, imageScanFindings, charts, chartVersions, chartVersionImages } = schema;

const MAX_IMAGES = 1000;
const MAX_FIXABLE = 100;

const RUNNING_REASONS = {
  pending: "Waiting for the security-scan job",
  no_digest: "No pod reported a digest for it yet (not started, or still pulling)",
  no_repository: "Not a valid image reference, so there's no repository to pull the digest from",
} as const;

type Status = "scanned" | "failed" | "pending" | "no_digest" | "no_repository";
type Manager = "helm" | "flux" | "argocd";

/** `visible` (scope.ts): only images on clusters the caller sees (rows, uses, totals, facets); `filter.clusterId` outside them is NOT_FOUND. */
export async function imageInventory(db: Db, orgId: OrgId, filter: { clusterId?: string; /** core/list-pages IMAGES. */ list?: ListFilter } = {}, visible?: Visible) {
  const allClusters = await db.select({ id: clusters.id, name: clusters.name, environment: clusters.environment }).from(clusters).where(inVisibleFleet(orgId, visible));
  // One cluster: only its images. Another organization's (or a deregistered, or an unseen) cluster id is NOT_FOUND, never an empty page that looks fine.
  if (filter.clusterId && !allClusters.some((c) => c.id === filter.clusterId)) throw new DomainError("NOT_FOUND", "Cluster not found");
  const orgClusters = filter.clusterId ? allClusters.filter((c) => c.id === filter.clusterId) : allClusters;
  const clusterById = new Map(orgClusters.map((c) => [c.id, c]));
  const ids = orgClusters.map((c) => c.id);
  const empty = { totals: { ...inventoryTotals([]), scanned: 0, releasesWithoutImages: 0 }, images: [], truncated: false, matching: 0, facets: {}, groups: null };
  if (!ids.length) return empty;

  const releases = await db
    .select({ clusterId: observedReleases.clusterId, managedBy: observedReleases.managedBy, namespace: observedReleases.namespace, name: observedReleases.name, chart: observedReleases.chart, version: observedReleases.version })
    .from(observedReleases)
    .where(inArray(observedReleases.clusterId, ids));
  const relKey = (r: { clusterId: string; managedBy: string; namespace: string; name: string }) => `${r.clusterId}\u0000${r.managedBy}/${r.namespace}/${r.name}`;
  const releaseByKey = new Map(releases.map((r) => [relKey(r), r]));

  const rows = await db
    .select({ i: observedReleaseImages, scanId: imageScans.id, scanStatus: imageScans.status, scanError: imageScans.error, signed: imageScans.signed, os: imageScans.os, scannedAt: imageScans.scannedAt, dbUpdatedAt: imageScans.dbUpdatedAt })
    .from(observedReleaseImages)
    .innerJoin(clusters, eq(clusters.id, observedReleaseImages.clusterId))
    .leftJoin(imageScans, eq(imageScans.digest, observedReleaseImages.digest))
    .where(and(inOrgFleet(orgId), inArray(observedReleaseImages.clusterId, ids)));
  const withImages = new Set(rows.map((r) => relKey(r.i)));
  const sigs = await signaturesOf(db, orgId, rows.map((r) => r.i.digest));

  // The catalog: chart by name, version by chart + version (Flux reports versions with or without a v).
  const catalog = await db
    .select({ chartId: charts.id, chart: charts.name, versionId: chartVersions.id, version: chartVersions.version })
    .from(charts)
    .leftJoin(chartVersions, eq(chartVersions.chartId, charts.id))
    .where(eq(charts.organizationId, orgId));
  const chartByName = new Map<string, string>();
  const versionByKey = new Map<string, string>();
  for (const c of catalog) {
    if (!chartByName.has(c.chart)) chartByName.set(c.chart, c.chartId);
    if (c.versionId && !versionByKey.has(`${c.chart}\u0000${c.version}`)) versionByKey.set(`${c.chart}\u0000${c.version}`, c.versionId);
  }
  const versionOf = (chart: string, version: string) => versionByKey.get(`${chart}\u0000${version}`) ?? versionByKey.get(`${chart}\u0000${version.replace(/^v/, "")}`) ?? null;

  // Default images of the catalog versions releases run, to tell the chart's own image from a values override.
  const runningVersions = [...new Set(releases.map((r) => versionOf(r.chart, r.version)).filter((v): v is string => !!v))];
  const defaultRows = runningVersions.length
    ? await db.select({ versionId: chartVersionImages.chartVersionId, registry: chartVersionImages.registry, repository: chartVersionImages.repository, digest: chartVersionImages.digest }).from(chartVersionImages).where(inArray(chartVersionImages.chartVersionId, runningVersions))
    : [];
  const defaults = new Map<string, { repository: string; digest: string | null }[]>();
  for (const d of defaultRows) if (d.registry && d.repository) defaults.set(d.versionId, [...(defaults.get(d.versionId) ?? []), { repository: `${d.registry}/${d.repository}`, digest: d.digest }]);

  const okScans = [...new Set(rows.filter((r) => r.scanStatus === "ok" && r.scanId).map((r) => r.scanId!))];
  const findings = okScans.length ? await db.select().from(imageScanFindings).where(inArray(imageScanFindings.scanId, okScans)) : [];
  const { kev, epss } = await enrichment(db, findings.map((f) => f.cve));
  const byScan = new Map<string, (typeof findings)[number][]>();
  for (const f of findings) byScan.set(f.scanId, [...(byScan.get(f.scanId) ?? []), f]);
  const exceptions = await activeExceptions(db, orgId);

  type Use = {
    clusterId: string;
    cluster: string;
    environment: string | null;
    managedBy: Manager;
    namespace: string;
    name: string;
    chart: string;
    version: string;
    specImage: string;
    containers: string[];
    init: boolean;
    fix: ReturnType<typeof fixRoute>;
    chartId: string | null;
  };
  type Acc = { first: (typeof rows)[number]; uses: Use[]; seen: Set<string> };
  const byKey = new Map<string, Acc>();
  for (const r of rows) {
    const key = inventoryKey(r.i);
    let acc = byKey.get(key);
    if (!acc) byKey.set(key, (acc = { first: r, uses: [], seen: new Set() }));
    const rel = releaseByKey.get(relKey(r.i));
    const c = clusterById.get(r.i.clusterId)!;
    const useKey = `${relKey(r.i)}\u0000${r.i.image}`;
    if (acc.seen.has(useKey)) continue;
    acc.seen.add(useKey);
    const chart = rel?.chart ?? r.i.name;
    const version = rel?.version ?? "";
    const chartId = rel ? (chartByName.get(rel.chart) ?? null) : null;
    const chartVersionId = rel ? versionOf(rel.chart, rel.version) : null;
    const repository = r.i.registry && r.i.repository ? `${r.i.registry}/${r.i.repository}` : null;
    acc.uses.push({
      clusterId: c.id,
      cluster: c.name,
      environment: c.environment,
      managedBy: r.i.managedBy,
      namespace: r.i.namespace,
      name: r.i.name,
      chart,
      version,
      specImage: r.i.image,
      containers: r.i.containers,
      init: r.i.init,
      chartId,
      fix: fixRoute({ chart, version, chartId, chartVersionId, repository, digest: r.i.digest, defaults: chartVersionId ? (defaults.get(chartVersionId) ?? null) : null }),
    });
  }

  const images = [...byKey.entries()].map(([key, { first, uses }]) => {
    const i = first.i;
    const repository = i.registry && i.repository ? `${i.registry}/${i.repository}` : null;
    const display = i.registry && i.repository ? displayImage({ registry: i.registry, repository: i.repository, tag: i.tag, digest: i.digest }) : i.image;
    const status: Status = !repository ? "no_repository" : !i.digest ? "no_digest" : first.scanStatus === "ok" ? "scanned" : first.scanStatus === "failed" ? "failed" : "pending";
    const counted: CveFinding[] = [];
    let notAffected = 0;
    const fixable = new Map<string, { cve: string; severity: (typeof findings)[number]["severity"]; kev: boolean; epss: number | null; pkg: string; installed: string; fixedIn: string; title: string | null }>();
    const chartIds = [...new Set(uses.map((u) => u.chartId ?? ""))];
    if (status === "scanned") {
      const seen = new Set<string>();
      for (const f of byScan.get(first.scanId!) ?? []) {
        const fk = `${f.cve}\u0000${f.pkg}\u0000${f.installed}`;
        if (seen.has(fk)) continue;
        seen.add(fk);
        // Not affected: an image-scoped decision for this repository, or a chart-scoped one for every chart using it.
        const subject = { cve: f.cve, repositories: repository ? [repository] : [] };
        if (chartIds.every((id) => exceptionFor(subject, id, exceptions))) {
          notAffected++;
          continue;
        }
        const isKev = kev.has(f.cve);
        counted.push({ cve: f.cve, severity: f.severity, kev: isKev });
        if (f.fixedIn) fixable.set(fk, { cve: f.cve, severity: f.severity, kev: isKev, epss: epss.get(f.cve) ?? null, pkg: f.pkg, installed: f.installed, fixedIn: f.fixedIn, title: f.title });
      }
    }
    // Unique CVEs in this image (core/cve-counts); a CVE in two packages counts once.
    const { kev: kevCount, critical, high, medium, low } = countUniqueCves(counted);
    const counts = { kev: kevCount, critical, high, medium, low };
    const ranked = [...fixable.values()].sort(compareRisk);
    uses.sort((a, b) => a.cluster.localeCompare(b.cluster) || a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name));
    return {
      key,
      display,
      repository,
      tag: i.tag,
      digest: i.digest,
      pinned: uses.every((u) => pinnedByDigest(u.specImage)),
      status,
      reason: status === "scanned" ? null : status === "failed" ? (first.scanError ?? "The scan failed") : RUNNING_REASONS[status],
      // Until it's verified: what the earlier .sig tag lookup found (image_scans.signed), if anything.
      signed: signedOf(i.digest ? sigs.get(i.digest) : null) ?? first.signed ?? null,
      signature: (i.digest ? sigs.get(i.digest) : null) ?? null,
      signatureStatus: (i.digest ? sigs.get(i.digest)?.status : null) ?? "not_checked",
      os: status === "scanned" ? (first.os ?? null) : null,
      counts,
      criticalWithFix: new Set(ranked.filter((f) => f.severity === "critical").map((f) => f.cve)).size,
      notAffected,
      scannedAt: first.scannedAt?.toISOString() ?? null,
      dbUpdatedAt: first.dbUpdatedAt?.toISOString() ?? null,
      uses: uses.map(({ chartId: _chartId, ...u }) => u),
      fixable: ranked.slice(0, MAX_FIXABLE),
      fixableMatching: ranked.length,
    };
  });

  const sorted = sortInventory(images);
  const listed = filter.list ? filterImages(sorted, filter.list, (id) => clusterById.get(id)?.name) : null;
  const shown = listed ? listed.rows : sorted;
  return {
    totals: {
      ...inventoryTotals(sorted),
      scanned: sorted.filter((i) => i.status === "scanned").length,
      releasesWithoutImages: releases.filter((r) => !withImages.has(relKey(r))).length,
    },
    images: shown.slice(0, MAX_IMAGES),
    truncated: shown.length > MAX_IMAGES,
    matching: shown.length,
    facets: listed?.facets ?? {},
    groups: null,
  };
}

type ImageRowForList = {
  display: string;
  repository: string | null;
  digest: string | null;
  pinned: boolean;
  status: Status;
  signed: boolean | null;
  signatureStatus?: "verified" | "untrusted" | "unsigned" | "not_checked" | null;
  os: string | null;
  counts: { kev: number };
  criticalWithFix: number;
  scannedAt: string | null;
  uses: { clusterId: string; cluster: string; namespace: string; name: string; chart: string }[];
};

/** The Images page's facets, search and sorts (core/list-pages IMAGES). Cluster values are ids, labelled with names. */
export function filterImages<R extends ImageRowForList>(rows: R[], list: ListFilter, clusterName: (id: string) => string | undefined) {
  const sortedIndex = new Map(rows.map((r, i) => [r, i]));
  return runListFilter(rows, IMAGES, {
    text: (r) => haystack(r.display, r.repository, r.digest, r.uses.flatMap((u) => [u.name, u.namespace, u.cluster, u.chart])),
    facets: {
      signature: (r) => r.signatureStatus ?? "not_checked",
      critfix: (r) => r.criticalWithFix > 0,
      pinned: (r) => (r.pinned ? "digest" : "tag"),
      registry: (r) => (r.repository ? r.repository.split("/")[0]! : null),
      release: (r) => [...new Set(r.uses.map((u) => `${u.namespace}/${u.name}`))],
      cluster: (r) => [...new Set(r.uses.map((u) => u.clusterId))],
      namespace: (r) => [...new Set(r.uses.map((u) => u.namespace))],
      os: (r) => r.os,
      scan: (r) => r.status,
      kev: (r) => r.counts.kev > 0,
    },
    sorts: {
      // The inventory's own order (sortInventory): exploited, critical with a fix, then C/H/M/L.
      risk: (a, b) => sortedIndex.get(a)! - sortedIndex.get(b)!,
      name: (a, b) => a.display.localeCompare(b.display),
      scanned: byDateDesc((r) => r.scannedAt),
    },
    labels: { cluster: clusterName },
  }, list);
}

