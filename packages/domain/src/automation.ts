/**
 * The automation engine's operations, run by the API's periodic jobs
 * (apps/api/src/jobs.ts) and set up from Settings → Automation.
 *
 * Rules (pure, @charthouse/core/automation) pick what to try; the normal
 * domain operations still decide. So automation:
 * - never approves a rollout, and proposals always wait for a person (the one exception is keep-current's
 *   Auto-start, an explicit per chart × environment policy, which approves as its own system actor only for
 *   non-breaking, no-CRD-change, scan-passing versions: keep-current.ts);
 * - never works around policies, approvals, locks or freezes: it calls the
 *   same advance() and createRollout() people do, and stops (or skips) when
 *   they refuse;
 * - records every action in automation_log with its rule, and acts as the
 *   actor "automation" in rollout timelines.
 *
 * Jobs run for every organization, each pass over one organization's data
 * only (its pipeline, clusters, sources, policies and notification channels).
 */
import { autoAdvanceAction, classifyAdvanceRefusal, isDue, promotionCandidate, versionsToSync } from "@charthouse/core/automation";
import { isRange } from "@charthouse/core/range";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, desc, eq, inArray, isNotNull, isNull, like, ne, not, notInArray } from "drizzle-orm";

import type { BlobStore } from "./blobs";
import { importFromHelmRepo, type ImportOutcome } from "./charts";
import { DomainError } from "./errors";
import { syncGitSource } from "./git-source";
import { helmRepoAuth, type SourceDeps } from "./source-credentials";
import { INSTALLATION_JOBS, jobEnabledFor, organizationsFor, pausedOrgs, setJobEnabledFor } from "./org-jobs";
import type { GitOpsDeps } from "./gitops";
import { fetchRepoIndex, type FetchLike } from "./helm-repo";
import { notify } from "./notify";
import { publishChartVersion, type OciDeps } from "./oci";
import { importFromOci, sourceChartVersions } from "./oci-import";
import { loadPipeline, policyViolations, promotionEvidence } from "./policies";
import { promotionSource } from "@charthouse/core/lifecycle";
import { keepCurrentOnNewVersion } from "./keep-current";
import { advance, createRollout, log, rolloutSeen, visibleTargetsOf } from "./rollouts";
import { chartInOrg, inOrgFleet, rolloutByRef, type OrgId, type Visible } from "./scope";

const { automationLog, automationMarks, rolloutAutomation, chartAutomation, sourceSync, jobState, rollouts, rolloutTargets, charts, chartVersions, chartSources, clusters, observedReleases, ociRegistries, organization } = schema;

/** Every organization, for jobs that make one pass per organization. */
export const AUTOMATION_ACTOR = { id: "automation", name: "automation" } as const;
export type Actor = { id: string; name: string };

/** Same reading of a release status as promotion evidence (policies.ts). */
const healthyStatus = (status: string) => !/fail/i.test(status) && /deployed|ready|healthy|synced/i.test(status);

// ---------------------------------------------------------------------------
// Audit and "once" memory

export async function record(db: Db, orgId: OrgId, rule: string, subject: string, message: string, outcome: "done" | "skipped" | "failed" = "done") {
  await db.insert(automationLog).values({ organizationId: orgId, rule, subject, message: message.slice(0, 2000), outcome });
}

/** True the first time a key is marked; false after. */
export async function markOnce(db: Db, key: string, detail?: string): Promise<boolean> {
  const rows = await db.insert(automationMarks).values({ key, detail: detail ?? null }).onConflictDoNothing().returning({ key: automationMarks.key });
  return rows.length > 0;
}

async function hasMark(db: Db, key: string) {
  const [row] = await db.select({ key: automationMarks.key }).from(automationMarks).where(eq(automationMarks.key, key));
  return !!row;
}

/** `visible` (scope.ts): entries about a rollout (subject = its ref) only when the caller sees one of its targets; the rest (sources, publishing) stay. */
export async function recentLog(db: Db, orgId: OrgId, limit = 50, visible?: Visible) {
  const hidden = visible ? (await db.select({ ref: rollouts.ref }).from(rollouts).where(and(eq(rollouts.organizationId, orgId), not(rolloutSeen(db, visible)!)))).map((r) => r.ref) : [];
  const rows = await db
    .select()
    .from(automationLog)
    .where(and(eq(automationLog.organizationId, orgId), hidden.length ? notInArray(automationLog.subject, hidden) : undefined))
    .orderBy(desc(automationLog.createdAt))
    .limit(limit);
  return rows.map((r) => ({ id: r.id, rule: r.rule, subject: r.subject, message: r.message, outcome: r.outcome, at: r.createdAt.toISOString() }));
}

