/**
 * Rolling a release back after its rollout is done.
 *
 * revertWave (rollback.ts) works while a rollout is in flight. Once it's done, "Roll back to <version>"
 * plans a NEW rollout of kind "rollback": the clusters of the done rollout go back to the version they
 * ran before it, through the same approvals (the solo-owner rule included), locks, freezes, policies,
 * waves and activity log as any rollout. Only the last step differs per driver:
 *
 * - flux, argocd: one charthouse/<ref>/wave-<n> pull request per repo (never the base branch) that
 *   restores each cluster's files as Charthouse delivered them when it last ran the older version healthy
 *   (re-rendered with today's values layers when none are on record). CRDs keep pointing at the newer
 *   version's: Charthouse never downgrades CRDs.
 * - helm, managed: a signed helm rollback to the Helm revision that ran the older version healthy (when the
 *   agent reported it), else a signed helm upgrade to the older version (--skip-crds). Needs the cluster's
 *   direct-apply opt-in, like any direct delivery.
 *
 * The plan says before anything runs what a rollback can't undo (core/rollback rollbackReleasePlan): CRDs
 * the newer version added or changed stay, storage-version migrations stay, values only the newer version
 * knows stop applying. Releases Charthouse didn't deliver (repo-delivered or installed outside Git, not
 * adopted) can't be rolled back here.
 */
import type { Crd } from "@charthouse/core/crd";
import { plural } from "@charthouse/core/format";
import { rollbackReleasePlan, type RollbackPath, type RollbackReleasePlan } from "@charthouse/core/rollback";
import { planWaves, requiredApprovals } from "@charthouse/core/rollout";
import { applicableLayers, diffValues, mergeValues, type Values } from "@charthouse/core/values";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray, ne } from "drizzle-orm";
import { parse } from "yaml";

import { isDirectDriver, rollbackDirect } from "./commands";
import { DomainError } from "./errors";
import { getRepo, type FileChange, type GitOpsDeps } from "./gitops";
import { checkLocks, supersedeRollouts } from "./locks";
import { prTracking } from "./pull-requests";
import type { RendererDeps } from "./render";
import { filesDigest, filesGoingBack, proposeGoingBack, rollbackTarget, shipsCrds, type GoingBack } from "./rollback";
import { applyPolicies, log, nextRef, type Actor, type Plan, type PlanTarget, type Slice } from "./rollouts";
import { assertClustersInOrg, rolloutByRef, type OrgId } from "./scope";
import { listLayers, parseLayer } from "./values";
import { compareCrdSets, loadVersionCrds } from "./versions";
import { releaseKey } from "./release-key";

const { rollouts, rolloutTargets, charts, chartVersions, clusters, observedReleases } = schema;

/** What a rollback rollout rolls back and what it can't undo; stored in its plan and shown on its page. */
export type RollbackInfo = {
  /** The done rollout it rolls back. */
  rollsBack: string;
  /** The version the clusters run now (rolled back from). */
  fromVersion: string;
  toVersion: string;
  irreversible: string[];
  actions: RollbackReleasePlan["actions"];
};

export type RollbackInput = { ref: string; clusterIds?: string[] };

/** Per target, how its driver goes back (kept in the stored plan for delivery). */
type TargetExtras = { revision: number | null; filesFrom: string | null };

const MAX_VALUES_CHANGES = 40;
const defaultsOf = (yaml: string | undefined): Values => {
  try {
    return (yaml ? (parse(yaml) as Values) : null) ?? {};
  } catch {
    return {};
  }
};

/**
 * The rollback plan for a done rollout (all its clusters, or `clusterIds`): each cluster that still runs
 * the rollout's version, got it from that rollout (no newer rollout changed it since), and ran an earlier
 * catalog version before it. Clusters that ran different earlier versions are rolled back one version at
 * a time: the plan takes the most common one, and says so for the others. Nothing is stored. The rollout
 * and any picked clusters must be the organization's (NOT_FOUND otherwise).
 */
