/**
 * The Issues inbox: what's wrong across the organization, derived on read
 * from data Charthouse already has, ranked by core/issues, with the triage
 * state people set (assignee, acknowledged, snoozed) kept in `issue_states`.
 *
 * Kinds and their stable keys:
 *   crd_drift          drift:<clusterId>:<crd>              live CRD behind its chart, or modified by hand
 *   release_drift      release-drift:<clusterId>:<ns>/<name>  a release moved away from what Charthouse delivered (not snoozed, not Track only)
 *   rollout_failed     rollout-failed:<rolloutId>:<wave>     failed targets in a running/paused rollout's wave
 *   rollout_paused     rollout-paused:<rolloutId>            paused by a person or by the failure budget
 *   agent_silent       silent:<clusterId>                    no agent report for over an hour (or never)
 *   policy_violation   policy:<chartId>:<rule>               clusters running versions a chart's policy rules out
 *   command_failed     command:<commandId>                   the latest signed command for a target failed or expired (7 days)
 *   automation_failed  image-watch:<watchId> | source-sync:<sourceId>
 *   rendered_check     rendered:<rolloutId>:<clusterId>      removed/unserved APIs, ownership conflicts, missing CRDs
 *   vulnerability      vuln:<cve>                            known or likely exploited CVEs running in the fleet
 *   exception_expiring exception-expiring:<exceptionId>     an accepted misconfiguration expires within 7 days (not snoozable)
 *   agent_version_skew agent-version:<clusterId>:<version>  the agent is >1 minor version behind the hub, or newer (core/version)
 *
 * Listing records when each issue was first seen (an `issue_states` row) and
 * removes the rows of issues that no longer derive, so a recurrence is new.
 */
import { expiringAcceptances } from "./exceptions";
import { fleetVulnerabilities } from "./scanning";
import { compareIssues, effectiveStatus, isProduction, issueSeverity, nextSteps, priorityRaisedBy, SILENT_AFTER_MS, type IssueFacts, type IssueKind, type IssueSeverity, type IssueStatus } from "@charthouse/core/issues";
import { ageDays, byDateDesc, haystack, runListFilter, type ListFilter } from "@charthouse/core/list-filter";
import { ISSUES } from "@charthouse/core/list-pages";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, desc, eq, gte, inArray, isNotNull, notInArray, sql } from "drizzle-orm";

import { loadState, type Driver } from "./clusters";
import { driftRows, visibleInIssues } from "./release-drift";
import { driftKindsText } from "@charthouse/core/release-drift";
import { unverifiedRunning } from "./signatures";
import { DomainError } from "./errors";
import { agentSkew, hubVersion } from "./version";
import { policyViolations } from "./policies";
import { publishRealtime } from "./realtime";
import type { RenderedChecks } from "./rendered-checks";
import { inOrgFleet, sees, type OrgId, type Visible } from "./scope";

const { clusters, rollouts, rolloutTargets, rolloutEvents, charts, chartVersions, agentCommands, imageWatches, imageWatchEvents, sourceSync, chartSources, issueStates, member, user } = schema;

const DAY = 24 * 60 * 60 * 1000;
/** Failed or expired commands older than this are history, not issues. */
const COMMAND_WINDOW_MS = 7 * DAY;
/** The longest snooze. */
export const MAX_SNOOZE_MS = 90 * DAY;

export type IssueCluster = { id: string; name: string; environment: string | null; driver: Driver };

/** An issue as derived, before triage state. */
export type DerivedIssue = {
  key: string;
  kind: IssueKind;
  facts: IssueFacts;
  title: string;
  summary: string;
  resource: { label: string; href: string };
  clusters: IssueCluster[];
  /** When the data says it started, if it says; otherwise the first listing counts. */
  startedAt: Date | null;
  /** When it goes away by itself. */
  resolves: string;
  action?: { label: string; href: string } | null;
  /** Vulnerability issues: what the fix actions are built from (core/cve-actions). */
  vulnerability?: { cve: string; fix: { chartId: string; chart: string; version: string; chartVersionId: string } | null; fixedIn: string | null; sources: { kind: "running" | "pre-deploy" | "in-cluster"; chart: string | null; chartId: string | null; version: string | null; chartVersionId: string | null; images: string[] }[] } | null;
  /**
   * Issues whose text lists or counts their clusters: what it's rebuilt from for a caller who sees only some of
   * them (scopeIssues). Snapshots stored before this field existed lack it; scoped readers then derive afresh.
   */
  parts?: IssueParts;
};

type IssueParts =
  | { kind: "policy_violation"; chart: string; ruleText: string; message: string }
  | { kind: "rollout_failed"; ref: string; label: string; wave: number; targets: { clusterId: string; note: string | null }[] }
  | { kind: "rollout_paused"; ref: string; label: string; wave: number; auto: boolean; failedIds: string[] }
  /** The cluster an acceptance is for, even when it's no longer registered (then `clusters` is empty). */
  | { kind: "exception_expiring"; clusterId: string | null };

export type Issue = {
  key: string;
  kind: IssueKind;
  severity: IssueSeverity;
  status: IssueStatus;
  title: string;
  summary: string;
  resource: { label: string; href: string };
  clusters: IssueCluster[];
  environments: string[];
  drivers: Driver[];
  firstSeenAt: string;
  assignee: { id: string; name: string } | null;
  snoozedUntil: string | null;
  note: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
  steps: string[];
  irreversible: string | null;
  resolves: string;
  /** A one-click next step, when there is an obvious one (e.g. the rollout that fixes a CVE). */
  action: { label: string; href: string } | null;
  /** Vulnerabilities: the scanner's severity and what raised the issue's priority above it (core priorityRaisedBy). */
  scanner: { severity: "critical" | "high" | "medium" | "low" | "unknown"; raisedBy: string[] } | null;
  vulnerability: DerivedIssue["vulnerability"] | null;
};

export type IssueFilter = {
  severity?: IssueSeverity[];
  kind?: IssueKind;
  /** active (default): open and acknowledged, snoozed hidden until the snooze runs out. */
  status?: "active" | IssueStatus | "all";
  assignee?: "me" | "unassigned";
  environment?: string;
  q?: string;
  /** The shared list filter (core/list-pages ISSUES); replaces `status` (its status facet decides). */
  list?: ListFilter;
};

