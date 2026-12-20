/**
 * Rollbacks for rollouts: last known good per (cluster, release), the per-wave
 * rollback plan, reverting a wave through Git, and the failure budget that
 * pauses a rollout on its own.
 *
 * Reverts follow the same rules as deliveries: a charthouse/ branch and a PR,
 * never the base branch. They only rewrite each reverted cluster's own files
 * (its overlay or Application); shared files (version bases, CRDs, layer
 * value files) are written only where the repo doesn't have them yet, so no
 * other wave or cluster moves. CRDs are never downgraded: a reverted cluster
 * keeps pointing at the CRDs this rollout applied.
 */
import { createHash } from "node:crypto";

import { REMOVAL_NOT_REVERTABLE } from "@charthouse/core/removal";
import { failureBudget, rollbackPlan as computeRollbackPlan, type RollbackPath, type RollbackRow } from "@charthouse/core/rollback";
import type { MigrationTarget } from "@charthouse/core/paths";
import type { Wave } from "@charthouse/core/rollout";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, desc, eq, ne } from "drizzle-orm";

import { revertDirect } from "./commands";
import { DomainError } from "./errors";
import { getRepo, proposeChange, readBaseFiles, type FileChange, type GitOpsDeps, type GitopsRepo } from "./gitops";
import { fluxIndexFiles } from "./flux-index";
import { describeConflicts, reconcileWithRepo, recordWritten } from "./handedits";
import { notifyRolloutEvent } from "./notify";
import { publishRollout } from "./realtime";
import { rolloutByRef, type OrgId } from "./scope";
import { effectiveValues } from "./values";

const { rollouts, rolloutTargets, rolloutEvents, charts, chartVersions, clusters, crdRevisions, lastKnownGood } = schema;

type Actor = { id: string; name: string };
type Kind = NonNullable<(typeof rolloutEvents.$inferInsert)["kind"]>;

async function log(db: Db, rolloutId: string, actor: string, message: string, tone: "info" | "breaking" | "safe", kind: Kind) {
  await db.insert(rolloutEvents).values({ rolloutId, actor, message, tone, kind });
  await notifyRolloutEvent(db, { rolloutId, kind, actor, message });
  await publishRollout(db, rolloutId);
}

const isGitOps = (d: string) => d === "flux" || d === "argocd";

/** The note on a reverted wave's new installs: removing a release is left to people. */
export const INSTALL_NOT_REVERTABLE =
  "Revert not proposed: this cluster got the chart as a new install, and a revert never removes a release. To take it off, plan a remove rollout (Remove from clusters… on the chart or cluster page): it goes through approval and the cluster's driver like any rollout.";
// Same as the renderer's (core/values renderDelivery).
const slug = (s: string) => s.replace(/[^a-z0-9.-]+/gi, "-").toLowerCase();
const joinPath = (...parts: string[]) => parts.filter(Boolean).join("/").replace(/\/+/g, "/");

/** sha256 over the delivered files (path and content, sorted by path): identifies the values a cluster got without storing them again. */
export function filesDigest(files: { path: string; content: string }[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) h.update(`${f.path}\0${f.content}\0`);
  return h.digest("hex");
}

// ---------------------------------------------------------------------------
// Last known good

export type LastKnownGood = { version: string; chartVersionId: string | null; valuesDigest: string; rolloutId: string | null; revision: number | null; recordedAt: string };

/** Record a healthy state, unless it's the same as the latest one recorded. `revision`: the Helm revision the agent reported. */
export async function recordLastKnownGood(
  db: Db,
  input: { clusterId: string; release: { namespace: string; name: string }; chartId: string; chartVersionId: string; version: string; files: { path: string; content: string }[]; rolloutId: string | null; revision?: number | null; valuesFingerprint?: string | null },
) {
  const valuesDigest = filesDigest(input.files);
  const latest = await rollbackTarget(db, input.clusterId, input.release);
  // The same state again is not a new record (also when it's what a person accepted): it stays the drift baseline.
  if (latest && latest.version === input.version && latest.valuesDigest === valuesDigest && (latest.revision ?? null) === (input.revision ?? null)) return;
  await db.insert(lastKnownGood).values({
    clusterId: input.clusterId,
    releaseNamespace: input.release.namespace,
    releaseName: input.release.name,
    chartId: input.chartId,
    chartVersionId: input.chartVersionId,
    version: input.version,
    valuesDigest,
    revision: input.revision ?? null,
    rolloutId: input.rolloutId,
    valuesFingerprint: input.valuesFingerprint ?? null,
  });
}

