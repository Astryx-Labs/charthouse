/**
 * The Overview: fleet posture across security and chart health (approved
 * mock "v2 · Overview: posture across security and chart health").
 *
 * - posture: one score out of 100 from security, CRD drift, version currency,
 *   configuration and delivery (rules in @charthouse/core/overview);
 * - six category cards: vulnerabilities, CRD drift, version currency,
 *   misconfigurations, delivery, coverage;
 * - charts by risk, risk combinations, charts × environments;
 * - the issue trend (daily snapshots from the issue-snapshots job; today live),
 *   what needs someone now, and delivery and fleet at a glance.
 *
 * Built from what Charthouse already knows: agent reports against the catalog
 * (clusters.loadState), scans (scanning.ts), the Issues inbox (issues.ts),
 * version policies and delivery metrics.
 */
import { countUniqueCves } from "@charthouse/core/cve-counts";
import { SILENT_AFTER_MS } from "@charthouse/core/issues";
import { chartRisk, issueTrend, matrixCell, posture, postureLabel, riskCombinations, trendChange, utcDay, type IssueSnapshot, type MatrixCell, type SeverityCounts } from "@charthouse/core/overview";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import { schema, type Db } from "@charthouse/db";
import { and, asc, eq, gte } from "drizzle-orm";

import { loadState } from "./clusters";
import { driftRows } from "./release-drift";
import { stateCurrency } from "./currency";
import { ISSUE_CACHE_FRESH_MS, listIssues, type Issue } from "./issues";
import { overviewMetrics } from "./metrics";
import { organizationsFor } from "./org-jobs";
import { loadPipeline, policyViolations } from "./policies";
import { fleetVulnerabilities, runningKey, runningReleaseSecurity, versionSecuritySummaries, type ReleaseSecurity } from "./scanning";
import { inVisibleFleet, type OrgId, type Visible } from "./scope";

const { clusters, issueSnapshots } = schema;

export const SNAPSHOT_JOB = "issue-snapshots";
const DAY = 86_400_000;
const zero = (): SeverityCounts => ({ critical: 0, high: 0, medium: 0, low: 0 });

/** Active issues by severity, overall and per environment they touch. */
function countIssues(issues: Pick<Issue, "severity" | "environments">[]) {
  const counts = zero();
  const byEnvironment: Record<string, SeverityCounts> = {};
  for (const i of issues) {
    counts[i.severity]++;
    for (const e of i.environments) (byEnvironment[e] ??= zero())[i.severity]++;
  }
  return { counts, byEnvironment };
}

/** The issue-snapshots job: today's active issue counts for every organization (the day's latest run wins). */
export async function snapshotIssues(db: Db, now = new Date()): Promise<{ organizations: number }> {
  const orgs = await organizationsFor(db, SNAPSHOT_JOB);
  const day = utcDay(now);
  for (const orgId of orgs) {
    const { issues } = await listIssues(db, orgId as OrgId, { userId: "" }, { status: "active" }, now, { maxAgeMs: ISSUE_CACHE_FRESH_MS });
    const { counts, byEnvironment } = countIssues(issues);
    await db
      .insert(issueSnapshots)
      .values({ organizationId: orgId, day, ...counts, byEnvironment, takenAt: now })
      .onConflictDoUpdate({ target: [issueSnapshots.organizationId, issueSnapshots.day], set: { ...counts, byEnvironment, takenAt: now } });
  }
  return { organizations: orgs.length };
}

/** `issueMaxAgeMs`: how old an issue snapshot may be (issues.cachedIssues; default 0: derive now). */
export type OverviewOptions = { environment?: string; days?: number; issueMaxAgeMs?: number };

/** A release in scope: its key for running images (scanning.runningKey) and its catalog version. */
type RelRef = { key: string; versionId: string | null };
type EnvAcc = { versions: string[]; clusters: Set<string>; versionIds: Set<string>; releases: RelRef[]; modified: boolean; failing: boolean; driftBehind: boolean; endOfLife: boolean };
type ChartAcc = {
  chartId: string;
  name: string;
  latest: string | null;
  latestVersionId: string | null;
  /** versionId → version, for running versions in the catalog. */
  versions: Map<string, string>;
  /** Its releases in scope. */
  rels: RelRef[];
  releases: number;
  onLatest: number;
  endOfLife: number;
  driftBehind: Set<string>;
  driftModified: Set<string>;
  byEnv: Map<string, EnvAcc>;
};