export type Actor = { id: string; name: string };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const names = (cs: { name: string }[], max = 3) => (cs.length <= max ? cs.map((c) => c.name).join(", ") : `${cs.slice(0, max).map((c) => c.name).join(", ")} and ${cs.length - max} more`);

function duration(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}

const anyProd = (cs: IssueCluster[]) => cs.some((c) => isProduction(c.environment));

/** The fleet vulnerabilities that raise issues. */
const VULN_ISSUE_FILTER = { exploited: true, limit: 100 } as const;
type FleetVulnRow = Awaited<ReturnType<typeof fleetVulnerabilities>>["rows"][number];

/** A vulnerability issue from a fleetVulnerabilities row (null when it runs on none of the clusters `ref` knows). */
function vulnIssue(v: FleetVulnRow, ref: (id: string) => IssueCluster | undefined): DerivedIssue | null {
  const cs = v.clusterIds.map(ref).filter((c): c is IssueCluster => !!c);
  if (!cs.length) return null;
  const runningSrc = v.sources.find((x) => x.kind === "running");
  const fromChart = runningSrc ?? v.sources.find((x) => x.kind === "pre-deploy");
  const inCluster = v.sources.some((x) => x.kind === "in-cluster");
  const where = runningSrc
    ? `${runningSrc.chart}${runningSrc.images[0] ? ` (${runningSrc.images[0]})` : ""}`
    : fromChart
      ? `${fromChart.chart} ${fromChart.version}`
      : (v.sources[0]?.chart ?? "an in-cluster workload");
  return {
    key: `vuln:${v.cve}`,
    kind: "vulnerability",
    facts: { kind: "vulnerability", production: anyProd(cs), kev: v.kev, severity: v.severity, fix: v.fix ? { chart: v.fix.chart, version: v.fix.version } : null, inCluster, epss: v.epss },
    title: `${v.kev ? "Known exploited" : "Likely exploited"} ${v.cve} in ${where}`,
    summary: [v.pkg && `${v.pkg}${v.installed ? ` ${v.installed}` : ""}`, v.title, v.epss !== null && `EPSS ${Math.round(v.epss * 100)}%`].filter(Boolean).join(" · "),
    resource: runningSrc?.chart
      ? { label: where, href: `/vulnerabilities?chart=${encodeURIComponent(runningSrc.chart)}` }
      : fromChart?.chartVersionId && fromChart.chartId
        ? { label: where, href: `/charts/${fromChart.chartId}/versions/${fromChart.chartVersionId}?view=security` }
        : { label: "Vulnerabilities", href: "/vulnerabilities" },
    clusters: cs,
    startedAt: null,
    resolves: "Resolves when no cluster runs an affected image or version, or when it's marked not affected.",
    action: v.fix ? { label: `Plan rollout of ${v.fix.chart} ${v.fix.version}`, href: `/rollouts/new?chart=${v.fix.chartId}&to=${v.fix.chartVersionId}` } : null,
    vulnerability: { cve: v.cve, fix: v.fix, fixedIn: v.fixedIn, sources: v.sources.map((s) => ({ kind: s.kind, chart: s.chart, chartId: s.chartId, version: s.version, chartVersionId: s.chartVersionId, images: s.images })) },
  };
}

// ---------------------------------------------------------------------------
// Derivation

