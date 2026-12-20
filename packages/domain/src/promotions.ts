/**
 * The promotions board and the promote check behind its "Promote…" panel.
 *
 * Nothing here decides anything new: candidates are automation's
 * (core promotionCandidate, via core/promotions promotionSteps), evidence is
 * the lifecycle's (promotionEvidence), freezes, fleet policy and approvals
 * are checkRolloutPolicies', the scan policy is vulnerabilityGate's and the
 * CRD changes are the blast radius'. Planning still goes through the normal
 * rollout flow; this only shows what it will meet. Same rules for every
 * delivery driver; only the "what happens" text differs per driver.
 */
import { releaseHealth } from "@charthouse/core/health";
import { inFreeze, upcomingFreezes, type Freeze } from "@charthouse/core/lifecycle";
import { behindCatalog, evidenceSource, promotionSteps, rowStatus, stepVerdict, summarizeCell, type BoardStage, type CellVersion } from "@charthouse/core/promotions";
import { requiredApprovals } from "@charthouse/core/rollout";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, inArray, ne } from "drizzle-orm";

import { blastRadius } from "./blast-radius";
import { DomainError } from "./errors";
import { jobEnabledFor } from "./org-jobs";
import { checkRolloutPolicies, listEnvironments, listFreezes, promotionEvidence } from "./policies";
import { runningKey, vulnerabilityGate } from "./scanning";
import { releaseCurrency, type CurrencyInput } from "./currency";
import { chartVersionInOrg, inVisibleFleet, type OrgId, type Visible } from "./scope";

const { charts, chartVersions, clusters, gitopsRepos, observedReleases } = schema;

const DAY = 24 * 3_600_000;
/** The promote panel lists freezes starting within this long. */
const FREEZE_WINDOW = 7 * DAY;

type FreezeRow = Awaited<ReturnType<typeof listFreezes>>[number];
const asFreeze = (f: FreezeRow): Freeze & { id: string } => ({ id: f.id, environment: f.environment, startsAt: new Date(f.startsAt), endsAt: new Date(f.endsAt), reason: f.reason });
const freezeOut = (f: Freeze) => ({ environment: f.environment, startsAt: f.startsAt.toISOString(), endsAt: f.endsAt.toISOString(), reason: f.reason });

const cellOut = (v: CellVersion, ids: Map<string, string>) => ({
  version: v.version,
  chartVersionId: ids.get(v.version) ?? null,
  clusters: v.clusters,
  healthy: v.healthy,
  failing: v.failing,
  runningSince: v.runningSince?.toISOString() ?? null,
});

const newestOf = (vs: { id: string; version: string }[]) => {
  let best: { id: string; version: string } | null = null;
  for (const v of vs) {
    const s = parseSemVer(v.version);
    if (!s || s.prerelease.length) continue;
    if (!best || compareSemVer(s, parseSemVer(best.version)!) > 0) best = v;
  }
  return best;
};

async function observedIn(db: Db, orgId: OrgId, chartNames?: string[], visible?: Visible) {
  if (chartNames && !chartNames.length) return [];
  return db
    .select({
      clusterId: observedReleases.clusterId,
      environment: clusters.environment,
      chart: observedReleases.chart,
      version: observedReleases.version,
      managedBy: observedReleases.managedBy,
      namespace: observedReleases.namespace,
      name: observedReleases.name,
      appVersion: observedReleases.appVersion,
      status: observedReleases.status,
      health: observedReleases.health,
      updatedAt: observedReleases.updatedAt,
    })
    .from(observedReleases)
    .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
    .where(chartNames ? and(inVisibleFleet(orgId, visible), inArray(observedReleases.chart, chartNames)) : inVisibleFleet(orgId, visible));
}

const toCell = (r: Awaited<ReturnType<typeof observedIn>>[number]) => ({ clusterId: r.clusterId, version: r.version, state: releaseHealth({ status: r.status, health: r.health }).state, deployedAt: r.updatedAt });