const newer = (a: string, b: string) => {
  const x = parseSemVer(a);
  const y = parseSemVer(b);
  return x && y ? compareSemVer(x, y) > 0 : a > b;
};

/**
 * `visible` (scope.ts): everything is over the clusters the caller sees (issues, vulnerabilities, metrics, policy
 * violations, drift, environments). The issue trend's daily snapshots are organization-wide, so a scoped caller
 * gets only today's live point (earlier days unmeasured).
 */
export async function postureOverview(db: Db, orgId: OrgId, viewer: { userId: string }, opts: OverviewOptions = {}, now = new Date(), visible?: Visible) {
  const days = Math.min(Math.max(opts.days ?? 30, 7), 90);
  const environment = opts.environment || undefined;

  const allClusters = await db.select().from(clusters).where(inVisibleFleet(orgId, visible)).orderBy(asc(clusters.name));
  const scoped = allClusters.filter((c) => !environment || c.environment === environment);
  const [inbox, pipeline, vulns, metrics, snapshots, states, violations] = await Promise.all([
    listIssues(db, orgId, viewer, { status: "active" }, now, { maxAgeMs: opts.issueMaxAgeMs }, visible),
    loadPipeline(db, orgId),
    fleetVulnerabilities(db, orgId, { environment, limit: 5000 }, visible),
    overviewMetrics(db, orgId, now, visible),
    visible
      ? Promise.resolve([] as (typeof issueSnapshots.$inferSelect)[])
      : db
          .select()
          .from(issueSnapshots)
          .where(and(eq(issueSnapshots.organizationId, orgId), gte(issueSnapshots.day, utcDay(new Date(now.getTime() - days * DAY)))))
          .orderBy(asc(issueSnapshots.day)),
    loadState(db, orgId, scoped),
    policyViolations(db, orgId, now, visible),
  ]);
  // Release drift (release-drift.ts), not snoozed, on the clusters in scope: counted with CRD drift.
  const scopedIds = new Set(scoped.map((c) => c.id));
  const releaseDrifts = (await driftRows(db, orgId, visible, undefined, now, { crds: false })).filter((d) => !d.snoozed && scopedIds.has(d.clusterId));
  const driftOn = (clusterId: string) => releaseDrifts.filter((d) => d.clusterId === clusterId);

  // Environments, most critical first (the pipeline runs dev → prod).
  const known = [...new Set(allClusters.map((c) => c.environment).filter((e): e is string => !!e))];
  const order = [...pipeline.map((s) => s.name)].reverse().concat(known.filter((e) => !pipeline.some((s) => s.name === e)).sort());
  const envName = (e: string | null) => e ?? "(none)";
  const eol = new Set(violations.filter((v) => v.rule === "eol").map((v) => `${v.clusterId}\u0000${v.namespace}/${v.release}`));

  // App-current via image automation (core/chart-currency) counts as on the latest.
  const currency = await stateCurrency(db, orgId, states);
  // Per chart: releases, versions, currency, drift, per environment.
  const chartsAcc = new Map<string, ChartAcc>();
  const clusterDrift: { behind: number; modified: number }[] = [];
  let tracked = 0;
  let onLatestTotal = 0;
  let eolReleases = 0;
  let notInCatalog = 0;
  let crdsBehind = 0;
  let crdsModified = 0;
  const silentBefore = now.getTime() - SILENT_AFTER_MS;
  for (const { c, state } of states) {
    const reporting = !!c.lastSeenAt && c.lastSeenAt.getTime() >= silentBefore;
    // A release that drifted counts like a modified CRD (breaking or warning) or one behind (notice).
    const rd = driftOn(c.id);
    if (reporting) clusterDrift.push({ behind: state.drift.behind + rd.filter((d) => d.severity === "notice").length, modified: state.drift.modified + rd.filter((d) => d.severity !== "notice").length });
    crdsBehind += state.drift.behind;
    crdsModified += state.drift.modified;
    for (const { r, m } of state.matched) {
      if (!m) {
        notInCatalog++;
        continue;
      }
      let acc = chartsAcc.get(m.entry.chartId);
      if (!acc) {
        acc = { chartId: m.entry.chartId, name: r.chart, latest: m.entry.latest, latestVersionId: m.entry.versions[0]?.id ?? null, versions: new Map(), rels: [], releases: 0, onLatest: 0, endOfLife: 0, driftBehind: new Set(), driftModified: new Set(), byEnv: new Map() };
        chartsAcc.set(m.entry.chartId, acc);
      }
      acc.releases++;
      tracked++;
      if (m.versionRow) acc.versions.set(m.versionRow.id, m.versionRow.version);
      if (!m.behind || currency.get(runningKey(c.id, r))?.state === "app-current") {
        acc.onLatest++;
        onLatestTotal++;
      }
      const isEol = eol.has(`${c.id}\u0000${r.namespace}/${r.name}`);
      if (isEol) {
        acc.endOfLife++;
        eolReleases++;
      }
      let env = acc.byEnv.get(envName(c.environment));
      if (!env) {
        env = { versions: [], clusters: new Set(), versionIds: new Set(), releases: [], modified: false, failing: false, driftBehind: false, endOfLife: false };
        acc.byEnv.set(envName(c.environment), env);
      }
      env.versions.push(r.version);
      env.clusters.add(c.id);
      if (m.versionRow) env.versionIds.add(m.versionRow.id);
      const rel = { key: runningKey(c.id, r), versionId: m.versionRow?.id ?? null };
      env.releases.push(rel);
      acc.rels.push(rel);
      if (r.status === "failed" || (r.health && (r.health.crashLooping > 0 || r.health.imagePullBackOff > 0))) env.failing = true;
      if (isEol) env.endOfLife = true;
    }
    for (const x of state.crdsOut) {
      if (!x.owner || (x.drift !== "behind" && x.drift !== "modified")) continue;
      const acc = chartsAcc.get(x.owner.entry.chartId);
      if (!acc) continue;
      const env = acc.byEnv.get(envName(c.environment));
      if (x.drift === "modified") {
        acc.driftModified.add(c.id);
        if (env) env.modified = true;
      } else {
        acc.driftBehind.add(c.id);
        if (env) env.driftBehind = true;
      }
    }
  }

  const runningVersionIds = [...new Set([...chartsAcc.values()].flatMap((a) => [...a.versions.keys()]))];
  const [sec, runSec] = await Promise.all([
    versionSecuritySummaries(db, orgId, runningVersionIds),
    // What releases actually run (agent-reported images), where known; chart defaults otherwise.
    runningReleaseSecurity(
      db,
      orgId,
      states.flatMap(({ c, state }) => state.matched.map(({ r, m }) => ({ clusterId: c.id, managedBy: r.managedBy, namespace: r.namespace, name: r.name, chartId: m?.entry.chartId ?? null }))),
    ),
  ]);
  /** A release's security: its running images when known, else its chart version's scan (null: neither). */
  const relSecurity = (rel: RelRef): ReleaseSecurity | null => {
    const run = runSec.get(rel.key);
    if (run) return run;
    const v = rel.versionId ? sec.get(rel.versionId) : undefined;
    return v?.scanned ? v : null;
  };

  // Posture.
  const releaseSec = states.flatMap(({ c, state }) => state.matched.map(({ r, m }) => relSecurity({ key: runningKey(c.id, r), versionId: m?.versionRow?.id ?? null })).filter((s): s is ReleaseSecurity => !!s));
  const scannedVersions = runningVersionIds.map((id) => sec.get(id)).filter((s): s is NonNullable<typeof s> => !!s?.scanned);
  const p = posture({
    releases: releaseSec,
    clusters: clusterDrift,
    currency: { tracked, onLatest: onLatestTotal, endOfLife: eolReleases },
    versions: scannedVersions.map((s) => s.misconfig),
    deliverySuccess: metrics.rollouts.successRate,
  });

  // Charts by risk: CVEs from the worst release in scope (running images when known, else its version's
  // defaults); misconfigurations from the worst running version (they're a property of the chart).
  const fixFor = new Map<string, { version: string; chartVersionId: string }>();
  for (const r of vulns.rows) if (r.kev && r.fix && !fixFor.has(r.fix.chartId)) fixFor.set(r.fix.chartId, { version: r.fix.version, chartVersionId: r.fix.chartVersionId });
  const chartRows = [...chartsAcc.values()].map((a) => {
    const vs = [...a.versions.keys()].map((id) => sec.get(id)).filter((s): s is NonNullable<typeof s> => !!s);
    const rs = a.rels.map(relSecurity).filter((s): s is ReleaseSecurity => !!s);
    // Unique CVEs across the chart's releases in scope (core/cve-counts), not the worst single release.
    const { kev, critical, high } = countUniqueCves(rs.flatMap((s) => s.cves));
    const cves = { kev, critical, high };
    const worst = {
      ...cves,
      ...vs.reduce((w, s) => ({ misconfig: Math.max(w.misconfig, s.misconfig.critical + s.misconfig.high), privileged: Math.max(w.privileged, s.misconfig.privileged) }), { misconfig: 0, privileged: 0 }),
    };
    const risk = chartRisk({ kev: worst.kev, critical: worst.critical, high: worst.high, misconfigHigh: worst.misconfig, driftModified: a.driftModified.size, driftBehind: a.driftBehind.size, endOfLife: a.endOfLife, behindShare: a.releases ? (a.releases - a.onLatest) / a.releases : 0 });
    const running = [...new Set(a.versions.values())].sort((x, y) => (newer(x, y) ? 1 : -1));
    const fix = fixFor.get(a.chartId);
    const action = fix
      ? { label: `Plan ${fix.version}`, href: `/rollouts/new?chart=${a.chartId}&to=${fix.chartVersionId}` }
      : a.driftModified.size
        ? { label: "Compare CRDs", href: `/charts/${a.chartId}?tab=crds` }
        : a.onLatest < a.releases && a.latestVersionId
          ? { label: `Plan ${a.latest}`, href: `/rollouts/new?chart=${a.chartId}&to=${a.latestVersionId}` }
          : null;
    const envs = [...order, "(none)"].filter((e) => a.byEnv.has(e)).map((e) => ({ name: e, clusters: a.byEnv.get(e)!.clusters.size }));
    return {
      chartId: a.chartId,
      name: a.name,
      latest: a.latest,
      running,
      risk,
      cves: { kev: worst.kev, critical: worst.critical, high: worst.high, scanned: rs.length > 0, runningReleases: a.rels.filter((rel) => runSec.has(rel.key)).length },
      misconfig: { high: worst.misconfig, privileged: worst.privileged },
      drift: { behind: a.driftBehind.size, modified: a.driftModified.size },
      currency: { releases: a.releases, onLatest: a.onLatest, endOfLife: a.endOfLife },
      environments: envs,
      action,
    };
  });
  chartRows.sort((x, y) => y.risk.score - x.risk.score || x.name.localeCompare(y.name));
  const topCharts = chartRows.slice(0, 8);

  // Charts × environments for the same charts.
  const matrixEnvs = environment ? [environment] : order;
  const matrix = topCharts.map((row) => {
    const a = chartsAcc.get(row.chartId)!;
    const cells: Record<string, MatrixCell> = {};
    for (const e of matrixEnvs) {
      const x = a.byEnv.get(e);
      cells[e] = matrixCell({
        versions: x?.versions ?? [],
        latest: a.latest,
        kev: !!x && x.releases.some((rel) => (relSecurity(rel)?.kev ?? 0) > 0),
        modified: !!x?.modified,
        failing: !!x?.failing,
        driftBehind: !!x?.driftBehind,
        endOfLife: !!x?.endOfLife,
      });
    }
    return { chartId: row.chartId, name: row.name, cells };
  });

  // Categories.
  const issues = inbox.issues.filter((i) => !environment || i.environments.includes(environment));
  const vulnSeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const r of vulns.rows) if (r.severity in vulnSeverity) vulnSeverity[r.severity as keyof typeof vulnSeverity]++;
  const misconfig = { critical: 0, high: 0, medium: 0, low: 0, privileged: 0 };
  for (const s of scannedVersions) {
    misconfig.critical += s.misconfig.critical;
    misconfig.high += s.misconfig.high;
    misconfig.medium += s.misconfig.medium;
    misconfig.low += s.misconfig.low;
    misconfig.privileged += s.misconfig.privileged;
  }
  const t = vulns.totals;
  const reportingCount = scoped.filter((c) => c.lastSeenAt && c.lastSeenAt.getTime() >= silentBefore).length;
  const driftClusters = states.filter(({ c, state }) => state.drift.behind + state.drift.modified > 0 || driftOn(c.id).length > 0);

  const { counts, byEnvironment } = countIssues(inbox.issues);
  const trend = issueTrend(
    snapshots.map((s): IssueSnapshot => ({ day: s.day, critical: s.critical, high: s.high, medium: s.medium, low: s.low, byEnvironment: s.byEnvironment })),
    { day: utcDay(now), counts, byEnvironment },
    days,
    environment,
  );
  const byDriver = { flux: 0, argocd: 0, helm: 0, managed: 0 };
  for (const c of scoped) byDriver[c.driver]++;

  return {
    generatedAt: now.toISOString(),
    environment: environment ?? null,
    environments: order,
    days,
    clusters: scoped.length,
    charts: chartRows.length,
    posture: { ...p, label: postureLabel(p.overall) },
    categories: {
      vulnerabilities: { total: vulns.rowsMatching, bySeverity: vulnSeverity, exploited: vulns.rows.filter((r) => r.kev).length, criticalWithFix: t.criticalWithFix, unsignedImages: t.unsignedImages },
      drift: { clusters: driftClusters.length, modifiedClusters: driftClusters.filter(({ c, state }) => state.drift.modified > 0 || driftOn(c.id).some((d) => d.severity !== "notice")).length, crdsBehind, crdsModified, releases: releaseDrifts.length, releasesBreaking: releaseDrifts.filter((d) => d.severity === "breaking").length },
      currency: { releases: tracked, onLatest: onLatestTotal, behind: tracked - onLatestTotal, endOfLife: eolReleases, violations: violations.filter((v) => !environment || v.environment === environment).length },
      misconfig: { total: misconfig.critical + misconfig.high + misconfig.medium + misconfig.low, bySeverity: { critical: misconfig.critical, high: misconfig.high, medium: misconfig.medium, low: misconfig.low }, privileged: misconfig.privileged },
      delivery: {
        inFlight: metrics.rollouts.active,
        awaiting: metrics.rollouts.awaiting,
        autoPaused: issues.filter((i) => i.kind === "rollout_paused" && i.severity !== "low").length,
        failing: issues.filter((i) => i.kind === "rollout_failed").length,
        successRate: metrics.rollouts.successRate,
        medianHoursToDone: metrics.rollouts.medianHoursToDone,
      },
      coverage: {
        // Same numbers as "N of M running versions scanned", so the share and the fraction agree.
        share: t.runningVersions ? t.runningVersionsScanned / t.runningVersions : null,
        agentsReporting: reportingCount,
        agentsSilent: scoped.length - reportingCount,
        versionsScanned: t.runningVersionsScanned,
        runningVersions: t.runningVersions,
        releasesNotInCatalog: notInCatalog,
      },
    },
    chartsByRisk: topCharts,
    combinations: riskCombinations(issues).map((c) => ({ ...c, issues: c.issueKeys.map((k) => issues.find((i) => i.key === k)!).map((i) => ({ key: i.key, kind: i.kind, title: i.title, severity: i.severity })) })),
    matrix: { environments: matrixEnvs, rows: matrix },
    trend: { points: trend, change: trendChange(trend) },
    needsYou: issues.slice(0, 5).map((i) => ({ key: i.key, severity: i.severity, title: i.title, firstSeenAt: i.firstSeenAt, href: `/issues?issue=${encodeURIComponent(i.key)}`, action: i.action })),
    activeIssues: issues.length,
    delivery: {
      inFlight: metrics.rollouts.active,
      awaiting: metrics.rollouts.awaiting,
      successRate: metrics.rollouts.successRate,
      byDriver,
      upgradesWaiting: metrics.catalog.upgrades,
      breakingUpgrades: metrics.catalog.bySeverity.breaking,
    },
  };
}

export type PostureOverview = Awaited<ReturnType<typeof postureOverview>>;
