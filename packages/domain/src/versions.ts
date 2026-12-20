/**
 * What a chart version changes in CRDs compared with another version of the
 * same chart (by default the previous one in SemVer order): added, changed
 * (with the severity-graded diff), unchanged, and removed. Helm never
 * upgrades or deletes CRDs, so all of these matter on upgrade.
 */
import { diffCrd, toCrd, type Crd, type CrdChange, type CrdChangeSeverity } from "@charthouse/core/crd";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray } from "drizzle-orm";
import { parse } from "yaml";

import { DomainError } from "./errors";
import type { OrgId } from "./scope";

const { charts, chartVersions, crdRevisions, crds } = schema;

/** One CRD revision as a version ships it; enough to compare without loading anything else. */
export type VersionCrd = { revisionId: string; name: string; kind: string; subchart: string | null; templated: boolean; digest: string; manifest: string };

export type CrdComparison = {
  crds: {
    name: string;
    kind: string;
    revisionId: string;
    subchart: string | null;
    templated: boolean;
    status: "added" | "changed" | "unchanged";
    severity: CrdChangeSeverity;
    changes: CrdChange[];
  }[];
  removed: { name: string; kind: string; subchart: string | null }[];
  summary: { added: number; changed: number; unchanged: number; removed: number; breaking: number; warning: number; worst: CrdChangeSeverity | null };
};

const RANK: Record<CrdChangeSeverity, number> = { safe: 0, warning: 1, breaking: 2 };

/**
 * Compare two versions' CRD sets. `before` null means a first version: every
 * CRD is added. Identical digests skip the diff. `parsed` memoizes manifests
 * across calls (a chart page compares every consecutive pair).
 */
export function compareCrdSets(before: VersionCrd[] | null, after: VersionCrd[], parsed: Map<string, Crd> = new Map()): CrdComparison {
  const load = (r: VersionCrd): Crd => {
    let crd = parsed.get(r.revisionId);
    if (!crd) {
      crd = toCrd(parse(r.manifest));
      parsed.set(r.revisionId, crd);
    }
    return crd;
  };
  const prev = new Map((before ?? []).map((r) => [r.name, r]));
  const out: CrdComparison["crds"] = [];
  for (const r of after) {
    const old = prev.get(r.name);
    if (!old) {
      out.push({ name: r.name, kind: r.kind, revisionId: r.revisionId, subchart: r.subchart, templated: r.templated, status: "added", severity: "safe", changes: [] });
    } else if (old.digest === r.digest) {
      out.push({ name: r.name, kind: r.kind, revisionId: r.revisionId, subchart: r.subchart, templated: r.templated, status: "unchanged", severity: "safe", changes: [] });
    } else {
      const diff = diffCrd(load(old), load(r));
      const status = diff.changes.length ? "changed" : "unchanged";
      out.push({ name: r.name, kind: r.kind, revisionId: r.revisionId, subchart: r.subchart, templated: r.templated, status, severity: diff.severity, changes: diff.changes });
    }
  }
  const names = new Set(after.map((r) => r.name));
  const removed = (before ?? []).filter((r) => !names.has(r.name)).map((r) => ({ name: r.name, kind: r.kind, subchart: r.subchart }));

  out.sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.name.localeCompare(b.name));
  removed.sort((a, b) => a.name.localeCompare(b.name));
  const changed = out.filter((c) => c.status === "changed");
  const worst = changed.length ? changed.reduce<CrdChangeSeverity>((w, c) => (RANK[c.severity] > RANK[w] ? c.severity : w), "safe") : removed.length ? "warning" : null;
  return {
    crds: out,
    removed,
    summary: {
      added: out.filter((c) => c.status === "added").length,
      changed: changed.length,
      unchanged: out.filter((c) => c.status === "unchanged").length,
      removed: removed.length,
      breaking: changed.filter((c) => c.severity === "breaking").length,
      warning: changed.filter((c) => c.severity === "warning").length,
      worst,
    },
  };
}

