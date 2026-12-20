/**
 * The Charts, CRDs and Rollouts list pages: each list's rows with what the filter bar needs (what clusters
 * run and report), filtered with the shared list filter (core/list-pages). Org-scoped; deregistered clusters
 * are left out (inOrgFleet).
 */
import { byDateDesc, haystack, runListFilter, type ListFilter } from "@charthouse/core/list-filter";
import { CHARTS, CRDS, ROLLOUTS } from "@charthouse/core/list-pages";
import { behindCatalog } from "@charthouse/core/promotions";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, inArray } from "drizzle-orm";

import { listCharts } from "./charts";
import { loadState } from "./clusters";
import { listCrds } from "./crds";
import { listRollouts } from "./rollouts";
import { stateCurrency } from "./currency";
import { runningKey } from "./scanning";
import { isBehind } from "@charthouse/core/chart-currency";
import { inOrgFleet, inVisibleFleet, visibleIn, type OrgId, type Visible } from "./scope";

const { clusters, observedReleases, rollouts, rolloutTargets, rolloutApprovals } = schema;

const newestFirst = (a: string, b: string) => {
  const x = parseSemVer(a);
  const y = parseSemVer(b);
  return x && y ? compareSemVer(y, x) : b.localeCompare(a);
};

export async function browseCharts(db: Db, orgId: OrgId, filter: ListFilter, visible?: Visible) {
  // The catalog itself is organization-level; what runs where counts only the clusters the caller sees.
  const fleet = await db.select().from(clusters).where(inVisibleFleet(orgId, visible));
  const [list, states] = await Promise.all([listCharts(db, orgId, { includeArchived: true }), loadState(db, orgId, fleet)]);
  // Behind or app-current via image automation (core/chart-currency): app-current releases don't count as behind.
  const currency = await stateCurrency(db, orgId, states);
  const rels = states.flatMap(({ c, state }) => state.matched.map(({ r }) => ({ clusterId: c.id, chart: r.chart, version: r.version, currency: currency.get(runningKey(c.id, r)) ?? null })));
  const byChart = new Map<string, typeof rels>();
  for (const r of rels) byChart.set(r.chart, [...(byChart.get(r.chart) ?? []), r]);
  const rows = list.map((c) => {
    const mine = byChart.get(c.name) ?? [];
    // Older than this chart's newest version counts as behind, unless the release is app-current.
    const older = (r: (typeof mine)[number]) => behindCatalog(c.latestVersion, [r.version]);
    const appCurrent = (r: (typeof mine)[number]) => older(r) && !!r.currency && r.currency.state !== "latest" && !isBehind(r.currency);
    const behindRel = (r: (typeof mine)[number]) => older(r) && !appCurrent(r);
    const versions = new Map<string, typeof mine>();
    for (const r of mine) versions.set(r.version, [...(versions.get(r.version) ?? []), r]);
    const running = [...versions]
      .sort(([a], [b]) => newestFirst(a, b))
      .map(([version, rs]) => ({ version, releases: rs.length, behind: rs.some(behindRel), appCurrent: rs.filter(appCurrent).length }));
    const behindReleases = mine.filter(behindRel).length;
    return { ...c, deployed: new Set(mine.map((r) => r.clusterId)).size, releases: mine.length, behindReleases, appCurrentReleases: mine.filter(appCurrent).length, running, behind: behindReleases > 0 };
  });
  const r = runListFilter(
    rows,
    CHARTS,
    {
      text: (c) => haystack(c.name, c.description, c.source?.name),
      facets: {
        type: (c) => c.type,
        deployed: (c) => c.deployed > 0,
        source: (c) => c.source?.name ?? "Authored in Charthouse",
        behind: (c) => c.behind,
        archived: (c) => (c.archived ? "yes" : "no"),
        crds: (c) => c.crdCount > 0,
      },
      ranges: { updated: (c) => c.updatedAt },
      sorts: {
        // Archived charts after the rest, then by name.
        name: (a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name),
        updated: byDateDesc((c) => c.updatedAt),
        deployed: (a, b) => b.deployed - a.deployed || a.name.localeCompare(b.name),
      },
    },
    filter,
  );
  return { rows: r.rows, matching: r.matching, total: r.total, facets: r.facets, groups: null };
}

const DRIFTED = new Set(["behind", "ahead", "modified"]);