// ---------------------------------------------------------------------------
// Rollout automation (auto-advance, auto-start)

/** `visible` (scope.ts): NOT_FOUND unless the caller sees one of the rollout's targets. */
export async function getRolloutAutomation(db: Db, orgId: OrgId, ref: string, visible?: Visible) {
  const r = await rolloutByRef(db, orgId, ref);
  await visibleTargetsOf(db, r, visible);
  const [a] = await db.select().from(rolloutAutomation).where(eq(rolloutAutomation.rolloutId, r.id));
  return {
    autoAdvance: a?.autoAdvance ?? false,
    autoStart: a?.autoStart ?? false,
    stoppedReason: a?.stoppedReason ?? null,
    stoppedAt: a?.stoppedAt?.toISOString() ?? null,
    updatedBy: a?.updatedBy ?? null,
  };
}

/**
 * A person turns auto-advance (and optionally auto-start) on or off. Turning it
 * on again clears a previous stop. Recorded in the rollout's timeline.
 */
export async function setRolloutAutomation(db: Db, orgId: OrgId, ref: string, input: { autoAdvance: boolean; autoStart?: boolean }, actor: Actor) {
  const r = await rolloutByRef(db, orgId, ref);
  if (r.status === "done" || r.status === "aborted") throw new DomainError("CONFLICT", `Rollout is ${r.status}`);
  const autoStart = input.autoAdvance && !!input.autoStart;
  const values = { autoAdvance: input.autoAdvance, autoStart, stoppedReason: null, stoppedAt: null, updatedBy: actor.name };
  await db.insert(rolloutAutomation).values({ rolloutId: r.id, ...values }).onConflictDoUpdate({ target: rolloutAutomation.rolloutId, set: values });
  const what = input.autoAdvance
    ? `Auto-advance on: automation delivers the next wave once the current one is through its gate and bake time${autoStart ? ", and starts the rollout once it's approved" : ""}. It stops at the first refusal.`
    : "Auto-advance off";
  await log(db, r.id, actor.name, what, "info", null);
}

async function stopAutoAdvance(db: Db, r: { id: string; ref: string; organizationId: OrgId }, reason: string) {
  await db.update(rolloutAutomation).set({ stoppedReason: reason.slice(0, 1000), stoppedAt: new Date() }).where(eq(rolloutAutomation.rolloutId, r.id));
  await log(db, r.id, AUTOMATION_ACTOR.name, `Auto-advance stopped (rule auto-advance): ${reason}. Turn it on again once this is resolved.`, "breaking", null);
  await record(db, r.organizationId, "auto-advance", r.ref, `Stopped: ${reason}`, "skipped");
  await notify(db, r.organizationId, { type: "automation.stopped", title: `${r.ref}: auto-advance stopped`, text: reason, link: `/rollouts/${r.ref}`, rule: "auto-advance" });
}

