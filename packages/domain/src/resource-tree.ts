/**
 * Live resource trees (read-only): each agent report replaces its cluster's
 * per-release snapshots of owned objects; the cluster page reads one release's
 * tree back, org-scoped through the cluster (another organization's cluster is
 * NOT_FOUND). The tree itself is built by core/resource-tree.
 */
import { releaseHealth } from "@charthouse/core/health";
import { buildResourceTree, looksLikeRemovedValuesKey, treeHealth, type ReleaseResource } from "@charthouse/core/resource-tree";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, ne } from "drizzle-orm";

import { DomainError } from "./errors";
import { runningKey, runningReleaseImages } from "./scanning";
import { clusterInOrg, type OrgId, type Visible } from "./scope";
import { sortBySemVerDesc } from "./versions";

const { releaseResourceSnapshots, observedReleases, charts, chartVersions } = schema;

type Managed = "helm" | "flux" | "argocd";

/**
 * Replace a cluster's snapshots with the releases in this report that carry
 * resources. Releases without them (older agents, RESOURCE_TREE=false) leave
 * no snapshot, so a stale tree is never shown as current. Runs inside the
 * report's transaction (clusters.ingestReport).
 */
export async function storeResourceSnapshots(
  db: Db,
  clusterId: string,
  releases: { managedBy: Managed; namespace: string; name: string; resources?: ReleaseResource[]; resourcesTruncated?: boolean }[],
  now: Date,
): Promise<void> {
  await db.delete(releaseResourceSnapshots).where(eq(releaseResourceSnapshots.clusterId, clusterId));
  const rows = releases
    .filter((r) => r.resources)
    .map((r) => ({ clusterId, managedBy: r.managedBy, namespace: r.namespace, name: r.name, resources: r.resources!, truncated: r.resourcesTruncated === true, observedAt: now }));
  if (rows.length) await db.insert(releaseResourceSnapshots).values(rows);
}

/** The images the release runs (agent-reported), with digest, scan state and CVE counts, for the panel beside the tree. */
async function releaseImages(db: Db, orgId: OrgId, clusterId: string, release: { managedBy: string; namespace: string; name: string }) {
  const running = (await runningReleaseImages(db, orgId, [clusterId])).get(runningKey(clusterId, release));
  return (running?.images ?? []).map((i) => ({
    image: i.image,
    display: i.display,
    digest: i.digest,
    containers: i.containers,
    init: i.init,
    status: i.status,
    reason: i.reason,
    counts: { kev: i.counts.kev, critical: i.counts.critical, high: i.counts.high },
  }));
}

/** One release's tree on a cluster of the organization, from its last report. */
export async function getReleaseTree(db: Db, orgId: OrgId, input: { clusterId: string; namespace: string; name: string; managedBy?: Managed }, visible?: Visible) {
  const cluster = await clusterInOrg(db, orgId, input.clusterId, visible);
  const where = and(
    eq(observedReleases.clusterId, cluster.id),
    eq(observedReleases.namespace, input.namespace),
    eq(observedReleases.name, input.name),
    ...(input.managedBy ? [eq(observedReleases.managedBy, input.managedBy)] : []),
  );
  const [release] = await db.select().from(observedReleases).where(where).limit(1);
  if (!release) throw new DomainError("NOT_FOUND", "Release not found on this cluster");
  const [snap] = await db
    .select()
    .from(releaseResourceSnapshots)
    .where(
      and(
        eq(releaseResourceSnapshots.clusterId, cluster.id),
        eq(releaseResourceSnapshots.managedBy, release.managedBy),
        eq(releaseResourceSnapshots.namespace, release.namespace),
        eq(releaseResourceSnapshots.name, release.name),
      ),
    );
  const nodes = snap ? buildResourceTree(snap.resources) : [];
  const health = snap ? treeHealth(nodes) : releaseHealth({ status: release.status, health: release.health }).state;

  // A failure that reads like a removed values key: offer this version's values against the previous one.
  let valuesHint: { chartId: string; chartVersionId: string; againstVersionId: string | null; message: string } | null = null;
  const texts = nodes.flatMap((n) => [...(n.status.containers ?? []).map((c) => c.lastMessage), ...n.events.map((e) => e.message)]);
  if (looksLikeRemovedValuesKey(texts)) {
    const versions = await db
      .select({ chartId: charts.id, id: chartVersions.id, version: chartVersions.version, createdAt: chartVersions.createdAt })
      .from(chartVersions)
      .innerJoin(charts, eq(charts.id, chartVersions.chartId))
      .where(and(eq(charts.organizationId, orgId), eq(charts.name, release.chart), ne(chartVersions.status, "draft")));
    const current = versions.find((v) => v.version === release.version);
    if (current) {
      const ordered = sortBySemVerDesc(versions.filter((v) => v.chartId === current.chartId));
      const previous = ordered[ordered.findIndex((v) => v.id === current.id) + 1] ?? null;
      valuesHint = {
        chartId: current.chartId,
        chartVersionId: current.id,
        againstVersionId: previous?.id ?? null,
        message: texts.find((t) => looksLikeRemovedValuesKey([t])) ?? "",
      };
    }
  }

  return {
    cluster: { id: cluster.id, name: cluster.name, driver: cluster.driver },
    release: { namespace: release.namespace, name: release.name, chart: release.chart, version: release.version, revision: release.revision, status: release.status, managedBy: release.managedBy },
    // The snapshot stays as it was while reports don't change it: it's as of the agent's last report.
    reportedAt: snap ? (cluster.lastSeenAt ?? snap.observedAt).toISOString() : null,
    truncated: snap?.truncated ?? false,
    health,
    nodes,
    valuesHint,
    images: await releaseImages(db, orgId, cluster.id, release),
  };
}