export async function planRollback(db: Db, orgId: OrgId, input: RollbackInput): Promise<Plan & { rollback: RollbackInfo; extras: Map<string, TargetExtras> }> {
  const src = await rolloutByRef(db, orgId, input.ref);
  if (src.kind === "remove") throw new DomainError("CONFLICT", `${src.ref} removed the release: a removal can't be rolled back. Plan an install instead.`);
  if (src.kind === "adopt") throw new DomainError("CONFLICT", `${src.ref} adopted the release as it ran: there's no earlier version to roll back to.`);
  if (src.kind === "rollback") throw new DomainError("CONFLICT", `${src.ref} is already a rollback. To go forward again, plan an upgrade.`);
  if (src.status !== "done") {
    const hint = src.status === "running" || src.status === "paused" || src.status === "aborted" ? " Revert its waves from the rollout page instead (Revert wave)." : "";
    throw new DomainError("CONFLICT", `Only a done rollout can be rolled back (${src.ref} is ${src.status}).${hint}`);
  }
  if (input.clusterIds?.length) await assertClustersInOrg(db, orgId, input.clusterIds);
  const [chart] = await db.select({ id: charts.id, name: charts.name }).from(charts).where(and(eq(charts.id, src.chartId), eq(charts.organizationId, orgId)));
  if (!chart) throw new DomainError("NOT_FOUND", "Chart not found");
  const catalog = await db
    .select({ id: chartVersions.id, version: chartVersions.version, valuesYaml: chartVersions.valuesYaml })
    .from(chartVersions)
    .where(and(eq(chartVersions.chartId, chart.id), ne(chartVersions.status, "draft")));
  const from = catalog.find((v) => v.id === src.toVersionId);
  if (!from) throw new DomainError("NOT_FOUND", "The rolled-out version isn't in the catalog anymore");

  const all = await db
    .select({ t: rolloutTargets, name: clusters.name, environment: clusters.environment, region: clusters.region, driver: clusters.driver, labels: clusters.labels })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(eq(rolloutTargets.rolloutId, src.id));
  const picked = all.filter((x) => !input.clusterIds?.length || input.clusterIds.includes(x.t.clusterId));
  if (input.clusterIds?.length && !picked.length) throw new DomainError("CONFLICT", `${src.ref} didn't deliver to ${input.clusterIds.length === 1 ? "that cluster" : "those clusters"}`);
  const clusterIds = picked.map((x) => x.t.clusterId);
  const seen = clusterIds.length
    ? await db
        .select({ clusterId: observedReleases.clusterId, namespace: releaseKey.namespace, name: releaseKey.name, version: observedReleases.version, revision: observedReleases.revision })
        .from(observedReleases)
        .where(and(eq(observedReleases.chart, chart.name), inArray(observedReleases.clusterId, clusterIds)))
    : [];
  // Newer rollouts of this chart that reached the same releases since: then this one isn't the latest change.
  const later = clusterIds.length
    ? await db
        .select({ ref: rollouts.ref, createdAt: rollouts.createdAt, clusterId: rolloutTargets.clusterId, namespace: rolloutTargets.releaseNamespace, name: rolloutTargets.releaseName, status: rolloutTargets.status })
        .from(rolloutTargets)
        .innerJoin(rollouts, eq(rollouts.id, rolloutTargets.rolloutId))
        .where(and(eq(rollouts.chartId, chart.id), eq(rollouts.organizationId, orgId), inArray(rolloutTargets.clusterId, clusterIds), inArray(rolloutTargets.status, ["healthy", "failed"])))
    : [];

  const excluded: Plan["excluded"] = [];
  type Candidate = (typeof picked)[number] & { rel: (typeof seen)[number]; prev: (typeof catalog)[number] };
  const candidates: Candidate[] = [];
  for (const x of picked) {
    const { t, name } = x;
    const skip = (reason: string, blocked = false) => excluded.push({ clusterId: t.clusterId, name, fromVersion: t.fromVersion, reason, blocked });
    if (t.fromVersion === null) {
      skip(`${src.ref} installed it: there's no earlier version. To take it off, plan a remove rollout.`);
      continue;
    }
    if (t.status !== "healthy" && t.status !== "failed") {
      skip(`${src.ref} never reached it (${t.status}): nothing to roll back`);
      continue;
    }
    const rel = seen.find((s) => s.clusterId === t.clusterId && s.namespace === t.releaseNamespace && s.name === t.releaseName);
    if (!rel) {
      skip(`the agent doesn't report ${t.releaseNamespace}/${t.releaseName} any more`);
      continue;
    }
    if (rel.version !== from.version) {
      skip(`runs ${rel.version} now, not ${from.version}: it changed since ${src.ref}`);
      continue;
    }
    const newer = later.find((l) => l.clusterId === t.clusterId && l.namespace === t.releaseNamespace && l.name === t.releaseName && l.createdAt.getTime() > src.createdAt.getTime());
    if (newer) {
      skip(`${newer.ref} changed this release since ${src.ref}: roll that one back instead`);
      continue;
    }
    const prev = catalog.find((v) => v.version === t.fromVersion);
    if (!prev) {
      skip(`${t.fromVersion}, the version it ran before, isn't in the catalog anymore: import it to roll back`, true);
      continue;
    }
    candidates.push({ ...x, rel, prev });
  }

  // One target version per rollback: the most common earlier version; the others are rolled back on their own.
  const counts = new Map<string, number>();
  for (const c of candidates) counts.set(c.prev.version, (counts.get(c.prev.version) ?? 0) + 1);
  const toVersion = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
  const prev = toVersion ? catalog.find((v) => v.version === toVersion)! : null;
  const going = candidates.filter((c) => c.prev.version === toVersion).sort((a, b) => a.name.localeCompare(b.name));
  for (const c of candidates.filter((x) => x.prev.version !== toVersion)) {
    excluded.push({ clusterId: c.t.clusterId, name: c.name, fromVersion: c.t.fromVersion, reason: `ran ${c.prev.version} before ${src.ref} (not ${toVersion}): roll it back on its own from its cluster page`, blocked: false });
  }

  // What the rollback can't undo: the upgrade path the other way (older → newer) graded like any plan.
  const sets = prev ? await loadVersionCrds(db, [prev.id, from.id]) : new Map();
  const parsed = new Map<string, Crd>();
  const cmp = prev ? compareCrdSets(sets.get(prev.id) ?? [], sets.get(from.id) ?? [], parsed) : null;
  const changed = (cmp?.crds.filter((x) => x.status !== "unchanged") ?? []) as { name: string; status: "added" | "changed"; severity: "safe" | "warning" | "breaking"; changes: { severity: "safe" | "warning" | "breaking"; path: string; message: string }[] }[];
  const storageMove = changed.find((x) => x.changes.some((ch) => ch.path === "storage"));
  const path: RollbackPath = {
    from: toVersion ?? from.version,
    inCatalog: true,
    crds: changed.map((x) => ({ name: x.name, status: x.status, changes: x.changes.map((ch) => ({ severity: ch.severity, path: ch.path, message: ch.message })) })),
    removedCrds: cmp?.removed.map((r) => r.name) ?? [],
    irreversible: storageMove ? `${storageMove.name} changed storage version in ${from.version}` : null,
  };

  // Values: what each cluster's merged values lose or change going back; keys only the newer defaults have.
  const layers = await listLayers(db, orgId, chart.id);
  const fromDefaults = defaultsOf(from.valuesYaml);
  const prevDefaults = defaultsOf(prev?.valuesYaml);
  const removedValues = prev ? diffValues(fromDefaults, prevDefaults).filter((ch) => ch.kind === "removed").map((ch) => ch.path) : [];

  const extras = new Map<string, TargetExtras>();
  const targets: PlanTarget[] = [];
  // The same wave strategy as the rollout it rolls back.
  const strategy = (src.slice as Slice).waves ?? "environments";
  const waves = planWaves(going.map((c) => ({ clusterId: c.t.clusterId, name: c.name, environment: c.environment, region: c.region })), { strategy });
  const waveOf = new Map(waves.flatMap((w) => w.clusterIds.map((id) => [id, w.n] as const)));
  const forCore: Parameters<typeof rollbackReleasePlan>[0]["targets"] = [];
  for (const c of going) {
    const release = { namespace: c.t.releaseNamespace, name: c.t.releaseName };
    const lkg = await rollbackTarget(db, c.t.clusterId, release, { version: toVersion! });
    // Flux / Argo CD: the files delivered when it last ran the older version healthy, if they're on record and unchanged.
    let filesFrom: string | null = null;
    if (!isDirectDriver(c.driver) && lkg?.rolloutId) {
      const [old] = await db.select({ files: rolloutTargets.files }).from(rolloutTargets).where(and(eq(rolloutTargets.rolloutId, lkg.rolloutId), eq(rolloutTargets.clusterId, c.t.clusterId)));
      if (old?.files?.length && filesDigest(old.files) === lkg.valuesDigest) filesFrom = lkg.rolloutId;
    }
    // helm / managed: the revision that ran it, when it's older than what runs now.
    const revision = isDirectDriver(c.driver) && lkg?.revision && (c.rel.revision === null || lkg.revision < c.rel.revision) ? lkg.revision : null;
    extras.set(c.t.clusterId, { revision, filesFrom });
    forCore.push({ name: c.name, driver: c.driver, exactFiles: !!filesFrom, helmRevision: revision });
    const overrides = applicableLayers(layers, { id: c.t.clusterId, name: c.name, environment: c.environment, labels: c.labels }).reduce<Values>((acc, l) => mergeValues(acc, parseLayer(l.valuesYaml)), {});
    const changes = diffValues(mergeValues(fromDefaults, overrides), mergeValues(prevDefaults, overrides));
    const overridden = diffValues({}, overrides).map((ch) => ch.path);
    targets.push({
      clusterId: c.t.clusterId,
      name: c.name,
      environment: c.environment,
      region: c.region,
      driver: c.driver,
      fromVersion: from.version,
      release,
      wave: waveOf.get(c.t.clusterId)!,
      valuesChanges: changes.slice(0, MAX_VALUES_CHANGES),
      valuesChangesTotal: changes.length,
      overrideWarnings: overridden.filter((p) => removedValues.some((r) => p === r || p.startsWith(`${r}.`))).map((p) => `${p}: overridden here, but ${toVersion} doesn't have this key`),
    });
  }
  targets.sort((a, b) => a.wave - b.wave || a.name.localeCompare(b.name));

  const graded = rollbackReleasePlan({ chart: chart.name, fromVersion: from.version, toVersion: toVersion ?? from.version, path, removedValues, targets: forCore });
  const notes = [...graded.notes];
  if (path.removedCrds.length) notes.push(`${from.version} stopped shipping ${path.removedCrds.join(", ")}; Helm never deleted ${path.removedCrds.length === 1 ? "it" : "them"}, so ${toVersion} finds ${path.removedCrds.length === 1 ? "it" : "them"} in place.`);
  return {
    kind: "rollback",
    chart,
    toVersion: prev ? { id: prev.id, version: prev.version } : { id: from.id, version: from.version },
    removal: null,
    slice: { clusterIds: targets.map((t) => t.clusterId), waves: strategy },
    install: null,
    severity: graded.severity,
    approvalsRequired: requiredApprovals(graded.severity),
    inSlice: picked.length,
    notRunning: 0,
    paths: [],
    targets,
    excluded,
    waves,
    notes,
    rollback: { rollsBack: src.ref, fromVersion: from.version, toVersion: toVersion ?? from.version, irreversible: graded.irreversible, actions: graded.actions },
    extras,
  };
}

