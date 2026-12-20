/**
 * Blast radius of a chart upgrade, read-only: every release of the chart the
 * organization's spoke agents report, what moving each to the target version
 * changes in CRDs (versions.compareCrdSets over core/crd diffCrd), custom
 * object counts, and what can't be rolled back. The aggregation itself is
 * core/blast-radius; this module loads the inputs, all scoped to the
 * organization (charts, clusters and so releases and CRD counts).
 */
import { blastRadius as aggregate, type BlastPath, type BlastRelease } from "@charthouse/core/blast-radius";
import type { Crd } from "@charthouse/core/crd";
import { releaseHealth } from "@charthouse/core/health";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";

import { DomainError } from "./errors";
import { chartInOrg, inVisibleFleet, type OrgId, type Visible } from "./scope";
import { runningVersions } from "./running-versions";
import { releaseCurrency } from "./currency";
import { deliveredBy } from "./cluster-page";
import { deliveriesOn } from "./ownership";
import { runningKey } from "./scanning";
import { compareCrdSets, loadVersionCrds, sortBySemVerDesc } from "./versions";

const { clusters, observedReleases, observedCrds, chartVersions } = schema;

/** `environment`: only releases on clusters of that environment (a promotion's target stage). */
export async function blastRadius(db: Db, orgId: OrgId, input: { chartId: string; toVersionId?: string; environment?: string }, visible?: Visible) {
  const chart = await chartInOrg(db, orgId, input.chartId);
  const versions = sortBySemVerDesc(
    await db
      .select({ id: chartVersions.id, version: chartVersions.version, createdAt: chartVersions.createdAt })
      .from(chartVersions)
      .where(and(eq(chartVersions.chartId, chart.id), ne(chartVersions.status, "draft"))),
  );
  const target = input.toVersionId ? versions.find((v) => v.id === input.toVersionId) : versions[0];
  if (input.toVersionId && !target) throw new DomainError("NOT_FOUND", "Chart version not found");

  // Releases of the chart on the organization's clusters (those the caller sees).
  const rows = await db
    .select({
      clusterId: clusters.id,
      cluster: clusters.name,
      environment: clusters.environment,
      driver: clusters.driver,
      managedBy: observedReleases.managedBy,
      namespace: observedReleases.namespace,
      name: observedReleases.name,
      version: observedReleases.version,
      status: observedReleases.status,
      health: observedReleases.health,
      appVersion: observedReleases.appVersion,
      origin: observedReleases.origin,
    })
    .from(observedReleases)
    .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
    .where(and(inVisibleFleet(orgId, visible), eq(observedReleases.chart, chart.name)));
  const releases: BlastRelease[] = rows.filter((r) => input.environment === undefined || r.environment === input.environment).map(({ status, health, appVersion: _app, origin: _origin, ...r }) => ({ ...r, health: releaseHealth({ status, health }).state }));

  const byVersion = new Map(versions.map((v) => [v.version, v]));
  const targetVersion = target?.version ?? "";
  const fromVersions = [...new Set(releases.map((r) => r.version))].filter((v) => v !== targetVersion);
  const fromRows = fromVersions.map((v) => byVersion.get(v)).filter((v): v is NonNullable<typeof v> => !!v);
  const sets = target ? await loadVersionCrds(db, [target.id, ...fromRows.map((v) => v.id)]) : new Map();
  const targetSet = target ? (sets.get(target.id) ?? []) : [];
  const parsed = new Map<string, Crd>();
  const paths: BlastPath[] = fromVersions.map((from) => {
    const row = byVersion.get(from);
    if (!row || !target) return { from, inCatalog: false, crds: [], removed: [] };
    const cmp = compareCrdSets(sets.get(row.id) ?? [], targetSet, parsed);
    return {
      from,
      inCatalog: true,
      crds: cmp.crds
        .filter((c) => c.status !== "unchanged")
        .map((c) => ({ name: c.name, kind: c.kind, status: c.status as "added" | "changed", severity: c.severity, changes: c.changes.map((ch) => ({ severity: ch.severity, path: ch.path, message: ch.message })) })),
      removed: cmp.removed.map((r) => ({ name: r.name, kind: r.kind })),
    };
  });

  // Custom object counts of the CRDs involved, on clusters that run the chart.
  const crdNames = [...new Set([...targetSet.map((c: { name: string }) => c.name), ...paths.flatMap((p) => [...p.crds.map((c) => c.name), ...p.removed.map((r) => r.name)])])];
  const clusterIds = [...new Set(releases.map((r) => r.clusterId))];
  const objects =
    crdNames.length && clusterIds.length
      ? (
          await db
            .select({ clusterId: observedCrds.clusterId, crd: observedCrds.name, count: observedCrds.objectCount })
            .from(observedCrds)
            .where(and(inArray(observedCrds.clusterId, clusterIds), inArray(observedCrds.name, crdNames), isNotNull(observedCrds.objectCount)))
        ).map((o) => ({ clusterId: o.clusterId, crd: o.crd, count: o.count ?? 0 }))
      : [];

  // What each release runs, image-wise (values can set image tags apart from the chart version).
  const latest = versions[0] ?? null;
  const latestSemVer = latest ? parseSemVer(latest.version) : null;
  const appVersions = new Map(rows.map((r) => [runningKey(r.clusterId, r), r.appVersion]));
  const origins = new Map(rows.map((r) => [runningKey(r.clusterId, r), r.origin]));
  const versionInputs = releases.map((r) => {
    const v = parseSemVer(r.version);
    const behind = !!(latest && latestSemVer && v && compareSemVer(v, latestSemVer) < 0);
    return {
      clusterId: r.clusterId,
      managedBy: r.managedBy,
      namespace: r.namespace,
      name: r.name,
      chartVersionId: byVersion.get(r.version)?.id ?? null,
      appVersion: appVersions.get(runningKey(r.clusterId, r)) ?? null,
      latestVersionId: behind ? latest!.id : null,
      behind,
    };
  });
  const imageVersions = await runningVersions(db, orgId, versionInputs);
  // Really behind, or app-current via image automation (core/chart-currency); and who delivers each release.
  const [currency, deliveries] = await Promise.all([releaseCurrency(db, orgId, versionInputs, imageVersions), deliveriesOn(db, orgId, clusterIds)]);

  const b = aggregate({ target: targetVersion, releases: target ? releases : [], paths, targetCrds: targetSet.map((c: { name: string }) => c.name), objects });
  return {
    chart: { id: chart.id, name: chart.name },
    versions: versions.map((v) => ({ id: v.id, version: v.version })),
    target: target ? { id: target.id, version: target.version } : null,
    latest: latest ? { id: latest.id, version: latest.version } : null,
    totals: b.totals,
    versionsNow: b.versions.map((v) => ({ ...v, chartVersionId: byVersion.get(v.version)?.id ?? null })),
    environments: b.environments.map((e) => ({
      name: e.name,
      clusters: e.clusters.map((c) => ({
        clusterId: c.clusterId,
        cluster: c.cluster,
        driver: c.driver,
        direct: c.direct,
        namespace: c.namespace,
        name: c.name,
        managedBy: c.managedBy,
        version: c.version,
        health: c.health,
        move: c.move,
        runningImages: imageVersions.get(runningKey(c.clusterId, c)) ?? null,
        currency: currency.get(runningKey(c.clusterId, c)) ?? null,
        deliveredBy: deliveredBy({ namespace: c.namespace, name: c.name, chart: chart.name, managedBy: c.managedBy, origin: origins.get(runningKey(c.clusterId, c)) }, deliveries.filter((d) => d.clusterId === c.clusterId)).kind,
      })),
    })),
    crds: b.crds,
    unchangedCrds: b.unchangedCrds,
    cantRollBack: b.cantRollBack,
  };
}
