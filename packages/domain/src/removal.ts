/**
 * Release removal: a remove rollout takes a chart's release off the clusters
 * of a slice. It is a rollout like any other (rollouts.ts): plan → approval →
 * waves → delivery → health, with the same locks, freezes, notifications and
 * activity log. Only the last step differs per driver:
 *
 * - flux: one PR per wave and repo (never the base branch) that deletes the
 *   cluster's overlay (`clusters/<cluster>/<chart>/`) and `<chart>.flux.yaml`,
 *   drops that entry from the cluster index, and deletes the shared version
 *   base (`apps/<chart>/<version>/`) only when no other cluster's files in the
 *   repo still point at it.
 * - argocd: the same PR shape, deleting the cluster's Application (and its
 *   secret files), plus layer value files and CRD directories no other
 *   Application uses.
 * - helm, managed: a signed helm-uninstall through the cluster's agent
 *   (commands.ts), only where direct apply is turned on.
 *
 * A target is done when the agent no longer reports the release
 * (namespace/name of this chart). Removals can't be reverted.
 */
import { FLUX_INDEX_FILE, mergeFluxIndex } from "@charthouse/core/flux-index";
import { clusterChartPaths, REMOVE_SEVERITY, removalApprovals, removalNotes, removalState, sharedReferences, unreferenced } from "@charthouse/core/removal";
import { plural } from "@charthouse/core/format";
import { DIRECT_APPROVAL_NOTE, planWaves } from "@charthouse/core/rollout";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, inArray, ne } from "drizzle-orm";

import { deliverRemovalDirect, isDirectDriver } from "./commands";
import { DomainError } from "./errors";
import { getRepo, listBaseFiles, proposeChange, readBaseFiles, type GitOpsDeps, type GitopsRepo } from "./gitops";
import { checkLocks, supersedeRollouts } from "./locks";
import { prTracking } from "./pull-requests";
import { checkRolloutPolicies } from "./policies";
import { ownershipHolds, rolloutOwnershipHolds } from "./ownership";
import { OWNERSHIP_HOLD_REF } from "@charthouse/core/ownership";
import { describeSlice, log, matchesSlice, nextRef, type Actor, type Plan, type Slice } from "./rollouts";
import { assertClustersInOrg, inOrgFleet, type OrgId } from "./scope";
import { releaseKey } from "./release-key";

const { rollouts, rolloutTargets, charts, chartVersions, clusters, observedReleases, crdRevisions, crds, gitopsWrittenFiles } = schema;

export type RemovalInput = { chartId: string; slice: Slice };

// ---------------------------------------------------------------------------
// Plan

/**
 * The removal plan for a slice: every cluster in it where the agents report a
 * release of the chart becomes a target, keeping that release's
 * namespace/name and version. Clusters that don't run it are only counted
 * (`notRunning`). Nothing is stored. The chart and any picked clusters must be
 * the organization's (NOT_FOUND otherwise).
 */