/** The rollback plan as createRollback would store it, policies applied, plus what blocks it. */
export async function previewRollback(db: Db, orgId: OrgId, input: RollbackInput, renderer?: RendererDeps | null) {
  const { extras: _extras, ...plan } = await planRollback(db, orgId, input);
  const { blockedBy } = await applyPolicies(db, orgId, plan, renderer);
  return { ...plan, blockedBy };
}

/** Store a rollback plan as a rollout (kind rollback), with the same locks, freezes, policies and approvals as an upgrade. */
export async function createRollback(db: Db, orgId: OrgId, input: RollbackInput & { supersede?: boolean }, actor: Actor, opts: { renderer?: RendererDeps | null; authorize?: (clusterIds: string[]) => Promise<void> | void } = {}) {
  const { extras, ...plan } = await planRollback(db, orgId, input);
  if (!plan.targets.length) {
    throw new DomainError("CONFLICT", `Nothing to roll back: ${plan.excluded.map((e) => `${e.name}: ${e.reason}`).join("; ") || `${plan.rollback.rollsBack} has no clusters`}`);
  }
  // A rollback ships no CRDs (they stay as they are), so it only takes the (cluster, release) locks.
  // Access (the API's check): rolling back needs the role on every cluster it touches.
  await opts.authorize?.(plan.targets.map((t) => t.clusterId));
  const superseded = await checkLocks(db, orgId, { chartId: plan.chart.id, toVersionId: plan.toVersion.id, kind: "rollback", targets: plan.targets }, { supersede: input.supersede });
  const { blockedBy, bakeMinutesByEnvironment } = await applyPolicies(db, orgId, plan, opts.renderer);
  if (blockedBy.length) throw new DomainError("CONFLICT", `Blocked by policy: ${blockedBy.join("; ")}`);

  const ref = await nextRef(db, orgId);
  if (superseded.length) await supersedeRollouts(db, superseded, { ref, actor: actor.name });
  const { targets, ...rest } = plan;
  const [row] = await db
    .insert(rollouts)
    .values({
      organizationId: orgId,
      ref,
      kind: "rollback",
      chartId: plan.chart.id,
      toVersionId: plan.toVersion.id,
      slice: plan.slice,
      severity: plan.severity,
      approvalsRequired: plan.approvalsRequired,
      status: plan.approvalsRequired === 0 ? "approved" : "planned",
      plan: {
        ...rest,
        bakeMinutesByEnvironment,
        targets: targets.map(({ clusterId, valuesChanges, valuesChangesTotal, overrideWarnings, objectDiff }) => ({ clusterId, valuesChanges, valuesChangesTotal, overrideWarnings, ...(objectDiff ? { objectDiff } : {}), rollback: extras.get(clusterId) ?? { revision: null, filesFrom: null } })),
      },
      createdBy: actor.id,
      createdByName: actor.name,
    })
    .returning({ id: rollouts.id });
  await db.insert(rolloutTargets).values(targets.map((t) => ({ rolloutId: row!.id, clusterId: t.clusterId, wave: t.wave, fromVersion: t.fromVersion, releaseName: t.release.name, releaseNamespace: t.release.namespace })));
  const info = plan.rollback;
  const undo = info.irreversible.length ? ` Can't undo: ${plural(info.irreversible.length, "item")} (CRDs stay, see the plan).` : "";
  await log(db, row!.id, actor.name, `Planned rollback of ${plan.chart.name} ${info.fromVersion} → ${info.toVersion} for ${plural(targets.length, "cluster")} in ${plural(plan.waves.length, "wave")} (rolls back ${info.rollsBack}).${undo}`, info.irreversible.length ? "breaking" : "info", "planned");
  const blocked = plan.excluded.filter((e) => e.blocked);
  if (blocked.length) await log(db, row!.id, "charthouse", `${plural(blocked.length, "cluster")} held back: ${blocked.map((e) => e.name).join(", ")}`, "breaking", "held_back");
  if (plan.approvalsRequired === 0) await log(db, row!.id, "charthouse", "No approvals required for these environments (environment pipeline): ready to start", "safe", "ready");
  if (superseded.length) await log(db, row!.id, actor.name, `Supersedes ${superseded.map((o) => o.ref).join(", ")}, which had delivered nothing`, "info", "superseded");
  return { ref };
}

