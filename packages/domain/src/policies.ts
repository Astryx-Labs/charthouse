/**
 * Lifecycle staging (docs/smart-planning.md §5): the environment pipeline,
 * promotion evidence, change freezes and the fleet version policy, over the
 * tables in packages/db/src/schema/lifecycle.ts. The rules are pure
 * (@charthouse/core/lifecycle); this file gathers the facts they need from
 * the catalog, rollouts and what the spoke agents report.
 *
 * `checkRolloutPolicies` is the one entry point rollouts call: from
 * createRollout (every environment the plan touches) and from advance (the
 * environments of the wave about to be delivered).
 */
import {
  approvalsFor,
  decidePromotion,
  defaultPipeline,
  describeFreeze,
  driverAllowed,
  eolFor,
  inFreeze,
  newestApproved,
  promotionSource,
  sortStages,
  upcomingFreezes,
  validatePolicy,
  versionAllowed,
  versionViolations,
  type Driver,
  type EvidenceCluster,
  type PolicyRule,
  type Stage,
  type VersionPolicy,
} from "@charthouse/core/lifecycle";
import { environmentRank, type Severity } from "@charthouse/core/rollout";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, desc, eq, gt, inArray, isNotNull, ne } from "drizzle-orm";

import { DomainError } from "./errors";
import { chartInOrg, inOrgFleet, inVisibleFleet, sees, type OrgId, type Visible } from "./scope";

const { environments, freezes, chartPolicies, charts, chartVersions, clusters, observedReleases, rollouts, rolloutTargets, rolloutEvents } = schema;

export type Actor = { id: string; name: string };

const HOUR = 3_600_000;
/** Plans warn about freezes that start within this long. */
const FREEZE_LOOKAHEAD = 48 * HOUR;
/** And about EOL dates this close. */
const EOL_WARNING = 30 * 24 * HOUR;

/** Same reading of a release status as rollout health (packages/domain/src/rollouts.ts refreshHealth). */
const releaseHealth = (status: string): "healthy" | "failed" | null => (/fail/i.test(status) ? "failed" : /deployed|ready|healthy|synced/i.test(status) ? "healthy" : null);

// ---------------------------------------------------------------------------
// Pipeline

type EnvRow = typeof environments.$inferSelect;

const toStage = (r: EnvRow): Stage => ({
  name: r.name,
  rank: r.rank,
  approvalsRequired: r.approvalsRequired,
  bakeMinutes: r.bakeMinutes,
  allowedDrivers: r.allowedDrivers,
  promotion: r.promotionMinClusters === null ? null : { from: r.promotionFrom, minClusters: r.promotionMinClusters, minHours: r.promotionMinHours, noFailures: r.promotionNoFailures },
});

/**
 * The configured pipeline, seeded from the fleet's environments the first time anyone asks. With no cluster
 * environments yet, nothing is seeded (the dev → staging → prod template is an opt-in: ensureEnvironments).
 */
export async function loadPipeline(db: Db, orgId: OrgId): Promise<(Stage & { id: string; autoMergeKeepCurrent: boolean; updatedBy: string | null; updatedAt: Date })[]> {
  const stages = () => db.select().from(environments).where(eq(environments.organizationId, orgId)).orderBy(asc(environments.rank), asc(environments.name));
  let rows = await stages();
  if (!rows.length) {
    const envs = (
      await db
        .selectDistinct({ environment: clusters.environment })
        .from(clusters)
        .where(and(inOrgFleet(orgId), isNotNull(clusters.environment)))
    ).filter((e) => e.environment?.trim());
    if (!envs.length) return [];
    const seed = defaultPipeline(envs.map((e) => e.environment));
    await db
      .insert(environments)
      .values(
        seed.map((s) => ({
          organizationId: orgId,
          name: s.name,
          rank: s.rank,
          approvalsRequired: s.approvalsRequired,
          bakeMinutes: s.bakeMinutes,
          allowedDrivers: s.allowedDrivers,
          promotionFrom: s.promotion?.from ?? null,
          promotionMinClusters: s.promotion?.minClusters ?? null,
          promotionMinHours: s.promotion?.minHours ?? 0,
          promotionNoFailures: s.promotion?.noFailures ?? true,
          updatedBy: "charthouse (default)",
        })),
      )
      .onConflictDoNothing();
    rows = await stages();
  }
  return sortStages(rows.map((r) => ({ ...toStage(r), id: r.id, autoMergeKeepCurrent: r.autoMergeKeepCurrent, updatedBy: r.updatedBy, updatedAt: r.updatedAt })));
}