export async function browseCrds(db: Db, orgId: OrgId, filter: ListFilter, visible?: Visible) {
  const fleet = await db.select().from(clusters).where(inVisibleFleet(orgId, visible)).orderBy(asc(clusters.name));
  const [list, states] = await Promise.all([listCrds(db, orgId), loadState(db, orgId, fleet)]);
  const live = new Map<string, { clusterId: string; cluster: string; drift: string; stored: string[] }[]>();
  for (const { c, state } of states) {
    for (const x of state.crdsOut) live.set(x.c.name, [...(live.get(x.c.name) ?? []), { clusterId: c.id, cluster: c.name, drift: x.drift, stored: x.c.storedVersions ?? [] }]);
  }
  const names = new Map(fleet.map((c) => [c.id, c.name]));
  const rows = list.map((c) => {
    const on = live.get(c.name) ?? [];
    return { ...c, clusters: on.length, drifted: on.filter((x) => DRIFTED.has(x.drift)).length, storedVersions: [...new Set(on.flatMap((x) => x.stored))].sort(), clusterIds: on.map((x) => x.clusterId) };
  });
  const r = runListFilter(
    rows,
    CRDS,
    {
      text: (c) => haystack(c.name, c.kind, c.group),
      facets: {
        drift: (c) => c.drifted > 0,
        shipped: (c) => (c.charts.length ? "yes" : "no"),
        group: (c) => c.group,
        chart: (c) => c.charts,
        cluster: (c) => c.clusterIds,
        stored: (c) => c.storedVersions,
        scope: (c) => c.scope,
      },
      sorts: { name: (a, b) => a.name.localeCompare(b.name), revisions: (a, b) => b.revisionCount - a.revisionCount || a.name.localeCompare(b.name) },
      groups: { chart: (c) => c.charts },
      labels: { cluster: (id) => names.get(id) },
    },
    filter,
  );
  return { rows: r.rows.map(({ clusterIds: _ids, ...c }) => c), matching: r.matching, total: r.total, facets: r.facets, groups: r.groups };
}

/** `visible` (scope.ts): rollouts with a target the caller sees; rows, totals and facets (clusters, environments, drivers) over those targets only. */
export async function browseRollouts(db: Db, orgId: OrgId, viewer: { userId: string }, filter: ListFilter, visible?: Visible) {
  const list = await listRollouts(db, orgId, visible);
  const ids = list.map((r) => r.id);
  const [owners, targets, approvals] = ids.length
    ? await Promise.all([
        db.select({ id: rollouts.id, createdBy: rollouts.createdBy }).from(rollouts).where(eq(rollouts.organizationId, orgId)),
        db
          .select({ rolloutId: rolloutTargets.rolloutId, clusterId: clusters.id, cluster: clusters.name, environment: clusters.environment, driver: clusters.driver })
          .from(rolloutTargets)
          .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
          .where(and(inArray(rolloutTargets.rolloutId, ids), visibleIn(rolloutTargets.clusterId, visible))),
        db.select({ rolloutId: rolloutApprovals.rolloutId, userName: rolloutApprovals.userName }).from(rolloutApprovals).where(inArray(rolloutApprovals.rolloutId, ids)),
      ])
    : [[], [], []];
  const createdBy = new Map(owners.map((o) => [o.id, o.createdBy]));
  const names = new Map(targets.map((t) => [t.clusterId, t.cluster]));
  const rows = list.map((r) => {
    const t = targets.filter((x) => x.rolloutId === r.id);
    return {
      ...r,
      environments: [...new Set(t.map((x) => x.environment).filter((e): e is string => !!e))].sort(),
      clusterIds: [...new Set(t.map((x) => x.clusterId))],
      drivers: [...new Set(t.map((x) => x.driver))],
      approvers: [...new Set(approvals.filter((a) => a.rolloutId === r.id).map((a) => a.userName))],
    };
  });
  const res = runListFilter(
    rows,
    ROLLOUTS,
    {
      text: (r) => haystack(r.ref, r.chart, r.toVersion, r.slice, r.createdByName),
      facets: {
        status: (r) => r.status,
        mine: (r) => createdBy.get(r.id) === viewer.userId,
        chart: (r) => r.chart,
        kind: (r) => r.kind,
        environment: (r) => r.environments,
        cluster: (r) => r.clusterIds,
        driver: (r) => r.drivers,
        approver: (r) => r.approvers,
      },
      ranges: { created: (r) => r.createdAt },
      sorts: { newest: byDateDesc((r) => r.createdAt), oldest: (a, b) => a.createdAt.localeCompare(b.createdAt), chart: (a, b) => a.chart.localeCompare(b.chart) || b.createdAt.localeCompare(a.createdAt) },
      labels: { cluster: (id) => names.get(id) },
    },
    filter,
  );
  return { rows: res.rows.map(({ clusterIds: _c, drivers: _d, approvers: _a, ...r }) => r), matching: res.matching, total: res.total, facets: res.facets, groups: null };
}
