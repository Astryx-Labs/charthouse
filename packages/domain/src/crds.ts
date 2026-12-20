import { diffCrd, toCrd, type CrdDiff } from "@charthouse/core/crd";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, desc, eq, lt } from "drizzle-orm";
import { parse } from "yaml";

import { DomainError } from "./errors";
import { crdRevisionInOrg, type OrgId } from "./scope";

const { crds, crdRevisions, chartVersions, charts } = schema;

export async function listCrds(db: Db, orgId: OrgId) {
  const rows = await db.query.crds.findMany({
    where: eq(crds.organizationId, orgId),
    orderBy: asc(crds.name),
    with: {
      revisions: {
        orderBy: desc(crdRevisions.createdAt),
        columns: { id: true, servedVersions: true, storageVersion: true, createdAt: true },
        with: { chartVersion: { columns: { id: true, version: true }, with: { chart: { columns: { name: true } } } } },
      },
    },
  });
  return rows.map((r) => {
    r.revisions.sort(byUpgradeOrderDesc);
    const latest = r.revisions[0];
    const chartNames = [...new Set(r.revisions.map((rev) => rev.chartVersion?.chart.name).filter((n): n is string => !!n))].sort();
    return {
      id: r.id,
      name: r.name,
      group: r.group,
      kind: r.kind,
      scope: r.scope,
      storageVersion: latest?.storageVersion ?? null,
      servedVersions: latest?.servedVersions ?? [],
      revisionCount: r.revisions.length,
      charts: chartNames,
    };
  });
}

type OrderableRevision = { createdAt: Date; chartVersion: { version: string; chart: { name: string } } | null };

/**
 * Newest first in upgrade order: revisions from the same chart sort by SemVer
 * (importing 42.0.0 after 43.0.0 must not make 42 "newest"); anything else by
 * import time.
 */
export function byUpgradeOrderDesc(a: OrderableRevision, b: OrderableRevision): number {
  if (a.chartVersion && b.chartVersion && a.chartVersion.chart.name === b.chartVersion.chart.name) {
    const va = parseSemVer(a.chartVersion.version);
    const vb = parseSemVer(b.chartVersion.version);
    if (va && vb) return compareSemVer(vb, va);
  }
  return b.createdAt.getTime() - a.createdAt.getTime();
}

/** One CRD with every revision, newest first, and the newest manifest. */
export async function getCrd(db: Db, orgId: OrgId, name: string) {
  const row = await db.query.crds.findFirst({
    where: and(eq(crds.organizationId, orgId), eq(crds.name, name)),
    with: {
      revisions: {
        orderBy: desc(crdRevisions.createdAt),
        with: { chartVersion: { columns: { version: true }, with: { chart: { columns: { name: true } } } } },
      },
    },
  });
  if (!row) throw new DomainError("NOT_FOUND", `CRD ${name} not found`);
  row.revisions.sort(byUpgradeOrderDesc);
  const latest = row.revisions[0];
  const chartNames = [...new Set(row.revisions.map((r) => r.chartVersion?.chart.name).filter((n): n is string => !!n))].sort();
  return {
    id: row.id,
    name: row.name,
    group: row.group,
    kind: row.kind,
    scope: row.scope,
    storageVersion: latest?.storageVersion ?? null,
    servedVersions: latest?.servedVersions ?? [],
    revisionCount: row.revisions.length,
    charts: chartNames,
    manifest: latest?.manifest ?? null,
    revisions: row.revisions.map((r) => ({
      id: r.id,
      chart: r.chartVersion?.chart.name ?? null,
      chartVersion: r.chartVersion?.version ?? null,
      subchart: r.subchart,
      templated: r.templated,
      servedVersions: r.servedVersions,
      storageVersion: r.storageVersion,
      digest: r.digest,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}

export async function diffCrdRevisions(db: Db, orgId: OrgId, input: { toRevisionId: string; fromRevisionId?: string }): Promise<CrdDiff> {
  const to = await crdRevisionInOrg(db, orgId, input.toRevisionId);
  let fromManifest: string | null = null;
  if (input.fromRevisionId) {
    const from = await crdRevisionInOrg(db, orgId, input.fromRevisionId);
    if (from.crdId !== to.crdId) throw new DomainError("NOT_FOUND", "Revisions belong to different CRDs");
    fromManifest = from.manifest;
  } else {
    const [prev] = await db
      .select({ manifest: crdRevisions.manifest })
      .from(crdRevisions)
      .where(and(eq(crdRevisions.crdId, to.crdId), lt(crdRevisions.createdAt, to.createdAt)))
      .orderBy(desc(crdRevisions.createdAt))
      .limit(1);
    fromManifest = prev?.manifest ?? null;
  }
  return diffCrd(fromManifest ? toCrd(parse(fromManifest)) : null, toCrd(parse(to.manifest)));
}

/** The CRD revisions a chart version ships, for the deploy planner. */
export async function crdRevisionsForChartVersion(db: Db, orgId: OrgId, chartVersionId: string) {
  return db
    .select({ id: crdRevisions.id, crdId: crdRevisions.crdId, name: crds.name, chart: charts.name })
    .from(crdRevisions)
    .innerJoin(crds, eq(crds.id, crdRevisions.crdId))
    .innerJoin(chartVersions, eq(chartVersions.id, crdRevisions.chartVersionId))
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(crdRevisions.chartVersionId, chartVersionId), eq(charts.organizationId, orgId)));
}