/**
 * The last known good state of a release on a cluster: the newest healthy
 * record, skipping `excludeVersion` (the version being rolled back from), or
 * only of `version`. Null when nothing healthy was recorded.
 */
export async function rollbackTarget(db: Db, clusterId: string, release: { namespace: string; name: string }, opts: { excludeVersion?: string; version?: string } = {}): Promise<LastKnownGood | null> {
  const conds = [eq(lastKnownGood.clusterId, clusterId), eq(lastKnownGood.releaseNamespace, release.namespace), eq(lastKnownGood.releaseName, release.name)];
  if (opts.excludeVersion) conds.push(ne(lastKnownGood.version, opts.excludeVersion));
  if (opts.version) conds.push(eq(lastKnownGood.version, opts.version));
  const [row] = await db.select().from(lastKnownGood).where(and(...conds)).orderBy(desc(lastKnownGood.recordedAt)).limit(1);
  return row ? { version: row.version, chartVersionId: row.chartVersionId, valuesDigest: row.valuesDigest, rolloutId: row.rolloutId, revision: row.revision ?? null, recordedAt: row.recordedAt.toISOString() } : null;
}

// ---------------------------------------------------------------------------
// Rollback plan (shown on the rollout page)

export type RollbackPlanRow = RollbackRow & { lastKnownGood: { cluster: string; version: string | null }[] };

export async function rollbackPlanFor(
  db: Db,
  input: { waves: Wave[]; paths: RollbackPath[]; toVersion: string; targets: { clusterId: string; name: string; wave: number; fromVersion: string | null; driver: "flux" | "argocd" | "helm" | "managed"; release: { namespace: string; name: string }; migrations?: MigrationTarget[] }[] },
): Promise<RollbackPlanRow[]> {
  const rows = computeRollbackPlan(input.waves, input.targets, input.paths);
  const lkg = new Map<string, string | null>();
  for (const t of input.targets) lkg.set(t.clusterId, (await rollbackTarget(db, t.clusterId, t.release, { excludeVersion: input.toVersion }))?.version ?? null);
  return rows.map((row) => ({
    ...row,
    lastKnownGood: input.targets.filter((t) => t.wave === row.wave).map((t) => ({ cluster: t.name, version: lkg.get(t.clusterId) ?? null })),
  }));
}

// ---------------------------------------------------------------------------
// Failure budget

/**
 * Pause a running rollout when its current wave is over the failure budget.
 * Only checked when a target newly failed, so a person resuming the rollout
 * isn't overruled until something else fails.
 */
export async function enforceFailureBudget(db: Db, rolloutId: string): Promise<boolean> {
  const [r] = await db.select({ status: rollouts.status, currentWave: rollouts.currentWave }).from(rollouts).where(eq(rollouts.id, rolloutId));
  if (!r || r.status !== "running") return false;
  const wave = await db
    .select({ name: clusters.name, environment: clusters.environment, status: rolloutTargets.status })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(and(eq(rolloutTargets.rolloutId, rolloutId), eq(rolloutTargets.wave, r.currentWave)));
  const rule = failureBudget(wave);
  if (!rule) return false;
  await db.update(rollouts).set({ status: "paused" }).where(eq(rollouts.id, rolloutId));
  await log(db, rolloutId, "charthouse", `Paused automatically on wave ${r.currentWave}: ${rule}. Investigate, then resume or revert the wave.`, "breaking", "auto_paused");
  return true;
}

// ---------------------------------------------------------------------------
// Revert a wave

/**
 * Propose `charthouse/<ref>/revert-wave-<n>`: each GitOps cluster of the wave
 * goes back to its last known good chart version, re-rendered with today's
 * values layers. Direct-driver clusters get a signed command through their
 * agent instead (commands.ts revertDirect): helm upgrade to the last known good
 * version, or helm rollback; never a CRD downgrade.
 */
