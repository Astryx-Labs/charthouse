/**
 * Safe upgrade paths for real clusters: the catalog's CRDs per version, the
 * cluster's live storedVersions, and core's path search. Used by the rollout
 * planner (a cluster held back for stranded stored versions gets a suggested
 * path) and by the chart version page ("Plan an upgrade from…").
 */
import { toCrd, type Crd, type CrdChangeSeverity } from "@charthouse/core/crd";
import { findUpgradePath, type PathCrd, type PathVersion, type UpgradePath } from "@charthouse/core/paths";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, ne } from "drizzle-orm";
import { parse } from "yaml";

import { DomainError } from "./errors";
import { chartInOrg, clusterInOrg, type OrgId } from "./scope";
import { compareCrdSets, loadVersionCrds, type VersionCrd } from "./versions";

const { chartVersions, observedCrds } = schema;

export type { UpgradePath, UpgradePathStep } from "@charthouse/core/paths";

type CatalogRow = { id: string; version: string };

const toPathCrd = (crd: Crd): PathCrd => ({ name: crd.name, served: crd.versions.filter((v) => v.served).map((v) => v.name), storage: crd.versions.find((v) => v.storage)?.name ?? null });

/**
 * A memoized path finder for one chart and target version. The catalog's CRDs
 * (every published version up to the target) load on first use only, so a plan
 * with no held-back cluster costs nothing.
 */
export function pathFinder(db: Db, catalog: CatalogRow[], toVersion: string) {
  const toSv = parseSemVer(toVersion);
  let loaded: Promise<{ versions: PathVersion[]; severity: (from: string, to: string) => CrdChangeSeverity }> | null = null;
  const load = () =>
    (loaded ??= (async () => {
      const rows = catalog.filter((v) => {
        const sv = parseSemVer(v.version);
        return !!sv && !!toSv && compareSemVer(sv, toSv) <= 0;
      });
      const sets = await loadVersionCrds(db, rows.map((r) => r.id));
      const parsed = new Map<string, Crd>();
      const crdOf = (r: VersionCrd) => {
        let crd = parsed.get(r.revisionId);
        if (!crd) {
          crd = toCrd(parse(r.manifest));
          parsed.set(r.revisionId, crd);
        }
        return crd;
      };
      const byVersion = new Map(rows.map((r) => [r.version, sets.get(r.id) ?? []]));
      const versions = rows.map((r) => ({ version: r.version, crds: (sets.get(r.id) ?? []).map((x) => toPathCrd(crdOf(x))) }));
      // A hop's severity is the full CRD diff between its two versions.
      const severity = (from: string, to: string): CrdChangeSeverity => compareCrdSets(byVersion.get(from) ?? [], byVersion.get(to) ?? [], parsed).summary.worst ?? "safe";
      return { versions, severity };
    })());

  return async (input: { from: string; storedVersions: Record<string, string[]>; live?: PathCrd[] }): Promise<UpgradePath> => {
    const { versions, severity } = await load();
    const inCatalog = versions.some((v) => v.version === input.from);
    return findUpgradePath({ versions, from: input.from, fromCrds: inCatalog ? undefined : input.live, storedVersions: input.storedVersions, to: toVersion, severity });
  };
}

/** One cluster's live CRDs: what it stores, serves and uses as storage, per CRD. */
export async function liveCrds(db: Db, clusterId: string) {
  const rows = await db
    .select({ name: observedCrds.name, served: observedCrds.servedVersions, storage: observedCrds.storageVersion, stored: observedCrds.storedVersions })
    .from(observedCrds)
    .where(eq(observedCrds.clusterId, clusterId));
  return {
    storedVersions: Object.fromEntries(rows.map((r) => [r.name, r.stored])),
    live: rows.map((r): PathCrd => ({ name: r.name, served: r.served, storage: r.storage })),
  };
}

/**
 * The safe path from `fromVersion` to a catalog version. With a cluster, its
 * live storedVersions count; without one, assume a cluster that stores only
 * what `fromVersion` uses as storage (the best case: clusters that upgraded
 * through older versions may still store more).
 */
export async function upgradePath(db: Db, orgId: OrgId, input: { chartId: string; fromVersion: string; toVersionId: string; clusterId?: string }): Promise<UpgradePath & { assumed: boolean }> {
  await chartInOrg(db, orgId, input.chartId);
  if (input.clusterId) await clusterInOrg(db, orgId, input.clusterId);
  const catalog = await db
    .select({ id: chartVersions.id, version: chartVersions.version })
    .from(chartVersions)
    .where(and(eq(chartVersions.chartId, input.chartId), ne(chartVersions.status, "draft")));
  const to = catalog.find((v) => v.id === input.toVersionId);
  if (!to) throw new DomainError("NOT_FOUND", "Pick a published version of this chart");
  const find = pathFinder(db, catalog, to.version);
  if (input.clusterId) return { ...(await find({ from: input.fromVersion, ...(await liveCrds(db, input.clusterId)) })), assumed: false };

  const from = catalog.find((v) => v.version === input.fromVersion);
  if (!from) throw new DomainError("NOT_FOUND", `${input.fromVersion} isn't in the catalog; pick a cluster to use its live CRDs instead`);
  const sets = await loadVersionCrds(db, [from.id]);
  const storedVersions: Record<string, string[]> = {};
  for (const r of sets.get(from.id) ?? []) {
    const storage = toPathCrd(toCrd(parse(r.manifest))).storage;
    if (storage) storedVersions[r.name] = [storage];
  }
  return { ...(await find({ from: input.fromVersion, storedVersions })), assumed: true };
}
