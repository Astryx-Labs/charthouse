/**
 * The misconfiguration findings of every release agents report, per release, from two sources (read by the
 * Misconfigurations page, misconfig-rollup.ts, and by exceptions.ts to tell what an acceptance still matches):
 *
 *   defaults   the release's chart version rendered with its default values: the version's security scan
 *              (chart_version_scans.misconfigurations, scanning.ts);
 *   deployed   the release rendered with your values: the values layers Charthouse delivers to that cluster,
 *              recorded as the release's render of the version it runs (rendered_releases) when a rollout
 *              was planned for it. Checked here, on read, with the same rules.
 *
 * Releases whose chart (or version) isn't in the catalog can't be rendered, so they aren't checked; the
 * counters say how many, never a guess.
 */
import { misconfigurations } from "@charthouse/core/misconfig";
import type { RolledFinding, RollupInput } from "@charthouse/core/misconfig-rollup";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray } from "drizzle-orm";

import { misconfigsChecked } from "./scanning";
import { inVisibleFleet, type OrgId, type Visible } from "./scope";
import { releaseKeyOf } from "./release-key";

const { clusters, observedReleases, charts, chartVersions, chartVersionScans, renderedReleases, renderCache } = schema;

export type ReleaseFindings = {
  inputs: RollupInput[];
  releases: number;
  notImported: { releases: number; charts: string[] };
  versionNotImported: number;
  notScanned: number;
  notRendered: number;
  renders: number;
};

/** `visible` (scope.ts): only releases on clusters the caller sees (and the counts over them). */
export async function releaseFindings(db: Db, orgId: OrgId, visible?: Visible): Promise<ReleaseFindings> {
  const orgClusters = await db.select({ id: clusters.id, name: clusters.name }).from(clusters).where(inVisibleFleet(orgId, visible));
  const clusterName = new Map(orgClusters.map((c) => [c.id, c.name]));
  const ids = orgClusters.map((c) => c.id);
  const releases = ids.length
    ? await db
        .select({ clusterId: observedReleases.clusterId, managedBy: observedReleases.managedBy, namespace: observedReleases.namespace, name: observedReleases.name, releaseNamespace: observedReleases.releaseNamespace, releaseName: observedReleases.releaseName, chart: observedReleases.chart, version: observedReleases.version })
        .from(observedReleases)
        .where(inArray(observedReleases.clusterId, ids))
    : [];

  const catalog = await db
    .select({ chartId: charts.id, chart: charts.name, versionId: chartVersions.id, version: chartVersions.version })
    .from(charts)
    .leftJoin(chartVersions, eq(chartVersions.chartId, charts.id))
    .where(eq(charts.organizationId, orgId));
  const chartNames = new Set(catalog.map((c) => c.chart));
  const versionByKey = new Map<string, string>();
  for (const c of catalog) if (c.versionId && !versionByKey.has(`${c.chart}\u0000${c.version}`)) versionByKey.set(`${c.chart}\u0000${c.version}`, c.versionId);
  const versionOf = (chart: string, version: string) => versionByKey.get(`${chart}\u0000${version}`) ?? versionByKey.get(`${chart}\u0000${version.replace(/^v/, "")}`) ?? null;

  const versionIds = [...new Set(releases.map((r) => versionOf(r.chart, r.version)).filter((v): v is string => !!v))];
  const scans = versionIds.length ? await db.select().from(chartVersionScans).where(inArray(chartVersionScans.chartVersionId, versionIds)) : [];
  const defaultsByVersion = new Map<string, RolledFinding[]>();
  for (const s of scans) if (misconfigsChecked(s)) defaultsByVersion.set(s.chartVersionId, (s.misconfigurations ?? []) as RolledFinding[]);

  // Renders with your values: the release's render of the version it runs, in this organization's cache.
  const renders =
    ids.length && versionIds.length
      ? await db
          .select({ clusterId: renderedReleases.clusterId, namespace: renderedReleases.namespace, name: renderedReleases.name, chartVersionId: renderedReleases.chartVersionId, objects: renderCache.objects })
          .from(renderedReleases)
          .innerJoin(renderCache, eq(renderCache.id, renderedReleases.renderId))
          .where(and(eq(renderCache.organizationId, orgId), inArray(renderedReleases.clusterId, ids), inArray(renderedReleases.chartVersionId, versionIds)))
      : [];
  const renderKey = (r: { clusterId: string; namespace: string; name: string; chartVersionId: string }) => `${r.clusterId}\u0000${r.namespace}/${r.name}\u0000${r.chartVersionId}`;
  const renderByKey = new Map(renders.filter((r) => Array.isArray(r.objects)).map((r) => [renderKey(r), r.objects!]));

  const inputs: RollupInput[] = [];
  const notImportedCharts = new Set<string>();
  let notImported = 0;
  let versionNotImported = 0;
  let notScanned = 0;
  let notRendered = 0;
  for (const r of releases) {
    const release = { clusterId: r.clusterId, cluster: clusterName.get(r.clusterId) ?? r.clusterId, managedBy: r.managedBy, namespace: r.namespace, name: r.name, chart: r.chart, version: r.version };
    const versionId = versionOf(r.chart, r.version);
    if (!chartNames.has(r.chart)) {
      notImported++;
      notImportedCharts.add(r.chart);
    } else if (!versionId) versionNotImported++;
    const defaults = versionId ? (defaultsByVersion.get(versionId) ?? null) : null;
    if (versionId && !defaults) notScanned++;
    // Renders are recorded under the release key (release-key.ts: the Helm release for Argo CD).
    const key = releaseKeyOf(r);
    const objects = versionId ? renderByKey.get(renderKey({ clusterId: r.clusterId, ...key, chartVersionId: versionId })) : undefined;
    if (versionId && !objects) notRendered++;
    inputs.push({ release, defaults, deployed: objects ? misconfigurations(objects, key.namespace) : null });
  }
  return { inputs, releases: releases.length, notImported: { releases: notImported, charts: [...notImportedCharts].sort() }, versionNotImported, notScanned, notRendered, renders: renderByKey.size };
}
