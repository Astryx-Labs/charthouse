/**
 * Ownership holds for upgrades, removals and installs (core/ownership): Charthouse delivers only to a release
 * it delivers itself (cluster-page deliveredBy: a Charthouse upgrade, install, adoption or rollback reached
 * it). A release the GitOps repo applies, or one installed outside Git, is held with the reason and the
 * release to adopt; an install whose name/namespace is already taken by such a release is held too. The
 * planner (planRollout, planRemoval) holds at planning, delivery checks again (state changes between plan and
 * delivery), and stored rollouts show their targets held on read. The same for every driver.
 */
import type { ReleaseOrigin } from "@charthouse/core/adoption";
import { ownershipHoldReason, type AdoptRef, type OwnershipAction } from "@charthouse/core/ownership";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray } from "drizzle-orm";

import { deliveredBy } from "./cluster-page";
import { releaseKey } from "./release-key";
import { inOrgFleet, type OrgId } from "./scope";

const { observedReleases, clusters, rollouts, rolloutTargets, charts } = schema;

export type OwnershipItem = {
  /** Returned holds are keyed by this (a cluster id in the planner, a target id for stored rollouts). */
  key: string;
  clusterId: string;
  cluster: string;
  namespace: string;
  name: string;
  /** The rollout's chart. */
  chart: string;
  action: OwnershipAction;
  /** Installs: the version being installed, and whether Charthouse already delivered this install (so a release on that version is its own). */
  toVersion?: string;
  landed?: boolean;
};

export type OwnershipHold = { reason: string; adopt: AdoptRef | null };

/** The organization's rollout targets on these clusters, as cluster-page deliveredBy reads them. */
export async function deliveriesOn(db: Db, orgId: OrgId, clusterIds: string[]) {
  if (!clusterIds.length) return [];
  return db
    .select({ clusterId: rolloutTargets.clusterId, ref: rollouts.ref, kind: rollouts.kind, chart: charts.name, releaseNamespace: rolloutTargets.releaseNamespace, releaseName: rolloutTargets.releaseName, status: rolloutTargets.status, createdAt: rollouts.createdAt })
    .from(rolloutTargets)
    .innerJoin(rollouts, eq(rollouts.id, rolloutTargets.rolloutId))
    .innerJoin(charts, eq(charts.id, rollouts.chartId))
    .where(and(eq(rollouts.organizationId, orgId), inArray(rolloutTargets.clusterId, clusterIds)));
}

/** The holds for these releases (absent: Charthouse delivers it, or nothing runs there for an install). Org-scoped. */
export async function ownershipHolds(db: Db, orgId: OrgId, items: OwnershipItem[]): Promise<Map<string, OwnershipHold>> {
  const out = new Map<string, OwnershipHold>();
  if (!items.length) return out;
  const clusterIds = [...new Set(items.map((i) => i.clusterId))];
  const [rels, targets] = await Promise.all([
    db
      // namespace/name: the key targets use (release-key.ts); object*: the observed object, which the adopt page takes.
      .select({ clusterId: observedReleases.clusterId, namespace: releaseKey.namespace, name: releaseKey.name, objectNamespace: observedReleases.namespace, objectName: observedReleases.name, chart: observedReleases.chart, version: observedReleases.version, managedBy: observedReleases.managedBy, origin: observedReleases.origin })
      .from(observedReleases)
      .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
      .where(and(inOrgFleet(orgId), inArray(observedReleases.clusterId, clusterIds))),
    deliveriesOn(db, orgId, clusterIds),
  ]);
  for (const item of items) {
    const here = rels.filter((r) => r.clusterId === item.clusterId && r.namespace === item.namespace && r.name === item.name);
    const same = here.find((r) => r.chart === item.chart);
    const rel = item.action === "install" ? (same ?? here[0]) : same;
    if (!rel) continue;
    // An install Charthouse already delivered that now runs: its own release, not a collision.
    if (item.action === "install" && rel.chart === item.chart && item.landed && rel.version === item.toVersion) continue;
    const by = deliveredBy(rel, targets.filter((t) => t.clusterId === item.clusterId));
    const adopt: AdoptRef = { clusterId: item.clusterId, namespace: rel.objectNamespace, name: rel.objectName, managedBy: rel.managedBy };
    if (by.kind === "charthouse") {
      // Charthouse's own release of another chart at the install's name/namespace: still a collision, nothing to adopt.
      if (item.action === "install" && rel.chart !== item.chart) {
        out.set(item.key, { reason: `${rel.namespace}/${rel.name} on ${item.cluster} is already a release of ${rel.chart} (delivered by Charthouse, ${by.rolloutRef}); installing ${item.chart} there would replace it. Pick another release name or namespace.`, adopt: null });
      }
      continue;
    }
    const origin = (rel.origin ?? null) as ReleaseOrigin | null;
    out.set(item.key, {
      reason: ownershipHoldReason({ action: item.action, cluster: item.cluster, release: rel, by: by.kind, owner: origin?.owner, chart: item.chart }),
      adopt: item.action !== "install" || rel.chart === item.chart ? adopt : null,
    });
  }
  return out;
}

/** Target statuses that mean the change already reached the release (nothing left to hold). */
const REACHED = new Set(["healthy", "failed"]);

/**
 * A stored rollout's targets Charthouse must not deliver to, by target id: upgrades (first installs included)
 * and removals. Adoptions and rollbacks have their own checks (adoption.ts, rollback-release.ts).
 */
export async function rolloutOwnershipHolds(
  db: Db,
  r: { organizationId: string; kind: string; chartId: string; toVersionId: string },
  targets: { id: string; clusterId: string; cluster: string; releaseNamespace: string; releaseName: string; fromVersion: string | null; status: string }[],
): Promise<Map<string, OwnershipHold>> {
  if (r.kind !== "upgrade" && r.kind !== "remove") return new Map();
  const open = targets.filter((t) => !REACHED.has(t.status));
  if (!open.length) return new Map();
  const [chart] = await db.select({ name: charts.name }).from(charts).where(eq(charts.id, r.chartId));
  const [to] = await db.select({ version: schema.chartVersions.version }).from(schema.chartVersions).where(eq(schema.chartVersions.id, r.toVersionId));
  if (!chart) return new Map();
  return ownershipHolds(
    db,
    r.organizationId,
    open.map((t) => ({
      key: t.id,
      clusterId: t.clusterId,
      cluster: t.cluster,
      namespace: t.releaseNamespace,
      name: t.releaseName,
      chart: chart.name,
      action: r.kind === "remove" ? "remove" : t.fromVersion === null ? "install" : "upgrade",
      toVersion: to?.version,
      landed: t.status === "delivered",
    })),
  );
}

/** "every cluster is held: …" for approve/start refusals; null when at least one target can still be delivered. */
export function allHeldMessage(ref: string, targets: { id: string }[], holds: Map<string, OwnershipHold>): string | null {
  if (!targets.length || !targets.every((t) => holds.has(t.id))) return null;
  const reasons = [...new Set(targets.map((t) => holds.get(t.id)!.reason))];
  return `Every cluster in ${ref} is held: ${reasons.join(" ")} Nothing would be delivered; abort this rollout and plan again after adopting.`;
}