/**
 * Every catalog chart (application charts, not archived, with a published
 * version) against the pipeline: what each stage runs, and for each stage
 * with a source the candidate, its verdict and why.
 * `visible` (scope.ts): what runs, stage cluster counts and promotion evidence from the clusters the caller sees.
 */
export async function promotionBoard(db: Db, orgId: OrgId, now = new Date(), visible?: Visible) {
  const [pipeline, freezeRows, chartRows, observed, autoPromotion] = await Promise.all([
    listEnvironments(db, orgId, visible),
    listFreezes(db, orgId, { now }),
    db
      .select({ id: charts.id, name: charts.name })
      .from(charts)
      .where(and(eq(charts.organizationId, orgId), eq(charts.archived, false), eq(charts.type, "application")))
      .orderBy(asc(charts.name)),
    observedIn(db, orgId, undefined, visible),
    jobEnabledFor(db, orgId, "promotions"),
  ]);
  const versions = chartRows.length
    ? await db
        .select({ chartId: chartVersions.chartId, id: chartVersions.id, version: chartVersions.version })
        .from(chartVersions)
        .where(
          and(
            inArray(
              chartVersions.chartId,
              chartRows.map((c) => c.id),
            ),
            ne(chartVersions.status, "draft"),
          ),
        )
    : [];
  const stages: BoardStage[] = pipeline.stages.map((s) => ({ name: s.name, rank: s.rank, promotion: s.promotion }));
  const stageNames = new Set(stages.map((s) => s.name));
  const freezes = freezeRows.map(asFreeze);
  const active = freezes.filter((f) => f.startsAt <= now && now < f.endsAt);

  // "Behind the catalog" leaves out releases that are app-current via image automation (core/chart-currency).
  const currencyInputs: CurrencyInput[] = [];
  for (const chart of chartRows) {
    const own = versions.filter((v) => v.chartId === chart.id);
    const newest = own.length ? newestOf(own) : null;
    if (!newest) continue;
    const ids = new Map(own.map((v) => [v.version, v.id]));
    for (const r of observed.filter((o) => o.chart === chart.name)) {
      currencyInputs.push({ clusterId: r.clusterId, managedBy: r.managedBy, namespace: r.namespace, name: r.name, chartVersionId: ids.get(r.version) ?? null, appVersion: r.appVersion, latestVersionId: newest.id, behind: behindCatalog(newest.version, [r.version]) });
    }
  }
  const currency = await releaseCurrency(db, orgId, currencyInputs);

  const rows = [];
  for (const chart of chartRows) {
    const own = versions.filter((v) => v.chartId === chart.id);
    if (!own.length) continue;
    const ids = new Map(own.map((v) => [v.version, v.id]));
    const newest = newestOf(own);
    const releases = observed.filter((o) => o.chart === chart.name);
    const cells: Record<string, CellVersion[]> = {};
    for (const s of stages) cells[s.name] = summarizeCell(releases.filter((r) => r.environment === s.name).map(toCell));
    const outside = new Set(releases.filter((r) => !r.environment || !stageNames.has(r.environment)).map((r) => r.clusterId)).size;

    const steps = [];
    for (const step of promotionSteps(stages, cells, (v) => ids.has(v))) {
      const frozen = inFreeze(now, active, step.to);
      let evidence: { allowed: boolean; reasons: string[]; qualified: number; needed: number; readyAt: string | null } | null = null;
      if (step.candidate && step.required) {
        const e = await promotionEvidence(db, orgId, chart.id, ids.get(step.candidate)!, step.to, now, visible);
        evidence = { allowed: e.allowed, reasons: e.reasons, qualified: e.qualified, needed: e.needed, readyAt: e.readyAt };
      }
      const verdict = stepVerdict(step, { evidenceAllowed: evidence?.allowed ?? null, frozen: frozen.length > 0 });
      const reasons = [...frozen.map((f) => `${step.to} is frozen until ${f.endsAt.toISOString()}${f.reason ? `: ${f.reason}` : ""}`), ...(evidence && !evidence.allowed ? evidence.reasons : [])];
      steps.push({
        from: step.from,
        to: step.to,
        required: step.required,
        candidate: step.candidate ? { version: step.candidate, chartVersionId: ids.get(step.candidate)! } : null,
        verdict,
        reasons,
        evidence: evidence && { qualified: evidence.qualified, needed: evidence.needed, readyAt: evidence.readyAt },
      });
    }
    rows.push({
      chartId: chart.id,
      chart: chart.name,
      newest: newest ? { chartVersionId: newest.id, version: newest.version } : null,
      cells: stages.map((s) => ({ environment: s.name, versions: cells[s.name]!.map((v) => cellOut(v, ids)) })),
      outsidePipeline: outside,
      steps,
      status: rowStatus(steps.map((s) => s.verdict)),
      behind: releases.some((r) => behindCatalog(newest?.version ?? null, [r.version]) && currency.get(runningKey(r.clusterId, r))?.state !== "app-current"),
    });
  }

  return {
    generatedAt: now.toISOString(),
    stages: pipeline.stages.map((s) => {
      const src = evidenceSource(stages, s.name);
      return {
        name: s.name,
        clusters: s.clusters,
        approvalsRequired: s.approvalsRequired,
        bakeMinutes: s.bakeMinutes,
        promotion: s.promotion,
        evidenceFrom: src?.from ?? null,
        evidenceRequired: src?.required ?? false,
        frozen: inFreeze(now, active, s.name).map(freezeOut)[0] ?? null,
      };
    }),
    stagesWithClusters: pipeline.stages.filter((s) => s.clusters > 0).length,
    autoPromotion,
    rows,
    counts: {
      all: rows.length,
      ready: rows.filter((r) => r.status === "ready").length,
      held: rows.filter((r) => r.status === "held").length,
      behind: rows.filter((r) => r.behind).length,
    },
  };
}