/**
 * Whether a done upgrade can be rolled back from its page: some cluster it upgraded (not installed) and
 * no rollback of it planned yet. The plan page checks each cluster precisely.
 */
export async function rollbackOffer(db: Db, r: typeof rollouts.$inferSelect, targets: (typeof rolloutTargets.$inferSelect)[]): Promise<{ available: boolean; toVersion: string | null; reason: string } | null> {
  if (r.kind !== "upgrade" || r.status !== "done") return null;
  const upgraded = targets.filter((t) => t.fromVersion !== null && (t.status === "healthy" || t.status === "failed"));
  if (!upgraded.length) return { available: false, toVersion: null, reason: "Every cluster got it as a new install: there's no earlier version. Plan a remove rollout to take it off." };
  const rollbacks = await db.select({ ref: rollouts.ref, status: rollouts.status, plan: rollouts.plan }).from(rollouts).where(and(eq(rollouts.organizationId, r.organizationId), eq(rollouts.kind, "rollback"), eq(rollouts.chartId, r.chartId)));
  const mine = rollbacks.find((x) => x.status !== "aborted" && (x.plan as { rollback?: RollbackInfo }).rollback?.rollsBack === r.ref);
  if (mine) return { available: false, toVersion: null, reason: `Already rolled back by ${mine.ref}` };
  const counts = new Map<string, number>();
  for (const t of upgraded) counts.set(t.fromVersion!, (counts.get(t.fromVersion!) ?? 0) + 1);
  const toVersion = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
  return { available: true, toVersion, reason: `Plan a rollback of ${plural(upgraded.length, "cluster")} to ${toVersion}, the version before ${r.ref}` };
}