export async function planRemoval(db: Db, orgId: OrgId, input: RemovalInput): Promise<Plan> {
  const [chart] = await db
    .select({ id: charts.id, name: charts.name })
    .from(charts)
    .where(and(eq(charts.id, input.chartId), eq(charts.organizationId, orgId)));
  if (!chart) throw new DomainError("NOT_FOUND", "Chart not found");
  if (input.slice.clusterIds?.length) await assertClustersInOrg(db, orgId, input.slice.clusterIds);
  const catalog = await db
    .select({ id: chartVersions.id, version: chartVersions.version })
    .from(chartVersions)
    .where(and(eq(chartVersions.chartId, chart.id), ne(chartVersions.status, "draft")));

  const inSlice = (await db.select().from(clusters).where(inOrgFleet(orgId)).orderBy(asc(clusters.name))).filter((c) => matchesSlice(c, input.slice));
  const releases = inSlice.length
    ? await db
        .select({ clusterId: observedReleases.clusterId, name: releaseKey.name, namespace: releaseKey.namespace, version: observedReleases.version })
        .from(observedReleases)
        .where(and(eq(observedReleases.chart, chart.name), inArray(observedReleases.clusterId, inSlice.map((c) => c.id))))
        .orderBy(asc(releaseKey.namespace), asc(releaseKey.name))
    : [];
  const byCluster = new Map<string, (typeof releases)[number][]>();
  for (const r of releases) byCluster.set(r.clusterId, [...(byCluster.get(r.clusterId) ?? []), r]);
  // A cluster where the chart isn't running is simply not a target.
  const runningAll = inSlice.filter((c) => byCluster.has(c.id));
  const releaseOf = (id: string) => byCluster.get(id)![0]!;
  // Ownership (ownership.ts): only releases Charthouse delivers are removed here; the rest are held with the release to adopt.
  const holds = await ownershipHolds(db, orgId, runningAll.map((c) => ({ key: c.id, clusterId: c.id, cluster: c.name, namespace: releaseOf(c.id).namespace, name: releaseOf(c.id).name, chart: chart.name, action: "remove" as const })));
  const excluded: Plan["excluded"] = runningAll
    .filter((c) => holds.has(c.id))
    .map((c) => {
      const h = holds.get(c.id)!;
      return { clusterId: c.id, name: c.name, fromVersion: releaseOf(c.id).version, reason: h.reason, blocked: true, ...(h.adopt ? { adopt: h.adopt } : {}) };
    });
  const running = runningAll.filter((c) => !holds.has(c.id));

  // Reference version: the newest catalog version the targets run, else the newest in the catalog.
  const newest = <T extends { version: string }>(rows: T[]) =>
    [...rows].sort((a, b) => {
      const x = parseSemVer(a.version);
      const y = parseSemVer(b.version);
      return x && y ? compareSemVer(y, x) : b.version.localeCompare(a.version);
    })[0];
  const runningVersions = new Set(running.map((c) => releaseOf(c.id).version));
  const inCatalog = catalog.filter((v) => runningVersions.has(v.version));
  const ref = newest(inCatalog) ?? newest(catalog);
  if (!ref) throw new DomainError("CONFLICT", `${chart.name} has no published version in the catalog; import the version the clusters run first`);

  // What Helm leaves behind: the CRDs (crds/) of every version the targets run. CRDs in templates/ are part of the release: deleted with it.
  const crdRows = inCatalog.length
    ? await db
        .selectDistinct({ name: crds.name, templated: crdRevisions.templated })
        .from(crdRevisions)
        .innerJoin(crds, eq(crds.id, crdRevisions.crdId))
        .where(inArray(crdRevisions.chartVersionId, inCatalog.map((v) => v.id)))
    : [];
  const crdsLeft = [...new Set(crdRows.filter((c) => !c.templated).map((c) => c.name))].sort();
  const templatedCrds = [...new Set(crdRows.filter((c) => c.templated).map((c) => c.name))].filter((n) => !crdsLeft.includes(n)).sort();

  const waves = planWaves(
    running.map((c) => ({ clusterId: c.id, name: c.name, environment: c.environment, region: c.region })),
    { strategy: input.slice.waves },
  );
  const waveOf = new Map(waves.flatMap((w) => w.clusterIds.map((id) => [id, w.n] as const)));

  const notes = removalNotes({ chart: chart.name, crds: crdsLeft, drivers: running.map((c) => c.driver) });
  if (templatedCrds.length) {
    notes.push(`${templatedCrds.join(", ")} ${templatedCrds.length === 1 ? "is" : "are"} templated by the chart (templates/, not crds/), so helm uninstall deletes ${templatedCrds.length === 1 ? "it" : "them"}, and every custom resource of ${templatedCrds.length === 1 ? "that kind" : "those kinds"} with ${templatedCrds.length === 1 ? "it" : "them"}, unless annotated helm.sh/resource-policy: keep.`);
  }
  const unknown = [...runningVersions].filter((v) => !catalog.some((c) => c.version === v));
  if (unknown.length) notes.push(`Some clusters run ${chart.name} ${unknown.join(", ")}, which ${unknown.length === 1 ? "isn't" : "aren't"} in the catalog, so the CRDs ${unknown.length === 1 ? "it ships" : "they ship"} can't be listed here. Helm leaves those too.`);
  for (const c of running) {
    const all = byCluster.get(c.id)!;
    if (all.length > 1) {
      const keep = all.slice(1).map((r) => `${r.namespace}/${r.name}`);
      notes.push(`${c.name} runs ${all.length} releases of ${chart.name}: this removal takes off ${all[0]!.namespace}/${all[0]!.name} only. Plan another removal for ${keep.join(", ")} once this one is done.`);
    }
  }

  return {
    kind: "remove",
    chart,
    toVersion: { id: ref.id, version: ref.version },
    removal: { crdsLeft },
    slice: input.slice,
    install: null,
    severity: REMOVE_SEVERITY,
    approvalsRequired: removalApprovals(),
    inSlice: inSlice.length,
    notRunning: inSlice.length - runningAll.length,
    paths: [],
    targets: running
      .map((c) => {
        const r = releaseOf(c.id);
        return {
          clusterId: c.id,
          name: c.name,
          environment: c.environment,
          region: c.region,
          driver: c.driver,
          fromVersion: r.version,
          release: { name: r.name, namespace: r.namespace },
          wave: waveOf.get(c.id)!,
          valuesChanges: [],
          valuesChangesTotal: 0,
          overrideWarnings: [],
        };
      })
      .sort((a, b) => a.wave - b.wave || a.name.localeCompare(b.name)),
    excluded,
    waves,
    notes,
  };
}