/** The auto-advance job: for each opted-in rollout (any organization; each acts in its own), start (autoStart) or advance it when the rules and advance() allow. */
export async function autoAdvanceTick(db: Db, gitops: GitOpsDeps) {
  const rows = await db
    .select({ a: rolloutAutomation, r: rollouts })
    .from(rolloutAutomation)
    .innerJoin(rollouts, eq(rollouts.id, rolloutAutomation.rolloutId))
    .where(and(eq(rolloutAutomation.autoAdvance, true), isNull(rolloutAutomation.stoppedReason), inArray(rollouts.status, ["approved", "running"])))
    .orderBy(asc(rollouts.createdAt));
  const out = { started: 0, advanced: 0, stopped: 0 };
  const paused = await pausedOrgs(db, "auto-advance");
  for (const { a, r } of rows) {
    if (paused.has(r.organizationId)) continue;
    const failed = r.status === "running" ? await db.select({ id: rolloutTargets.id }).from(rolloutTargets).where(and(eq(rolloutTargets.rolloutId, r.id), eq(rolloutTargets.wave, r.currentWave), eq(rolloutTargets.status, "failed"))) : [];
    // Keep current never auto-advances past a wave with held targets: stop and say so (for every rollout, advance refuses held waves too).
    if (r.status === "running" && (r.plan as { keepCurrent?: unknown }).keepCurrent) {
      const held = await db.select({ id: rolloutTargets.id }).from(rolloutTargets).where(and(eq(rolloutTargets.rolloutId, r.id), eq(rolloutTargets.wave, r.currentWave), eq(rolloutTargets.status, "held")));
      if (held.length) {
        await stopAutoAdvance(db, r, `${held.length} ${held.length === 1 ? "cluster is" : "clusters are"} held in wave ${r.currentWave}: keep-current doesn't advance past held clusters`);
        out.stopped++;
        continue;
      }
    }
    const action = autoAdvanceAction({ status: r.status, autoAdvance: a.autoAdvance, autoStart: a.autoStart, stoppedReason: a.stoppedReason, failedInWave: failed.length });
    if (action.act === "none") continue;
    if (action.act === "stop") {
      await stopAutoAdvance(db, r, action.reason);
      out.stopped++;
      continue;
    }
    try {
      await advance(db, r.organizationId, gitops, r.ref, AUTOMATION_ACTOR);
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      // advance() refreshes health first: the rollout may have just finished, or paused itself on its failure budget
      // (which notifies on its own). Neither is a refusal to record.
      const [after] = await db.select({ status: rollouts.status }).from(rollouts).where(eq(rollouts.id, r.id));
      if (after && after.status !== r.status) continue;
      const kind = classifyAdvanceRefusal(err.message);
      if (kind === "stop") {
        await stopAutoAdvance(db, r, err.message);
        out.stopped++;
      }
      continue;
    }
    const [now] = await db.select({ currentWave: rollouts.currentWave }).from(rollouts).where(eq(rollouts.id, r.id));
    const message =
      action.act === "start"
        ? `Started wave 1: approvals complete and auto-start was set by ${a.updatedBy}`
        : `Delivered wave ${now?.currentWave}: wave ${r.currentWave} was through its gate and bake time (auto-advance set by ${a.updatedBy})`;
    await log(db, r.id, AUTOMATION_ACTOR.name, `${message}. Rule: ${action.act === "start" ? "auto-start" : "auto-advance"}.`, "info", null);
    await record(db, r.organizationId, action.act === "start" ? "auto-start" : "auto-advance", r.ref, message);
    if (action.act === "start") out.started++;
    else out.advanced++;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Promotion proposals

/**
 * The promotion job: for each chart and each pipeline stage with a promotion
 * policy, the newest version healthy in the stage's source environment whose
 * evidence is now met becomes a PLANNED rollout for the stage's clusters still
 * on older versions, once per (version, stage). It always needs at least one
 * human approval. Locks, freezes and policies that refuse it make it skip
 * (and try again next run). One pass per organization.
 */
export async function promotionTick(db: Db, now = new Date()) {
  const out = { proposed: 0 };
  for (const orgId of await organizationsFor(db, "promotions")) out.proposed += (await promotionTickFor(db, orgId, now)).proposed;
  return out;
}

async function promotionTickFor(db: Db, orgId: OrgId, now: Date) {
  const pipeline = await loadPipeline(db, orgId);
  const stages = pipeline.map((s) => ({ name: s.name, from: s.promotion ? promotionSource(pipeline, s.name) : null })).filter((s): s is { name: string; from: string } => !!s.from);
  const out = { proposed: 0 };
  if (!stages.length) return out;
  const envs = [...new Set(stages.flatMap((s) => [s.name, s.from]))];
  const observed = await db
    .select({ chart: observedReleases.chart, version: observedReleases.version, status: observedReleases.status, environment: clusters.environment })
    .from(observedReleases)
    .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
    .where(and(inOrgFleet(orgId), inArray(clusters.environment, envs)));
  const chartNames = [...new Set(observed.map((o) => o.chart))];
  if (!chartNames.length) return out;
  const catalog = await db
    .select({ chartId: charts.id, chart: charts.name, versionId: chartVersions.id, version: chartVersions.version })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(charts.organizationId, orgId), inArray(charts.name, chartNames), ne(chartVersions.status, "draft"), eq(charts.archived, false)));
  // A chart name can exist under several sources; each is its own catalog entry.
  const chartIds = [...new Set(catalog.map((c) => c.chartId))];
  for (const chartId of chartIds) {
    const versions = catalog.filter((c) => c.chartId === chartId);
    const name = versions[0]!.chart;
    const ids = new Map(versions.map((v) => [v.version, v.versionId]));
    for (const stage of stages) {
      const healthy = observed.filter((o) => o.chart === name && o.environment === stage.from && healthyStatus(o.status) && ids.has(o.version)).map((o) => o.version);
      const running = observed.filter((o) => o.chart === name && o.environment === stage.name).map((o) => o.version);
      const candidate = promotionCandidate(healthy, running);
      if (!candidate) continue;
      const versionId = ids.get(candidate)!;
      const key = `promotion:${versionId}:${stage.name}`;
      if (await hasMark(db, key)) continue;
      const evidence = await promotionEvidence(db, orgId, chartId, versionId, stage.name, now);
      if (!evidence.allowed) continue;
      try {
        const { ref } = await createRollout(db, orgId, { chartId, toVersionId: versionId, slice: { environment: stage.name } }, AUTOMATION_ACTOR, { minApprovals: 1 });
        await markOnce(db, key, ref);
        const r = await rolloutByRef(db, orgId, ref);
        const why = `${name} ${candidate} met ${stage.name}'s promotion policy: healthy on ${evidence.qualified} of ${evidence.needed} required ${stage.from} ${evidence.needed === 1 ? "cluster" : "clusters"}${evidence.policy?.minHours ? ` for ${evidence.policy.minHours} h` : ""}`;
        await log(db, r.id, AUTOMATION_ACTOR.name, `Proposed by automation (rule promotion): ${why}. People approve it as usual.`, "info", null);
        await record(db, orgId, "promotion", ref, `Proposed ${name} ${candidate} for ${stage.name}: ${why}`);
        out.proposed++;
      } catch (err) {
        // Locks, freezes, policies and "nothing to roll out" refuse with CONFLICT: skip, try again next run.
        if (err instanceof DomainError && (err.code === "CONFLICT" || err.code === "NOT_FOUND")) continue;
        await record(db, orgId, "promotion", `${name} ${candidate} → ${stage.name}`, (err as Error).message, "failed");
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Source sync (classic Helm repos and OCI registries)

export const DEFAULT_SYNC_MINUTES = 360;
const MAX_IMPORTS_PER_CHART = 5;
const SYNCED_KINDS = ["helm_repo", "oci", "git"] as const;

/** The organization's Helm repo, OCI and Git sources, with their sync settings. */
export async function listSourceSync(db: Db, orgId: OrgId) {
  const rows = await db
    .select({ s: chartSources, sync: sourceSync })
    .from(chartSources)
    .leftJoin(sourceSync, eq(sourceSync.sourceId, chartSources.id))
    .where(and(eq(chartSources.organizationId, orgId), inArray(chartSources.kind, [...SYNCED_KINDS]), isNotNull(chartSources.url)))
    .orderBy(asc(chartSources.name));
  const counts = rows.length ? await db.select({ sourceId: charts.sourceId, name: charts.name }).from(charts).where(inArray(charts.sourceId, rows.map((r) => r.s.id))) : [];
  return rows.map(({ s, sync }) => ({
    id: s.id,
    name: s.name,
    kind: s.kind as (typeof SYNCED_KINDS)[number],
    url: s.url!,
    /** The source secret's name (never its content). */
    credentialsRef: s.credentialsRef,
    git: s.kind === "git" ? { ref: s.options.ref ?? "", path: s.options.path ?? "", auth: s.options.auth ?? "none", lastCommit: s.options.lastCommit || null, refusal: s.options.refusal || null } : null,
    charts: counts.filter((c) => c.sourceId === s.id).map((c) => c.name).sort(),
    enabled: sync?.enabled ?? true,
    intervalMinutes: sync?.intervalMinutes ?? DEFAULT_SYNC_MINUTES,
    versionRange: sync?.versionRange ?? null,
    lastRunAt: sync?.lastRunAt?.toISOString() ?? null,
    lastResult: sync?.lastResult ?? null,
    lastError: sync?.lastError ?? null,
  }));
}

export async function saveSourceSync(db: Db, orgId: OrgId, sourceId: string, input: { enabled: boolean; intervalMinutes: number; versionRange: string | null }, actor: Actor) {
  const [s] = await db
    .select({ id: chartSources.id, kind: chartSources.kind })
    .from(chartSources)
    .where(and(eq(chartSources.id, sourceId), eq(chartSources.organizationId, orgId)));
  if (!s || !(SYNCED_KINDS as readonly string[]).includes(s.kind)) throw new DomainError("NOT_FOUND", "Helm repo, OCI or Git source not found");
  const range = input.versionRange?.trim() || null;
  if (range && !isRange(range)) throw new DomainError("CONFLICT", `${range} isn't a SemVer range (e.g. ">=1.2.0 <2.0.0" or "~1.4")`);
  if (input.intervalMinutes < 15) throw new DomainError("CONFLICT", "Sync at most every 15 minutes");
  const values = { enabled: input.enabled, intervalMinutes: input.intervalMinutes, versionRange: range, updatedBy: actor.name };
  await db.insert(sourceSync).values({ sourceId, ...values }).onConflictDoUpdate({ target: sourceSync.sourceId, set: values });
}


/**
 * The source sync job: each due Helm repo source's index.yaml is fetched (with
 * helm-repo.ts timeouts and caps, and the source secret's credentials for the
 * repo's own host when it names one), each chart of a due OCI source has its
 * tags listed (oci-import.ts, with the organization's registry credentials),
 * and each due Git source has its ref resolved (git-source.ts: a moved ref
 * whose Chart.yaml version changed is imported; the same version with other
 * files is refused); versions newer than the newest in the catalog are
 * imported, within the source's range, into the source's organization. New
 * versions notify that organization's channels.
 */
type SyncOpts = { fetch?: FetchLike; oci?: OciDeps; sources?: SourceDeps; now?: Date };

export async function sourceSyncTick(db: Db, blobs: BlobStore, opts: SyncOpts = {}) {
  const out = { sources: 0, imported: 0, failed: 0 };
  for (const orgId of await organizationsFor(db, "source-sync")) {
    const o = await sourceSyncTickFor(db, orgId, blobs, opts);
    out.sources += o.sources;
    out.imported += o.imported;
    out.failed += o.failed;
  }
  return out;
}

async function sourceSyncTickFor(db: Db, orgId: OrgId, blobs: BlobStore, opts: SyncOpts) {
  const now = opts.now ?? new Date();
  const out = { sources: 0, imported: 0, failed: 0 };
  const sources: SourceDeps = { ...opts.sources, fetch: opts.fetch ?? opts.sources?.fetch };
  for (const src of await listSourceSync(db, orgId)) {
    if (!src.enabled || !src.charts.length || !isDue(src.lastRunAt ? new Date(src.lastRunAt) : null, src.intervalMinutes, now)) continue;
    out.sources++;
    const imported: string[] = [];
    const problems: string[] = [];
    let note: string | null = null;
    const announce = async (res: ImportOutcome) => {
      imported.push(`${res.name} ${res.version}`);
      await record(db, orgId, "source-sync", `${res.name} ${res.version}`, `Imported from ${src.name}${src.versionRange ? ` (range ${src.versionRange})` : ""}`);
      await notify(db, orgId, {
        type: "chart.version_published",
        title: `${res.name} ${res.version} imported from ${src.name}`,
        text: `Source sync found a new version${res.crds.length ? `; ${res.crds.length} CRDs, worst change ${worstSeverity(res.crds.map((c) => c.severity))}` : ""}.`,
        link: `/charts/${res.chartId}/versions/${res.chartVersionId}`,
        rule: "source-sync",
        data: { chart: res.name, version: res.version, source: src.name },
      });
      // Keep current: plan per chart × environment under its policy (keep-current.ts); never fails the sync.
      await keepCurrentOnNewVersion(db, orgId, { chartId: res.chartId, trigger: { kind: "source-sync", text: `source sync imported ${res.name} ${res.version} from ${src.url}` } });
    };
    try {
      if (src.kind === "git") {
        const res = await syncGitSource(db, orgId, blobs, sources, src.id, { versionRange: src.versionRange });
        if (res.imported) await announce(res.imported);
        else note = res.result;
      } else {
        const auth = src.kind === "helm_repo" && src.credentialsRef ? await helmRepoAuth(sources, orgId, src.credentialsRef, src.url) : null;
        const index = src.kind === "helm_repo" ? await fetchRepoIndex(src.url, sources.fetch, auth) : null;
        const oci = opts.oci ?? {};
        const ours = await db
          .select({ id: charts.id, name: charts.name })
          .from(charts)
          .where(and(eq(charts.organizationId, orgId), eq(charts.sourceId, src.id)));
        for (const chart of ours) {
          let upstream: { version: string; deprecated?: boolean }[];
          if (index) upstream = index.entries?.[chart.name] ?? [];
          else {
            try {
              upstream = await sourceChartVersions(db, orgId, oci, src.url, chart.name);
            } catch (err) {
              problems.push(`${chart.name}: ${(err as Error).message}`);
              continue;
            }
          }
          const have = await db.select({ version: chartVersions.version }).from(chartVersions).where(eq(chartVersions.chartId, chart.id));
          const picks = versionsToSync(have.map((h) => h.version), upstream, { range: src.versionRange, max: MAX_IMPORTS_PER_CHART });
          for (const version of picks) {
            try {
              const res = index
                ? await importFromHelmRepo(db, orgId, blobs, { repoUrl: src.url, chart: chart.name, version }, sources.fetch, sources)
                : await importFromOci(db, orgId, blobs, oci, { ref: `${src.url}/${chart.name}`, version });
              if (res.created) await announce(res);
            } catch (err) {
              problems.push(`${chart.name} ${version}: ${(err as Error).message}`);
            }
          }
        }
      }
    } catch (err) {
      problems.push((err as Error).message);
    }
    const lastError = problems.length ? problems.join("; ").slice(0, 2000) : null;
    const lastResult = imported.length ? `Imported ${imported.join(", ")}` : problems.length ? "Failed" : (note ?? "Up to date");
    await db
      .insert(sourceSync)
      .values({ sourceId: src.id, lastRunAt: now, lastResult, lastError })
      .onConflictDoUpdate({ target: sourceSync.sourceId, set: { lastRunAt: now, lastResult, lastError } });
    await db.update(chartSources).set({ lastSyncedAt: now }).where(eq(chartSources.id, src.id));
    out.imported += imported.length;
    if (problems.length) {
      out.failed++;
      if (await markOnce(db, `sync-failed:${src.id}`)) {
        await record(db, orgId, "source-sync", src.name, lastError!, "failed");
        await notify(db, orgId, { type: "automation.stopped", title: `Source sync failed: ${src.name}`, text: lastError!, link: "/settings/automation", rule: "source-sync" });
      }
    } else {
      await db.delete(automationMarks).where(eq(automationMarks.key, `sync-failed:${src.id}`));
    }
  }
  return out;
}


const worstSeverity = (s: string[]) => (s.includes("breaking") ? "breaking" : s.includes("warning") ? "warning" : "safe");

// ---------------------------------------------------------------------------
// Chart publishing: notification and auto-publish

export async function getChartAutomation(db: Db, orgId: OrgId, chartId: string) {
  await chartInOrg(db, orgId, chartId);
  const [row] = await db.select().from(chartAutomation).where(eq(chartAutomation.chartId, chartId));
  return { autoPublishRegistryIds: row?.autoPublishRegistryIds ?? [], updatedBy: row?.updatedBy ?? null };
}

export async function setChartAutomation(db: Db, orgId: OrgId, chartId: string, input: { autoPublishRegistryIds: string[] }, actor: Actor) {
  const chart = await chartInOrg(db, orgId, chartId);
  if (chart.sourceId) throw new DomainError("CONFLICT", "Auto-publish is for charts authored in Charthouse");
  const ids = [...new Set(input.autoPublishRegistryIds)];
  if (ids.length) {
    const known = await db
      .select({ id: ociRegistries.id })
      .from(ociRegistries)
      .where(and(eq(ociRegistries.organizationId, orgId), inArray(ociRegistries.id, ids)));
    if (known.length !== ids.length) throw new DomainError("NOT_FOUND", "Registry not found");
  }
  const values = { autoPublishRegistryIds: ids, updatedBy: actor.name };
  await db.insert(chartAutomation).values({ chartId, ...values }).onConflictDoUpdate({ target: chartAutomation.chartId, set: values });
}

/**
 * After publishDraft created a version: notify, then push it to the chart's
 * auto-publish registries. Failures are recorded and notified; they never
 * undo or block the publish. Never throws.
 *
 * `autoPublish: false` (the publisher may not push to registries: a member;
 * registries.publish is owner/admin) skips the pushes and records why, so an
 * owner or admin can publish it from the version page.
 */
export async function chartVersionPublished(db: Db, orgId: OrgId, blobs: BlobStore, oci: OciDeps, input: { chartVersionId: string; by: string; autoPublish: boolean }) {
  try {
    const [v] = await db
      .select({ chartId: charts.id, chart: charts.name, version: chartVersions.version })
      .from(chartVersions)
      .innerJoin(charts, eq(charts.id, chartVersions.chartId))
      .where(and(eq(chartVersions.id, input.chartVersionId), eq(charts.organizationId, orgId)));
    if (!v) return;
    await notify(db, orgId, {
      type: "chart.version_published",
      title: `${v.chart} ${v.version} published`,
      text: `${input.by} published ${v.chart} ${v.version} in Charthouse.`,
      link: `/charts/${v.chartId}/versions/${input.chartVersionId}`,
      data: { chart: v.chart, version: v.version },
    });
    await keepCurrentOnNewVersion(db, orgId, { chartId: v.chartId, trigger: { kind: "publish", text: `${input.by} published ${v.chart} ${v.version} in Charthouse` } });
    const { autoPublishRegistryIds } = await getChartAutomation(db, orgId, v.chartId);
    for (const registryId of autoPublishRegistryIds) {
      const [reg] = await db
        .select({ name: ociRegistries.name })
        .from(ociRegistries)
        .where(and(eq(ociRegistries.id, registryId), eq(ociRegistries.organizationId, orgId)));
      const subject = `${v.chart} ${v.version} → ${reg?.name ?? registryId}`;
      if (!input.autoPublish) {
        await record(db, orgId, "auto-publish", subject, `Not pushed: ${input.by} published it as a member, and pushing to registries needs the owner or admin role. An owner or admin can publish it from the version page.`, "skipped");
        continue;
      }
      try {
        const out = await publishChartVersion(db, orgId, blobs, oci, { chartVersionId: input.chartVersionId, registryId, publishedBy: AUTOMATION_ACTOR.name });
        await record(db, orgId, "auto-publish", subject, `Pushed ${out.ref} (${out.digest.slice(0, 19)}…)${out.existed ? ", already there" : ""}`);
      } catch (err) {
        const message = (err as Error).message;
        await record(db, orgId, "auto-publish", subject, message, "failed");
        await notify(db, orgId, { type: "automation.stopped", title: `Auto-publish failed: ${subject}`, text: `${message}. Publish it from the version page once fixed.`, link: `/charts/${v.chartId}/versions/${input.chartVersionId}`, rule: "auto-publish" });
      }
    }
  } catch (err) {
    console.error("[automation] chart published", err);
  }
}

// ---------------------------------------------------------------------------
// Policy violations

/**
 * The violations job: notify each new fleet policy violation once (grouped per chart, to the chart's
 * organization); a resolved one can notify again if it comes back.
 */
export async function violationsTick(db: Db, now = new Date()) {
  const all: (Awaited<ReturnType<typeof policyViolations>>[number] & { orgId: OrgId })[] = [];
  for (const orgId of await organizationsFor(db, "policy-violations")) for (const v of await policyViolations(db, orgId, now)) all.push({ ...v, orgId });
  const keyOf = (v: (typeof all)[number]) => `violation:${v.clusterId}:${v.namespace}/${v.release}:${v.rule}:${v.version}`;
  const fresh: typeof all = [];
  for (const v of all) if (await markOnce(db, keyOf(v), v.message)) fresh.push(v);
  // Forget resolved ones (marks are keyed by cluster id, so one pass covers every organization).
  const current = new Set(all.map(keyOf));
  const marked = await db.select({ key: automationMarks.key }).from(automationMarks).where(like(automationMarks.key, "violation:%"));
  const gone = marked.map((m) => m.key).filter((k) => !current.has(k));
  if (gone.length) await db.delete(automationMarks).where(inArray(automationMarks.key, gone));
  for (const chartId of [...new Set(fresh.map((v) => v.chartId))]) {
    const mine = fresh.filter((v) => v.chartId === chartId);
    const chart = mine[0]!.chart;
    await notify(db, mine[0]!.orgId, {
      type: "policy.violation",
      title: `${mine.length} new fleet policy ${mine.length === 1 ? "violation" : "violations"}: ${chart}`,
      text: mine.slice(0, 10).map((v) => `${v.cluster} ${v.namespace}/${v.release} ${v.version}: ${v.message}`).join("\n") + (mine.length > 10 ? `\n…and ${mine.length - 10} more` : ""),
      link: `/charts/${mine[0]!.chartId}?tab=policy`,
      data: { chart, count: mine.length },
    });
  }
  return { violations: all.length, new: fresh.length };
}

// ---------------------------------------------------------------------------
// Jobs (state written by apps/api/src/jobs.ts)

/** Every job, with this organization's switch (installation-level jobs can't be switched per organization). */
export async function listJobs(db: Db, orgId: OrgId) {
  const rows = await db.select().from(jobState).orderBy(asc(jobState.name));
  const out = [];
  for (const j of rows) {
    const installation = INSTALLATION_JOBS.has(j.name);
    out.push({
      name: j.name,
      description: installation ? `${j.description} (installation-wide)` : j.description,
      intervalSeconds: j.intervalSeconds,
      enabled: j.enabled && (installation || (await jobEnabledFor(db, orgId, j.name))),
      nextRunAt: j.nextRunAt.toISOString(),
      lastStartedAt: j.lastStartedAt?.toISOString() ?? null,
      lastFinishedAt: j.lastFinishedAt?.toISOString() ?? null,
      lastStatus: j.lastStatus,
      lastMessage: j.lastMessage,
      updatedBy: j.updatedBy,
      updatedAt: j.updatedAt.toISOString(),
    });
  }
  return out;
}

/** Turn a job on or off for this organization only. */
export async function setJobEnabled(db: Db, orgId: OrgId, name: string, enabled: boolean, actor: Actor) {
  const [job] = await db.select({ name: jobState.name }).from(jobState).where(eq(jobState.name, name));
  if (!job) throw new DomainError("NOT_FOUND", `Job ${name} not found`);
  if (INSTALLATION_JOBS.has(name)) throw new DomainError("CONFLICT", `${name} runs for the whole installation and can't be paused per organization`);
  await setJobEnabledFor(db, orgId, name, enabled, actor.name);
}

/** Ask for a run on the next tick (whichever replica holds the job's lock runs it). */
export async function runJobSoon(db: Db, name: string, actor: Actor) {
  const done = await db.update(jobState).set({ nextRunAt: new Date(), updatedBy: actor.name }).where(eq(jobState.name, name)).returning({ name: jobState.name });
  if (!done.length) throw new DomainError("NOT_FOUND", `Job ${name} not found`);
}

/** The organization's rollouts with automation turned on, for the automation page. */
/** `visible` (scope.ts): only rollouts with a target the caller sees. */
export async function automatedRollouts(db: Db, orgId: OrgId, visible?: Visible) {
  const rows = await db
    .select({ a: rolloutAutomation, ref: rollouts.ref, status: rollouts.status, chart: charts.name, version: chartVersions.version })
    .from(rolloutAutomation)
    .innerJoin(rollouts, eq(rollouts.id, rolloutAutomation.rolloutId))
    .innerJoin(charts, eq(charts.id, rollouts.chartId))
    .innerJoin(chartVersions, eq(chartVersions.id, rollouts.toVersionId))
    .where(and(eq(rollouts.organizationId, orgId), eq(rolloutAutomation.autoAdvance, true), inArray(rollouts.status, ["planned", "approved", "running", "paused"]), rolloutSeen(db, visible)))
    .orderBy(desc(rollouts.createdAt));
  return rows.map(({ a, ...r }) => ({ ...r, autoStart: a.autoStart, stoppedReason: a.stoppedReason, updatedBy: a.updatedBy }));
}