// ---------------------------------------------------------------------------
// Delivery

/**
 * Deliver a wave of a rollback rollout (or re-deliver its targets that aren't healthy): GitOps targets get
 * one PR per repo restoring their files, direct targets a signed helm rollback (or helm upgrade back).
 */
export async function deliverRollbackWave(db: Db, deps: GitOpsDeps, r: typeof rollouts.$inferSelect, wave: number, actor: Actor, opts: { retry?: boolean } = {}) {
  const [chart] = await db.select({ id: charts.id, name: charts.name }).from(charts).where(eq(charts.id, r.chartId));
  const [to] = await db.select({ id: chartVersions.id, version: chartVersions.version }).from(chartVersions).where(eq(chartVersions.id, r.toVersionId));
  if (!chart || !to) throw new DomainError("NOT_FOUND", "Chart version not found");
  const info = (r.plan as { rollback?: RollbackInfo }).rollback;
  const extras = new Map(((r.plan as { targets?: { clusterId: string; rollback?: TargetExtras }[] }).targets ?? []).map((t) => [t.clusterId, t.rollback ?? { revision: null, filesFrom: null }]));
  const targets = (
    await db
      .select({ t: rolloutTargets, name: clusters.name, driver: clusters.driver, repoId: clusters.gitopsRepoId })
      .from(rolloutTargets)
      .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
      .where(and(eq(rolloutTargets.rolloutId, r.id), eq(rolloutTargets.wave, wave)))
  ).filter((x) => !opts.retry || x.t.status !== "healthy");
  const set = (id: string, v: Partial<typeof rolloutTargets.$inferInsert>) => db.update(rolloutTargets).set(v).where(eq(rolloutTargets.id, id));
  const summary: string[] = [];
  const direct = { queued: 0, held: 0, busy: 0 };
  let noRepo = 0;
  let notReady = 0;
  if (targets.some((x) => isDirectDriver(x.driver))) await db.update(rollouts).set({ status: "running", currentWave: wave }).where(eq(rollouts.id, r.id));

  // Newer versions' CRDs stay: each cluster's files keep pointing at the CRDs of the version it runs now.
  const newerIds = new Map<string, { id: string; crds: boolean }>();
  const newer = async (version: string) => {
    let hit = newerIds.get(version);
    if (!hit) {
      const [v] = await db.select({ id: chartVersions.id }).from(chartVersions).where(and(eq(chartVersions.chartId, chart.id), eq(chartVersions.version, version)));
      hit = { id: v?.id ?? "", crds: v ? await shipsCrds(db, v.id) : false };
      newerIds.set(version, hit);
    }
    return hit;
  };

  const byRepo = new Map<string, (GoingBack & { files: FileChange[] })[]>();
  for (const { t, name, driver, repoId } of targets) {
    const extra = extras.get(t.clusterId) ?? { revision: null, filesFrom: null };
    if (isDirectDriver(driver)) {
      direct[await rollbackDirect(db, { ...r, status: "running", currentWave: wave }, t, name, actor, { revision: extra.revision })]++;
      continue;
    }
    if (!repoId) {
      await set(t.id, { status: "held", files: [], deliveryRef: null, prUrl: null, note: "No GitOps repo connected: connect one on the cluster page, then re-deliver this wave" });
      noRepo++;
      continue;
    }
    const repo = await getRepo(db, r.organizationId, repoId);
    const release = { namespace: t.releaseNamespace, name: t.releaseName };
    const from = t.fromVersion ?? info?.fromVersion ?? to.version;
    const exact = extra.filesFrom
      ? ((await db.select({ files: rolloutTargets.files }).from(rolloutTargets).where(and(eq(rolloutTargets.rolloutId, extra.filesFrom), eq(rolloutTargets.clusterId, t.clusterId))))[0]?.files ?? null)
      : null;
    const lkg = await rollbackTarget(db, t.clusterId, release, { version: to.version });
    const files = await filesGoingBack(db, r.organizationId, {
      chart,
      newer: from,
      newerShipsCrds: (await newer(from)).crds,
      version: to.version,
      versionId: to.id,
      clusterId: t.clusterId,
      clusterName: name,
      release,
      repo,
      lkgDigest: lkg?.valuesDigest ?? null,
      exact: exact?.map((f) => ({ path: f.path, content: f.content })) ?? null,
    });
    if (!files.ok) {
      await set(t.id, { status: "held", files: [], deliveryRef: null, prUrl: null, note: `${files.why} Publish it from the version page, then re-deliver.` });
      notReady++;
      continue;
    }
    const remarks = [files.exact ? `restores the files delivered when it last ran ${to.version} healthy` : `re-rendered ${to.version} with today's values layers`, ...files.remarks];
    byRepo.set(repoId, [...(byRepo.get(repoId) ?? []), { id: t.id, name, version: to.version, own: files.own, shared: files.shared, remarks, files: [...files.own, ...files.shared] }]);
  }

  const branch = `charthouse/${r.ref.toLowerCase()}/wave-${wave}`;
  for (const [repoId, group] of byRepo) {
    const repo = await getRepo(db, r.organizationId, repoId);
    try {
      const p = await proposeGoingBack(db, deps, repo, {
        branch,
        rolloutId: r.id,
        group,
        title: (going) => `Roll back ${chart.name} to ${to.version} on ${going.length} ${going.length === 1 ? "cluster" : "clusters"} (${r.ref} wave ${wave})`,
        body: (going, merged, held) =>
          [
            `Charthouse rollout ${r.ref}, wave ${wave}: roll ${chart.name} back${info ? ` from ${info.fromVersion}` : ""} to ${to.version}${info ? ` (rolls back ${info.rollsBack})` : ""}.`,
            "",
            "Clusters:",
            ...going.map((g) => `- ${g.name} → ${g.version} (${g.remarks.join("; ")})`),
            "",
            "What this can't undo:",
            ...(info?.irreversible.length ? info.irreversible.map((x) => `- ${x}`) : ["- Nothing CRD-related: no CRD changes between the versions."]),
            "",
            "CRDs are never downgraded: helm rollback doesn't revert CRDs, and neither does this.",
            ...(merged.length ? ["", "Hand edits merged (three-way, line based):", ...merged.map((x) => `- ${x}`)] : []),
            ...(held.length ? ["", `Held because of conflicting hand edits: ${held.map((g) => g.name).join(", ")}`] : []),
            "",
            "Merging this deploys the rollback. Health is reported back to Charthouse by each cluster's agent.",
          ].join("\n"),
      });
      for (const g of p.held) await set(g.id, { status: "held", files: g.own, deliveryRef: null, prUrl: null, note: `Hand edits in ${repo.name} conflict with the rollback, so nothing was overwritten. Resolve them, then re-deliver. ${p.conflictsFor(g)}` });
      if (p.held.length) summary.push(`${p.held.length} held: hand edits conflict in ${repo.name}`);
      const note = p.out?.prUrl ? "Rollback proposed in a pull request; merging it deploys" : p.out?.changed ? `Pushed ${branch} to ${repo.name}; merging it into ${repo.baseBranch} deploys` : `${repo.name} already has these files`;
      for (const g of p.going) await set(g.id, { status: "delivered", files: g.files, deliveryRef: `${repo.name}:${branch}`, ...prTracking(p.out?.prUrl ?? null), note: `${note} (${g.remarks.join("; ")})` });
      if (p.going.length) summary.push(p.out?.prUrl ? `PR ${p.out.prUrl} (${p.going.length})` : `${repo.name} ${branch} (${p.going.length})`);
    } catch (err) {
      const msg = (err as Error).message;
      for (const g of group) await set(g.id, { status: "held", files: g.files, note: `Couldn't propose the rollback to ${repo.name}: ${msg}. Re-deliver once fixed.` });
      await log(db, r.id, "charthouse", `Couldn't propose wave ${wave} of the rollback to ${repo.name}: ${msg}`, "breaking", "delivery_failed");
    }
  }

  await db.update(rollouts).set({ status: "running", currentWave: wave }).where(eq(rollouts.id, r.id));
  if (noRepo) summary.push(`${noRepo} held: no GitOps repo`);
  if (notReady) summary.push(`${notReady} held: version not published`);
  if (direct.queued) summary.push(`${direct.queued} queued for the agent (signed helm rollback/upgrade)`);
  if (direct.held) summary.push(`${direct.held} held: direct apply not ready`);
  if (direct.busy) summary.push(`${direct.busy} still running a command`);
  await log(db, r.id, actor.name, `Wave ${wave} of the rollback ${opts.retry ? "re-delivered" : "delivered"}: ${summary.join(", ") || "nothing to deliver"}`, "info", "delivered");
}
