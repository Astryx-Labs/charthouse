/**
 * Rollout locks, checked when a plan is stored: one active rollout per
 * (cluster, release), and no two active rollouts of different charts shipping
 * the same CRD to the same cluster. The rules are in core/locks; this loads
 * the facts and supersedes older rollouts when asked.
 */
import { ACTIVE_STATUSES, findLockConflicts, type ActiveRollout } from "@charthouse/core/locks";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray } from "drizzle-orm";

import { DomainError } from "./errors";
import { publishRollout } from "./realtime";
import type { OrgId } from "./scope";

const { rollouts, rolloutTargets, rolloutEvents, charts, clusters, crds, crdRevisions } = schema;

async function crdsOf(db: Db, versionIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!versionIds.length) return out;
  const rows = await db.select({ versionId: crdRevisions.chartVersionId, name: crds.name }).from(crdRevisions).innerJoin(crds, eq(crds.id, crdRevisions.crdId)).where(inArray(crdRevisions.chartVersionId, versionIds));
  for (const r of rows) if (r.versionId) out.set(r.versionId, [...(out.get(r.versionId) ?? []), r.name]);
  return out;
}

/**
 * Throws CONFLICT naming each overlapping rollout and its clusters, unless
 * `supersede` is set and every one of them hasn't delivered anything yet;
 * then returns the rollouts to supersede (see supersedeRollouts).
 */
export async function checkLocks(
  db: Db,
  orgId: OrgId,
  plan: { chartId: string; toVersionId: string; kind?: "upgrade" | "remove" | "adopt" | "rollback"; targets: { clusterId: string; name: string; release: { namespace: string; name: string } }[] },
  opts: { supersede?: boolean; /** Only these rollouts may be superseded (keep-current supersedes its own pending plans, never a person's). */ only?: string[] } = {},
): Promise<{ id: string; ref: string }[]> {
  // A removal takes the same (cluster, release) locks but ships no CRDs, so it never holds a shared-CRD lock.
  const shipsCrds = (kind: string | undefined) => kind !== "remove" && kind !== "adopt" && kind !== "rollback";
  const active = await db
    .select({ id: rollouts.id, ref: rollouts.ref, kind: rollouts.kind, status: rollouts.status, chartId: rollouts.chartId, toVersionId: rollouts.toVersionId, chart: charts.name })
    .from(rollouts)
    .innerJoin(charts, eq(charts.id, rollouts.chartId))
    .where(and(eq(rollouts.organizationId, orgId), inArray(rollouts.status, [...ACTIVE_STATUSES])));
  if (!active.length) return [];
  const targets = await db
    .select({ rolloutId: rolloutTargets.rolloutId, clusterId: rolloutTargets.clusterId, clusterName: clusters.name, namespace: rolloutTargets.releaseNamespace, name: rolloutTargets.releaseName, status: rolloutTargets.status })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(inArray(rolloutTargets.rolloutId, active.map((a) => a.id)));
  const crdSets = await crdsOf(db, [...new Set([plan.toVersionId, ...active.map((a) => a.toVersionId)])]);
  const facts: (ActiveRollout & { id: string })[] = active.map((a) => ({
    id: a.id,
    ref: a.ref,
    status: a.status,
    chart: a.chart,
    chartId: a.chartId,
    crds: shipsCrds(a.kind) ? (crdSets.get(a.toVersionId) ?? []) : [],
    targets: targets.filter((t) => t.rolloutId === a.id),
  }));
  const conflicts = findLockConflicts(
    { chartId: plan.chartId, crds: shipsCrds(plan.kind) ? (crdSets.get(plan.toVersionId) ?? []) : [], targets: plan.targets.map((t) => ({ clusterId: t.clusterId, clusterName: t.name, namespace: t.release.namespace, name: t.release.name })) },
    facts,
  );
  if (!conflicts.length) return [];
  const refs = [...new Set(conflicts.map((c) => c.ref))];
  if (!opts.supersede) {
    throw new DomainError(
      "CONFLICT",
      `One active rollout per cluster and release: ${conflicts.map((c) => c.message).join("; ")}. Supersede ${refs.join(", ")} (only while nothing is delivered), or wait for ${refs.length === 1 ? "it" : "them"} to finish.`,
    );
  }
  const others = opts.only ? refs.filter((r) => !opts.only!.includes(r)) : [];
  if (others.length) throw new DomainError("CONFLICT", `One active rollout per cluster and release: ${others.join(", ")} already covers these clusters. Wait for ${others.length === 1 ? "it" : "them"} to finish, or abort.`);
  const delivered = conflicts.filter((c) => !c.supersedable);
  if (delivered.length) {
    throw new DomainError("CONFLICT", `Can't supersede ${[...new Set(delivered.map((c) => c.ref))].join(", ")}: already delivered to clusters. Abort it or let it finish first.`);
  }
  return refs.map((ref) => ({ id: facts.find((f) => f.ref === ref)!.id, ref }));
}

/** Abort the superseded rollouts (only if still active), each with an activity entry. */
export async function supersedeRollouts(db: Db, older: { id: string; ref: string }[], by: { ref: string; actor: string }) {
  for (const o of older) {
    const done = await db
      .update(rollouts)
      .set({ status: "aborted" })
      .where(and(eq(rollouts.id, o.id), inArray(rollouts.status, [...ACTIVE_STATUSES])))
      .returning({ id: rollouts.id });
    if (!done.length) continue;
    await db.insert(rolloutEvents).values({ rolloutId: o.id, actor: by.actor, message: `Superseded by ${by.ref}: aborted before anything was delivered`, tone: "breaking", kind: "superseded" });
    await publishRollout(db, o.id);
  }
}
