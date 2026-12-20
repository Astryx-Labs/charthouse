/**
 * The fleet table: filtered, sorted and paged here so the browser only gets
 * one page, however many clusters there are. Drift and health come from the
 * same state the cluster pages use (clusters.ts loadState); the filter rules
 * are @charthouse/core/fleet's plus the shared list filter (core/list-pages
 * CLUSTERS). Saved views are the shared ones (saved-views.ts, page "fleet").
 */
import { releaseHealth } from "@charthouse/core/health";
import { canonicalFleetFilter, clusterHealth, driftCount, isSilent, matchesFleetFilter, sortFleetRows, type FleetFilter, type FleetRow, type FleetSortKey } from "@charthouse/core/fleet";
import { haystack, runListFilter, type ListFilter } from "@charthouse/core/list-filter";
import { CLUSTERS } from "@charthouse/core/list-pages";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { loadState } from "./clusters";
import { assertClustersInOrg, inOrgFleet, inVisibleFleet, type OrgId, type Visible } from "./scope";
import { agentSkew } from "./version";

const { clusters, gitopsRepos, clusterDirectSettings } = schema;

export type FleetTableInput = { filter?: FleetFilter; listFilter?: ListFilter; sort?: FleetSortKey; dir?: "asc" | "desc"; page?: number; pageSize?: number; includeIds?: boolean };

export async function fleetTable(db: Db, orgId: OrgId, _userId: string, input: FleetTableInput = {}, visible?: Visible) {
  const filter = canonicalFleetFilter(input.filter ?? {});
  const sort = input.sort ?? "name";
  const dir = input.dir ?? "asc";
  const pageSize = Math.min(Math.max(input.pageSize ?? 50, 1), 5000);
  const now = Date.now();

  const all = await db.select().from(clusters).where(inVisibleFleet(orgId, visible)).orderBy(asc(clusters.name));
  const states = await loadState(db, orgId, all);
  const [repos, direct] = await Promise.all([
    db.select({ id: gitopsRepos.id, name: gitopsRepos.name }).from(gitopsRepos).where(eq(gitopsRepos.organizationId, orgId)),
    all.length ? db.select({ clusterId: clusterDirectSettings.clusterId, directApply: clusterDirectSettings.directApply }).from(clusterDirectSettings).where(inArray(clusterDirectSettings.clusterId, all.map((c) => c.id))) : Promise.resolve([]),
  ]);
  const repoName = new Map(repos.map((r) => [r.id, r.name]));
  const directOn = new Set(direct.filter((d) => d.directApply).map((d) => d.clusterId));
  const extra = new Map(all.map((c) => [c.id, { repoId: c.gitopsRepoId, direct: directOn.has(c.id) }]));
  const rows = states.map(({ c, releases, state }) => {
    const charts: Record<string, string> = {};
    for (const r of releases) charts[r.chart] ??= r.version;
    const row: FleetRow & { agentVersion: string | null; releasesBehind: number } = {
      id: c.id,
      name: c.name,
      environment: c.environment,
      region: c.region,
      labels: c.labels,
      driver: c.driver,
      kubeVersion: c.kubeVersion,
      agentVersion: c.agentVersion,
      lastSeenAt: c.lastSeenAt?.toISOString() ?? null,
      releaseCount: releases.length,
      releasesBehind: state.releasesBehind,
      drift: state.drift,
      health: clusterHealth(releases.map((r) => releaseHealth({ status: r.status, health: r.health }).state)),
      charts,
    };
    return row;
  });

  const base = rows.filter((r) => matchesFleetFilter(r, filter, now));
  const listed = input.listFilter
    ? runListFilter(
        base,
        CLUSTERS,
        {
          text: (r) => haystack(r.name, r.environment, r.region, r.driver, Object.entries(r.labels).map(([k, v]) => `${k}=${v}`)),
          facets: {
            env: (r) => r.environment,
            health: (r) => r.health,
            driver: (r) => r.driver,
            region: (r) => r.region,
            label: (r) => Object.entries(r.labels).flatMap(([k, v]) => [`${k}=${v}`]),
            agent: (r) => r.agentVersion,
            skew: (r) => ["behind", "outdated"].includes(agentSkew(r.agentVersion).status),
            kube: (r) => r.kubeVersion,
            repo: (r) => extra.get(r.id)?.repoId ?? null,
            direct: (r) => !!extra.get(r.id)?.direct,
            drift: (r) => driftCount(r.drift) > 0,
            silent: (r) => isSilent(r.lastSeenAt, now),
            chart: (r) => Object.keys(r.charts),
          },
          labels: { repo: (id) => repoName.get(id) },
        },
        { ...input.listFilter, sort: undefined },
      )
    : null;
  const matching = sortFleetRows(listed ? listed.rows : base, sort, dir, filter.chart ?? (input.listFilter?.facets.chart?.op === "any" && input.listFilter.facets.chart.values.length === 1 ? input.listFilter.facets.chart.values[0] : undefined));
  const pages = Math.max(1, Math.ceil(matching.length / pageSize));
  const page = Math.min(Math.max(input.page ?? 1, 1), pages);
  const slice = matching.slice((page - 1) * pageSize, page * pageSize);

  const chartCol = filter.chart ?? (input.listFilter?.facets.chart?.op === "any" && input.listFilter.facets.chart.values.length === 1 ? input.listFilter.facets.chart.values[0] : undefined);
  const uniq = (xs: (string | null)[]) => [...new Set(xs.filter((x): x is string => !!x))].sort();
  return {
    rows: slice.map(({ charts, ...r }) => ({ ...r, chartVersion: chartCol ? (charts[chartCol] ?? null) : null })),
    total: matching.length,
    clusters: rows.length,
    page,
    pageSize,
    ids: input.includeIds ? matching.map((r) => r.id) : null,
    counts: listed?.facets ?? {},
    facets: {
      environments: uniq(rows.map((r) => r.environment)),
      regions: uniq(rows.map((r) => r.region)),
      labels: uniq(rows.flatMap((r) => Object.entries(r.labels).map(([k, v]) => `${k}=${v}`))),
      charts: uniq(rows.flatMap((r) => Object.keys(r.charts))),
    },
  };
}

// ---------------------------------------------------------------------------
// Bulk labels

/** Set `key=value` on every cluster (all must be in the organization). Returns the clusters' names, for the audit log. */
export async function addLabel(db: Db, orgId: OrgId, clusterIds: string[], key: string, value: string): Promise<{ updated: number; names: string[] }> {
  const ids = [...new Set(clusterIds)];
  await assertClustersInOrg(db, orgId, ids);
  const rows = await db
    .update(clusters)
    .set({ labels: sql`${clusters.labels} || jsonb_build_object(${key}::text, ${value}::text)` })
    .where(and(inArray(clusters.id, ids), inOrgFleet(orgId)))
    .returning({ name: clusters.name });
  return { updated: rows.length, names: rows.map((r) => r.name).sort() };
}