/**
 * The lifecycle policies that apply to a removal, in place: freezes (blocking)
 * and upcoming ones (warnings), each environment's bake time and approvals,
 * never fewer than one approver. Returns what blocks it outright.
 */
async function applyRemovalPolicies(db: Db, orgId: OrgId, plan: Plan): Promise<{ blockedBy: string[]; bakeMinutesByEnvironment: Record<string, number> }> {
  const policy = await checkRolloutPolicies(db, orgId, {
    chartId: plan.chart.id,
    toVersionId: plan.toVersion.id,
    environments: [...new Set(plan.targets.map((t) => t.environment))],
    severity: plan.severity,
    removal: true,
  });
  plan.approvalsRequired = removalApprovals(policy.approvalsRequired);
  // Always at least one already; direct-driver plans say why it matters (core/rollout directApprovalFloor).
  if (plan.targets.some((t) => isDirectDriver(t.driver)) && !plan.notes.includes(DIRECT_APPROVAL_NOTE)) plan.notes.push(DIRECT_APPROVAL_NOTE);
  plan.notes.push(...policy.warnings);
  return { blockedBy: [...new Set(policy.blocked)], bakeMinutesByEnvironment: policy.bakeMinutesByEnvironment };
}

/** The removal plan as createRemoval would store it, policies applied, plus what blocks it. */
export async function previewRemoval(db: Db, orgId: OrgId, input: RemovalInput) {
  const plan = await planRemoval(db, orgId, input);
  const { blockedBy } = await applyRemovalPolicies(db, orgId, plan);
  return { ...plan, blockedBy };
}