/** The pipeline with cluster counts, plus environments clusters use that aren't in it. */
/**
 * Make sure these environments exist as pipeline stages (a cluster registered in a new environment from setup,
 * or the opt-in dev → staging → prod template). Missing ones are placed among the existing stages by their kind
 * (dev before staging before prod), with the default approvals, bake times and promotion rules for that kind
 * (no promotion rule for a first stage). Existing stages keep their settings and their order.
 */
export async function ensureEnvironments(db: Db, orgId: OrgId, names: string[], by: string): Promise<string[]> {
  const pipeline = await loadPipeline(db, orgId);
  const have = new Set(pipeline.map((s) => s.name));
  const wanted = [...new Set(names.map((n) => n.trim()).filter(Boolean))].filter((n) => !have.has(n)).sort((a, b) => environmentRank(a) - environmentRank(b) || a.localeCompare(b));
  if (!wanted.length) return [];
  // Insert each new name before the first existing stage of a later kind.
  const order: { name: string; id: string | null }[] = pipeline.map((s) => ({ name: s.name, id: s.id }));
  for (const name of wanted) {
    const at = order.findIndex((s) => environmentRank(s.name) > environmentRank(name));
    order.splice(at < 0 ? order.length : at, 0, { name, id: null });
  }
  await db.transaction(async (tx) => {
    for (const [i, s] of order.entries()) {
      const rank = (i + 1) * 10;
      if (s.id) {
        await tx.update(environments).set({ rank }).where(and(eq(environments.id, s.id), eq(environments.organizationId, orgId)));
        continue;
      }
      const d = defaultPipeline(["dev", s.name]).find((x) => x.name === s.name) ?? defaultPipeline([s.name])[0]!;
      const promotion = i === 0 ? null : d.promotion;
      await tx
        .insert(environments)
        .values({
          organizationId: orgId,
          name: s.name,
          rank,
          approvalsRequired: d.approvalsRequired,
          bakeMinutes: d.bakeMinutes,
          allowedDrivers: null,
          promotionFrom: null,
          promotionMinClusters: promotion?.minClusters ?? null,
          promotionMinHours: promotion?.minHours ?? 0,
          promotionNoFailures: promotion?.noFailures ?? true,
          updatedBy: by,
        })
        .onConflictDoNothing();
    }
  });
  return wanted;
}

/** `visible` (scope.ts): each stage's cluster count, and the unstaged environments, over the clusters the caller sees; the stages themselves are the organization's. */
export async function listEnvironments(db: Db, orgId: OrgId, visible?: Visible) {
  const pipeline = await loadPipeline(db, orgId);
  const fleet = await db.select({ environment: clusters.environment }).from(clusters).where(inVisibleFleet(orgId, visible));
  const count = new Map<string, number>();
  for (const c of fleet) if (c.environment) count.set(c.environment, (count.get(c.environment) ?? 0) + 1);
  const names = new Set(pipeline.map((s) => s.name));
  return {
    stages: pipeline.map((s) => ({
      id: s.id,
      name: s.name,
      rank: s.rank,
      approvalsRequired: s.approvalsRequired,
      bakeMinutes: s.bakeMinutes,
      allowedDrivers: s.allowedDrivers,
      promotion: s.promotion,
      /** Where evidence comes from, resolved (null: first stage or no policy). */
      promotionSource: promotionSource(pipeline, s.name),
      autoMergeKeepCurrent: s.autoMergeKeepCurrent,
      clusters: count.get(s.name) ?? 0,
      updatedBy: s.updatedBy,
      updatedAt: s.updatedAt.toISOString(),
    })),
    unstaged: [...count].filter(([name]) => !names.has(name)).sort(([a], [b]) => environmentRank(a) - environmentRank(b) || a.localeCompare(b)).map(([name, clusters]) => ({ name, clusters })),
  };
}

export type EnvironmentInput = {
  id?: string;
  name: string;
  approvalsRequired: number | null;
  bakeMinutes: number;
  allowedDrivers: Driver[] | null;
  promotion: { from: string | null; minClusters: number; minHours: number; noFailures: boolean } | null;
  /** Keep current: merge Charthouse's own keep-current PRs once checks pass. Omitted: unchanged (off for a new stage). */
  autoMergeKeepCurrent?: boolean;
};