/** Every CRD revision shipped by the given chart versions, grouped by version id. */
export async function loadVersionCrds(db: Db, versionIds: string[]): Promise<Map<string, VersionCrd[]>> {
  const byVersion = new Map<string, VersionCrd[]>(versionIds.map((id) => [id, []]));
  if (!versionIds.length) return byVersion;
  const rows = await db
    .select({
      versionId: crdRevisions.chartVersionId,
      revisionId: crdRevisions.id,
      name: crds.name,
      kind: crds.kind,
      subchart: crdRevisions.subchart,
      templated: crdRevisions.templated,
      digest: crdRevisions.digest,
      manifest: crdRevisions.manifest,
    })
    .from(crdRevisions)
    .innerJoin(crds, eq(crds.id, crdRevisions.crdId))
    .where(inArray(crdRevisions.chartVersionId, versionIds));
  for (const { versionId, ...r } of rows) if (versionId) byVersion.get(versionId)?.push(r);
  return byVersion;
}

/** Versions sorted newest first by SemVer; versions that aren't SemVer sort last, by import time. */
export function sortBySemVerDesc<T extends { version: string; createdAt: Date }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const va = parseSemVer(a.version);
    const vb = parseSemVer(b.version);
    if (va && vb) return compareSemVer(vb, va);
    if (va) return -1;
    if (vb) return 1;
    return b.createdAt.getTime() - a.createdAt.getTime();
  });
}

/** CRD change summary for each version of a chart against the version before it. */
export async function versionCrdSummaries(db: Db, versions: { id: string; version: string; createdAt: Date }[]) {
  const ordered = sortBySemVerDesc(versions);
  const sets = await loadVersionCrds(db, ordered.map((v) => v.id));
  const parsed = new Map<string, Crd>();
  const out = new Map<string, CrdComparison["summary"] & { comparedTo: string | null }>();
  ordered.forEach((v, i) => {
    const prev = ordered[i + 1];
    const cmp = compareCrdSets(prev ? sets.get(prev.id)! : null, sets.get(v.id)!, parsed);
    out.set(v.id, { ...cmp.summary, comparedTo: prev?.version ?? null });
  });
  return out;
}

/**
 * One chart version and what it changes in CRDs, against `againstVersionId`
 * (any other version of the same chart) or, by default, the previous version.
 */
export async function getChartVersion(db: Db, orgId: OrgId, input: { chartVersionId: string; againstVersionId?: string }) {
  const [v] = await db
    .select({
      id: chartVersions.id,
      chartId: chartVersions.chartId,
      version: chartVersions.version,
      appVersion: chartVersions.appVersion,
      status: chartVersions.status,
      digest: chartVersions.digest,
      provenance: chartVersions.provenance,
      metadata: chartVersions.metadata,
      createdAt: chartVersions.createdAt,
    })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(chartVersions.id, input.chartVersionId), eq(charts.organizationId, orgId)));
  if (!v) throw new DomainError("NOT_FOUND", "Chart version not found");

  const chart = await db.query.charts.findFirst({ where: and(eq(charts.id, v.chartId), eq(charts.organizationId, orgId)), with: { source: true } });
  if (!chart) throw new DomainError("NOT_FOUND", "Chart not found");

  const all = sortBySemVerDesc(
    await db.select({ id: chartVersions.id, version: chartVersions.version, createdAt: chartVersions.createdAt }).from(chartVersions).where(eq(chartVersions.chartId, v.chartId)),
  );
  let against: { id: string; version: string } | null = null;
  if (input.againstVersionId) {
    against = all.find((x) => x.id === input.againstVersionId) ?? null;
    if (!against || against.id === v.id) throw new DomainError("NOT_FOUND", "Compare against another version of the same chart");
  } else {
    const i = all.findIndex((x) => x.id === v.id);
    against = all[i + 1] ?? null;
  }

  const sets = await loadVersionCrds(db, against ? [v.id, against.id] : [v.id]);
  const comparison = compareCrdSets(against ? sets.get(against.id)! : null, sets.get(v.id)!);

  return {
    id: v.id,
    version: v.version,
    appVersion: v.appVersion,
    status: v.status,
    digest: v.digest,
    provenance: v.provenance ? { kind: v.provenance.kind, repo: v.provenance.repo, ref: v.provenance.ref, path: v.provenance.path, commit: v.provenance.commit } : null,
    createdAt: v.createdAt.toISOString(),
    chart: { id: chart.id, name: chart.name, source: chart.source ? { id: chart.source.id, name: chart.source.name, kind: chart.source.kind } : null },
    comparedTo: against,
    /** Every version of the chart, for picking what to compare against. */
    versions: all.map((x) => ({ id: x.id, version: x.version })),
    ...comparison,
  };
}