export async function revertWave(db: Db, orgId: OrgId, deps: GitOpsDeps, ref: string, wave: number, actor: Actor) {
  const r = await rolloutByRef(db, orgId, ref);
  if (r.kind === "remove") throw new DomainError("CONFLICT", REMOVAL_NOT_REVERTABLE);
  if (r.kind === "adopt") throw new DomainError("CONFLICT", "An adoption has nothing to revert: the release runs as it did. To hand it back, move its file back in Git.");
  if (r.kind === "rollback") throw new DomainError("CONFLICT", "A rollback's waves aren't reverted: to go forward again, plan an upgrade (it goes through approval like any rollout).");
  if (r.status !== "running" && r.status !== "paused" && r.status !== "aborted") throw new DomainError("CONFLICT", `Only running, paused or aborted rollouts can revert a wave (this one is ${r.status})`);
  if (!Number.isInteger(wave) || wave < 1 || wave > r.currentWave) throw new DomainError("CONFLICT", `Wave ${wave} hasn't been delivered`);

  const [chart] = await db.select({ id: charts.id, name: charts.name }).from(charts).where(eq(charts.id, r.chartId));
  const [to] = await db.select({ version: chartVersions.version }).from(chartVersions).where(eq(chartVersions.id, r.toVersionId));
  if (!chart || !to) throw new DomainError("NOT_FOUND", "Chart version not found");
  const catalog = await db.select({ id: chartVersions.id, version: chartVersions.version }).from(chartVersions).where(and(eq(chartVersions.chartId, chart.id), ne(chartVersions.status, "draft")));
  const toShipsCrds = await shipsCrds(db, r.toVersionId);

  const targets = await db
    .select({ t: rolloutTargets, name: clusters.name, driver: clusters.driver, repoId: clusters.gitopsRepoId })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(and(eq(rolloutTargets.rolloutId, r.id), eq(rolloutTargets.wave, wave)));
  if (!targets.length) throw new DomainError("NOT_FOUND", `Wave ${wave} has no clusters`);
  const note = (id: string, text: string) => db.update(rolloutTargets).set({ note: text }).where(eq(rolloutTargets.id, id));

  const byRepo = new Map<string, GoingBack[]>();
  const skipped: string[] = [];
  const directQueued: string[] = [];
  for (const { t, name, driver, repoId } of targets) {
    if (!isGitOps(driver)) {
      const out = await revertDirect(db, r, t, name, actor);
      (out.queued ? directQueued : skipped).push(out.message);
      continue;
    }
    // A new install has no earlier version, and a revert never removes a release (that's a remove rollout).
    if (t.fromVersion === null) {
      await note(t.id, INSTALL_NOT_REVERTABLE);
      skipped.push(`${name} (new install; not revertable)`);
      continue;
    }
    if (!repoId) {
      skipped.push(`${name} (no GitOps repo)`);
      continue;
    }
    const release = { namespace: t.releaseNamespace, name: t.releaseName };
    const lkg = await rollbackTarget(db, t.clusterId, release, { excludeVersion: to.version });
    const remarks: string[] = [];
    let version = lkg?.version ?? null;
    if (!version && t.fromVersion && t.fromVersion !== to.version && catalog.some((v) => v.version === t.fromVersion)) {
      version = t.fromVersion;
      remarks.push(`no last known good recorded; using ${t.fromVersion}, the version it ran before ${ref}`);
    }
    const row = version ? catalog.find((v) => v.version === version) : undefined;
    if (!version || !row) {
      const why = version ? `last known good ${version} isn't in the catalog anymore` : "no last known good recorded and its earlier version isn't in the catalog";
      await note(t.id, `Revert not proposed: ${why}. Revert by hand.`);
      skipped.push(`${name} (${why})`);
      continue;
    }
    const repo = await getRepo(db, orgId, repoId);
    const files = await filesGoingBack(db, orgId, { chart, newer: to.version, newerShipsCrds: toShipsCrds, version, versionId: row.id, clusterId: t.clusterId, clusterName: name, release, repo, lkgDigest: lkg?.valuesDigest ?? null });
    if (!files.ok) {
      await note(t.id, `Revert not proposed: ${files.why}`);
      skipped.push(`${name} (${files.short})`);
      continue;
    }
    byRepo.set(repoId, [...(byRepo.get(repoId) ?? []), { id: t.id, name, version, own: files.own, shared: files.shared, remarks: [...remarks, ...files.remarks] }]);
  }

  const branch = `charthouse/${r.ref.toLowerCase()}/revert-wave-${wave}`;
  const summary: string[] = [];
  for (const [repoId, group] of byRepo) {
    const repo = await getRepo(db, orgId, repoId);
    try {
      const p = await proposeGoingBack(db, deps, repo, {
        branch,
        rolloutId: r.id,
        group,
        title: (going) => `Revert ${chart.name} on ${going.length} ${going.length === 1 ? "cluster" : "clusters"} (${r.ref} wave ${wave})`,
        body: (going, merged, held) =>
          [
            `Charthouse rollout ${r.ref}: revert wave ${wave} of ${chart.name} → ${to.version} to each cluster's last known good version.`,
            "",
            "Clusters:",
            ...going.map((g) => `- ${g.name} → ${g.version}${g.remarks.length ? ` (${g.remarks.join("; ")})` : ""}`),
            "",
            "Only these clusters' own files change; shared version bases other clusters use are left alone.",
            "CRDs are never downgraded: helm rollback doesn't revert CRDs, and neither does this.",
            ...(merged.length ? ["", "Hand edits merged (three-way, line based):", ...merged.map((p) => `- ${p}`)] : []),
            ...(held.length ? ["", `Held because of conflicting hand edits: ${held.map((g) => g.name).join(", ")}`] : []),
            "",
            "Merging this deploys the revert.",
          ].join("\n"),
      });
      for (const g of p.held) await note(g.id, `Revert held: hand edits conflict with the revert. ${p.conflictsFor(g)}`);
      if (!p.going.length) {
        summary.push(`${repo.name}: held (${p.held.length}, conflicts)`);
        continue;
      }
      if (!p.out) {
        summary.push(`${repo.name}: nothing to change`);
        continue;
      }
      const where = p.out.prUrl ?? `${repo.name}:${branch}`;
      for (const g of p.going) await note(g.id, `revert proposed: back to ${g.version} in ${where}${g.remarks.length ? ` (${g.remarks.join("; ")})` : ""}`);
      summary.push(`${p.out.prUrl ? `PR ${p.out.prUrl}` : `${repo.name} ${branch}`} (${p.going.length})${p.held.length ? `, ${p.held.length} held` : ""}`);
    } catch (err) {
      const msg = (err as Error).message;
      for (const g of group) await note(g.id, `Couldn't propose the revert to ${repo.name}: ${msg}`);
      await log(db, r.id, "charthouse", `Couldn't propose the revert of wave ${wave} to ${repo.name}: ${msg}`, "breaking", "delivery_failed");
    }
  }
  if (directQueued.length) summary.push(`queued for agents: ${directQueued.join(", ")}`);
  if (skipped.length) summary.push(`skipped: ${skipped.join(", ")}`);
  await log(db, r.id, actor.name, `Revert of wave ${wave} proposed: ${summary.join("; ") || "nothing to revert"}`, "breaking", "revert_proposed");
}

