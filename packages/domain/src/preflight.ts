/**
 * Preflight: before a CRD upgrade ships, each target cluster's spoke agent
 * validates its live custom resources against the target revision's schema
 * and reports counts and field paths (never values).
 *
 *   preflightTargets   what an agent should check: the CRD revisions shipped by
 *                      the target version of every planned, approved or running
 *                      rollout that includes its cluster, limited to CRDs the
 *                      cluster has installed
 *   ingestPreflight    store an agent's results (only for revisions it was asked about)
 *   preflightFor       a rollout's results, per cluster and CRD
 */
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { parse } from "yaml";

import { DomainError } from "./errors";
import { visibleIn, type OrgId, type Visible } from "./scope";

const { rollouts, rolloutTargets, crdRevisions, crds, observedCrds, clusters, preflightResults } = schema;

/** Rollouts whose clusters should be checked: not yet finished, paused or aborted. */
const ACTIVE = ["planned", "approved", "running"] as const;
/** Upper bound on CRDs per check, so a request stays small. */
const MAX_TARGETS = 200;

type TargetVersion = { name: string; served: boolean; storage: boolean; schema?: { openAPIV3Schema?: Record<string, unknown> } };
/** Shapes of @charthouse/contracts AgentPreflightTargets / AgentPreflightResults (the API validates them). */
export type AgentPreflightTargets = { targets: { crd: string; group: string; plural: string; targetRevisionId: string; versions: TargetVersion[] }[] };
export type AgentPreflightResults = { results: { crd: string; targetRevisionId: string; liveVersion: string | null; total: number; invalid: number; paths: { path: string; count: number }[]; error?: string | null }[] };

type CrdManifest = { spec?: { versions?: { name: string; served?: boolean; storage?: boolean; schema?: { openAPIV3Schema?: Record<string, unknown> } }[] } };

/** `clusterId` comes from the agent's token (authenticateAgent), which ties it to its organization. */
export async function preflightTargets(db: Db, clusterId: string): Promise<AgentPreflightTargets> {
  const versionRows = await db
    .selectDistinct({ toVersionId: rollouts.toVersionId })
    .from(rolloutTargets)
    .innerJoin(rollouts, eq(rollouts.id, rolloutTargets.rolloutId))
    // Removals apply no CRDs: nothing to validate live objects against.
    .where(and(eq(rolloutTargets.clusterId, clusterId), inArray(rollouts.status, [...ACTIVE]), eq(rollouts.kind, "upgrade")));
  if (!versionRows.length) return { targets: [] };
  const installed = await db.select({ name: observedCrds.name }).from(observedCrds).where(eq(observedCrds.clusterId, clusterId));
  if (!installed.length) return { targets: [] };
  const revs = await db
    .select({ id: crdRevisions.id, manifest: crdRevisions.manifest, name: crds.name, group: crds.group, plural: crds.plural })
    .from(crdRevisions)
    .innerJoin(crds, eq(crds.id, crdRevisions.crdId))
    .where(
      and(
        inArray(
          crdRevisions.chartVersionId,
          versionRows.map((v) => v.toVersionId),
        ),
        inArray(
          crds.name,
          installed.map((c) => c.name),
        ),
      ),
    )
    .orderBy(asc(crds.name), asc(crdRevisions.id))
    .limit(MAX_TARGETS);
  const seen = new Set<string>();
  const targets: AgentPreflightTargets["targets"] = [];
  for (const r of revs) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    let manifest: CrdManifest;
    try {
      manifest = parse(r.manifest) as CrdManifest;
    } catch {
      continue;
    }
    const versions = (manifest?.spec?.versions ?? []).map((v) => ({
      name: v.name,
      served: v.served !== false,
      storage: v.storage === true,
      ...(v.schema?.openAPIV3Schema ? { schema: { openAPIV3Schema: v.schema.openAPIV3Schema } } : {}),
    }));
    if (versions.length) targets.push({ crd: r.name, group: r.group, plural: r.plural, targetRevisionId: r.id, versions });
  }
  return { targets };
}

