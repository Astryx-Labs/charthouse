/**
 * Numbers for the overview dashboard, all computed from what Charthouse
 * already knows: agent reports (fleet, drift, versions), the catalog (CRD
 * risk per version) and rollouts (outcomes, activity). Nothing is sampled or
 * estimated; an empty fleet gives zeros, not placeholders.
 */
import { environmentRank } from "@charthouse/core/rollout";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, gte, inArray, isNotNull, ne, sql } from "drizzle-orm";

import { listClusters } from "./clusters";
import { inVisibleFleet, visibleIn, type OrgId, type Visible } from "./scope";
import { versionCrdSummaries } from "./versions";

const { charts, chartVersions, clusters, observedReleases, rollouts, rolloutTargets, rolloutEvents } = schema;

const DRIVERS = ["flux", "argocd", "helm", "managed"] as const;
const MIN = 60_000;
const HOUR = 60 * MIN;
const ACTIVITY_DAYS = 30;

type Drift = { in_sync: number; behind: number; ahead: number; modified: number; untracked: number };
const emptyDrift = (): Drift => ({ in_sync: 0, behind: 0, ahead: 0, modified: 0, untracked: 0 });
const addDrift = (a: Drift, b: Drift) => {
  for (const k of Object.keys(a) as (keyof Drift)[]) a[k] += b[k];
};

/**
 * The organization's overview: its fleet, catalog and rollouts only. With `visible`, the fleet, releases and
 * rollouts are those the caller sees: clusters in it, rollouts with a target in it (and only those targets).
 */