/** Create (appended at the end of the pipeline) or update one stage. */
export async function saveEnvironment(db: Db, orgId: OrgId, input: EnvironmentInput, actor: Actor): Promise<{ id: string }> {
  const name = input.name.trim();
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(name)) throw new DomainError("CONFLICT", "Environment names are lowercase letters, digits and dashes, like the clusters' environment field");
  if (input.promotion?.from === name) throw new DomainError("CONFLICT", "An environment can't take promotion evidence from itself");
  if (input.allowedDrivers && !input.allowedDrivers.length) throw new DomainError("CONFLICT", "Allow at least one driver, or all of them");
  const pipeline = await loadPipeline(db, orgId);
  if (input.promotion?.from && !pipeline.some((s) => s.name === input.promotion!.from)) throw new DomainError("CONFLICT", `${input.promotion.from} isn't in the pipeline`);
  const values = {
    name,
    approvalsRequired: input.approvalsRequired,
    bakeMinutes: input.bakeMinutes,
    allowedDrivers: input.allowedDrivers,
    promotionFrom: input.promotion?.from ?? null,
    promotionMinClusters: input.promotion?.minClusters ?? null,
    promotionMinHours: input.promotion?.minHours ?? 0,
    promotionNoFailures: input.promotion?.noFailures ?? true,
    ...(input.autoMergeKeepCurrent === undefined ? {} : { autoMergeKeepCurrent: input.autoMergeKeepCurrent }),
    updatedBy: actor.name,
  };
  const clash = pipeline.find((s) => s.name === name && s.id !== input.id);
  if (clash) throw new DomainError("CONFLICT", `${name} is already in the pipeline`);
  if (input.id) {
    const current = pipeline.find((s) => s.id === input.id);
    if (!current) throw new DomainError("NOT_FOUND", "Environment not found");
    await db
      .update(environments)
      .set(values)
      .where(and(eq(environments.id, input.id), eq(environments.organizationId, orgId)));
    if (current.name !== name) {
      await db
        .update(environments)
        .set({ promotionFrom: name })
        .where(and(eq(environments.organizationId, orgId), eq(environments.promotionFrom, current.name)));
    }
    return { id: input.id };
  }
  const rank = (pipeline.at(-1)?.rank ?? 0) + 10;
  const [row] = await db
    .insert(environments)
    .values({ ...values, organizationId: orgId, rank })
    .returning({ id: environments.id });
  return { id: row!.id };
}

/** Move a stage one place earlier or later in the pipeline. */
export async function moveEnvironment(db: Db, orgId: OrgId, id: string, direction: "up" | "down", actor: Actor) {
  const pipeline = await loadPipeline(db, orgId);
  const i = pipeline.findIndex((s) => s.id === id);
  if (i < 0) throw new DomainError("NOT_FOUND", "Environment not found");
  const j = direction === "up" ? i - 1 : i + 1;
  if (j < 0 || j >= pipeline.length) return;
  const order = [...pipeline];
  [order[i], order[j]] = [order[j]!, order[i]!];
  // Re-rank the whole pipeline so ties can't creep in.
  for (const [n, s] of order.entries()) {
    const rank = (n + 1) * 10;
    if (s.rank !== rank) {
      await db
        .update(environments)
        .set({ rank, ...(s.id === id ? { updatedBy: actor.name } : {}) })
        .where(and(eq(environments.id, s.id), eq(environments.organizationId, orgId)));
    }
  }
}

