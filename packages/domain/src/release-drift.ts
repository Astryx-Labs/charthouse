/**
 * Release drift (rules: packages/core/src/release-drift.ts; tables: packages/db/src/schema/drift.ts).
 *
 * Baseline: the newest last_known_good row of a (cluster, release), written when a Charthouse rollout (or an
 * adoption) turns healthy, or when a person accepts the live state. Releases without one aren't compared: they
 * belong to Adopt. A removal that reached the release since ends its baseline.
 *
 * recomputeClusterDrift runs after each agent report that changed something (clusters.ingestReport), after the
 * Git check job, and after every action; it keeps one release_drift row per drifting release. With today's agents
 * the hub detects version moves, Helm revisions moving on with no rollout behind them ("changed outside
 * Charthouse"), Argo CD OutOfSync, Helm releases stuck pending-* or failed, and Git hand edits. Values
 * fingerprints, object comparison and Flux status come from newer (Go) agents; until a cluster's agent sends them,
 * rows say which checks "need a newer agent". Ignore rules are applied here, to the field paths agents report.
 *
 * Actions (each with a reason and an audit entry; the API checks roles first):
 *   restore  a rollout back to the baseline version through the normal planner (restore mode: delivers even when
 *            the version is current, overwrites hand edits). Always needs an approval.
 *   accept   a new baseline row from the live state; GitOps version drift also plans a rollout so Git matches.
 *   snooze   hidden until a date, or until the drift state changes.
 *
 * Every read takes the caller's visible clusters (scope.ts); other organizations' clusters are NOT_FOUND.
 */
import { ROLE_LABEL, rolesWith, type Subject } from "@charthouse/core/access";
import { ACTIVE_STATUSES } from "@charthouse/core/locks";
import { runListFilter, haystack, type ListFilter } from "@charthouse/core/list-filter";
import { DRIFT } from "@charthouse/core/list-pages";
import {
  checksNeedingAgent,
  classifyReleaseDrift,
  crdDriftSeverity,
  driftRank,
  driftStateDigest,
  ignoreRuleProblem,
  overallSeverity,
  resolveDriftSettings,
  shortFingerprint,
  unignoredPaths,
  type AgentCheck,
  type DriftKind,
  type DriftResponse,
  type DriftSettings,
  type DriftSettingsRow,
  type DriftSeverity,
  type IgnoreRule,
  type ObjectDriftFacts,
} from "@charthouse/core/release-drift";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import { allows } from "./access";
import { recordAudit, type AuditActor } from "./audit";
import { loadState } from "./clusters";
import { DomainError } from "./errors";
import { readBaseFiles, type GitOpsDeps } from "./gitops";
import { sha256 } from "./handedits";
import { markIssuesDirty, publishRealtime } from "./realtime";
import { releaseKey } from "./release-key";
import { createRollout, type Authorize } from "./rollouts";
import { clusterInOrg, inVisibleFleet, type OrgId, type Visible } from "./scope";

const { clusters, observedReleases, lastKnownGood, releaseDrift, driftSettings, rollouts, rolloutTargets, charts, chartVersions, gitopsWrittenFiles, auditEvents } = schema;

type Cluster = typeof clusters.$inferSelect;
type LkgRow = typeof lastKnownGood.$inferSelect;
type Observed = typeof observedReleases.$inferSelect & { keyNs: string; keyName: string };

export const MAX_SNOOZE_DAYS = 90;
const RESTORABLE: DriftKind[] = ["version", "values", "outside", "git", "objects"];

export const driftKey = (clusterId: string, namespace: string, name: string) => `${clusterId}|${namespace}|${name}`;

// ---------------------------------------------------------------------------
// Settings

const rowOf = (r: typeof driftSettings.$inferSelect | undefined): DriftSettingsRow | null => (r ? { enabled: r.enabled, compareObjects: r.compareObjects, response: r.response, ignoreRules: r.ignoreRules } : null);

async function settingsRows(db: Db, orgId: OrgId, cs: Pick<Cluster, "id" | "environment">[]) {
  const ids = [...cs.map((c) => c.id), ...cs.map((c) => c.environment).filter((e): e is string => !!e)];
  const rows = ids.length ? await db.select().from(driftSettings).where(and(eq(driftSettings.organizationId, orgId), inArray(driftSettings.scopeId, ids))) : [];
  return {
    env: (e: string | null) => rowOf(rows.find((r) => r.scope === "environment" && r.scopeId === e)),
    cluster: (id: string) => rowOf(rows.find((r) => r.scope === "cluster" && r.scopeId === id)),
  };
}

const hasAgent = (c: Pick<Cluster, "agentTokenHash" | "lastSeenAt">) => !!c.agentTokenHash || !!c.lastSeenAt;

/** The settings in force for a cluster. */
export async function clusterDriftSettings(db: Db, c: Cluster): Promise<DriftSettings> {
  const s = await settingsRows(db, c.organizationId, [c]);
  return resolveDriftSettings(s.env(c.environment), s.cluster(c.id), hasAgent(c));
}

/** For the agent's report answer: whether to look, whether to compare objects, the custom ignore rules. */
export async function agentDriftConfig(db: Db, clusterId: string): Promise<{ enabled: boolean; compareObjects: boolean; ignoreRules: (IgnoreRule & { kind: string | null; namespace: string | null; label: string | null; note: string | null })[] } | null> {
  const [c] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
  if (!c) return null;
  const s = await clusterDriftSettings(db, c);
  return {
    enabled: s.enabled,
    compareObjects: s.compareObjects,
    ignoreRules: s.rules.filter((r) => r.source !== "builtin").slice(0, 200).map((r) => ({ id: r.id, path: r.path, kind: r.kind ?? null, namespace: r.namespace ?? null, label: r.label ?? null, note: r.note ?? null })),
  };
}

// ---------------------------------------------------------------------------
// Baselines and recomputation

/** The newest baseline per release key, with the versions delivered before it. */
function baselines(rows: LkgRow[]) {
  const out = new Map<string, { row: LkgRow; before: string[]; history: LkgRow[] }>();
  for (const r of [...rows].sort((a, b) => b.recordedAt.getTime() - a.recordedAt.getTime())) {
    const k = `${r.releaseNamespace}/${r.releaseName}`;
    const cur = out.get(k);
    if (!cur) out.set(k, { row: r, before: [], history: [r] });
    else {
      cur.history.push(r);
      if (r.version !== cur.row.version && !cur.before.includes(r.version)) cur.before.push(r.version);
    }
  }
  return out;
}

