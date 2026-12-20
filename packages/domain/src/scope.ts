/**
 * Tenant scoping. Every domain operation over tenant data takes the caller's
 * organization id right after `db` and filters (or sets) `organization_id`
 * with it. Children (versions, targets, layers, watches…) are reached through
 * their parent, so these guards load the parent in the organization first.
 *
 * Anything outside the organization is NOT_FOUND, never FORBIDDEN: another
 * tenant's ids must not be distinguishable from ids that don't exist.
 */
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray, isNull, sql, type Column, type SQL } from "drizzle-orm";

import { DomainError } from "./errors";

const { charts, chartVersions, clusters, crds, crdRevisions, gitopsRepos, ociRegistries, rollouts } = schema;

/** The organization (Better Auth) every tenant-scoped operation runs in. */
export type OrgId = string;

export async function chartInOrg(db: Db, orgId: OrgId, chartId: string) {
  const [row] = await db
    .select({ id: charts.id, name: charts.name, sourceId: charts.sourceId })
    .from(charts)
    .where(and(eq(charts.id, chartId), eq(charts.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", "Chart not found");
  return row;
}

export async function chartVersionInOrg(db: Db, orgId: OrgId, chartVersionId: string) {
  const [row] = await db
    .select({ id: chartVersions.id, chartId: chartVersions.chartId, version: chartVersions.version, status: chartVersions.status, chart: charts.name })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(chartVersions.id, chartVersionId), eq(charts.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", "Chart version not found");
  return row;
}

/**
 * Registered (not deregistered) clusters. Deregistered rows stay for rollout and audit history; every list,
 * slice and by-id lookup of the live fleet filters them out with this.
 */
export const activeCluster = () => isNull(clusters.deregisteredAt);
/** The organization's registered clusters (`.where(inOrgFleet(orgId))`). */
export const inOrgFleet = (orgId: OrgId) => and(eq(clusters.organizationId, orgId), activeCluster());

// ---------------------------------------------------------------------------
// Visibility: which clusters the caller may see (roles and access, core/access visibleClusterIds)

/**
 * The clusters a caller may see. `null` (or omitted): every cluster of the organization, for org-wide roles
 * (Owner, Admin, unscoped roles) and for internal callers (jobs, the agent). Otherwise the cluster ids the
 * caller's grants let it read (access.ts visibleClusters resolves it once per request). Every read of
 * per-cluster data takes it after its own arguments and filters to it, so lists, single items and counts
 * never show what's outside it; organization-level catalog data (charts, versions, CRD definitions) ignores it.
 */
export type Visible = ReadonlySet<string> | null;

/** Can the caller see this cluster? (`visible` null or omitted: yes.) A row without a cluster is the caller's to see only when everything is. */
export const sees = (visible: Visible | undefined, clusterId: string | null | undefined): boolean => !visible || (!!clusterId && visible.has(clusterId));

/** SQL condition on a cluster id column (undefined when there's nothing to filter, so `and(...)` drops it). */
export function visibleIn(column: Column, visible: Visible | undefined): SQL | undefined {
  if (!visible) return undefined;
  if (!visible.size) return sql`false`;
  return inArray(column, [...visible]);
}

/** The organization's registered clusters the caller sees (`.where(inVisibleFleet(orgId, visible))`). */
export const inVisibleFleet = (orgId: OrgId, visible: Visible | undefined) => and(inOrgFleet(orgId), visibleIn(clusters.id, visible));

/** Keep the rows whose cluster the caller sees. */
export const onlyVisible = <T>(rows: T[], visible: Visible | undefined, clusterOf: (row: T) => string | null | undefined): T[] => (visible ? rows.filter((r) => sees(visible, clusterOf(r))) : rows);

/** A registered cluster of the organization; NOT_FOUND outside it, or outside what the caller sees (`visible`). */
export async function clusterInOrg(db: Db, orgId: OrgId, clusterId: string, visible?: Visible) {
  if (!sees(visible, clusterId)) throw new DomainError("NOT_FOUND", "Cluster not found");
  const [row] = await db
    .select()
    .from(clusters)
    .where(and(eq(clusters.id, clusterId), eq(clusters.organizationId, orgId), activeCluster()));
  if (!row) throw new DomainError("NOT_FOUND", "Cluster not found");
  return row;
}

/** Every id must be a cluster of the organization. */
export async function assertClustersInOrg(db: Db, orgId: OrgId, clusterIds: string[]) {
  const ids = [...new Set(clusterIds)];
  if (!ids.length) return;
  const rows = await db
    .select({ id: clusters.id })
    .from(clusters)
    .where(and(inArray(clusters.id, ids), eq(clusters.organizationId, orgId), activeCluster()));
  if (rows.length !== ids.length) throw new DomainError("NOT_FOUND", "Cluster not found");
}

export async function registryInOrg(db: Db, orgId: OrgId, registryId: string) {
  const [row] = await db
    .select()
    .from(ociRegistries)
    .where(and(eq(ociRegistries.id, registryId), eq(ociRegistries.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", "Registry not found");
  return row;
}

export async function repoInOrg(db: Db, orgId: OrgId, repoId: string) {
  const [row] = await db
    .select()
    .from(gitopsRepos)
    .where(and(eq(gitopsRepos.id, repoId), eq(gitopsRepos.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", "GitOps repo not found");
  return row;
}

/** A rollout by its human reference (refs are numbered per organization). */
export async function rolloutByRef(db: Db, orgId: OrgId, ref: string) {
  const [row] = await db
    .select()
    .from(rollouts)
    .where(and(eq(rollouts.ref, ref), eq(rollouts.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", `Rollout ${ref} not found`);
  return row;
}

export async function crdRevisionInOrg(db: Db, orgId: OrgId, revisionId: string) {
  const [row] = await db
    .select({ rev: crdRevisions })
    .from(crdRevisions)
    .innerJoin(crds, eq(crds.id, crdRevisions.crdId))
    .where(and(eq(crdRevisions.id, revisionId), eq(crds.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", "CRD revision not found");
  return row.rev;
}

/**
 * The actor (a person, or an API token acting as its owner) is an owner or admin of the organization.
 * The API checks roles before calling; operations that must never run for members check again here.
 * Refused as CONFLICT with `message`: the caller is in the organization, so this isn't NOT_FOUND.
 */
export async function requireManager(db: Db, orgId: OrgId, actorId: string | null | undefined, message: string) {
  const [m] = actorId
    ? await db
        .select({ role: schema.member.role })
        .from(schema.member)
        .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.userId, actorId)))
    : [];
  if (!m || !["owner", "admin"].includes(m.role)) throw new DomainError("CONFLICT", message);
}