export async function deleteEnvironment(db: Db, orgId: OrgId, id: string) {
  const [row] = await db
    .select()
    .from(environments)
    .where(and(eq(environments.id, id), eq(environments.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", "Environment not found");
  const dependents = await db
    .select({ name: environments.name })
    .from(environments)
    .where(and(eq(environments.organizationId, orgId), eq(environments.promotionFrom, row.name)));
  if (dependents.length) throw new DomainError("CONFLICT", `${dependents.map((d) => d.name).join(", ")} take promotion evidence from ${row.name}; change that first`);
  await db.delete(environments).where(eq(environments.id, id));
}

// ---------------------------------------------------------------------------
// Freezes

export async function listFreezes(db: Db, orgId: OrgId, opts: { includePast?: boolean; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const rows = await db
    .select()
    .from(freezes)
    .where(opts.includePast ? eq(freezes.organizationId, orgId) : and(eq(freezes.organizationId, orgId), gt(freezes.endsAt, now)))
    .orderBy(asc(freezes.startsAt));
  return rows.map((f) => ({
    id: f.id,
    environment: f.environment,
    startsAt: f.startsAt.toISOString(),
    endsAt: f.endsAt.toISOString(),
    reason: f.reason,
    createdBy: f.createdByName,
    createdAt: f.createdAt.toISOString(),
    state: f.endsAt <= now ? ("past" as const) : f.startsAt <= now ? ("active" as const) : ("upcoming" as const),
  }));
}

export async function createFreeze(db: Db, orgId: OrgId, input: { environment: string | null; startsAt: Date; endsAt: Date; reason: string }, actor: Actor): Promise<{ id: string }> {
  if (!(input.endsAt > input.startsAt)) throw new DomainError("CONFLICT", "A freeze has to end after it starts");
  if (input.endsAt <= new Date()) throw new DomainError("CONFLICT", "That freeze would already be over");
  const reason = input.reason.trim();
  if (!reason) throw new DomainError("CONFLICT", "Say why: the reason shows on every plan the freeze holds");
  const [row] = await db
    .insert(freezes)
    .values({ organizationId: orgId, environment: input.environment?.trim() || null, startsAt: input.startsAt, endsAt: input.endsAt, reason, createdBy: actor.id, createdByName: actor.name })
    .returning({ id: freezes.id });
  return { id: row!.id };
}

export async function deleteFreeze(db: Db, orgId: OrgId, id: string) {
  const deleted = await db
    .delete(freezes)
    .where(and(eq(freezes.id, id), eq(freezes.organizationId, orgId)))
    .returning({ id: freezes.id });
  if (!deleted.length) throw new DomainError("NOT_FOUND", "Freeze not found");
}

async function currentFreezes(db: Db, orgId: OrgId, now: Date) {
  return db
    .select()
    .from(freezes)
    .where(and(eq(freezes.organizationId, orgId), gt(freezes.endsAt, now)));
}

// ---------------------------------------------------------------------------
// Promotion evidence

export type PromotionEvidence = {
  environment: string;
  /** Where the evidence comes from; null when the environment needs none. */
  from: string | null;
  allowed: boolean;
  reasons: string[];
  policy: { minClusters: number; minHours: number; noFailures: boolean } | null;
  needed: number;
  qualified: number;
  readyAt: string | null;
  clusters: { clusterId: string; name: string; version: string | null; healthySince: string | null; failed: boolean; failure: string | null }[];
};

/**
 * Has `chartVersionId` earned its way into `environment`? Looks at the
 * clusters of the environment its promotion policy takes evidence from:
 * which run the version healthily now (agent reports), since when (the
 * rollout's healthy event, or the release's last deploy, whichever is later),
 * and which failed on it (failed rollout targets, failing releases).
 * `visible` (scope.ts): only the source clusters the caller sees count (and are listed).
 */
export async function promotionEvidence(db: Db, orgId: OrgId, chartId: string, chartVersionId: string, environment: string, now = new Date(), visible?: Visible): Promise<PromotionEvidence> {
  const [version] = await db
    .select({ id: chartVersions.id, version: chartVersions.version, chart: charts.name })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(chartVersions.id, chartVersionId), eq(chartVersions.chartId, chartId), eq(charts.organizationId, orgId)));
  if (!version) throw new DomainError("NOT_FOUND", "Chart version not found");
  const pipeline = await loadPipeline(db, orgId);
  const stage = pipeline.find((s) => s.name === environment);
  const none = (reasons: string[]): PromotionEvidence => ({ environment, from: null, allowed: true, reasons, policy: null, needed: 0, qualified: 0, readyAt: null, clusters: [] });
  if (!stage) return none([`${environment} isn't in the pipeline, so no promotion policy applies`]);
  const from = promotionSource(pipeline, environment);
  if (!stage.promotion || !from) return none([stage.promotion ? `${environment} is the first stage of the pipeline` : `${environment} has no promotion policy`]);

  const source = await db
    .select({ id: clusters.id, name: clusters.name, lastSeenAt: clusters.lastSeenAt })
    .from(clusters)
    .where(and(inVisibleFleet(orgId, visible), eq(clusters.environment, from)))
    .orderBy(asc(clusters.name));
  const ids = source.map((c) => c.id);
  const observed = ids.length
    ? await db
        .select({ clusterId: observedReleases.clusterId, version: observedReleases.version, status: observedReleases.status, updatedAt: observedReleases.updatedAt, observedAt: observedReleases.observedAt })
        .from(observedReleases)
        .where(and(eq(observedReleases.chart, version.chart), inArray(observedReleases.clusterId, ids)))
    : [];
  const targets = ids.length
    ? await db
        .select({ rolloutId: rolloutTargets.rolloutId, clusterId: rolloutTargets.clusterId, status: rolloutTargets.status, updatedAt: rolloutTargets.updatedAt, ref: rollouts.ref })
        .from(rolloutTargets)
        .innerJoin(rollouts, eq(rollouts.id, rolloutTargets.rolloutId))
        .where(and(eq(rollouts.toVersionId, version.id), inArray(rolloutTargets.clusterId, ids)))
    : [];
  const rolloutIds = [...new Set(targets.map((t) => t.rolloutId))];
  // Healthy events name the cluster ("<cluster> reports <chart> <version> healthy"); they're the time Charthouse first saw it healthy.
  const healthyEvents = rolloutIds.length
    ? await db
        .select({ message: rolloutEvents.message, at: rolloutEvents.createdAt })
        .from(rolloutEvents)
        .where(and(inArray(rolloutEvents.rolloutId, rolloutIds), eq(rolloutEvents.kind, "healthy")))
        .orderBy(desc(rolloutEvents.createdAt))
    : [];

  const rows: PromotionEvidence["clusters"] = [];
  const evidence: EvidenceCluster[] = [];
  for (const c of source) {
    const releases = observed.filter((o) => o.clusterId === c.id);
    const onVersion = releases.filter((o) => o.version === version.version);
    const failedTarget = targets.find((t) => t.clusterId === c.id && t.status === "failed");
    const failingRelease = onVersion.find((o) => releaseHealth(o.status) === "failed");
    const healthyReleases = onVersion.filter((o) => releaseHealth(o.status) === "healthy");
    // Every release of the chart on the cluster must be on the version and healthy for the cluster to count.
    const healthyNow = healthyReleases.length > 0 && healthyReleases.length === releases.length;
    let since: Date | null = null;
    if (healthyNow) {
      const event = healthyEvents.find((e) => e.message.startsWith(`${c.name} reports `));
      const deployed = healthyReleases.map((o) => o.updatedAt).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0];
      const candidates = [event?.at, deployed].filter((d): d is Date => !!d);
      // The later of the two: a redeploy after the healthy event restarts the clock. Without either, only the last report vouches for it.
      since = candidates.length ? new Date(Math.max(...candidates.map((d) => d.getTime()))) : (c.lastSeenAt ?? healthyReleases[0]!.observedAt);
    }
    const failure = failedTarget ? `failed target in ${failedTarget.ref}` : failingRelease ? `release reports ${failingRelease.status}` : null;
    rows.push({ clusterId: c.id, name: c.name, version: releases[0]?.version ?? null, healthySince: since?.toISOString() ?? null, failed: !!failure, failure });
    evidence.push({ name: c.name, healthySince: since, failed: !!failure });
  }
  const d = decidePromotion(stage.promotion, from, evidence, now);
  return {
    environment,
    from,
    allowed: d.allowed,
    reasons: d.reasons.map((r) => `${version.chart} ${version.version}: ${r}`),
    policy: { minClusters: stage.promotion.minClusters, minHours: stage.promotion.minHours, noFailures: stage.promotion.noFailures },
    needed: d.needed,
    qualified: d.qualified,
    readyAt: d.readyAt?.toISOString() ?? null,
    clusters: rows,
  };
}

// ---------------------------------------------------------------------------
// Fleet version policy

const emptyPolicy = (): VersionPolicy => ({ allowed: [], blocked: [], maxMinorSkew: null, skewEnvironments: [], eol: [] });
const toPolicy = (r: typeof chartPolicies.$inferSelect): VersionPolicy => ({ allowed: r.allowedRanges, blocked: r.blockedRanges, maxMinorSkew: r.maxMinorSkew, skewEnvironments: r.skewEnvironments, eol: r.eol });
const isEmpty = (p: VersionPolicy) => !p.allowed.length && !p.blocked.length && p.maxMinorSkew === null && !p.eol.length;

async function catalogVersions(db: Db, chartId: string) {
  return db
    .select({ id: chartVersions.id, version: chartVersions.version })
    .from(chartVersions)
    .where(and(eq(chartVersions.chartId, chartId), ne(chartVersions.status, "draft")));
}

export type ViolationRow = { chartId: string; chart: string; clusterId: string; cluster: string; environment: string | null; release: string; namespace: string; version: string; rule: PolicyRule; message: string };

function violationsFor(chart: { id: string; name: string }, policy: VersionPolicy, versions: string[], releases: { clusterId: string; cluster: string; environment: string | null; name: string; namespace: string; version: string }[], now: Date): ViolationRow[] {
  const newest = newestApproved(policy, versions, now);
  return releases.flatMap((r) =>
    versionViolations(policy, r.version, { environment: r.environment, newestApproved: newest, now }).map((v) => ({
      chartId: chart.id,
      chart: chart.name,
      clusterId: r.clusterId,
      cluster: r.cluster,
      environment: r.environment,
      release: r.name,
      namespace: r.namespace,
      version: r.version,
      rule: v.rule,
      message: v.message,
    })),
  );
}

async function releasesOf(db: Db, orgId: OrgId, chartNames: string[], visible?: Visible) {
  if (!chartNames.length) return [];
  return db
    .select({ chart: observedReleases.chart, clusterId: observedReleases.clusterId, cluster: clusters.name, environment: clusters.environment, name: observedReleases.name, namespace: observedReleases.namespace, version: observedReleases.version })
    .from(observedReleases)
    .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
    .where(and(inVisibleFleet(orgId, visible), inArray(observedReleases.chart, chartNames)))
    .orderBy(asc(clusters.name), asc(observedReleases.namespace), asc(observedReleases.name));
}

/** A chart's policy, what it approves in the catalog, and the clusters violating it now. */
export async function getChartPolicy(db: Db, orgId: OrgId, chartId: string, now = new Date()) {
  const { id, name } = await chartInOrg(db, orgId, chartId);
  const chart = { id, name };
  const [row] = await db.select().from(chartPolicies).where(eq(chartPolicies.chartId, chartId));
  const policy = row ? toPolicy(row) : emptyPolicy();
  const versions = (await catalogVersions(db, chartId)).map((v) => v.version).sort((a, b) => {
    const x = parseSemVer(a);
    const y = parseSemVer(b);
    return x && y ? compareSemVer(y, x) : 0;
  });
  const newest = newestApproved(policy, versions, now);
  return {
    chart,
    policy,
    configured: !!row,
    updatedBy: row?.updatedBy ?? null,
    updatedAt: row?.updatedAt.toISOString() ?? null,
    newestApproved: newest,
    versions: versions.map((v) => {
      const eol = eolFor(v, policy.eol);
      const ruled = versionAllowed(policy, v);
      return { version: v, allowed: !ruled, reason: ruled?.message ?? null, eol: eol ? eol.date.toISOString().slice(0, 10) : null, eolPassed: !!eol && eol.date.getTime() <= now.getTime() };
    }),
    violations: violationsFor(chart, policy, versions, await releasesOf(db, orgId, [chart.name]), now),
  };
}

export async function saveChartPolicy(db: Db, orgId: OrgId, chartId: string, policy: VersionPolicy, actor: Actor) {
  await chartInOrg(db, orgId, chartId);
  const clean: VersionPolicy = {
    allowed: policy.allowed.map((r) => r.trim()).filter(Boolean),
    blocked: policy.blocked.map((r) => r.trim()).filter(Boolean),
    maxMinorSkew: policy.maxMinorSkew,
    skewEnvironments: [...new Set(policy.skewEnvironments.map((e) => e.trim()).filter(Boolean))],
    eol: policy.eol.map((e) => ({ line: e.line.trim(), date: e.date.trim() })).filter((e) => e.line),
  };
  const problems = validatePolicy(clean);
  if (problems.length) throw new DomainError("CONFLICT", problems.join("; "), { problems });
  if (isEmpty(clean)) {
    await db.delete(chartPolicies).where(eq(chartPolicies.chartId, chartId));
    return;
  }
  const values = { allowedRanges: clean.allowed, blockedRanges: clean.blocked, maxMinorSkew: clean.maxMinorSkew, skewEnvironments: clean.skewEnvironments, eol: clean.eol, updatedBy: actor.name };
  await db
    .insert(chartPolicies)
    .values({ chartId, ...values })
    .onConflictDoUpdate({ target: chartPolicies.chartId, set: values });
}

/** Every cluster running a version some chart's policy rules out (blocked, outside the allowed ranges, past EOL, or too far behind). `visible`: the clusters the caller sees. */
export async function policyViolations(db: Db, orgId: OrgId, now = new Date(), visible?: Visible): Promise<ViolationRow[]> {
  const rows = await db
    .select({ p: chartPolicies, chart: charts.name })
    .from(chartPolicies)
    .innerJoin(charts, eq(charts.id, chartPolicies.chartId))
    .where(eq(charts.organizationId, orgId));
  if (!rows.length) return [];
  const releases = await releasesOf(
    db,
    orgId,
    rows.map((r) => r.chart),
    visible,
  );
  const versions = await db
    .select({ chartId: chartVersions.chartId, version: chartVersions.version })
    .from(chartVersions)
    .where(and(inArray(chartVersions.chartId, rows.map((r) => r.p.chartId)), ne(chartVersions.status, "draft")));
  return rows.flatMap(({ p, chart }) =>
    violationsFor(
      { id: p.chartId, name: chart },
      toPolicy(p),
      versions.filter((v) => v.chartId === p.chartId).map((v) => v.version),
      releases.filter((r) => r.chart === chart),
      now,
    ),
  );
}

/** What the overview's "Needs attention" list shows: freezes in force or starting soon, and policy violations. */
export async function attention(db: Db, orgId: OrgId, now = new Date(), visible?: Visible) {
  const [all, violations] = await Promise.all([listFreezes(db, orgId, { now }), policyViolations(db, orgId, now, visible)]);
  return { freezes: all.filter((f) => f.state === "active" || new Date(f.startsAt).getTime() - now.getTime() <= FREEZE_LOOKAHEAD), violations };
}

// ---------------------------------------------------------------------------
// The check rollouts call

export type RolloutPolicyCheck = {
  /** Reasons the rollout (or wave) must not proceed. Empty: go. */
  blocked: string[];
  warnings: string[];
  /** Approvals the plan needs: the most any of its environments asks for (breaking adds one). Undefined when none of them is in the pipeline: keep the default rule. */
  approvalsRequired?: number;
  /** Bake time per environment in the pipeline: a wave there must stay healthy this long before the next starts. */
  bakeMinutesByEnvironment: Record<string, number>;
  /** Targets the environment's driver rule excludes: hold them back from the plan. */
  heldTargets: { clusterId: string; reason: string }[];
  /** Promotion evidence per environment that has a policy. */
  evidence: PromotionEvidence[];
};

/**
 * Lifecycle rules for moving a chart to a version in some environments.
 *
 * - Freezes: an environment frozen now is blocked; one freezing within 48 h is a warning.
 * - Promotion: an environment whose evidence source isn't itself part of
 *   `environments` must already have the evidence (blocked otherwise). When the
 *   source is part of the same call (a plan spanning staging and prod), the
 *   later environment's wave waits for it: a warning here, and advance (which
 *   passes only the next wave's environments) enforces it.
 * - Drivers: targets on a driver their environment doesn't allow are held.
 * - Fleet policy: a target version that's blocked, outside the allowed ranges
 *   or past EOL is blocked; EOL within 30 days is a warning.
 * - Approvals: the most any environment asks for (see approvalsFor).
 *
 * `visible` (scope.ts, read-only callers): promotion evidence from the clusters the caller sees, held targets among
 * those. Rollouts (createRollout, advance, previews) never pass it: the gate is the organization's.
 */
export async function checkRolloutPolicies(
  db: Db,
  orgId: OrgId,
  input: {
    chartId: string;
    toVersionId: string;
    /** Environments about to receive the version (createRollout: all of the plan's; advance: the next wave's). Null is a cluster with none. */
    environments: (string | null)[];
    now?: Date;
    /** The plan's worst CRD severity, for approvals (default safe). */
    severity?: Severity;
    /** The plan's targets, for the allowed-drivers rule. */
    targets?: { clusterId: string; name: string; environment: string | null; driver: Driver }[];
    /**
     * A remove rollout: freezes, bake times and per-environment approvals apply as for upgrades; promotion
     * evidence, the fleet version policy and allowed drivers don't (they're about a version arriving, and the
     * release being removed already runs through that driver).
     */
    removal?: boolean;
  },
  visible?: Visible,
): Promise<RolloutPolicyCheck> {
  const now = input.now ?? new Date();
  const severity = input.severity ?? "safe";
  const [version] = await db
    .select({ id: chartVersions.id, version: chartVersions.version, chart: charts.name })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(chartVersions.id, input.toVersionId), eq(chartVersions.chartId, input.chartId), eq(charts.organizationId, orgId)));
  if (!version) throw new DomainError("NOT_FOUND", "Chart version not found");

  const out: RolloutPolicyCheck = { blocked: [], warnings: [], bakeMinutesByEnvironment: {}, heldTargets: [], evidence: [] };
  const pipeline = await loadPipeline(db, orgId);
  const envs = [...new Set(input.environments)];
  const named = envs.filter((e): e is string => e !== null);
  const frozen = await currentFreezes(db, orgId, now);

  for (const env of envs) {
    for (const f of inFreeze(now, frozen, env)) out.blocked.push(`${env ?? "clusters with no environment"}: ${describeFreeze(f)}`);
    for (const f of upcomingFreezes(now, frozen, env, FREEZE_LOOKAHEAD)) {
      out.warnings.push(`${env ?? "clusters with no environment"}: a freeze starts ${f.startsAt.toISOString()} (until ${f.endsAt.toISOString()}${f.reason ? `: ${f.reason}` : ""}); waves not delivered by then wait for it to end`);
    }
  }

  let approvals: number | undefined;
  for (const env of named) {
    const stage = pipeline.find((s) => s.name === env);
    if (!stage) {
      out.warnings.push(`${env} isn't in the environment pipeline: no promotion policy, bake time or approval override applies there`);
      continue;
    }
    out.bakeMinutesByEnvironment[env] = stage.bakeMinutes;
    approvals = Math.max(approvals ?? 0, approvalsFor(stage, severity));
    const from = promotionSource(pipeline, env);
    if (stage.promotion && from && !input.removal) {
      const ev = await promotionEvidence(db, orgId, input.chartId, version.id, env, now, visible);
      out.evidence.push(ev);
      if (!ev.allowed) {
        if (named.includes(from)) out.warnings.push(`${env} waits for evidence from ${from} in this rollout: ${ev.reasons.join("; ")}`);
        else out.blocked.push(`${env} needs promotion evidence from ${from}: ${ev.reasons.join("; ")}`);
      }
    }
  }
  if (approvals !== undefined) out.approvalsRequired = approvals;

  if (input.removal) return out;
  for (const t of (input.targets ?? []).filter((x) => sees(visible, x.clusterId))) {
    const stage = t.environment ? pipeline.find((s) => s.name === t.environment) : undefined;
    if (stage && !driverAllowed(stage, t.driver)) {
      out.heldTargets.push({ clusterId: t.clusterId, reason: `${t.name} uses the ${t.driver} driver, which ${stage.name} doesn't allow (${stage.allowedDrivers!.join(", ")})` });
    }
  }

  const [row] = await db.select().from(chartPolicies).where(eq(chartPolicies.chartId, input.chartId));
  if (row) {
    const policy = toPolicy(row);
    const ruled = versionAllowed(policy, version.version);
    if (ruled) out.blocked.push(`Fleet policy: ${ruled.message}`);
    const eol = eolFor(version.version, policy.eol);
    if (eol && eol.date.getTime() <= now.getTime()) out.blocked.push(`Fleet policy: the ${eol.line} line of ${version.chart} reached end of life on ${eol.date.toISOString().slice(0, 10)}`);
    else if (eol && eol.date.getTime() - now.getTime() <= EOL_WARNING) out.warnings.push(`Fleet policy: the ${eol.line} line of ${version.chart} reaches end of life on ${eol.date.toISOString().slice(0, 10)}`);
  }
  return out;
}
