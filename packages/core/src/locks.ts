/**
 * Rollout locks: one active rollout per (cluster, release). A new plan whose
 * targets overlap an active rollout's, or that ships a CRD another active
 * rollout of a different chart also ships to the same cluster, is refused
 * unless it supersedes the older rollout, which is only allowed while the
 * older one hasn't delivered anything. Pure.
 */

/** planned, approved, running and paused rollouts hold their locks; done and aborted ones don't. */
export const ACTIVE_STATUSES = ["planned", "approved", "running", "paused"] as const;

export type LockTarget = { clusterId: string; clusterName: string; namespace: string; name: string };
export type ActiveRollout = {
  ref: string;
  status: string;
  chart: string;
  chartId: string;
  /** CRDs its target version ships. */
  crds: string[];
  targets: (LockTarget & { status: string })[];
};

export type LockConflict = {
  ref: string;
  status: string;
  kind: "release" | "crd";
  clusters: string[];
  /** What overlaps: releases (`namespace/name`) or CRD names. */
  items: string[];
  /** Whether superseding is allowed: nothing delivered yet. */
  supersedable: boolean;
  message: string;
};

/** Statuses that mean something already went out to a cluster or a repo. */
const DELIVERED = new Set(["delivered", "healthy", "failed"]);

export function hasDelivered(targets: { status: string }[]): boolean {
  return targets.some((t) => DELIVERED.has(t.status));
}

export function findLockConflicts(plan: { chartId: string; crds: string[]; targets: LockTarget[] }, active: ActiveRollout[]): LockConflict[] {
  const out: LockConflict[] = [];
  const mineCrds = new Set(plan.crds);
  const uniq = (xs: string[]) => [...new Set(xs)].sort();
  for (const a of active) {
    const supersedable = !hasDelivered(a.targets);
    const overlap = a.targets.filter((t) => plan.targets.some((p) => p.clusterId === t.clusterId && p.namespace === t.namespace && p.name === t.name));
    if (overlap.length) {
      const clusters = uniq(overlap.map((t) => t.clusterName));
      const items = uniq(overlap.map((t) => `${t.namespace}/${t.name}`));
      out.push({
        ref: a.ref,
        status: a.status,
        kind: "release",
        clusters,
        items,
        supersedable,
        message: `${a.ref} (${a.chart}, ${a.status}) already targets ${items.join(", ")} on ${clusters.join(", ")}`,
      });
      continue;
    }
    if (a.chartId === plan.chartId) continue;
    const shared = a.crds.filter((c) => mineCrds.has(c));
    if (!shared.length) continue;
    const sameClusters = a.targets.filter((t) => plan.targets.some((p) => p.clusterId === t.clusterId));
    if (!sameClusters.length) continue;
    const clusters = uniq(sameClusters.map((t) => t.clusterName));
    out.push({
      ref: a.ref,
      status: a.status,
      kind: "crd",
      clusters,
      items: uniq(shared),
      supersedable,
      message: `${a.ref} (${a.chart}, ${a.status}) also ships ${uniq(shared).join(", ")} to ${clusters.join(", ")}`,
    });
  }
  return out;
}