export async function overviewMetrics(db: Db, orgId: OrgId, now = new Date(), visible?: Visible) {
  const t = now.getTime();
  const fleet = await listClusters(db, orgId, visible);
  const seenRollout = visible ? inArray(rollouts.id, db.select({ id: rolloutTargets.rolloutId }).from(rolloutTargets).where(visibleIn(rolloutTargets.clusterId, visible))) : undefined;

  // Fleet: freshness, environments, drivers, drift.
  const freshness = { live: 0, recent: 0, stale: 0, silent: 0 };
  const envs = new Map<string, { clusters: number; drift: Drift; releases: number; releasesBehind: number; drivers: Record<(typeof DRIVERS)[number], number> }>();
  const drift = emptyDrift();
  for (const c of fleet) {
    const age = c.lastSeenAt ? t - new Date(c.lastSeenAt).getTime() : Infinity;
    if (age < 15 * MIN) freshness.live++;
    else if (age < HOUR) freshness.recent++;
    else if (age < 24 * HOUR) freshness.stale++;
    else freshness.silent++;
    const key = c.environment ?? "(none)";
    const e = envs.get(key) ?? { clusters: 0, drift: emptyDrift(), releases: 0, releasesBehind: 0, drivers: { flux: 0, argocd: 0, helm: 0, managed: 0 } };
    e.clusters++;
    addDrift(e.drift, c.drift);
    e.releases += c.releaseCount;
    e.releasesBehind += c.releasesBehind;
    e.drivers[c.driver]++;
    envs.set(key, e);
    addDrift(drift, c.drift);
  }
  const environments = [...envs]
    .sort(([a], [b]) => environmentRank(a === "(none)" ? null : a) - environmentRank(b === "(none)" ? null : b) || a.localeCompare(b))
    .map(([name, e]) => ({ name, ...e }));

  // Version currency: each observed release against the newest catalog version of its chart.
  const catalog = await db
    .select({ chart: charts.name, chartId: charts.id, id: chartVersions.id, version: chartVersions.version, createdAt: chartVersions.createdAt })
    .from(chartVersions)
    .innerJoin(charts, sql`${charts.id} = ${chartVersions.chartId}`)
    .where(and(eq(charts.organizationId, orgId), ne(chartVersions.status, "draft")));
  const latest = new Map<string, { version: string; semver: NonNullable<ReturnType<typeof parseSemVer>> }>();
  for (const v of catalog) {
    const sv = parseSemVer(v.version);
    if (!sv) continue;
    const cur = latest.get(v.chart);
    if (!cur || compareSemVer(sv, cur.semver) > 0) latest.set(v.chart, { version: v.version, semver: sv });
  }
  const releases = await db
    .select({ chart: observedReleases.chart, version: observedReleases.version })
    .from(observedReleases)
    .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
    .where(inVisibleFleet(orgId, visible));
  const byChart = new Map<string, { chart: string; latest: string | null; onLatest: number; minorBehind: number; majorBehind: number; unknown: number }>();
  for (const r of releases) {
    const l = latest.get(r.chart);
    const row = byChart.get(r.chart) ?? { chart: r.chart, latest: l?.version ?? null, onLatest: 0, minorBehind: 0, majorBehind: 0, unknown: 0 };
    const sv = parseSemVer(r.version);
    if (!l || !sv) row.unknown++;
    else if (compareSemVer(sv, l.semver) >= 0) row.onLatest++;
    else if (sv.major === l.semver.major) row.minorBehind++;
    else row.majorBehind++;
    byChart.set(r.chart, row);
  }
  const total = (x: { onLatest: number; minorBehind: number; majorBehind: number; unknown: number }) => x.onLatest + x.minorBehind + x.majorBehind + x.unknown;
  const currency = [...byChart.values()].sort((a, b) => total(b) - total(a) || a.chart.localeCompare(b.chart)).slice(0, 8);
  const tracked = [...byChart.values()].filter((x) => x.latest);
  const releaseTotals = {
    total: releases.length,
    tracked: tracked.reduce((n, x) => n + total(x) - x.unknown, 0),
    onLatest: tracked.reduce((n, x) => n + x.onLatest, 0),
  };

  // Rollouts: status, target outcomes, time to done.
  const rows = await db.select({ id: rollouts.id, status: rollouts.status, createdAt: rollouts.createdAt }).from(rollouts).where(and(eq(rollouts.organizationId, orgId), seenRollout));
  const byStatus = { planned: 0, approved: 0, running: 0, paused: 0, done: 0, aborted: 0 };
  for (const r of rows) byStatus[r.status]++;
  const targets = await db
    .select({ status: rolloutTargets.status })
    .from(rolloutTargets)
    .innerJoin(rollouts, eq(rollouts.id, rolloutTargets.rolloutId))
    .where(and(eq(rollouts.organizationId, orgId), visibleIn(rolloutTargets.clusterId, visible)));
  const healthy = targets.filter((x) => x.status === "healthy").length;
  const failed = targets.filter((x) => x.status === "failed").length;
  const doneEvents = await db
    .select({ rolloutId: rolloutEvents.rolloutId, at: rolloutEvents.createdAt })
    .from(rolloutEvents)
    .innerJoin(rollouts, eq(rollouts.id, rolloutEvents.rolloutId))
    .where(and(eq(rollouts.organizationId, orgId), seenRollout, sql`${rolloutEvents.kind} = 'done'`));
  const created = new Map(rows.map((r) => [r.id, r.createdAt.getTime()]));
  const durations = doneEvents.map((e) => (e.at.getTime() - (created.get(e.rolloutId) ?? e.at.getTime())) / HOUR).sort((a, b) => a - b);
  const median = durations.length ? durations[Math.floor((durations.length - 1) / 2)]! : null;

  // Activity: deliveries, healthy and failed reports per day, last 30 days (UTC).
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (ACTIVITY_DAYS - 1)));
  const events = await db
    .select({ kind: rolloutEvents.kind, at: rolloutEvents.createdAt })
    .from(rolloutEvents)
    .innerJoin(rollouts, eq(rollouts.id, rolloutEvents.rolloutId))
    .where(and(eq(rollouts.organizationId, orgId), seenRollout, gte(rolloutEvents.createdAt, start), isNotNull(rolloutEvents.kind)));
  const days = [...Array(ACTIVITY_DAYS)].map((_, i) => ({ day: new Date(start.getTime() + i * 24 * HOUR).toISOString().slice(0, 10), delivered: 0, healthy: 0, failed: 0 }));
  const dayIndex = new Map(days.map((d, i) => [d.day, i]));
  for (const e of events) {
    const d = days[dayIndex.get(e.at.toISOString().slice(0, 10)) ?? -1];
    if (!d) continue;
    if (e.kind === "delivered") d.delivered++;
    else if (e.kind === "healthy") d.healthy++;
    else if (e.kind === "failed" || e.kind === "delivery_failed") d.failed++;
  }

  // Catalog: each version's CRD changes against the version before it.
  const bySeverity = { breaking: 0, warning: 0, safe: 0, none: 0 };
  const perChart = new Map<string, { id: string; version: string; createdAt: Date }[]>();
  for (const v of catalog) perChart.set(v.chartId, [...(perChart.get(v.chartId) ?? []), v]);
  for (const versions of perChart.values()) {
    const summaries = await versionCrdSummaries(db, versions);
    for (const s of summaries.values()) {
      if (s.comparedTo === null) continue; // a chart's first version has nothing to upgrade from
      bySeverity[s.worst ?? "none"]++;
    }
  }

  return {
    generatedAt: now.toISOString(),
    clusters: { total: fleet.length, reporting: freshness.live + freshness.recent, freshness },
    environments,
    drift,
    releases: releaseTotals,
    currency,
    rollouts: {
      total: rows.length,
      byStatus,
      active: byStatus.running + byStatus.paused,
      awaiting: byStatus.planned + byStatus.approved,
      targetsHealthy: healthy,
      targetsFailed: failed,
      successRate: healthy + failed ? healthy / (healthy + failed) : null,
      medianHoursToDone: median,
    },
    activity: days,
    catalog: { upgrades: bySeverity.breaking + bySeverity.warning + bySeverity.safe + bySeverity.none, bySeverity },
  };
}