/** Store a removal plan as a rollout (kind remove). Always waits for at least one approval besides the drafter. */
export async function createRemoval(db: Db, orgId: OrgId, input: RemovalInput & { supersede?: boolean }, actor: Actor, opts: { authorize?: (clusterIds: string[]) => Promise<void> | void } = {}) {
  const plan = await planRemoval(db, orgId, { chartId: input.chartId, slice: input.slice });
  if (!plan.targets.length) {
    throw new DomainError("CONFLICT", plan.excluded.length ? `Nothing to remove: every cluster that runs ${plan.chart.name} is held. ${plan.excluded.map((e) => e.reason).join(" ")}` : `Nothing to remove: no cluster in this slice runs ${plan.chart.name}`);
  }
  // Locks: one active rollout per (cluster, release), removals included.
  // Access (the API's check): planning needs the role on every cluster the plan touches.
  await opts.authorize?.(plan.targets.map((t) => t.clusterId));
  const superseded = await checkLocks(db, orgId, { chartId: plan.chart.id, toVersionId: plan.toVersion.id, kind: "remove", targets: plan.targets }, { supersede: input.supersede });
  const { blockedBy, bakeMinutesByEnvironment } = await applyRemovalPolicies(db, orgId, plan);
  if (blockedBy.length) throw new DomainError("CONFLICT", `Blocked by policy: ${blockedBy.join("; ")}`);

  const ref = await nextRef(db, orgId);
  if (superseded.length) await supersedeRollouts(db, superseded, { ref, actor: actor.name });
  const { targets, ...rest } = plan;
  const [row] = await db
    .insert(rollouts)
    .values({
      organizationId: orgId,
      ref,
      kind: "remove",
      chartId: plan.chart.id,
      toVersionId: plan.toVersion.id,
      slice: plan.slice,
      severity: plan.severity,
      approvalsRequired: plan.approvalsRequired,
      status: "planned",
      plan: { ...rest, bakeMinutesByEnvironment, targets: targets.map(({ clusterId }) => ({ clusterId, valuesChanges: [], valuesChangesTotal: 0, overrideWarnings: [] })) },
      createdBy: actor.id,
      createdByName: actor.name,
    })
    .returning({ id: rollouts.id });
  await db.insert(rolloutTargets).values(targets.map((t) => ({ rolloutId: row!.id, clusterId: t.clusterId, wave: t.wave, fromVersion: t.fromVersion, releaseName: t.release.name, releaseNamespace: t.release.namespace })));
  await log(db, row!.id, actor.name, `Planned removal of ${plan.chart.name} from ${plural(targets.length, "cluster")} in ${plural(plan.waves.length, "wave")} (${describeSlice(plan.slice)}). Needs ${plan.approvalsRequired} ${plan.approvalsRequired === 1 ? "approval" : "approvals"}; can't be undone.`, "breaking", "planned");
  if (superseded.length) await log(db, row!.id, actor.name, `Supersedes ${superseded.map((o) => o.ref).join(", ")}, which had delivered nothing`, "info", "superseded");
  return { ref };
}

// ---------------------------------------------------------------------------
// Delivery

type Target = typeof rolloutTargets.$inferSelect;
type Going = { t: Target; name: string; driver: "flux" | "argocd"; own: string[]; candidates: string[]; index: { dir: string; entry: string } | null; argoFinalizer: boolean | null };

const FINALIZER = "resources-finalizer.argocd.argoproj.io";
const join = (...parts: string[]) => parts.filter(Boolean).join("/").replace(/\/+/g, "/");

/**
 * Deliver a wave of a remove rollout (or re-deliver its targets that aren't
 * done): GitOps targets get one PR per repo deleting their files, direct
 * targets a signed helm-uninstall each.
 */