// ---------------------------------------------------------------------------
// Going back to an earlier version through Git (revertWave and rollback rollouts)

/** Does this version ship CRDs (non-templated)? */
export async function shipsCrds(db: Db, chartVersionId: string): Promise<boolean> {
  return (await db.select({ id: crdRevisions.id }).from(crdRevisions).where(and(eq(crdRevisions.chartVersionId, chartVersionId), eq(crdRevisions.templated, false))).limit(1)).length > 0;
}

/** One GitOps cluster going back to an earlier version: its own files (overlay / Application) and the shared ones it needs. */
export type GoingBack = { id: string; name: string; version: string; own: FileChange[]; shared: FileChange[]; remarks: string[] };

/**
 * The files that take one GitOps cluster back to `version`: re-rendered with today's values layers, or
 * `exact` (the files Charthouse delivered when it last ran that version healthy) when given. CRDs are
 * never downgraded: when the newer version ships CRDs, the cluster's own files keep pointing at the
 * newer version's CRD directory and the older one's CRDs aren't written.
 */
export async function filesGoingBack(
  db: Db,
  orgId: OrgId,
  input: {
    chart: { id: string; name: string };
    newer: string;
    newerShipsCrds: boolean;
    version: string;
    versionId: string;
    clusterId: string;
    clusterName: string;
    release: { namespace: string; name: string };
    repo: GitopsRepo;
    lkgDigest: string | null;
    exact?: FileChange[] | null;
  },
): Promise<{ ok: true; own: FileChange[]; shared: FileChange[]; remarks: string[]; exact: boolean } | { ok: false; why: string; short: string }> {
  const eff = await effectiveValues(db, orgId, { chartId: input.chart.id, clusterId: input.clusterId, chartVersionId: input.versionId, release: input.release });
  if (!eff.chartSource) return { ok: false, why: `${input.chart.name} ${input.version} isn't published anywhere clusters can pull it from.`, short: `${input.version} not published` };
  const remarks: string[] = [];
  const exact = !!input.exact?.length;
  if (!exact && input.lkgDigest && filesDigest(eff.delivery) !== input.lkgDigest) remarks.push("values layers changed since it was last healthy; the revert uses today's layers");
  const source = exact ? input.exact! : eff.delivery;
  const prefix = input.repo.pathPrefix.replace(/^\/+|\/+$/g, "");
  const ownDir = joinPath(prefix, `clusters/${slug(input.clusterName)}`) + "/";
  const oldCrds = joinPath(prefix, `apps/${input.chart.name}/${slug(input.version)}/crds`);
  const newCrds = joinPath(prefix, `apps/${input.chart.name}/${slug(input.newer)}/crds`);
  const keepNewCrds = input.newerShipsCrds && oldCrds !== newCrds;
  if (keepNewCrds) remarks.push(`CRDs stay at ${input.newer} (never downgraded)`);
  const own: FileChange[] = [];
  const shared: FileChange[] = [];
  for (const f of source) {
    if (f.path.startsWith(ownDir)) own.push({ path: f.path, content: keepNewCrds ? f.content.replaceAll(oldCrds, newCrds) : f.content });
    else if (!(keepNewCrds && f.path.startsWith(`${oldCrds}/`))) shared.push({ path: f.path, content: f.content });
  }
  return { ok: true, own, shared, remarks, exact };
}