/** Field paths with the cluster's ignore rules applied (hub side: label rules need the object's labels, which only agents have). */
function applyIgnore(drift: ObjectDriftFacts | null | undefined, rules: IgnoreRule[]): ObjectDriftFacts | null {
  if (!drift) return null;
  return { truncated: drift.truncated, objects: drift.objects.map((o) => ({ ...o, fieldPaths: unignoredPaths(o.fieldPaths, o, rules) })).filter((o) => o.fieldPaths.length) };
}

type Computed = {
  key: string;
  obs: Observed;
  base: { row: LkgRow; before: string[]; history: LkgRow[] };
  findings: ReturnType<typeof classifyReleaseDrift>;
  needs: AgentCheck[];
  objects: ObjectDriftFacts | null;
};

async function computeCluster(db: Db, c: Cluster, settings: DriftSettings): Promise<Computed[]> {
  const obs = (await db
    .select({ o: observedReleases, keyNs: releaseKey.namespace, keyName: releaseKey.name })
    .from(observedReleases)
    .where(eq(observedReleases.clusterId, c.id))).map((x) => ({ ...x.o, keyNs: x.keyNs, keyName: x.keyName }));
  if (!obs.length) return [];
  const lkg = await db.select().from(lastKnownGood).where(eq(lastKnownGood.clusterId, c.id));
  const bases = baselines(lkg);
  // Charthouse changes on their way (proposed, queued or delivered unhealthy) and removals that reached a release.
  const targets = await db
    .select({ ns: rolloutTargets.releaseNamespace, name: rolloutTargets.releaseName, status: rolloutTargets.status, rolloutStatus: rollouts.status, kind: rollouts.kind, createdAt: rollouts.createdAt })
    .from(rolloutTargets)
    .innerJoin(rollouts, eq(rollouts.id, rolloutTargets.rolloutId))
    .where(eq(rolloutTargets.clusterId, c.id));
  const chartNames = new Map((await db.select({ id: charts.id, name: charts.name }).from(charts).where(eq(charts.organizationId, c.organizationId))).map((x) => [x.id, x.name]));
  const out: Computed[] = [];
  for (const o of obs) {
    // Argo CD Applications delivering to another cluster aren't this cluster's (planner rule); a key appears once.
    const k = `${o.keyNs}/${o.keyName}`;
    const base = bases.get(k);
    if (!base) continue;
    if (chartNames.get(base.row.chartId) !== o.chart) continue;
    const mine = targets.filter((t) => t.ns === o.keyNs && t.name === o.keyName);
    if (mine.some((t) => t.kind === "remove" && (t.status === "healthy" || t.status === "failed") && t.createdAt > base.row.recordedAt)) continue;
    if (out.some((x) => x.key === k)) continue;
    const inFlight = mine.some((t) => (ACTIVE_STATUSES as readonly string[]).includes(t.rolloutStatus) && (t.status === "delivered" || t.status === "failed"));
    const b = base.row;
    // Backfill the fingerprint when the agent starts sending them (or its token, so its key, changed) on the same revision.
    if (o.valuesFingerprint && b.valuesFingerprint !== o.valuesFingerprint && o.version === b.version && (o.revision ?? null) === (b.revision ?? null)) {
      await db.update(lastKnownGood).set({ valuesFingerprint: o.valuesFingerprint }).where(eq(lastKnownGood.id, b.id));
      b.valuesFingerprint = o.valuesFingerprint;
    }
    const objects = applyIgnore(o.objectDrift as ObjectDriftFacts | null, settings.rules);
    const input = {
      driver: c.driver,
      managedBy: o.managedBy,
      baseline: { version: b.version, valuesFingerprint: b.valuesFingerprint, revision: b.revision },
      deliveredBefore: base.before,
      rolloutInFlight: inFlight,
      compareObjects: settings.compareObjects,
      git: b.gitCheckedAt ? { paths: b.gitEditedPaths ?? [], versionChanged: b.gitVersionChanged } : null,
      live: {
        version: o.version,
        valuesFingerprint: o.valuesFingerprint,
        revision: o.revision,
        status: o.status,
        flux: o.flux,
        argo: o.argo ? { syncStatus: o.argo.syncStatus, automated: o.argo.automated } : null,
        argoOutOfSync: o.argoOutOfSync,
        objectDrift: objects ?? (o.objectDrift ? { objects: [] } : null),
      },
    };
    out.push({ key: k, obs: o, base, findings: classifyReleaseDrift(input), needs: checksNeedingAgent({ ...input, live: { ...input.live, objectDrift: o.objectDrift as ObjectDriftFacts | null } }), objects });
  }
  return out;
}

/**
 * Bring a cluster's release_drift rows up to date. A changed state ends a snooze; "Notify and plan a restore" drafts
 * a restore rollout (for approval, never applied without one) once per drift state. Returns whether anything changed.
 */