export async function deliverRemovalWave(db: Db, deps: GitOpsDeps, r: typeof rollouts.$inferSelect, wave: number, actor: Actor, opts: { retry?: boolean } = {}) {
  const [chart] = await db.select({ name: charts.name }).from(charts).where(eq(charts.id, r.chartId));
  const chartName = chart!.name;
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
  // Direct drivers need the rollout running before their commands can be leased.
  if (targets.some((x) => isDirectDriver(x.driver))) await db.update(rollouts).set({ status: "running", currentWave: wave }).where(eq(rollouts.id, r.id));

  const byRepo = new Map<string, { t: Target; name: string; driver: "flux" | "argocd" }[]>();
  // Ownership, again at delivery: never remove a release Charthouse doesn't deliver (ownership.ts).
  const owned = await rolloutOwnershipHolds(db, r, targets.map(({ t, name }) => ({ ...t, cluster: name })));
  let notOurs = 0;
  for (const { t, name, driver, repoId } of targets) {
    const hold = owned.get(t.id);
    if (hold) {
      await set(t.id, { status: "held", files: [], deliveryRef: OWNERSHIP_HOLD_REF, prUrl: null, note: hold.reason });
      notOurs++;
      continue;
    }
    if (isDirectDriver(driver)) {
      direct[await deliverRemovalDirect(db, { ...r, status: "running", currentWave: wave }, t, name, actor)]++;
      continue;
    }
    if (!repoId) {
      await set(t.id, { status: "held", files: [], deliveryRef: null, prUrl: null, note: "No GitOps repo connected: connect the repo that holds this cluster's files on the cluster page, then re-deliver this wave" });
      noRepo++;
      continue;
    }
    byRepo.set(repoId, [...(byRepo.get(repoId) ?? []), { t, name, driver: driver as "flux" | "argocd" }]);
  }

  const branch = `charthouse/${r.ref.toLowerCase()}/wave-${wave}`;
  const crdsLeft = ((r.plan as { removal?: { crdsLeft?: string[] } }).removal?.crdsLeft ?? []) as string[];
  for (const [repoId, group] of byRepo) {
    const repo = await getRepo(db, r.organizationId, repoId);
    try {
      const out = await proposeRemoval(db, repo, deps, { r, chartName, branch, wave, group, crdsLeft });
      for (const g of out.held) await set(g.t.id, { status: "held", files: [], deliveryRef: null, prUrl: null, note: g.note });
      for (const g of out.going) {
        const note = out.prUrl ? "Removal proposed in a pull request; merging it removes the release" : out.changed ? `Pushed ${branch} to ${repo.name}; merging it into ${repo.baseBranch} removes the release` : `${repo.name} already has this change`;
        const argo = g.driver === "argocd" ? (g.argoFinalizer ? ` The Application has ${FINALIZER}: Argo CD deletes its objects (CRDs it syncs included).` : ` The Application has no ${FINALIZER}: Argo CD deletes only the Application and leaves the workloads running, unless you add the finalizer to the live Application before merging.`) : "";
        await set(g.t.id, { status: "delivered", files: [...g.own].sort().map((path) => ({ path, content: "", note: "deleted" })), deliveryRef: `${repo.name}:${branch}`, ...prTracking(out.prUrl), note: `${note}.${argo}` });
      }
      if (out.going.length) summary.push(out.prUrl ? `PR ${out.prUrl} (${out.going.length})` : `${repo.name} ${branch} (${out.going.length})`);
      if (out.held.length) summary.push(`${out.held.length} held in ${repo.name}`);
    } catch (err) {
      const msg = (err as Error).message;
      for (const g of group) await set(g.t.id, { status: "held", files: [], note: `Couldn't propose the removal to ${repo.name}: ${msg}. Re-deliver once fixed.` });
      await log(db, r.id, "charthouse", `Couldn't propose wave ${wave} of the removal to ${repo.name}: ${msg}`, "breaking", "delivery_failed");
    }
  }

  await db.update(rollouts).set({ status: "running", currentWave: wave }).where(eq(rollouts.id, r.id));
  if (notOurs) summary.push(`${notOurs} held: not delivered by Charthouse (adopt first)`);
  if (noRepo) summary.push(`${noRepo} held: no GitOps repo`);
  if (direct.queued) summary.push(`${direct.queued} queued for the agent (signed helm-uninstall)`);
  if (direct.held) summary.push(`${direct.held} held: direct apply not ready`);
  if (direct.busy) summary.push(`${direct.busy} still running a command`);
  await log(db, r.id, actor.name, `Wave ${wave} of the removal ${opts.retry ? "re-delivered" : "delivered"}: ${summary.join(", ") || "nothing to deliver"}`, "info", "delivered");
}

/**
 * One repo's part of a removal wave: work out each cluster's own files on the
 * base branch, the shared ones nothing else references any more, the index
 * edits, and propose it all as one change.
 */