/** Every issue in the organization right now, unranked and without triage state. */
export async function deriveIssues(db: Db, orgId: OrgId, now = new Date()): Promise<DerivedIssue[]> {
  const clusterRows = await db.select().from(clusters).where(inOrgFleet(orgId)).orderBy(asc(clusters.name));
  const byId = new Map<string, IssueCluster>(clusterRows.map((c) => [c.id, { id: c.id, name: c.name, environment: c.environment, driver: c.driver }]));
  const ref = (id: string) => byId.get(id);
  const out: DerivedIssue[] = [];

  // CRD drift: behind (Helm skipped the CRD upgrade) or modified (matches no revision).
  for (const { c, state } of await loadState(db, orgId, clusterRows)) {
    const cl = ref(c.id)!;
    for (const x of state.crdsOut) {
      if (x.drift !== "behind" && x.drift !== "modified") continue;
      const owner = x.owner ? `${x.owner.r.chart} ${x.owner.r.version}` : "its chart";
      out.push({
        key: `drift:${c.id}:${x.c.name}`,
        kind: "crd_drift",
        facts: { kind: "crd_drift", production: isProduction(c.environment), drift: x.drift },
        title: x.drift === "behind" ? `CRD ${x.c.name} behind its chart on ${c.name}` : `CRD ${x.c.name} modified live on ${c.name}`,
        summary:
          x.drift === "behind"
            ? `The live spec matches an older revision than ${owner} ships: Helm never upgrades CRDs, so this one was skipped.`
            : `The live spec matches no revision Charthouse has of ${owner}: edited by hand, or applied by something else.`,
        resource: { label: x.c.name, href: `/crds/${encodeURIComponent(x.c.name)}` },
        clusters: [cl],
        startedAt: null,
        resolves: "Resolves when the cluster's agent reports the CRD in sync with its chart.",
      });
    }
  }

  // Release drift (release-drift.ts): not snoozed, and not on clusters that only track it.
  for (const d of await driftRows(db, orgId, undefined, undefined, now, { crds: false })) {
    if (!visibleInIssues(d)) continue;
    const cl = ref(d.clusterId);
    if (!cl) continue;
    out.push({
      key: `release-drift:${d.clusterId}:${d.namespace}/${d.name}`,
      kind: "release_drift",
      facts: { kind: "release_drift", production: isProduction(d.environment), drift: d.severity, driftKinds: d.kinds },
      title: `${d.name} drifted on ${d.cluster}: ${driftKindsText(d.kinds)}`,
      summary: d.findings.map((f) => f.detail).join(" "),
      resource: { label: `${d.namespace}/${d.name}`, href: `/drift?panel=${encodeURIComponent(`drift:${d.key}`)}` },
      clusters: [cl],
      startedAt: new Date(d.since),
      resolves: "Resolves when the release is back to what Charthouse delivered (restored, or accepted as the new baseline), or when it's snoozed.",
      action: { label: "Review drift", href: `/drift?panel=${encodeURIComponent(`drift:${d.key}`)}` },
    });
  }

  // Rollouts that are still in flight: failed waves, pauses, rendered-check holds.
  const active = await db
    .select({ r: rollouts, chart: charts.name, version: chartVersions.version })
    .from(rollouts)
    .innerJoin(charts, eq(charts.id, rollouts.chartId))
    .innerJoin(chartVersions, eq(chartVersions.id, rollouts.toVersionId))
    .where(and(eq(rollouts.organizationId, orgId), inArray(rollouts.status, ["planned", "approved", "running", "paused"])));
  const ids = active.map((a) => a.r.id);
  const [targets, pauses] = ids.length
    ? await Promise.all([
        db.select().from(rolloutTargets).where(inArray(rolloutTargets.rolloutId, ids)),
        db
          .select()
          .from(rolloutEvents)
          .where(and(inArray(rolloutEvents.rolloutId, ids), inArray(rolloutEvents.kind, ["paused", "auto_paused"])))
          .orderBy(desc(rolloutEvents.createdAt)),
      ])
    : [[], []];

  for (const { r, chart, version } of active) {
    const label = `${chart} ${version}`;
    const resource = { label: r.ref, href: `/rollouts/${r.ref}` };
    const mine = targets.filter((t) => t.rolloutId === r.id);
    const failed = mine.filter((t) => t.status === "failed");
    const pause = r.status === "paused" ? pauses.find((e) => e.rolloutId === r.id) : undefined;
    const auto = pause?.kind === "auto_paused";

    if (r.status === "paused") {
      const cs = mine.map((t) => ref(t.clusterId)).filter((c): c is IssueCluster => !!c);
      const failedCs = failed.map((t) => ref(t.clusterId)).filter((c): c is IssueCluster => !!c);
      out.push({
        key: `rollout-paused:${r.id}`,
        kind: "rollout_paused",
        facts: { kind: "rollout_paused", production: anyProd(cs), auto },
        title: `Rollout ${r.ref} ${auto ? "auto-paused" : "paused"}${anyProd(cs) ? " in production" : ""}`,
        summary: [`${label}, wave ${r.currentWave}.`, pause?.message, failedCs.length ? `Failed: ${names(failedCs)}.` : null].filter(Boolean).join(" "),
        resource,
        clusters: cs,
        startedAt: pause?.createdAt ?? r.updatedAt,
        resolves: "Resolves when the rollout is resumed or aborted.",
        parts: { kind: "rollout_paused", ref: r.ref, label, wave: r.currentWave, auto, failedIds: failed.map((t) => t.clusterId) },
      });
    }

    // An auto-pause already carries its failed clusters.
    if ((r.status === "running" || r.status === "paused") && !auto) {
      const waves = [...new Set(failed.map((t) => t.wave))].sort((a, b) => a - b);
      for (const wave of waves) {
        const inWave = failed.filter((t) => t.wave === wave);
        const cs = inWave.map((t) => ref(t.clusterId)).filter((c): c is IssueCluster => !!c);
        const notes = inWave.map((t) => t.note).filter(Boolean);
        out.push({
          key: `rollout-failed:${r.id}:${wave}`,
          kind: "rollout_failed",
          facts: { kind: "rollout_failed", production: anyProd(cs), failedTargets: inWave.length },
          title: `Rollout ${r.ref} failed on ${plural(cs.length, "cluster")} in wave ${wave}`,
          summary: `${label} on ${names(cs)}.${notes.length ? ` ${notes[0]}` : ""}`,
          resource,
          clusters: cs,
          startedAt: new Date(Math.max(...inWave.map((t) => t.updatedAt.getTime()))),
          resolves: "Resolves when the failed clusters report healthy, the wave is reverted, or the rollout ends.",
          parts: { kind: "rollout_failed", ref: r.ref, label, wave, targets: inWave.map((t) => ({ clusterId: t.clusterId, note: t.note ?? null })) },
        });
      }
    }

    const checks = (r.plan as { renderedChecks?: RenderedChecks | null }).renderedChecks;
    for (const chk of checks?.clusters ?? []) {
      const removed = chk.removedApis.filter((a) => a.removed);
      const missing = chk.dependencies.filter((d) => !d.installed);
      if (!removed.length && !chk.conflicts.length && !chk.unservedApis.length && !missing.length) continue;
      const cl = ref(chk.clusterId);
      if (!cl) continue;
      const details = [
        ...removed.map((a) => `${a.kind}/${a.name} uses ${a.apiVersion}, removed in Kubernetes ${a.removedIn}${a.replacement ? ` (use ${a.replacement})` : ""}`),
        ...chk.conflicts.map((c) => `${c.kind} ${c.namespace ? `${c.namespace}/` : ""}${c.name} is also rendered by ${c.release}`),
        ...chk.unservedApis.map((a) => `${a.apiVersion} (${a.kind}/${a.name}) isn't served`),
        ...missing.map((d) => `needs ${d.crd} from ${d.chart}`),
      ];
      out.push({
        key: `rendered:${r.id}:${chk.clusterId}`,
        kind: "rendered_check",
        facts: { kind: "rendered_check", production: isProduction(cl.environment), removedApis: removed.length, conflicts: chk.conflicts.length, unservedApis: chk.unservedApis.length, missingDependencies: missing.length },
        title: removed.length
          ? `${label} uses APIs ${cl.name} no longer serves`
          : chk.conflicts.length
            ? `${label} conflicts with another release on ${cl.name}`
            : `${label} needs APIs ${cl.name} doesn't serve`,
        summary: `${details.slice(0, 3).join("; ")}${details.length > 3 ? `; and ${details.length - 3} more` : ""}. Rollout ${r.ref}.`,
        resource,
        clusters: [cl],
        startedAt: r.createdAt,
        resolves: "Resolves when the rollout is re-planned without the problem, or ends.",
      });
    }
  }

  // Silent agents.
  for (const c of clusterRows) {
    const silentMs = c.lastSeenAt ? now.getTime() - c.lastSeenAt.getTime() : null;
    if (silentMs !== null && silentMs <= SILENT_AFTER_MS) continue;
    const cl = ref(c.id)!;
    out.push({
      key: `silent:${c.id}`,
      kind: "agent_silent",
      facts: { kind: "agent_silent", production: isProduction(c.environment), silentMs },
      title: silentMs === null ? `Agent on ${c.name} has never reported` : `Agent on ${c.name} silent for ${duration(silentMs)}`,
      summary: c.lastSeenAt ? `Last report ${c.lastSeenAt.toISOString()}. Health, drift and direct deliveries for this cluster are on hold.` : "Registered, but no agent has reported with its token yet.",
      resource: { label: c.name, href: `/fleet/${c.id}` },
      clusters: [cl],
      startedAt: c.lastSeenAt ? new Date(c.lastSeenAt.getTime() + SILENT_AFTER_MS) : c.createdAt,
      resolves: "Resolves on the agent's next report.",
    });
  }

  // Agent/hub version skew (core/version): more than one minor behind, or newer than the hub. Dev builds never count.
  const hub = hubVersion();
  for (const c of clusterRows) {
    if (!c.agentVersion || !c.lastSeenAt) continue;
    const skew = agentSkew(c.agentVersion, hub);
    if (!skew.flagged || (skew.status !== "outdated" && skew.status !== "ahead")) continue;
    out.push({
      key: `agent-version:${c.id}:${c.agentVersion}`,
      kind: "agent_version_skew",
      facts: { kind: "agent_version_skew", production: isProduction(c.environment), skew: skew.status },
      title: skew.status === "ahead" ? `Agent on ${c.name} is newer than Charthouse (${c.agentVersion} > ${hub})` : `Agent on ${c.name} is out of date (${c.agentVersion}, hub ${hub})`,
      summary: skew.message,
      resource: { label: c.name, href: `/fleet/${c.id}` },
      clusters: [ref(c.id)!],
      startedAt: null,
      resolves: "Resolves when the agent reports a version within one minor of the hub's (and not newer).",
    });
  }

  // Policy violations, one issue per chart and rule.
  const RULE: Record<string, string> = { blocked: "blocks", not_allowed: "doesn't allow", eol: "marks end of life", skew: "says are too far behind" };
  const violations = await policyViolations(db, orgId, now);
  const groups = new Map<string, typeof violations>();
  for (const v of violations) groups.set(`${v.chartId}:${v.rule}`, [...(groups.get(`${v.chartId}:${v.rule}`) ?? []), v]);
  for (const [k, vs] of groups) {
    const first = vs[0]!;
    const cs = [...new Map(vs.map((v) => [v.clusterId, ref(v.clusterId)])).values()].filter((c): c is IssueCluster => !!c);
    out.push({
      key: `policy:${k}`,
      kind: "policy_violation",
      facts: { kind: "policy_violation", production: anyProd(cs), rule: first.rule },
      title: `${plural(cs.length, "cluster")} run ${first.chart} versions its policy ${RULE[first.rule] ?? "rules out"}`,
      summary: `${first.message} · ${names(cs)}`,
      resource: { label: first.chart, href: `/charts/${first.chartId}?tab=policy` },
      clusters: cs,
      startedAt: null,
      resolves: "Resolves when every listed cluster runs a version the policy allows, or the policy changes.",
      parts: { kind: "policy_violation", chart: first.chart, ruleText: RULE[first.rule] ?? "rules out", message: first.message },
    });
  }

  // Signed commands: the latest per cluster, target, kind and purpose, when it failed or expired.
  const cmds = await db
    .select({ cmd: agentCommands, rolloutRef: rollouts.ref })
    .from(agentCommands)
    .leftJoin(rollouts, eq(rollouts.id, agentCommands.rolloutId))
    .where(and(eq(agentCommands.organizationId, orgId), gte(agentCommands.createdAt, new Date(now.getTime() - COMMAND_WINDOW_MS))))
    .orderBy(desc(agentCommands.createdAt));
  const latest = new Map<string, (typeof cmds)[number]>();
  for (const row of cmds) {
    const k = `${row.cmd.clusterId}:${row.cmd.targetId ?? "-"}:${row.cmd.kind}:${row.cmd.purpose}`;
    if (!latest.has(k)) latest.set(k, row);
  }
  for (const { cmd, rolloutRef } of latest.values()) {
    if (cmd.status !== "failed" && cmd.status !== "expired") continue;
    const cl = ref(cmd.clusterId);
    if (!cl) continue;
    const why = cmd.status === "expired" ? "The agent didn't run it before it expired." : (cmd.result?.message ?? cmd.result?.stderrTail?.split("\n").filter(Boolean).at(-1) ?? "The agent reported a failure.");
    out.push({
      key: `command:${cmd.id}`,
      kind: "command_failed",
      facts: { kind: "command_failed", production: isProduction(cl.environment), status: cmd.status },
      title: `${cmd.summary} ${cmd.status} on ${cl.name}`,
      summary: `${why}${rolloutRef ? ` Rollout ${rolloutRef}.` : ""}`,
      resource: { label: `${cl.name} commands`, href: `/fleet/${cl.id}/commands` },
      clusters: [cl],
      startedAt: cmd.finishedAt ?? cmd.createdAt,
      resolves: "Resolves when a newer command for the same change succeeds, or after 7 days.",
    });
  }

  // Automation: image watches whose last event failed, Helm repo syncs with an error.
  const watches = await db
    .select({ id: imageWatches.id, repository: imageWatches.repository, chartId: charts.id, chart: charts.name })
    .from(imageWatches)
    .innerJoin(charts, eq(charts.id, imageWatches.chartId))
    .where(and(eq(charts.organizationId, orgId), eq(imageWatches.enabled, true)));
  if (watches.length) {
    const last = await db
      .selectDistinctOn([imageWatchEvents.watchId], { watchId: imageWatchEvents.watchId, result: imageWatchEvents.result, message: imageWatchEvents.message, at: imageWatchEvents.at })
      .from(imageWatchEvents)
      .where(inArray(imageWatchEvents.watchId, watches.map((w) => w.id)))
      .orderBy(imageWatchEvents.watchId, desc(imageWatchEvents.at));
    for (const w of watches) {
      const e = last.find((x) => x.watchId === w.id);
      if (e?.result !== "failed") continue;
      out.push({
        key: `image-watch:${w.id}`,
        kind: "automation_failed",
        facts: { kind: "automation_failed", source: "image_watch" },
        title: `Image watch ${w.repository} failing for ${w.chart}`,
        summary: e.message,
        resource: { label: w.chart, href: `/charts/${w.chartId}?tab=images` },
        clusters: [],
        startedAt: e.at,
        resolves: "Resolves on the watch's next successful check.",
      });
    }
  }
  const syncs = await db
    .select({ sourceId: sourceSync.sourceId, name: chartSources.name, lastError: sourceSync.lastError, lastRunAt: sourceSync.lastRunAt })
    .from(sourceSync)
    .innerJoin(chartSources, eq(chartSources.id, sourceSync.sourceId))
    .where(and(eq(chartSources.organizationId, orgId), eq(sourceSync.enabled, true), isNotNull(sourceSync.lastError)));
  for (const s of syncs) {
    out.push({
      key: `source-sync:${s.sourceId}`,
      kind: "automation_failed",
      facts: { kind: "automation_failed", source: "source_sync" },
      title: `Helm repo sync failing: ${s.name}`,
      summary: s.lastError!,
      resource: { label: "Automation", href: "/settings/automation" },
      clusters: [],
      startedAt: s.lastRunAt,
      resolves: "Resolves on the next sync that imports without errors.",
    });
  }

  // Vulnerabilities: CVEs running in the fleet that are known exploited (KEV) or likely to be (EPSS ≥ 10%).
  // KEV/EPSS come from the images releases actually run first (fleetVulnerabilities' "running" source), then
  // chart defaults for releases whose running images aren't known yet, then Trivy Operator.
  // "Not affected" decisions hide them, the same as on the Vulnerabilities page.
  for (const v of (await fleetVulnerabilities(db, orgId, VULN_ISSUE_FILTER)).rows) {
    const issue = vulnIssue(v, ref);
    if (issue) out.push(issue);
  }

  // Accepted misconfigurations (exceptions.ts) that expire within 7 days and still cover something: then the
  // finding fails again and can hold rollouts. Renewing, revoking or fixing it resolves the issue.
  for (const e of await expiringAcceptances(db, orgId, now)) {
    const cluster = e.covers.cluster ? ref(e.covers.cluster.id) : undefined;
    const expires = new Date(e.expiresAt);
    const days = Math.max(0, Math.ceil((expires.getTime() - now.getTime()) / DAY));
    const href = `/misconfigurations?accepted=1&panel=${encodeURIComponent(`exception:${e.id}`)}`;
    out.push({
      key: `exception-expiring:${e.id}`,
      kind: "exception_expiring",
      facts: { kind: "exception_expiring", production: e.production, severity: e.severity },
      title: `Acceptance expires ${days === 0 ? "today" : `in ${plural(days, "day")}`}: ${e.title} on ${e.covers.label}`,
      summary: `${e.reason}${e.approvedBy && !e.soloOwner ? ` · approved by ${e.approvedBy}` : ""} · accepted by ${e.requestedBy}`,
      resource: { label: "Accepted findings", href },
      clusters: cluster ? [cluster] : [],
      startedAt: new Date(expires.getTime() - 7 * DAY),
      resolves: "Resolves when it's renewed, revoked, or the finding is fixed. Snooze is off for these: the expiry is the snooze.",
      action: { label: "Renew or revoke", href },
      parts: { kind: "exception_expiring", clusterId: e.covers.cluster?.id ?? null },
    });
  }

  // Signatures (signatures.ts): an image that isn't verified (or excepted) running where they're required.
  for (const u of await unverifiedRunning(db, orgId, now)) {
    const cl = ref(u.clusterId);
    if (!cl) continue;
    const what = u.status === "untrusted" ? "signed by no trusted signer" : u.status === "unsigned" ? "unsigned" : "not verified";
    const href = `/images?panel=${encodeURIComponent(`image:${u.digest}`)}`;
    out.push({
      key: `unsigned-image:${u.digest}:${u.clusterId}`,
      kind: "unsigned_image",
      facts: { kind: "unsigned_image", production: isProduction(cl.environment), status: u.status },
      title: `${u.display} runs ${what} on ${cl.name}`,
      summary: `${u.environment} requires verified signatures · ${u.releases.slice(0, 3).join(", ")}${u.releases.length > 3 ? ` and ${u.releases.length - 3} more` : ""}${u.error ? ` · ${u.error}` : ""}`,
      resource: { label: u.display, href },
      clusters: [cl],
      startedAt: null,
      resolves: "Resolves when the image is verified (signed by a trusted signer), excepted for this environment, or no longer runs here.",
      action: { label: "Open image", href },
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// The cache (issue_cache): deriving reads every source, so readers that run often take a recent snapshot

export const ISSUE_CACHE_JOB = "issue-cache";
/** Readers (badge, search, Overview, Issues page) use a snapshot up to this old. */
export const ISSUE_CACHE_FRESH_MS = 2 * 60_000;
/** The issue-cache job re-derives every organization at least this often. */
export const ISSUE_CACHE_REFRESH_MS = 60_000;
/** A snapshot marked dirty (realtime.markIssuesDirty) is re-derived at most this often per organization. */
export const ISSUE_CACHE_COALESCE_MS = 10_000;

const { issueCache, organization } = schema;
type CacheRow = typeof issueCache.$inferSelect;
type StoredIssue = Omit<DerivedIssue, "startedAt"> & { startedAt: string | null };

/** Usable: at most `maxAgeMs` old (and not from the future), and if marked dirty, re-derived within the coalescing window. */
function usable(row: CacheRow, now: Date, maxAgeMs: number): boolean {
  const age = now.getTime() - row.computedAt.getTime();
  if (age < 0 || age > maxAgeMs) return false;
  const dirty = !!row.dirtyAt && row.dirtyAt.getTime() >= row.computedAt.getTime();
  return !dirty || age < ISSUE_CACHE_COALESCE_MS;
}

const revive = (rows: unknown[]): DerivedIssue[] => (rows as StoredIssue[]).map((d) => ({ ...d, startedAt: d.startedAt ? new Date(d.startedAt) : null }));

/** Derive the organization's issues now and store them as its snapshot. */
export async function refreshIssueCache(db: Db, orgId: OrgId, now = new Date()): Promise<DerivedIssue[]> {
  const derived = await deriveIssues(db, orgId, now);
  const stored: StoredIssue[] = derived.map((d) => ({ ...d, startedAt: d.startedAt?.toISOString() ?? null }));
  await db
    .insert(issueCache)
    .values({ organizationId: orgId, issues: stored, computedAt: now, dirtyAt: null })
    .onConflictDoUpdate({
      target: issueCache.organizationId,
      // A change marked while this derived stays marked (it may not be in this snapshot).
      set: { issues: stored, computedAt: now, dirtyAt: sql`case when ${issueCache.dirtyAt} > ${now.toISOString()}::timestamptz then ${issueCache.dirtyAt} else null end` },
    });
  return derived;
}

/**
 * The organization's derived issues from its snapshot when that's usable (see `usable`), otherwise derived now
 * (and stored). `maxAgeMs` 0 always derives. Triage state isn't in the snapshot: callers apply issue_states.
 */
export async function cachedIssues(db: Db, orgId: OrgId, now = new Date(), maxAgeMs = ISSUE_CACHE_FRESH_MS): Promise<DerivedIssue[]> {
  if (maxAgeMs > 0) {
    const [row] = await db.select().from(issueCache).where(eq(issueCache.organizationId, orgId));
    if (row && usable(row, now, maxAgeMs)) return revive(row.issues);
  }
  return refreshIssueCache(db, orgId, now);
}

/**
 * The issue-cache job (runs every tick): re-derive each organization whose snapshot is missing, older than
 * ISSUE_CACHE_REFRESH_MS, or marked dirty and not re-derived in the last ISSUE_CACHE_COALESCE_MS.
 */
export async function issueCacheTick(db: Db, now = new Date()): Promise<{ organizations: number; refreshed: number; failed: number }> {
  const orgs = await db.select({ id: organization.id, computedAt: issueCache.computedAt, dirtyAt: issueCache.dirtyAt }).from(organization).leftJoin(issueCache, eq(issueCache.organizationId, organization.id));
  let refreshed = 0;
  let failed = 0;
  for (const o of orgs) {
    const due =
      !o.computedAt ||
      now.getTime() - o.computedAt.getTime() >= ISSUE_CACHE_REFRESH_MS ||
      now.getTime() < o.computedAt.getTime() ||
      (!!o.dirtyAt && o.dirtyAt.getTime() >= o.computedAt.getTime() && now.getTime() - o.computedAt.getTime() >= ISSUE_CACHE_COALESCE_MS);
    if (!due) continue;
    try {
      await refreshIssueCache(db, o.id as OrgId, now);
      refreshed++;
    } catch (err) {
      failed++;
      console.error(`[issues] cache refresh failed for ${o.id}`, err);
    }
  }
  return { organizations: orgs.length, refreshed, failed };
}

/** Options for readers that may take the snapshot: `maxAgeMs` (default 0: derive now). */
export type IssueReadOptions = { maxAgeMs?: number };

// ---------------------------------------------------------------------------
// Visibility: the snapshot holds the whole organization's issues; readers scoped to some clusters trim at read

/** Kinds whose text lists or counts their clusters (rebuilt from `parts` when trimmed). */
const LISTS_CLUSTERS = new Set<IssueKind>(["policy_violation", "rollout_failed", "rollout_paused"]);

/** An issue with its clusters trimmed to `cs` (a non-empty subset), and the text, counts and production flag built from them. */
function trimmed(d: DerivedIssue, cs: IssueCluster[]): DerivedIssue {
  const p = d.parts;
  const ids = new Set(cs.map((c) => c.id));
  const prod = anyProd(cs);
  switch (p?.kind) {
    case "policy_violation":
      return { ...d, clusters: cs, facts: { ...(d.facts as Extract<IssueFacts, { kind: "policy_violation" }>), production: prod }, title: `${plural(cs.length, "cluster")} run ${p.chart} versions its policy ${p.ruleText}`, summary: `${p.message} · ${names(cs)}` };
    case "rollout_failed": {
      const mine = p.targets.filter((t) => ids.has(t.clusterId));
      const note = mine.map((t) => t.note).find(Boolean);
      return { ...d, clusters: cs, facts: { kind: "rollout_failed", production: prod, failedTargets: mine.length }, title: `Rollout ${p.ref} failed on ${plural(cs.length, "cluster")} in wave ${p.wave}`, summary: `${p.label} on ${names(cs)}.${note ? ` ${note}` : ""}` };
    }
    case "rollout_paused": {
      // The pause message is left out: it may count or name clusters outside the caller's view.
      const failedCs = cs.filter((c) => p.failedIds.includes(c.id));
      return {
        ...d,
        clusters: cs,
        facts: { kind: "rollout_paused", production: prod, auto: p.auto },
        title: `Rollout ${p.ref} ${p.auto ? "auto-paused" : "paused"}${prod ? " in production" : ""}`,
        summary: [`${p.label}, wave ${p.wave}.`, failedCs.length ? `Failed: ${names(failedCs)}.` : null].filter(Boolean).join(" "),
      };
    }
  }
  return { ...d, clusters: cs };
}

/**
 * The organization's derived issues (`derived`, what triage state syncs against) and the ones the caller sees
 * (`visible`, scope.ts): issues on at least one visible cluster, trimmed to those clusters; issues about no
 * cluster (automation, chart- or image-wide acceptances) stay. Vulnerability issues are rebuilt from the
 * vulnerabilities on visible clusters, so their sources never name what runs elsewhere. `visible` null: all.
 */
export async function readIssues(db: Db, orgId: OrgId, now: Date, maxAgeMs: number, visible: Visible | undefined): Promise<{ derived: DerivedIssue[]; seen: DerivedIssue[] }> {
  let derived = await cachedIssues(db, orgId, now, maxAgeMs);
  if (!visible) return { derived, seen: derived };
  // A snapshot from before `parts` existed can't be trimmed safely: derive afresh.
  if (derived.some((d) => LISTS_CLUSTERS.has(d.kind) && !d.parts)) derived = await refreshIssueCache(db, orgId, now);
  const vulns = derived.some((d) => d.kind === "vulnerability") ? new Map((await fleetVulnerabilities(db, orgId, VULN_ISSUE_FILTER, visible)).rows.map((v) => [`vuln:${v.cve}`, v])) : new Map<string, FleetVulnRow>();
  const seen: DerivedIssue[] = [];
  for (const d of derived) {
    if (!d.clusters.length) {
      if (d.parts?.kind !== "exception_expiring" || !d.parts.clusterId || sees(visible, d.parts.clusterId)) seen.push(d);
      continue;
    }
    const cs = d.clusters.filter((c) => sees(visible, c.id));
    if (!cs.length) continue;
    if (d.kind === "vulnerability") {
      const v = vulns.get(d.key);
      const issue = v ? vulnIssue(v, (id) => cs.find((c) => c.id === id)) : null;
      if (issue) seen.push(issue);
      continue;
    }
    seen.push(cs.length === d.clusters.length ? d : trimmed(d, cs));
  }
  return { derived, seen };
}

// ---------------------------------------------------------------------------
// Triage state

type StateRow = typeof issueStates.$inferSelect;
const DRIVER_ORDER: Driver[] = ["flux", "argocd", "helm", "managed"];

async function loadStates(db: Db, orgId: OrgId) {
  const rows = await db.select({ s: issueStates, assigneeName: user.name }).from(issueStates).leftJoin(user, eq(user.id, issueStates.assigneeId)).where(eq(issueStates.organizationId, orgId));
  return new Map(rows.map((r) => [r.s.issueKey, { ...r.s, assigneeName: r.assigneeName }]));
}

/** Remember first sightings of new issues; forget issues that no longer derive. */
async function syncStates(db: Db, orgId: OrgId, derived: DerivedIssue[], states: Map<string, StateRow>, now: Date) {
  const fresh = derived.filter((d) => !states.has(d.key));
  if (fresh.length) {
    await db
      .insert(issueStates)
      .values(fresh.map((d) => ({ organizationId: orgId, issueKey: d.key, firstSeenAt: d.startedAt && d.startedAt < now ? d.startedAt : now })))
      .onConflictDoNothing();
  }
  const keys = derived.map((d) => d.key);
  const current = new Set(keys);
  const stale = [...states.keys()].filter((k) => !current.has(k));
  if (stale.length) {
    await db.delete(issueStates).where(and(eq(issueStates.organizationId, orgId), inArray(issueStates.issueKey, stale), keys.length ? notInArray(issueStates.issueKey, keys) : undefined));
  }
}

function toIssue(d: DerivedIssue, s: (StateRow & { assigneeName: string | null }) | undefined, now: Date): Issue {
  const drivers = DRIVER_ORDER.filter((x) => d.clusters.some((c) => c.driver === x));
  const { steps, irreversible } = nextSteps(d.facts, drivers);
  const status = effectiveStatus(s, now);
  return {
    key: d.key,
    kind: d.kind,
    severity: issueSeverity(d.facts),
    status,
    title: d.title,
    summary: d.summary,
    resource: d.resource,
    clusters: d.clusters,
    environments: [...new Set(d.clusters.map((c) => c.environment).filter((e): e is string => !!e))].sort(),
    drivers,
    firstSeenAt: (s?.firstSeenAt ?? (d.startedAt && d.startedAt < now ? d.startedAt : now)).toISOString(),
    assignee: s?.assigneeId ? { id: s.assigneeId, name: s.assigneeName ?? "Unknown" } : null,
    snoozedUntil: status === "snoozed" && s?.snoozedUntil ? s.snoozedUntil.toISOString() : null,
    note: s?.note ?? null,
    updatedBy: s?.updatedBy ?? null,
    updatedAt: s?.updatedBy ? s.updatedAt.toISOString() : null,
    steps,
    irreversible,
    resolves: d.resolves,
    action: d.action ?? null,
    scanner: d.facts.kind === "vulnerability" ? { severity: d.facts.severity, raisedBy: priorityRaisedBy(d.facts) } : null,
    vulnerability: d.vulnerability ?? null,
  };
}

async function members(db: Db, orgId: OrgId) {
  return db.select({ id: user.id, name: user.name }).from(member).innerJoin(user, eq(user.id, member.userId)).where(eq(member.organizationId, orgId)).orderBy(asc(user.name));
}

const isActive = (i: Issue) => i.status !== "snoozed";

/** The ranked inbox, filtered, with the totals the filter chips show and the members issues can be assigned to. */
/**
 * `visible` (scope.ts): only the issues on clusters the caller sees, trimmed to them (readIssues); totals, facets
 * and environments are over those. Triage state still syncs against every issue of the organization.
 */
export async function listIssues(db: Db, orgId: OrgId, viewer: { userId: string }, filter: IssueFilter = {}, now = new Date(), opts: IssueReadOptions = {}, visible?: Visible) {
  const { derived, seen } = await readIssues(db, orgId, now, opts.maxAgeMs ?? 0, visible);
  const states = await loadStates(db, orgId);
  await syncStates(db, orgId, derived, states, now);
  const rankable = (i: Issue) => ({ key: i.key, severity: i.severity, status: i.status, clusters: i.clusters.length, firstSeenAt: i.firstSeenAt });
  const all = seen.map((d) => toIssue(d, states.get(d.key), now)).sort((a, b) => compareIssues(rankable(a), rankable(b)));

  const status = filter.list ? "all" : (filter.status ?? "active");
  const q = filter.q?.trim().toLowerCase();
  const narrowed = all.filter(
    (i) =>
      (status === "all" || (status === "active" ? isActive(i) : i.status === status)) &&
      (!filter.severity?.length || filter.severity.includes(i.severity)) &&
      (!filter.kind || i.kind === filter.kind) &&
      (!filter.assignee || (filter.assignee === "me" ? i.assignee?.id === viewer.userId : !i.assignee)) &&
      (!filter.environment || i.environments.includes(filter.environment)) &&
      (!q || [i.title, i.summary, i.key, i.resource.label, ...i.clusters.map((c) => c.name)].some((s) => s.toLowerCase().includes(q))),
  );
  const listed = filter.list ? filterIssues(narrowed, filter.list, viewer.userId, all, now) : null;
  const issues = listed ? listed.rows : narrowed;
  return {
    issues,
    matching: issues.length,
    facets: listed?.facets ?? {},
    groups: null,
    totals: {
      active: all.filter(isActive).length,
      open: all.filter((i) => i.status === "open").length,
      acknowledged: all.filter((i) => i.status === "acknowledged").length,
      snoozed: all.filter((i) => i.status === "snoozed").length,
      mine: all.filter((i) => isActive(i) && i.assignee?.id === viewer.userId).length,
      all: all.length,
    },
    environments: [...new Set(all.flatMap((i) => i.environments))].sort(),
    members: await members(db, orgId),
  };
}

/** What raised a vulnerability's priority, without the number ("EPSS 73%" → "EPSS"). */
const raisedKind = (s: string) => (s.startsWith("EPSS") ? "EPSS" : s);

/** The Issues page's facets, search and sorts (core/list-pages ISSUES). Cluster and owner values are ids, labelled with names. */
export function filterIssues(rows: Issue[], list: ListFilter, viewerId: string, all: Issue[], now: Date) {
  const clusterNames = new Map(all.flatMap((i) => i.clusters.map((c) => [c.id, c.name] as const)));
  const ownerNames = new Map(all.flatMap((i) => (i.assignee ? [[i.assignee.id, i.assignee.name] as const] : [])));
  const rank = new Map(rows.map((r, i) => [r, i]));
  const charts = (i: Issue) => {
    const fromSources = i.vulnerability?.sources.filter((s) => s.kind !== "in-cluster" && s.chart).map((s) => s.chart!) ?? [];
    const fromResource = i.resource.href.startsWith("/charts/") ? [i.resource.label] : [];
    return [...new Set([...fromSources, ...fromResource])];
  };
  return runListFilter(
    rows,
    ISSUES,
    {
      text: (i) => haystack(i.title, i.summary, i.key, i.resource.label, i.clusters.map((c) => c.name)),
      facets: {
        severity: (i) => i.severity,
        status: (i) => i.status,
        mine: (i) => i.assignee?.id === viewerId,
        kind: (i) => i.kind,
        cluster: (i) => i.clusters.map((c) => c.id),
        env: (i) => i.environments,
        chart: charts,
        owner: (i) => i.assignee?.id ?? "unassigned",
        raised: (i) => (i.scanner?.raisedBy ?? []).map(raisedKind),
      },
      ranges: { age: (i) => ageDays(i.firstSeenAt, now.getTime()) },
      sorts: {
        priority: (a, b) => rank.get(a)! - rank.get(b)!,
        newest: byDateDesc((i) => i.firstSeenAt),
        oldest: (a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt),
      },
      labels: { cluster: (id) => clusterNames.get(id), owner: (id) => (id === "unassigned" ? "Unassigned" : ownerNames.get(id)) },
    },
    list,
  );
}

/** Active (not snoozed) issues by severity, for the sidebar badge (the API passes maxAgeMs: it reads the snapshot). `visible`: as listIssues. */
export async function issueCounts(db: Db, orgId: OrgId, now = new Date(), opts: IssueReadOptions = {}, visible?: Visible) {
  const { seen } = await readIssues(db, orgId, now, opts.maxAgeMs ?? 0, visible);
  const states = await loadStates(db, orgId);
  const counts: Record<IssueSeverity, number> & { total: number; byKind: Partial<Record<IssueKind, number>> } = { critical: 0, high: 0, medium: 0, low: 0, total: 0, byKind: {} };
  for (const d of seen) {
    if (effectiveStatus(states.get(d.key), now) === "snoozed") continue;
    counts[issueSeverity(d.facts)]++;
    counts.total++;
    counts.byKind[d.kind] = (counts.byKind[d.kind] ?? 0) + 1;
  }
  return counts;
}

/** The issue must derive now (in this organization); otherwise NOT_FOUND. */
async function requireIssue(db: Db, orgId: OrgId, key: string, now: Date) {
  const d = (await deriveIssues(db, orgId, now)).find((x) => x.key === key);
  if (!d) throw new DomainError("NOT_FOUND", "Issue not found (it may have resolved)");
  return d;
}

async function upsertState(db: Db, orgId: OrgId, d: DerivedIssue, set: Partial<Pick<StateRow, "status" | "assigneeId" | "snoozedUntil" | "note">>, actor: Actor, now: Date) {
  const values = { ...set, updatedBy: actor.name, updatedAt: now };
  await db
    .insert(issueStates)
    .values({ organizationId: orgId, issueKey: d.key, firstSeenAt: d.startedAt && d.startedAt < now ? d.startedAt : now, ...values })
    .onConflictDoUpdate({ target: [issueStates.organizationId, issueStates.issueKey], set: values });
  await publishRealtime(db, orgId, { type: "issues" });
}

/** Assign to a member of the organization (null unassigns). Anyone else is NOT_FOUND. */
export async function assignIssue(db: Db, orgId: OrgId, key: string, assigneeId: string | null, actor: Actor, now = new Date()) {
  const d = await requireIssue(db, orgId, key, now);
  if (assigneeId) {
    const [m] = await db
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.organizationId, orgId), eq(member.userId, assigneeId)));
    if (!m) throw new DomainError("NOT_FOUND", "Member not found");
  }
  await upsertState(db, orgId, d, { assigneeId }, actor, now);
}

/** Hide until `until` (in the future, at most 90 days out); then it's open again. */
export async function snoozeIssue(db: Db, orgId: OrgId, key: string, until: Date, note: string | null, actor: Actor, now = new Date()) {
  if (until.getTime() <= now.getTime()) throw new DomainError("CONFLICT", "Snooze until a time in the future");
  if (until.getTime() - now.getTime() > MAX_SNOOZE_MS) throw new DomainError("CONFLICT", "Snooze for at most 90 days");
  const d = await requireIssue(db, orgId, key, now);
  if (d.kind === "exception_expiring") throw new DomainError("CONFLICT", "Acceptance expiries can't be snoozed: the expiry is the snooze. Renew or revoke the acceptance instead");
  await upsertState(db, orgId, d, { status: "snoozed", snoozedUntil: until, ...(note !== null ? { note } : {}) }, actor, now);
}

export async function acknowledgeIssue(db: Db, orgId: OrgId, key: string, note: string | null, actor: Actor, now = new Date()) {
  const d = await requireIssue(db, orgId, key, now);
  await upsertState(db, orgId, d, { status: "acknowledged", snoozedUntil: null, ...(note !== null ? { note } : {}) }, actor, now);
}

/** Back to open: clears an acknowledgement or a snooze (the assignee stays). */
export async function reopenIssue(db: Db, orgId: OrgId, key: string, actor: Actor, now = new Date()) {
  const d = await requireIssue(db, orgId, key, now);
  await upsertState(db, orgId, d, { status: "open", snoozedUntil: null }, actor, now);
}