/**
 * Propose one repo's clusters going back: each cluster's own files, and shared files only where the repo
 * has nothing yet (existing ones belong to other clusters and waves). Hand edits are merged three-way;
 * clusters whose files conflict are held. `out` is null when there was nothing to change.
 */
export async function proposeGoingBack<G extends GoingBack>(
  db: Db,
  deps: GitOpsDeps,
  repo: GitopsRepo,
  input: { branch: string; rolloutId: string; group: G[]; title: (going: G[]) => string; body: (going: G[], merged: string[], held: G[]) => string },
) {
  const { group } = input;
  const sharedPaths = [...new Set(group.flatMap((g) => g.shared.map((f) => f.path)))];
  const present = await readBaseFiles(repo, deps, sharedPaths);
  const absent = new Set(sharedPaths.filter((p) => present.get(p) === null));
  const wanted = new Map<string, string>();
  const clash = new Set<string>();
  for (const g of group) {
    for (const f of [...g.own, ...g.shared.filter((s) => absent.has(s.path))]) {
      const prev = wanted.get(f.path);
      if (prev !== undefined && prev !== f.content) clash.add(f.path);
      wanted.set(f.path, f.content);
    }
  }
  const rec = await reconcileWithRepo(db, repo, deps, [...wanted].filter(([p]) => !clash.has(p)).map(([path, content]) => ({ path, content })));
  const conflictPaths = new Set([...rec.conflicts.map((c) => c.path), ...clash]);
  const touches = (g: G) => [...g.own, ...g.shared];
  const held = group.filter((g) => touches(g).some((f) => conflictPaths.has(f.path)));
  const going = group.filter((g) => !held.includes(g));
  const conflictLines = [...describeConflicts(rec.conflicts), ...[...clash].map((p) => `${p}: differs between clusters in this wave`)];
  const conflictsFor = (g: G) => conflictLines.filter((l) => touches(g).some((f) => l.startsWith(`${f.path}:`))).join(" · ");
  if (!going.length) return { going, held, conflictsFor, out: null, files: [] as FileChange[] };
  const keep = new Set(going.flatMap((g) => touches(g).map((f) => f.path)));
  const files = rec.files.filter((f) => keep.has(f.path));
  if (!files.length) return { going, held, conflictsFor, out: null, files };
  const index = await fluxIndexFiles(db, repo, deps, files);
  const out = await proposeChange(repo, deps, { branch: input.branch, files: [...files, ...index], title: input.title(going), body: input.body(going, rec.merged, held) });
  if (out.changed) await recordWritten(db, repo, { rolloutId: input.rolloutId, branch: input.branch, files, baseSha: rec.baseSha });
  return { going, held, conflictsFor, out, files };
}