/** Store an agent's results; results for revisions it wasn't asked about are ignored. Returns how many were stored. */
export async function ingestPreflight(db: Db, clusterId: string, input: AgentPreflightResults): Promise<number> {
  const asked = new Map((await preflightTargets(db, clusterId)).targets.map((t) => [t.targetRevisionId, t.crd]));
  const now = new Date();
  const rows = input.results
    .filter((r) => asked.get(r.targetRevisionId) === r.crd)
    .map((r) => ({
      clusterId,
      crdRevisionId: r.targetRevisionId,
      crdName: r.crd,
      liveVersion: r.liveVersion,
      total: r.total,
      invalid: Math.min(r.invalid, r.total),
      paths: r.paths,
      error: r.error ?? null,
      checkedAt: now,
    }));
  const unique = [...new Map(rows.map((r) => [r.crdRevisionId, r])).values()];
  if (!unique.length) return 0;
  await db
    .insert(preflightResults)
    .values(unique)
    .onConflictDoUpdate({
      target: [preflightResults.clusterId, preflightResults.crdRevisionId],
      set: {
        crdName: sql`excluded.crd_name`,
        liveVersion: sql`excluded.live_version`,
        total: sql`excluded.total`,
        invalid: sql`excluded.invalid`,
        paths: sql`excluded.paths`,
        error: sql`excluded.error`,
        checkedAt: sql`excluded.checked_at`,
      },
    });
  return unique.length;
}

/**
 * Live object check of a rollout: per target cluster, the results for each CRD its target version ships.
 * `visible` (scope.ts): only the target clusters the caller sees; NOT_FOUND when it sees none of them.
 */
export async function preflightFor(db: Db, orgId: OrgId, rolloutId: string, visible?: Visible, notFound = "Rollout not found") {
  const [r] = await db
    .select({ id: rollouts.id, kind: rollouts.kind, toVersionId: rollouts.toVersionId })
    .from(rollouts)
    .where(and(eq(rollouts.id, rolloutId), eq(rollouts.organizationId, orgId)));
  if (!r) throw new DomainError("NOT_FOUND", notFound);
  if (visible) {
    const [seen] = await db.select({ id: rolloutTargets.id }).from(rolloutTargets).where(and(eq(rolloutTargets.rolloutId, r.id), visibleIn(rolloutTargets.clusterId, visible))).limit(1);
    if (!seen) throw new DomainError("NOT_FOUND", notFound);
  }
  // A removal ships no CRDs: there's no target schema to check live objects against.
  if (r.kind === "remove" || r.kind === "adopt") return { clusters: [] };
  const targets = await db
    .select({ clusterId: rolloutTargets.clusterId, name: clusters.name })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(and(eq(rolloutTargets.rolloutId, r.id), visibleIn(rolloutTargets.clusterId, visible)))
    .orderBy(asc(rolloutTargets.wave), asc(clusters.name));
  const revIds = (await db.select({ id: crdRevisions.id }).from(crdRevisions).where(eq(crdRevisions.chartVersionId, r.toVersionId))).map((x) => x.id);
  const results =
    targets.length && revIds.length
      ? await db
          .select()
          .from(preflightResults)
          .where(
            and(
              inArray(
                preflightResults.clusterId,
                targets.map((t) => t.clusterId),
              ),
              inArray(preflightResults.crdRevisionId, revIds),
            ),
          )
          .orderBy(asc(preflightResults.crdName))
      : [];
  return {
    clusters: targets.map((t) => ({
      clusterId: t.clusterId,
      name: t.name,
      crds: results
        .filter((x) => x.clusterId === t.clusterId)
        .map((x) => ({ crd: x.crdName, targetRevisionId: x.crdRevisionId, total: x.total, invalid: x.invalid, paths: x.paths, error: x.error, checkedAt: x.checkedAt.toISOString() })),
    })),
  };
}

/** preflightFor by the rollout's human reference (R-0001); `visible` as preflightFor. */
export async function preflightForRef(db: Db, orgId: OrgId, ref: string, visible?: Visible) {
  const [r] = await db
    .select({ id: rollouts.id })
    .from(rollouts)
    .where(and(eq(rollouts.ref, ref), eq(rollouts.organizationId, orgId)));
  if (!r) throw new DomainError("NOT_FOUND", `Rollout ${ref} not found`);
  return preflightFor(db, orgId, r.id, visible, `Rollout ${ref} not found`);
}