async function proposeRemoval(
  db: Db,
  repo: GitopsRepo,
  deps: GitOpsDeps,
  input: { r: typeof rollouts.$inferSelect; chartName: string; branch: string; wave: number; group: { t: Target; name: string; driver: "flux" | "argocd" }[]; crdsLeft: string[] },
) {
  const { r, chartName, group } = input;
  const prefix = repo.pathPrefix.replace(/^\/+|\/+$/g, "");
  const going: Going[] = [];
  const held: { t: Target; note: string }[] = [];

  for (const g of group) {
    const p = clusterChartPaths({ prefix, cluster: g.name, chart: chartName });
    if (g.driver === "flux") {
      const overlay = await listBaseFiles(repo, deps, [p.overlayDir]);
      const read = await readBaseFiles(repo, deps, [p.fluxFile, `${p.overlayDir}/kustomization.yaml`]);
      const own = [...overlay, ...(read.get(p.fluxFile) != null ? [p.fluxFile] : [])];
      if (!own.length) {
        held.push({ t: g.t, note: `Nothing to remove in ${repo.name}: ${p.fluxFile} and ${p.overlayDir}/ aren't on ${repo.baseBranch}, so this release isn't delivered from this repo (or its delivery isn't merged yet). Remove it where it's defined, or merge the pending delivery and re-deliver.` });
        continue;
      }
      const candidates = [...read.values()].flatMap((c) => (c ? sharedReferences(c, chartName) : []));
      going.push({ t: g.t, name: g.name, driver: "flux", own, candidates, index: { dir: p.clusterDir, entry: p.fluxEntry }, argoFinalizer: null });
    } else {
      const read = await readBaseFiles(repo, deps, [p.applicationFile, p.argoSecretNames]);
      const app = read.get(p.applicationFile) ?? null;
      const extra = await listBaseFiles(repo, deps, [p.argoSecretsDir, p.argoSecretValuesDir]);
      const own = [...(app != null ? [p.applicationFile] : []), ...(read.get(p.argoSecretNames) != null ? [p.argoSecretNames] : []), ...extra];
      if (!own.length) {
        held.push({ t: g.t, note: `Nothing to remove in ${repo.name}: ${p.applicationFile} isn't on ${repo.baseBranch}, so this release isn't delivered from this repo (or its delivery isn't merged yet). Remove it where it's defined, or merge the pending delivery and re-deliver.` });
        continue;
      }
      going.push({ t: g.t, name: g.name, driver: "argocd", own, candidates: app ? sharedReferences(app, chartName) : [], index: null, argoFinalizer: app ? app.includes(FINALIZER) : false });
    }
  }
  if (!going.length) return { going, held, prUrl: null, changed: false };

  // Shared files: deleted only when no other cluster's files for this chart in the repo still point at them.
  const removedDirs = new Set(going.map((g) => clusterChartPaths({ prefix, cluster: g.name, chart: chartName }).clusterDir));
  const remaining = await remainingReferences(db, repo, deps, chartName, prefix, removedDirs);
  const sharedGone = unreferenced(going.flatMap((g) => g.candidates), remaining, chartName);
  const sharedKept = [...new Set(going.flatMap((g) => g.candidates))].filter((c) => !sharedGone.includes(c)).sort();
  const versionDirs = sharedGone.filter((s) => !s.endsWith(".yaml")).map((s) => join(prefix, s));
  const sharedFiles = [...(await listBaseFiles(repo, deps, versionDirs)), ...sharedGone.filter((s) => s.endsWith(".yaml")).map((s) => join(prefix, s))];

  // Flux: drop each cluster's entry from its index (merged with what the base has; other entries stay).
  const indexFiles: { path: string; content: string }[] = [];
  const indexes = going.filter((g) => g.index);
  if (indexes.length) {
    const paths = indexes.map((g) => `${g.index!.dir}/${FLUX_INDEX_FILE}`);
    const current = await readBaseFiles(repo, deps, paths);
    for (const g of indexes) {
      const path = `${g.index!.dir}/${FLUX_INDEX_FILE}`;
      const existing = current.get(path) ?? null;
      // No index: the bootstrap Kustomization applies the directory as it is, so deleting the files is enough.
      if (existing === null) continue;
      try {
        indexFiles.push({ path, content: mergeFluxIndex(existing, [], [g.index!.entry]) });
      } catch (err) {
        throw new DomainError("CONFLICT", `${path}: ${(err as Error).message}. Fix it in the repo, then re-deliver.`);
      }
    }
  }

  const deletes = [...new Set([...going.flatMap((g) => g.own), ...sharedFiles])].sort();
  const drivers = [...new Set(going.map((g) => g.driver))];
  const title = `Remove ${chartName} from ${going.length} ${going.length === 1 ? "cluster" : "clusters"} (${r.ref} wave ${input.wave})`;
  const body = [
    `Charthouse remove rollout ${r.ref}, wave ${input.wave}: take ${chartName} off these clusters.`,
    "",
    "Clusters:",
    ...going.map((g) => `- ${g.name}: release ${g.t.releaseNamespace}/${g.t.releaseName}${g.t.fromVersion ? ` (${chartName} ${g.t.fromVersion})` : ""}${g.driver === "argocd" ? (g.argoFinalizer ? ` · Application has ${FINALIZER}` : ` · Application has NO ${FINALIZER}: Argo CD will leave the workloads running`) : ""}`),
    "",
    "Deleted in this change:",
    ...deletes.map((p) => `- ${p}`),
    ...indexFiles.map((f) => `- ${f.path}: entry removed (other entries kept)`),
    ...(sharedKept.length ? ["", "Kept, still used by other clusters in this repo:", ...sharedKept.map((s) => `- ${join(prefix, s)}`)] : []),
    "",
    "What stays on the cluster:",
    input.crdsLeft.length ? `- CRDs (Helm never deletes them), with all their custom resources: ${input.crdsLeft.join(", ")}` : "- CRDs: none shipped by the versions these clusters run (Helm never deletes CRDs anyway)",
    "- PersistentVolumeClaims created from StatefulSet volumeClaimTemplates (not part of the release), and their volumes",
    "",
    ...removalNotes({ chart: chartName, crds: input.crdsLeft, drivers }).slice(2).map((n) => `> ${n}`),
    "",
    "Merging this removes the release. Charthouse marks each cluster done once its agent no longer reports the release.",
  ].join("\n");
  const out = await proposeChange(repo, deps, { branch: input.branch, files: indexFiles, deletes, title, body });
  return { going, held, prUrl: out.prUrl, changed: out.changed };
}