/**
 * What promoting `chartVersionId` into `environment` will meet, before it's
 * planned: health in the source stage (required or just shown), freezes now
 * and in the next 7 days, the scan policy, the fleet version policy and
 * drivers, the CRD changes on the target's clusters and what can't be rolled
 * back, the approvals the plan needs, and the clusters it goes to.
 * `visible` (scope.ts): target and source clusters, evidence and CRD impact over the clusters the caller sees.
 */
export async function promotionCheck(db: Db, orgId: OrgId, input: { chartId: string; chartVersionId: string; environment: string }, now = new Date(), visible?: Visible) {
  const version = await chartVersionInOrg(db, orgId, input.chartVersionId);
  if (version.chartId !== input.chartId || version.status === "draft") throw new DomainError("NOT_FOUND", "Chart version not found");
  const env = input.environment;
  const pipeline = await listEnvironments(db, orgId, visible);
  const stage = pipeline.stages.find((s) => s.name === env);
  if (!stage) throw new DomainError("NOT_FOUND", `${env} isn't in the environment pipeline`);
  const stages: BoardStage[] = pipeline.stages.map((s) => ({ name: s.name, rank: s.rank, promotion: s.promotion }));
  const src = evidenceSource(stages, env);

  const targets = await db
    .select({ id: clusters.id, name: clusters.name, driver: clusters.driver, environment: clusters.environment, repoId: clusters.gitopsRepoId, repo: gitopsRepos.name })
    .from(clusters)
    .leftJoin(gitopsRepos, and(eq(gitopsRepos.id, clusters.gitopsRepoId), eq(gitopsRepos.organizationId, orgId)))
    .where(and(inVisibleFleet(orgId, visible), eq(clusters.environment, env)))
    .orderBy(asc(clusters.name));

  // Health in the source stage, shown whether or not the target requires it.
  let source: { from: string; required: boolean; clusters: number; onVersion: number; healthy: number; failing: number; runningSince: string | null } | null = null;
  if (src) {
    const [count, observed] = await Promise.all([
      db
        .select({ id: clusters.id })
        .from(clusters)
        .where(and(inVisibleFleet(orgId, visible), eq(clusters.environment, src.from))),
      observedIn(db, orgId, [version.chart], visible),
    ]);
    const cell = summarizeCell(observed.filter((o) => o.environment === src.from).map(toCell)).find((v) => v.version === version.version);
    source = { from: src.from, required: src.required, clusters: count.length, onVersion: cell?.clusters ?? 0, healthy: cell?.healthy ?? 0, failing: cell?.failing ?? 0, runningSince: cell?.runningSince?.toISOString() ?? null };
  }

  const [evidence, freezeRows, scan, blast] = await Promise.all([
    src?.required ? promotionEvidence(db, orgId, input.chartId, version.id, env, now, visible) : Promise.resolve(null),
    listFreezes(db, orgId, { now }),
    vulnerabilityGate(db, orgId, version.id, env),
    blastRadius(db, orgId, { chartId: input.chartId, toVersionId: version.id, environment: env }, visible),
  ]);
  const freezes = freezeRows.map(asFreeze);
  const severity = blast.totals.worst ?? "safe";
  const policy = await checkRolloutPolicies(db, orgId, {
    chartId: input.chartId,
    toVersionId: version.id,
    environments: [env],
    now,
    severity,
    targets: targets.map((t) => ({ clusterId: t.id, name: t.name, environment: t.environment, driver: t.driver })),
  }, visible);
  const running = new Map(blast.environments.flatMap((e) => e.clusters.map((c) => [c.clusterId, c] as const)));
  // The version most of the target's moving releases come from: what "compare versions" compares against.
  const from = blast.versionsNow.filter((v) => v.move === "moves" && v.chartVersionId).sort((a, b) => b.releases - a.releases)[0];

  return {
    chart: { id: input.chartId, name: version.chart },
    version: { id: version.id, version: version.version },
    environment: env,
    stage: { approvalsRequired: stage.approvalsRequired, bakeMinutes: stage.bakeMinutes, allowedDrivers: stage.allowedDrivers, promotion: stage.promotion },
    source,
    evidence,
    freezes: {
      active: inFreeze(now, freezes, env).map(freezeOut),
      upcoming: upcomingFreezes(now, freezes, env, FREEZE_WINDOW).map(freezeOut),
    },
    scan: { decision: scan.decision, summary: scan.summary, blocking: scan.blocking.slice(0, 5).map((b) => b.message), moreBlocking: Math.max(0, scan.blocking.length - 5), warnings: scan.warnings },
    fleetPolicy: { blocked: policy.blocked.filter((b) => b.startsWith("Fleet policy:")), warnings: policy.warnings.filter((w) => w.startsWith("Fleet policy:")) },
    heldTargets: policy.heldTargets.map((h) => ({ clusterId: h.clusterId, reason: h.reason })),
    approvals: policy.approvalsRequired ?? requiredApprovals(severity),
    crds: {
      worst: blast.totals.worst,
      moving: blast.totals.moving,
      changed: blast.crds.map((c) => ({ name: c.name, kind: c.kind, status: c.status, severity: c.severity, summary: c.summary })),
      cantRollBack: blast.cantRollBack.map((c) => c.message),
    },
    compareAgainst: from ? { chartVersionId: from.chartVersionId!, version: from.version } : null,
    targets: targets.map((t) => {
      const r = running.get(t.id);
      return { clusterId: t.id, name: t.name, driver: t.driver, repo: t.driver === "flux" || t.driver === "argocd" ? (t.repo ?? null) : null, runs: r ? r.version : null, moves: r ? r.move === "moves" : false };
    }),
  };
}