export async function recomputeClusterDrift(db: Db, clusterId: string, opts: { now?: Date; signal?: boolean } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  const [c] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
  if (!c) return false;
  const existing = await db.select().from(releaseDrift).where(eq(releaseDrift.clusterId, c.id));
  const settings = await clusterDriftSettings(db, c);
  const computed = c.deregisteredAt || !settings.enabled ? [] : await computeCluster(db, c, settings);
  let changed = false;
  const keep = new Set<string>();
  for (const x of computed) {
    const severity = overallSeverity(x.findings);
    if (!severity) continue;
    keep.add(x.key);
    const digest = driftStateDigest(x.findings);
    const prev = existing.find((e) => `${e.releaseNamespace}/${e.releaseName}` === x.key);
    const findings = x.findings.map((f) => ({ ...f, kind: f.kind as Exclude<DriftKind, "crd"> }));
    if (!prev) {
      await db.insert(releaseDrift).values({ organizationId: c.organizationId, clusterId: c.id, releaseNamespace: x.obs.keyNs, releaseName: x.obs.keyName, chart: x.obs.chart, managedBy: x.obs.managedBy, findings, severity, stateDigest: digest, since: now, changedAt: now, updatedAt: now });
      changed = true;
    } else if (prev.stateDigest !== digest) {
      const snoozeEnds = prev.snoozeDigest && prev.snoozeDigest !== digest;
      await db
        .update(releaseDrift)
        .set({ findings, severity, stateDigest: digest, changedAt: now, updatedAt: now, chart: x.obs.chart, ...(snoozeEnds ? { snoozedUntil: null, snoozeReason: null, snoozedBy: null, snoozeDigest: null } : {}) })
        .where(eq(releaseDrift.id, prev.id));
      changed = true;
    }
    const snoozed = prev?.snoozedUntil && prev.snoozedUntil > now && prev.snoozeDigest === digest;
    if (settings.response === "notify_and_plan" && !snoozed && prev?.restoreDigest !== digest && x.findings.some((f) => RESTORABLE.includes(f.kind))) {
      try {
        const { ref } = await planRestore(db, c, x, { id: "charthouse", name: "charthouse (drift response)" }, "drift response: notify and plan a restore");
        await db.update(releaseDrift).set({ restoreRef: ref, restoreDigest: digest }).where(and(eq(releaseDrift.clusterId, c.id), eq(releaseDrift.releaseNamespace, x.obs.keyNs), eq(releaseDrift.releaseName, x.obs.keyName)));
        await recordAudit(db, c.organizationId, {
          actor: { kind: "automation", label: "drift response" },
          action: "drift.restore",
          resourceType: "release",
          resourceId: driftKey(c.id, x.obs.keyNs, x.obs.keyName),
          resourceLabel: `${x.obs.keyNs}/${x.obs.keyName}`,
          summary: `Planned restore ${ref} of ${x.obs.keyNs}/${x.obs.keyName} on ${c.name} (drift response "Notify and plan a restore"; waits for approval)`,
          clusterId: c.id,
        });
      } catch (err) {
        // Can't plan (version not in the catalog, held, locked…): remember the state so it isn't retried every report.
        await db.update(releaseDrift).set({ restoreDigest: digest }).where(and(eq(releaseDrift.clusterId, c.id), eq(releaseDrift.releaseNamespace, x.obs.keyNs), eq(releaseDrift.releaseName, x.obs.keyName)));
        if (!(err instanceof DomainError)) console.error("[drift] planning a restore failed", err);
      }
    }
  }
  const gone = existing.filter((e) => !keep.has(`${e.releaseNamespace}/${e.releaseName}`));
  if (gone.length) {
    await db.delete(releaseDrift).where(inArray(releaseDrift.id, gone.map((g) => g.id)));
    changed = true;
  }
  if (changed && opts.signal) {
    await markIssuesDirty(db, c.organizationId, now);
    await publishRealtime(db, c.organizationId, { type: "cluster", id: c.id });
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Git: files Charthouse wrote that were edited in the repo (flux, argocd)

const VERSION_LINE = /^\s*(version|targetRevision|tag)\s*:/;
const versionLines = (text: string | null) => (text ?? "").split("\n").filter((l) => VERSION_LINE.test(l)).map((l) => l.trim()).join("\n");

/**
 * Read the files of each GitOps baseline's delivery on the base branch and record which no longer match what
 * Charthouse wrote (an unmerged proposal is not an edit). One read per repo per run; the job runs every 30 minutes.
 */
export async function checkGitDrift(db: Db, deps: GitOpsDeps, orgId?: OrgId, now = new Date()): Promise<{ checked: number; edited: number }> {
  const cs = await db
    .select()
    .from(clusters)
    .where(and(orgId ? eq(clusters.organizationId, orgId) : undefined, inArray(clusters.driver, ["flux", "argocd"])));
  let checked = 0;
  let edited = 0;
  for (const c of cs) {
    if (c.deregisteredAt || !c.gitopsRepoId) continue;
    const [repo] = await db.select().from(schema.gitopsRepos).where(eq(schema.gitopsRepos.id, c.gitopsRepoId));
    if (!repo) continue;
    const bases = baselines(await db.select().from(lastKnownGood).where(eq(lastKnownGood.clusterId, c.id)));
    const byBase: { row: LkgRow; paths: string[] }[] = [];
    for (const { row } of bases.values()) {
      const src = row.source === "accepted" ? bases.get(`${row.releaseNamespace}/${row.releaseName}`)!.history.find((h) => h.rolloutId) : row;
      if (!src?.rolloutId) continue;
      const [t] = await db
        .select({ files: rolloutTargets.files })
        .from(rolloutTargets)
        .where(and(eq(rolloutTargets.rolloutId, src.rolloutId), eq(rolloutTargets.clusterId, c.id), eq(rolloutTargets.releaseNamespace, row.releaseNamespace), eq(rolloutTargets.releaseName, row.releaseName)));
      const paths = (t?.files ?? []).map((f) => f.path);
      if (paths.length) byBase.push({ row, paths });
    }
    const all = [...new Set(byBase.flatMap((b) => b.paths))];
    if (!all.length) continue;
    const written = await db.select().from(gitopsWrittenFiles).where(and(eq(gitopsWrittenFiles.repoId, repo.id), inArray(gitopsWrittenFiles.path, all)));
    const known = all.filter((p) => written.some((w) => w.path === p)).slice(0, 200);
    let current: Map<string, string | null>;
    try {
      current = await readBaseFiles(repo, deps, known);
    } catch (err) {
      console.error(`[drift] reading ${repo.name} for ${c.name} failed: ${(err as Error).message}`);
      continue;
    }
    for (const b of byBase) {
      const paths: string[] = [];
      let versionChanged = false;
      for (const p of b.paths) {
        const w = written.find((x) => x.path === p);
        if (!w || !current.has(p)) continue;
        const now_ = current.get(p) ?? null;
        const sha = now_ === null ? null : sha256(now_);
        if (sha === w.sha256 || sha === w.baseSha256) continue;
        paths.push(p);
        if (versionLines(now_) !== versionLines(w.content)) versionChanged = true;
      }
      checked++;
      if (paths.length) edited++;
      await db.update(lastKnownGood).set({ gitEditedPaths: paths, gitVersionChanged: versionChanged, gitCheckedAt: now }).where(eq(lastKnownGood.id, b.row.id));
    }
    await recomputeClusterDrift(db, c.id, { now, signal: true });
  }
  return { checked, edited };
}

// ---------------------------------------------------------------------------
// Reads

type Gate = { allowed: boolean; reason: string | null };
/** Whether the caller may plan on a cluster (Operator and up there): restore, accept and snooze. */
export type DriftGates = (clusterId: string) => Gate;
const OPEN: Gate = { allowed: true, reason: null };

/**
 * Per cluster: may this subject restore, accept and snooze (the "plan" capability there, Operator and up)? Viewers
 * get the reason, shown in the button's tooltip.
 */
export async function planGates(db: Db, orgId: OrgId, subject: Subject): Promise<DriftGates> {
  const rows = await db.select({ id: clusters.id, name: clusters.name, environment: clusters.environment, labels: clusters.labels }).from(clusters).where(eq(clusters.organizationId, orgId));
  const roles = rolesWith("plan").map((r) => ROLE_LABEL[r]);
  const who = roles.length > 1 ? `${roles[0]} (or ${roles.slice(1).join(", ")})` : (roles[0] ?? "a role");
  const gates = new Map(rows.map((c) => [c.id, allows(subject, "plan", [{ id: c.id, name: c.name, environment: c.environment, labels: c.labels ?? {} }]) ? OPEN : { allowed: false, reason: `Needs ${who} on ${c.name}` }]));
  return (id) => gates.get(id) ?? { allowed: false, reason: "Cluster not found" };
}

export type DriftRowView = {
  key: string;
  subject: "release" | "crd";
  clusterId: string;
  cluster: string;
  environment: string | null;
  driver: Cluster["driver"];
  namespace: string | null;
  name: string;
  chart: string | null;
  kinds: DriftKind[];
  severity: DriftSeverity;
  findings: { kind: DriftKind; severity: DriftSeverity; title: string; detail: string }[];
  delivered: { version: string | null; valuesFingerprint: string | null; revision: number | null; rolloutRef: string | null; at: string | null; accepted: boolean } | null;
  live: { version: string | null; valuesFingerprint: string | null; revision: number | null; status: string | null } | null;
  since: string;
  snoozed: { until: string; reason: string; by: string } | null;
  tracked: boolean;
  restoreRef: string | null;
  needsNewerAgent: AgentCheck[];
  actions: { restore: Gate; accept: Gate; snooze: Gate };
};

const isSnoozed = (r: { snoozedUntil: Date | null; snoozeDigest: string | null; stateDigest: string }, now: Date) => !!r.snoozedUntil && r.snoozedUntil > now && r.snoozeDigest === r.stateDigest;

/** Every drifting release and CRD in the clusters the caller sees, snoozed ones included (the page filters them). */
export async function driftRows(db: Db, orgId: OrgId, visible: Visible | undefined, gates: DriftGates = () => OPEN, now = new Date(), opts: { crds?: boolean } = {}): Promise<DriftRowView[]> {
  const cs = await db.select().from(clusters).where(inVisibleFleet(orgId, visible)).orderBy(asc(clusters.name));
  if (!cs.length) return [];
  const byId = new Map(cs.map((c) => [c.id, c]));
  const ids = cs.map((c) => c.id);
  const rows = await db.select().from(releaseDrift).where(and(eq(releaseDrift.organizationId, orgId), inArray(releaseDrift.clusterId, ids)));
  const s = await settingsRows(db, orgId, cs);
  const settingsOf = new Map(cs.map((c) => [c.id, resolveDriftSettings(s.env(c.environment), s.cluster(c.id), hasAgent(c))]));
  const lkg = rows.length ? await db.select().from(lastKnownGood).where(inArray(lastKnownGood.clusterId, [...new Set(rows.map((r) => r.clusterId))])) : [];
  const obs = rows.length
    ? await db
        .select({ clusterId: observedReleases.clusterId, ns: releaseKey.namespace, name: releaseKey.name, version: observedReleases.version, revision: observedReleases.revision, status: observedReleases.status, fp: observedReleases.valuesFingerprint, managedBy: observedReleases.managedBy, flux: observedReleases.flux, objectDrift: observedReleases.objectDrift })
        .from(observedReleases)
        .where(inArray(observedReleases.clusterId, [...new Set(rows.map((r) => r.clusterId))]))
    : [];
  const rolloutIds = [...new Set(lkg.map((l) => l.rolloutId).filter((x): x is string => !!x))];
  const refs = new Map(rolloutIds.length ? (await db.select({ id: rollouts.id, ref: rollouts.ref }).from(rollouts).where(inArray(rollouts.id, rolloutIds))).map((r) => [r.id, r.ref]) : []);
  const out: DriftRowView[] = [];
  for (const r of rows) {
    const c = byId.get(r.clusterId)!;
    const st = settingsOf.get(c.id)!;
    if (!st.enabled) continue;
    const base = baselines(lkg.filter((l) => l.clusterId === c.id)).get(`${r.releaseNamespace}/${r.releaseName}`);
    const o = obs.find((x) => x.clusterId === c.id && x.ns === r.releaseNamespace && x.name === r.releaseName);
    const g = gates(c.id);
    const b = base?.row;
    out.push({
      key: driftKey(c.id, r.releaseNamespace, r.releaseName),
      subject: "release",
      clusterId: c.id,
      cluster: c.name,
      environment: c.environment,
      driver: c.driver,
      namespace: r.releaseNamespace,
      name: r.releaseName,
      chart: r.chart,
      kinds: [...new Set(r.findings.map((f) => f.kind))],
      severity: r.severity,
      findings: r.findings.map(({ fact: _f, ...f }) => f),
      delivered: b ? { version: b.version, valuesFingerprint: shortFingerprint(b.valuesFingerprint), revision: b.revision, rolloutRef: b.rolloutId ? (refs.get(b.rolloutId) ?? null) : null, at: b.recordedAt.toISOString(), accepted: b.source === "accepted" } : null,
      live: o ? { version: o.version, valuesFingerprint: shortFingerprint(o.fp), revision: o.revision, status: o.status } : null,
      since: r.since.toISOString(),
      snoozed: isSnoozed(r, now) ? { until: r.snoozedUntil!.toISOString(), reason: r.snoozeReason ?? "", by: r.snoozedBy ?? "" } : null,
      tracked: st.response === "track",
      restoreRef: r.restoreRef,
      needsNewerAgent: b && o ? checksNeedingAgent({ managedBy: o.managedBy, compareObjects: st.compareObjects, baseline: { version: b.version, valuesFingerprint: b.valuesFingerprint, revision: b.revision }, live: { version: o.version, valuesFingerprint: o.fp, revision: o.revision, status: o.status, flux: o.flux, objectDrift: o.objectDrift as ObjectDriftFacts | null } }) : [],
      actions: { restore: g, accept: g, snooze: g },
    });
  }
  // CRD drift (core/drift, rules unchanged): behind, ahead, modified.
  if (opts.crds === false) return out;
  for (const { c, state } of await loadState(db, orgId, cs)) {
    if (!settingsOf.get(c.id)!.enabled) continue;
    for (const x of state.crdsOut) {
      if (x.drift !== "behind" && x.drift !== "ahead" && x.drift !== "modified") continue;
      const sev = crdDriftSeverity(x.drift);
      const owner = x.owner ? `${x.owner.r.chart} ${x.owner.r.version}` : "its chart";
      const crdGate: Gate = { allowed: false, reason: "CRD drift is handled from the CRD's page (re-apply through a rollout)" };
      out.push({
        key: `${c.id}|crd|${x.c.name}`,
        subject: "crd",
        clusterId: c.id,
        cluster: c.name,
        environment: c.environment,
        driver: c.driver,
        namespace: null,
        name: x.c.name,
        chart: x.owner?.r.chart ?? null,
        kinds: ["crd"],
        severity: sev,
        findings: [{ kind: "crd", severity: sev, title: `CRD ${x.drift}`, detail: x.drift === "behind" ? `The live spec matches an older revision than ${owner} ships: Helm skipped the CRD upgrade.` : x.drift === "ahead" ? `The live spec matches a newer revision than ${owner} ships.` : `The live spec matches no revision Charthouse has of ${owner}.` }],
        delivered: x.owner ? { version: x.owner.r.version, valuesFingerprint: null, revision: null, rolloutRef: null, at: null, accepted: false } : null,
        live: null,
        since: x.c.observedAt.toISOString(),
        snoozed: null,
        tracked: settingsOf.get(c.id)!.response === "track",
        restoreRef: null,
        needsNewerAgent: [],
        actions: { restore: crdGate, accept: crdGate, snooze: crdGate },
      });
    }
  }
  return out;
}

const TILE_KINDS = ["version", "values", "outside", "git", "objects", "paused", "crd"] as const;

/** The Drift page: rows, tiles per kind, facets. Snoozed rows show only with the "Include snoozed" toggle. */
export async function listDrift(db: Db, orgId: OrgId, filter: ListFilter | undefined, visible: Visible | undefined, gates?: DriftGates, now = new Date()) {
  const all = await driftRows(db, orgId, visible, gates, now);
  const f: ListFilter = filter ?? { facets: {}, ranges: {} };
  const includeSnoozed = !!f.facets.snoozed?.values.length && f.facets.snoozed.op !== "none";
  const { snoozed: _s, ...facets } = f.facets;
  const rows = includeSnoozed ? all : all.filter((r) => !r.snoozed);
  const listed = runListFilter(
    rows,
    DRIFT,
    {
      text: (r) => haystack(r.name, r.namespace, r.chart, r.cluster, r.environment),
      facets: {
        kind: (r) => r.kinds,
        severity: (r) => r.severity,
        driver: (r) => r.driver,
        environment: (r) => r.environment,
        cluster: (r) => r.clusterId,
      },
      sorts: {
        severity: (a, b) => driftRank(b.severity) - driftRank(a.severity) || a.since.localeCompare(b.since) || a.name.localeCompare(b.name),
        since: (a, b) => a.since.localeCompare(b.since),
        release: (a, b) => a.name.localeCompare(b.name) || a.cluster.localeCompare(b.cluster),
      },
      labels: { cluster: (id) => all.find((r) => r.clusterId === id)?.cluster },
    },
    { ...f, facets },
  );
  const tiles = Object.fromEntries(TILE_KINDS.map((k) => [k, all.filter((r) => !r.snoozed && r.kinds.includes(k)).length])) as Record<(typeof TILE_KINDS)[number], number>;
  return { items: listed.rows, matching: listed.matching, total: all.length, tiles: { ...tiles, snoozed: all.filter((r) => r.snoozed).length }, facets: listed.facets, groups: listed.groups };
}

/** Drifting releases and CRDs (not snoozed) the caller sees, for the nav badge. */
export async function driftCounts(db: Db, orgId: OrgId, visible?: Visible, now = new Date()) {
  const rows = (await driftRows(db, orgId, visible, undefined, now)).filter((r) => !r.snoozed);
  return { total: rows.length, breaking: rows.filter((r) => r.severity === "breaking").length };
}

/** Per release key on a cluster: its drift (not snoozed), for release rows on the cluster page. */
export async function clusterReleaseDrift(db: Db, clusterId: string, now = new Date()): Promise<Map<string, { kinds: DriftKind[]; severity: DriftSeverity }>> {
  const [c] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
  if (!c || !(await clusterDriftSettings(db, c)).enabled) return new Map();
  const rows = await db.select().from(releaseDrift).where(eq(releaseDrift.clusterId, clusterId));
  return new Map(rows.filter((r) => !isSnoozed(r, now)).map((r) => [`${r.releaseNamespace}/${r.releaseName}`, { kinds: [...new Set(r.findings.map((f) => f.kind))], severity: r.severity }]));
}

async function findRow(db: Db, orgId: OrgId, ref: { clusterId: string; namespace: string; name: string }, visible: Visible | undefined) {
  const c = await clusterInOrg(db, orgId, ref.clusterId, visible);
  const [row] = await db
    .select()
    .from(releaseDrift)
    .where(and(eq(releaseDrift.organizationId, orgId), eq(releaseDrift.clusterId, c.id), eq(releaseDrift.releaseNamespace, ref.namespace), eq(releaseDrift.releaseName, ref.name)));
  if (!row) throw new DomainError("NOT_FOUND", `No drift recorded for ${ref.namespace}/${ref.name} on ${c.name}`);
  return { c, row };
}

/** One release's drift for the Review panel. */
export async function getDrift(db: Db, orgId: OrgId, ref: { clusterId: string; namespace: string; name: string }, visible: Visible | undefined, gates: DriftGates = () => OPEN, now = new Date()) {
  const { c, row } = await findRow(db, orgId, ref, visible);
  const view = (await driftRows(db, orgId, visible, gates, now)).find((r) => r.key === driftKey(c.id, row.releaseNamespace, row.releaseName));
  if (!view) throw new DomainError("NOT_FOUND", "Drift detection is off for this cluster");
  const settings = await clusterDriftSettings(db, c);
  const lkg = await db
    .select()
    .from(lastKnownGood)
    .where(and(eq(lastKnownGood.clusterId, c.id), eq(lastKnownGood.releaseNamespace, row.releaseNamespace), eq(lastKnownGood.releaseName, row.releaseName)))
    .orderBy(desc(lastKnownGood.recordedAt))
    .limit(10);
  const [o] = await db
    .select()
    .from(observedReleases)
    .where(and(eq(observedReleases.clusterId, c.id), eq(releaseKey.namespace, row.releaseNamespace), eq(releaseKey.name, row.releaseName)));
  const objects = applyIgnore(o?.objectDrift as ObjectDriftFacts | null, settings.rules);
  const argoObjects = o?.managedBy === "argocd" ? (o.argoOutOfSync ?? []).map((x) => ({ ...x, fieldPaths: [] as string[] })) : [];
  const refs = new Map((lkg.some((l) => l.rolloutId) ? await db.select({ id: rollouts.id, ref: rollouts.ref }).from(rollouts).where(inArray(rollouts.id, lkg.map((l) => l.rolloutId).filter((x): x is string => !!x))) : []).map((r) => [r.id, r.ref]));
  const actions = await db
    .select()
    .from(auditEvents)
    .where(and(eq(auditEvents.organizationId, orgId), eq(auditEvents.resourceType, "release"), eq(auditEvents.resourceId, view.key)))
    .orderBy(desc(auditEvents.occurredAt))
    .limit(20);
  type Ev = { at: string; source: "delivery" | "helm" | "agent" | "git" | "action"; message: string; tone: "info" | "warning" | "breaking" | "safe" };
  const timeline: Ev[] = [
    ...lkg.map((l): Ev => ({ at: l.recordedAt.toISOString(), source: "delivery", tone: "safe", message: l.source === "accepted" ? `Accepted as the baseline by ${l.acceptedBy ?? "someone"}: ${l.version}${l.revision !== null ? `, Helm revision ${l.revision}` : ""} (${l.reason ?? "no reason"})` : `Charthouse delivered ${l.version}${l.rolloutId && refs.get(l.rolloutId) ? ` (${refs.get(l.rolloutId)})` : ""}${l.revision !== null ? `, Helm revision ${l.revision}` : ""}` })),
    ...(o?.updatedAt && o.revision !== null && lkg[0] && o.revision !== lkg[0].revision ? [{ at: o.updatedAt.toISOString(), source: "helm" as const, tone: "warning" as const, message: `Helm revision ${o.revision} deployed (${o.version}, ${o.status}) with no Charthouse rollout behind it` }] : []),
    { at: row.since.toISOString(), source: "agent" as const, tone: row.severity === "breaking" ? "breaking" : row.severity === "warning" ? "warning" : ("info" as Ev["tone"]), message: `Drift found: ${row.findings.map((f) => f.title).join("; ")}` },
    ...(row.changedAt.getTime() !== row.since.getTime() ? [{ at: row.changedAt.toISOString(), source: "agent" as const, tone: "info" as const, message: "The drift changed since it was found" }] : []),
    ...(lkg[0]?.gitCheckedAt ? [{ at: lkg[0].gitCheckedAt.toISOString(), source: "git" as const, tone: (lkg[0].gitEditedPaths?.length ? "warning" : "info") as Ev["tone"], message: lkg[0].gitEditedPaths?.length ? `Git check: ${lkg[0].gitEditedPaths.join(", ")} edited by hand` : "Git check: Charthouse's files are as it wrote them" }] : []),
    ...actions.map((a): Ev => ({ at: a.occurredAt.toISOString(), source: "action", tone: "info", message: `${a.actorLabel}: ${a.summary}` })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  const gitops = c.driver === "flux" || c.driver === "argocd";
  const approverRoles = rolesWith("approve").map((r) => ROLE_LABEL[r]).reverse();
  return {
    ...view,
    objects: (argoObjects.length ? argoObjects : (objects?.objects ?? [])).slice(0, 50),
    objectsTruncated: !!(o?.objectDrift as ObjectDriftFacts | null)?.truncated,
    gitPaths: lkg[0]?.gitEditedPaths ?? [],
    gitCheckedAt: lkg[0]?.gitCheckedAt?.toISOString() ?? null,
    timeline,
    approvers: `A restore is a rollout: it waits for an approval from an ${approverRoles.join(", ")} on ${c.name}${gitops ? ", then opens a pull request; merging it is the deploy" : ", then the agent applies a signed command"}.`,
    acceptNote: `Accepting records the live state (${view.live?.version ?? "?"}${view.live?.revision !== null && view.live?.revision !== undefined ? `, Helm revision ${view.live.revision}` : ""}) as what Charthouse delivered. Charthouse never sees release values, so it can't copy them: the next rollout still delivers the values in its values layers unless you update them.${gitops && view.kinds.includes("version") ? " Git will be brought to the live version with a rollout (a pull request, after approval)." : ""}`,
    restoreNote: `Plans a rollout back to ${view.delivered?.version ?? "the delivered version"} with the values layers Charthouse delivers. It overwrites the changes made outside Charthouse${gitops ? ", including hand edits in Charthouse's files in the repo" : ""}; Helm keeps the out-of-band revisions in its history.`,
  };
}

// ---------------------------------------------------------------------------
// Actions

type Who = { actor: AuditActor; id: string; name: string; context?: Record<string, unknown> };

async function planRestore(db: Db, c: Cluster, x: Pick<Computed, "obs" | "base">, actor: { id: string; name: string }, why: string, authorize?: Authorize): Promise<{ ref: string }> {
  const b = x.base.row;
  if (!b.chartVersionId) throw new DomainError("CONFLICT", `${b.version} isn't in the catalog any more: import it to restore it`);
  return createRollout(db, c.organizationId, { chartId: b.chartId, toVersionId: b.chartVersionId, slice: { clusterIds: [c.id], waves: "single" }, restore: { release: { namespace: x.obs.keyNs, name: x.obs.keyName }, why } }, actor, { minApprovals: 1, authorize });
}

async function loadComputed(db: Db, orgId: OrgId, ref: { clusterId: string; namespace: string; name: string }, visible: Visible | undefined) {
  const { c, row } = await findRow(db, orgId, ref, visible);
  const settings = await clusterDriftSettings(db, c);
  const x = (await computeCluster(db, c, settings)).find((y) => y.key === `${row.releaseNamespace}/${row.releaseName}`);
  if (!x) throw new DomainError("CONFLICT", "The release is back in sync, or no longer reported");
  return { c, row, x };
}

const auditBase = (c: Cluster, row: typeof releaseDrift.$inferSelect) => ({ resourceType: "release", resourceId: driftKey(c.id, row.releaseNamespace, row.releaseName), resourceLabel: `${row.releaseNamespace}/${row.releaseName}`, clusterId: c.id });

/** Restore what Charthouse delivered: a rollout (restore mode) to the baseline, waiting for an approval. */
export async function restoreDrift(db: Db, orgId: OrgId, ref: { clusterId: string; namespace: string; name: string; reason: string }, who: Who, visible?: Visible, authorize?: Authorize): Promise<{ ref: string }> {
  const { c, row, x } = await loadComputed(db, orgId, ref, visible);
  if (!x.findings.some((f) => RESTORABLE.includes(f.kind))) throw new DomainError("CONFLICT", "Only paused or out of sync: there's nothing to restore. Resume or sync it where it's paused.");
  const out = await planRestore(db, c, x, { id: who.id, name: who.name }, ref.reason.trim(), authorize);
  await db.update(releaseDrift).set({ restoreRef: out.ref, restoreDigest: row.stateDigest }).where(eq(releaseDrift.id, row.id));
  await recordAudit(db, orgId, { actor: who.actor, action: "drift.restore", ...auditBase(c, row), summary: `Planned restore ${out.ref} of ${row.releaseNamespace}/${row.releaseName} on ${c.name} to ${x.base.row.version}: ${ref.reason.trim()}`, before: { findings: row.findings.map((f) => f.title) }, after: { rollout: out.ref }, context: who.context });
  await publishRealtime(db, orgId, { type: "cluster", id: c.id });
  return out;
}

/**
 * Accept the live state as the new baseline. GitOps version drift also plans a rollout of the live version (restore
 * mode) so Git matches it; Charthouse can't copy values it never sees.
 */
export async function acceptDrift(db: Db, orgId: OrgId, ref: { clusterId: string; namespace: string; name: string; reason: string }, who: Who, deps: GitOpsDeps | null, visible?: Visible, authorize?: Authorize): Promise<{ ref: string | null; note: string }> {
  const { c, row, x } = await loadComputed(db, orgId, ref, visible);
  const b = x.base.row;
  const o = x.obs;
  const [ver] = await db.select({ id: chartVersions.id }).from(chartVersions).where(and(eq(chartVersions.chartId, b.chartId), eq(chartVersions.version, o.version)));
  const gitops = c.driver === "flux" || c.driver === "argocd";
  // Git hand edits accepted: what the repo holds now becomes what Charthouse "wrote", so the next merge starts from it.
  const editedPaths = b.gitEditedPaths ?? [];
  if (gitops && editedPaths.length && deps && c.gitopsRepoId) {
    const [repo] = await db.select().from(schema.gitopsRepos).where(eq(schema.gitopsRepos.id, c.gitopsRepoId));
    if (repo) {
      const cur = await readBaseFiles(repo, deps, editedPaths).catch(() => new Map<string, string | null>());
      for (const [path, content] of cur) if (content !== null) await db.update(gitopsWrittenFiles).set({ content, sha256: sha256(content), baseSha256: null }).where(and(eq(gitopsWrittenFiles.repoId, repo.id), eq(gitopsWrittenFiles.path, path)));
    }
  }
  await db.insert(lastKnownGood).values({
    clusterId: c.id,
    releaseNamespace: row.releaseNamespace,
    releaseName: row.releaseName,
    chartId: b.chartId,
    chartVersionId: ver?.id ?? null,
    version: o.version,
    valuesDigest: b.valuesDigest,
    revision: o.revision,
    rolloutId: null,
    valuesFingerprint: o.valuesFingerprint,
    source: "accepted",
    reason: ref.reason.trim(),
    acceptedBy: who.name,
  });
  let planned: string | null = null;
  let note = "Charthouse never sees release values, so it can't copy them: the next rollout still delivers the values in its values layers unless you update them.";
  if (gitops && o.version !== b.version) {
    if (!ver) note = `${o.version} isn't in the catalog, so Git can't be brought to it: import it, then plan a rollout. ${note}`;
    else {
      try {
        planned = (await createRollout(db, orgId, { chartId: b.chartId, toVersionId: ver.id, slice: { clusterIds: [c.id], waves: "single" }, restore: { release: { namespace: row.releaseNamespace, name: row.releaseName }, why: `accepted live version ${o.version}: bring Git to it` } }, { id: who.id, name: who.name }, { minApprovals: 1, authorize })).ref;
        note = `${planned} brings Git to ${o.version} (a pull request after approval). ${note}`;
      } catch (err) {
        if (!(err instanceof DomainError)) throw err;
        note = `Couldn't plan the rollout that brings Git to ${o.version}: ${err.message}. ${note}`;
      }
    }
  }
  await recordAudit(db, orgId, { actor: who.actor, action: "drift.accept", ...auditBase(c, row), summary: `Accepted ${row.releaseNamespace}/${row.releaseName} on ${c.name} as delivered (${o.version}${o.revision !== null ? `, revision ${o.revision}` : ""})${planned ? `; ${planned} brings Git to it` : ""}: ${ref.reason.trim()}`, before: { version: b.version, revision: b.revision }, after: { version: o.version, revision: o.revision, rollout: planned }, context: who.context });
  await recomputeClusterDrift(db, c.id, { signal: true });
  return { ref: planned, note };
}

/** Hide from Drift and Issues until `until` (at most 90 days); a changed drift state shows it again. */
export async function snoozeDrift(db: Db, orgId: OrgId, ref: { clusterId: string; namespace: string; name: string; reason: string; until: Date }, who: Who, visible?: Visible, now = new Date()) {
  const { c, row } = await findRow(db, orgId, ref, visible);
  if (ref.until <= now) throw new DomainError("CONFLICT", "Snooze until a date in the future");
  if (ref.until.getTime() - now.getTime() > MAX_SNOOZE_DAYS * 86_400_000) throw new DomainError("CONFLICT", `Snooze for at most ${MAX_SNOOZE_DAYS} days`);
  await db.update(releaseDrift).set({ snoozedUntil: ref.until, snoozeReason: ref.reason.trim(), snoozedBy: who.name, snoozeDigest: row.stateDigest, updatedAt: now }).where(eq(releaseDrift.id, row.id));
  await recordAudit(db, orgId, { actor: who.actor, action: "drift.snooze", ...auditBase(c, row), summary: `Snoozed drift of ${row.releaseNamespace}/${row.releaseName} on ${c.name} until ${ref.until.toISOString().slice(0, 10)}: ${ref.reason.trim()}`, after: { until: ref.until.toISOString() }, context: who.context });
  await markIssuesDirty(db, orgId, now);
  await publishRealtime(db, orgId, { type: "cluster", id: c.id });
  return { ok: true as const };
}

// ---------------------------------------------------------------------------
// Settings (Admin: cluster changes)

export type SettingsScope = { kind: "cluster"; clusterId: string } | { kind: "environment"; environment: string };

async function scopeOf(db: Db, orgId: OrgId, scope: SettingsScope, visible?: Visible) {
  if (scope.kind === "cluster") {
    const c = await clusterInOrg(db, orgId, scope.clusterId, visible);
    return { kind: "cluster" as const, id: c.id, cluster: c };
  }
  const env = scope.environment.trim();
  if (!env) throw new DomainError("CONFLICT", "Name an environment");
  return { kind: "environment" as const, id: env, cluster: null };
}

export async function getDriftSettings(db: Db, orgId: OrgId, scope: SettingsScope, canChange: Gate, visible?: Visible) {
  const s = await scopeOf(db, orgId, scope, visible);
  const [own] = await db.select().from(driftSettings).where(and(eq(driftSettings.organizationId, orgId), eq(driftSettings.scope, s.kind), eq(driftSettings.scopeId, s.id)));
  const envRow = s.cluster?.environment ? (await db.select().from(driftSettings).where(and(eq(driftSettings.organizationId, orgId), eq(driftSettings.scope, "environment"), eq(driftSettings.scopeId, s.cluster.environment))))[0] : undefined;
  const resolved = s.cluster ? resolveDriftSettings(rowOf(envRow), rowOf(own), hasAgent(s.cluster)) : resolveDriftSettings(rowOf(own), null, true);
  const from = s.cluster ? resolved.from : { enabled: own?.enabled != null ? "environment" : "default", compareObjects: own?.compareObjects != null ? "environment" : "default", response: own?.response ? "environment" : "default" };
  return {
    scope: s.cluster ? { kind: "cluster" as const, clusterId: s.cluster.id, name: s.cluster.name, environment: s.cluster.environment } : { kind: "environment" as const, environment: s.id },
    enabled: resolved.enabled,
    compareObjects: resolved.compareObjects,
    response: resolved.response,
    from: from as DriftSettings["from"],
    own: { enabled: own?.enabled ?? null, compareObjects: own?.compareObjects ?? null, response: own?.response ?? null },
    rules: resolved.rules.map((r) => ({ id: r.id, kind: r.kind ?? null, path: r.path, namespace: r.namespace ?? null, label: r.label ?? null, note: r.note ?? null, source: r.source })),
    canChange,
  };
}

export type SettingsChange = { enabled?: boolean | null; compareObjects?: boolean | null; response?: DriftResponse | null; addRule?: { kind?: string | null; path: string; namespace?: string | null; label?: string | null; note?: string | null }; removeRuleId?: string };

export async function updateDriftSettings(db: Db, orgId: OrgId, scope: SettingsScope, change: SettingsChange, who: Who, visible?: Visible) {
  const s = await scopeOf(db, orgId, scope, visible);
  const [own] = await db.select().from(driftSettings).where(and(eq(driftSettings.organizationId, orgId), eq(driftSettings.scope, s.kind), eq(driftSettings.scopeId, s.id)));
  let rules = [...(own?.ignoreRules ?? [])];
  const said: string[] = [];
  if (change.addRule) {
    const problem = ignoreRuleProblem(change.addRule);
    if (problem) throw new DomainError("CONFLICT", problem);
    if (rules.length >= 100) throw new DomainError("CONFLICT", "At most 100 ignore rules per scope");
    const r = { id: randomUUID(), path: change.addRule.path.trim(), kind: change.addRule.kind?.trim() || null, namespace: change.addRule.namespace?.trim() || null, label: change.addRule.label?.trim() || null, note: change.addRule.note?.trim() || null };
    rules.push(r);
    said.push(`ignore ${r.kind ? `${r.kind} ` : ""}${r.path}${r.namespace ? ` in ${r.namespace}` : ""}${r.label ? ` labelled ${r.label}` : ""}`);
  }
  if (change.removeRuleId) {
    if (change.removeRuleId.startsWith("builtin:")) throw new DomainError("CONFLICT", "Built-in rules can't be removed");
    const r = rules.find((x) => x.id === change.removeRuleId);
    if (!r) throw new DomainError("NOT_FOUND", "Ignore rule not found here (it may belong to the environment)");
    rules = rules.filter((x) => x.id !== r.id);
    said.push(`stop ignoring ${r.path}`);
  }
  const set = {
    enabled: change.enabled === undefined ? (own?.enabled ?? null) : change.enabled,
    compareObjects: change.compareObjects === undefined ? (own?.compareObjects ?? null) : change.compareObjects,
    response: change.response === undefined ? (own?.response ?? null) : change.response,
  };
  if (change.enabled !== undefined) said.push(`look for drift: ${change.enabled === null ? "inherit" : change.enabled ? "on" : "off"}`);
  if (change.compareObjects !== undefined) said.push(`compare live objects: ${change.compareObjects === null ? "inherit" : change.compareObjects ? "on" : "off"}`);
  if (change.response !== undefined) said.push(`response: ${change.response ?? "inherit"}`);
  if (!said.length) return;
  await db
    .insert(driftSettings)
    .values({ organizationId: orgId, scope: s.kind, scopeId: s.id, ...set, ignoreRules: rules, updatedBy: who.name })
    .onConflictDoUpdate({ target: [driftSettings.organizationId, driftSettings.scope, driftSettings.scopeId], set: { ...set, ignoreRules: rules, updatedBy: who.name, updatedAt: new Date() } });
  const label = s.cluster ? s.cluster.name : `environment ${s.id}`;
  await recordAudit(db, orgId, { actor: who.actor, action: "drift.settings", resourceType: s.kind === "cluster" ? "cluster" : "environment", resourceId: s.id, resourceLabel: label, summary: `Drift settings for ${label}: ${said.join(", ")}`, before: own ? { enabled: own.enabled, compareObjects: own.compareObjects, response: own.response, rules: own.ignoreRules.length } : null, after: { ...set, rules: rules.length }, context: who.context, ...(s.cluster ? { clusterId: s.cluster.id } : {}) });
  const affected = s.cluster ? [s.cluster.id] : (await db.select({ id: clusters.id }).from(clusters).where(and(eq(clusters.organizationId, orgId), eq(clusters.environment, s.id)))).map((x) => x.id);
  for (const id of affected) await recomputeClusterDrift(db, id, { signal: true });
}

/** Whether a row is hidden from Issues: snoozed, or its cluster tracks drift only. */
export const visibleInIssues = (r: DriftRowView) => !r.snoozed && !r.tracked;