/**
 * The content of every other cluster's files for this chart that the base
 * branch still has: overlays, `.flux.yaml` files and Applications, from the
 * clusters connected to this repo and from what Charthouse wrote there.
 */
async function remainingReferences(db: Db, repo: GitopsRepo, deps: GitOpsDeps, chart: string, prefix: string, removedDirs: Set<string>): Promise<string[]> {
  const connected = await db.select({ name: clusters.name }).from(clusters).where(and(inOrgFleet(repo.organizationId), eq(clusters.gitopsRepoId, repo.id)));
  const fromClusters = connected.flatMap((c) => {
    const p = clusterChartPaths({ prefix, cluster: c.name, chart });
    return [`${p.overlayDir}/kustomization.yaml`, p.fluxFile, p.applicationFile];
  });
  const written = (await db.select({ path: gitopsWrittenFiles.path }).from(gitopsWrittenFiles).where(eq(gitopsWrittenFiles.repoId, repo.id))).map((w) => w.path);
  const clustersRoot = join(prefix, "clusters");
  const mine = (path: string) => {
    if (!path.startsWith(`${clustersRoot}/`)) return false;
    const rest = path.slice(clustersRoot.length + 1).split("/");
    return rest.length >= 2 && (rest[1] === `${chart}.flux.yaml` || rest[1] === `${chart}.application.yaml` || (rest[1] === chart && rest[2] === "kustomization.yaml"));
  };
  const paths = [...new Set([...fromClusters, ...written.filter(mine)])].filter((p) => ![...removedDirs].some((d) => p.startsWith(`${d}/`)));
  const contents = await readBaseFiles(repo, deps, paths);
  return [...contents.values()].filter((c): c is string => c !== null);
}

