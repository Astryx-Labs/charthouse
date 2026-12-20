/**
 * The image version releases actually run, next to their chart version (core/running-version): from the
 * images agents report (observed_release_images) and the chart versions' default images
 * (chart_version_images, else their appVersion). Read by the cluster page / release panel (clusters.getCluster)
 * and the chart's Where it runs (blast-radius.ts). Scoped to the organization's registered clusters and
 * its own chart versions.
 */
import { runningImageVersion, type ChartDefaults, type RunningImageVersion } from "@charthouse/core/running-version";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray } from "drizzle-orm";

import { runningKey } from "./scanning";
import { inOrgFleet, type OrgId } from "./scope";

const { observedReleaseImages, clusters, charts, chartVersions, chartVersionImages } = schema;

export type RunningVersionInput = {
  clusterId: string;
  managedBy: string;
  namespace: string;
  name: string;
  /** The catalog version it runs, when that's imported. */
  chartVersionId: string | null;
  /** The appVersion the agent reports for the release (Chart.yaml of what runs): the fallback when the version isn't imported. */
  appVersion: string | null;
  /** The newest catalog version, when it's newer than what runs. */
  latestVersionId: string | null;
};

/** Each release's running image version, by runningKey; releases without reported images are absent. */
export async function runningVersions(db: Db, orgId: OrgId, releases: RunningVersionInput[]): Promise<Map<string, RunningImageVersion>> {
  const out = new Map<string, RunningImageVersion>();
  const clusterIds = [...new Set(releases.map((r) => r.clusterId))];
  if (!clusterIds.length) return out;
  const images = await db
    .select({
      clusterId: observedReleaseImages.clusterId,
      managedBy: observedReleaseImages.managedBy,
      namespace: observedReleaseImages.namespace,
      name: observedReleaseImages.name,
      image: observedReleaseImages.image,
      registry: observedReleaseImages.registry,
      repository: observedReleaseImages.repository,
      tag: observedReleaseImages.tag,
      digest: observedReleaseImages.digest,
      init: observedReleaseImages.init,
    })
    .from(observedReleaseImages)
    .innerJoin(clusters, eq(clusters.id, observedReleaseImages.clusterId))
    .where(and(inOrgFleet(orgId), inArray(observedReleaseImages.clusterId, clusterIds)));
  if (!images.length) return out;
  const byRelease = new Map<string, typeof images>();
  for (const i of images) {
    const k = runningKey(i.clusterId, i);
    byRelease.set(k, [...(byRelease.get(k) ?? []), i]);
  }

  const versionIds = [...new Set(releases.flatMap((r) => [r.chartVersionId, r.latestVersionId]).filter((v): v is string => !!v))];
  const defaults = new Map<string, NonNullable<ChartDefaults>>();
  if (versionIds.length) {
    const vrows = await db
      .select({ id: chartVersions.id, appVersion: chartVersions.appVersion })
      .from(chartVersions)
      .innerJoin(charts, eq(charts.id, chartVersions.chartId))
      .where(and(inArray(chartVersions.id, versionIds), eq(charts.organizationId, orgId)));
    for (const v of vrows) defaults.set(v.id, { images: [], appVersion: v.appVersion });
    const owned = vrows.map((v) => v.id);
    const irows = owned.length
      ? await db
          .select({ versionId: chartVersionImages.chartVersionId, registry: chartVersionImages.registry, repository: chartVersionImages.repository, tag: chartVersionImages.tag, usedBy: chartVersionImages.usedBy })
          .from(chartVersionImages)
          .where(inArray(chartVersionImages.chartVersionId, owned))
      : [];
    for (const i of irows) {
      // Hook-only images (tests, jobs run once) aren't what the release runs.
      if (i.usedBy.length && i.usedBy.every((u) => u.hook)) continue;
      (defaults.get(i.versionId)!.images as { registry: string; repository: string; tag: string | null }[]).push({ registry: i.registry, repository: i.repository, tag: i.tag });
    }
  }

  for (const r of releases) {
    const k = runningKey(r.clusterId, r);
    const running = byRelease.get(k);
    if (!running) continue;
    const current: ChartDefaults = r.chartVersionId && defaults.has(r.chartVersionId) ? defaults.get(r.chartVersionId)! : r.appVersion ? { images: [], appVersion: r.appVersion } : null;
    const latest: ChartDefaults = r.latestVersionId ? (defaults.get(r.latestVersionId) ?? null) : null;
    const v = runningImageVersion(running, current, latest);
    if (v) out.set(k, v);
  }
  return out;
}