// ---------------------------------------------------------------------------
// Health

/**
 * Bring a remove rollout's delivered (and failed) targets up to date from the
 * agents' last reports: gone from the report is done (healthy); a direct
 * uninstall still reported past REMOVAL_TIMEOUT_MS fails. Returns whether a
 * target newly failed (for the failure budget).
 */
export async function refreshRemovalTargets(db: Db, r: typeof rollouts.$inferSelect, chartName: string, delivered: Target[]): Promise<boolean> {
  if (!delivered.length) return false;
  const info = await db.select({ id: clusters.id, name: clusters.name, driver: clusters.driver, lastSeenAt: clusters.lastSeenAt }).from(clusters).where(inArray(clusters.id, delivered.map((t) => t.clusterId)));
  const seen = await db
    .select({ clusterId: observedReleases.clusterId, name: releaseKey.name, namespace: releaseKey.namespace, observedAt: observedReleases.observedAt })
    .from(observedReleases)
    .where(and(eq(observedReleases.chart, chartName), inArray(observedReleases.clusterId, delivered.map((t) => t.clusterId))));
  let newlyFailed = false;
  for (const t of delivered) {
    const c = info.find((x) => x.id === t.clusterId);
    const rel = seen.find((s) => s.clusterId === t.clusterId && s.namespace === t.releaseNamespace && s.name === t.releaseName);
    // Still there as of the agent's last report (a release row's observed_at only moves when the release list changes).
    const state = removalState({ present: !!rel, observedAt: rel ? (c?.lastSeenAt ?? rel.observedAt) : null, deliveredAt: t.updatedAt, direct: isDirectDriver(c?.driver ?? "flux") });
    const release = `${t.releaseNamespace}/${t.releaseName}`;
    if (state === "removed" && t.status !== "healthy") {
      await db.update(rolloutTargets).set({ status: "healthy", note: `Removed: ${c?.name ?? "the cluster"}'s agent no longer reports ${release}` }).where(eq(rolloutTargets.id, t.id));
      await log(db, r.id, "agent", `${c?.name ?? "cluster"} no longer reports ${chartName} ${release}: removed`, "safe", "healthy");
      // Its Flux / Argo CD settings (an adopted release's chart form, Application and spec fields) go with it: a new install starts from Charthouse's defaults.
      await db
        .delete(schema.fluxReleaseSettings)
        .where(and(eq(schema.fluxReleaseSettings.clusterId, t.clusterId), eq(schema.fluxReleaseSettings.chartId, r.chartId), eq(schema.fluxReleaseSettings.releaseNamespace, t.releaseNamespace), eq(schema.fluxReleaseSettings.releaseName, t.releaseName)));
      await db
        .delete(schema.argocdReleaseSettings)
        .where(and(eq(schema.argocdReleaseSettings.clusterId, t.clusterId), eq(schema.argocdReleaseSettings.chartId, r.chartId), eq(schema.argocdReleaseSettings.releaseNamespace, t.releaseNamespace), eq(schema.argocdReleaseSettings.releaseName, t.releaseName)));
    } else if (state === "stuck" && t.status !== "failed") {
      await db.update(rolloutTargets).set({ status: "failed", note: `helm uninstall reported success, but the agent still reports ${release} ${Math.round((Date.now() - t.updatedAt.getTime()) / 60_000)} min later. Check the release on the cluster (a stuck hook or finalizer), then re-deliver.` }).where(eq(rolloutTargets.id, t.id));
      await log(db, r.id, "agent", `${c?.name ?? "cluster"} still reports ${chartName} ${release} after the uninstall`, "breaking", "failed");
      newlyFailed = true;
    }
  }
  return newlyFailed;
}
