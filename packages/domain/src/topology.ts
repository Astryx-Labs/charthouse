/**
 * The topology map: every cluster of the organization with the stage it
 * serves, how changes reach it (driver, GitOps repo and its directory there),
 * what its agent last reported, and what clusters share. Grouping into lanes
 * and the highlight are @charthouse/core/topology; this loads the facts, all
 * scoped to the organization.
 */
import { clusterHealth } from "@charthouse/core/fleet";
import { releaseHealth } from "@charthouse/core/health";
import { inFreeze } from "@charthouse/core/lifecycle";
import { agentState, highlightClusters, labelKeys, sharedAcross } from "@charthouse/core/topology";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { asc, eq, inArray } from "drizzle-orm";

import { listEnvironments, listFreezes } from "./policies";
import { inVisibleFleet, type OrgId, type Visible } from "./scope";

const { clusters, gitopsRepos, observedReleases, observedCrds } = schema;

export async function topologyMap(db: Db, orgId: OrgId, input: { highlight?: string } = {}, now = new Date(), visible?: Visible) {
  const [pipeline, rows, repos, freezes] = await Promise.all([
    listEnvironments(db, orgId, visible),
    db.select().from(clusters).where(inVisibleFleet(orgId, visible)).orderBy(asc(clusters.name)),
    db.select({ id: gitopsRepos.id, name: gitopsRepos.name, baseBranch: gitopsRepos.baseBranch, pathPrefix: gitopsRepos.pathPrefix }).from(gitopsRepos).where(eq(gitopsRepos.organizationId, orgId)),
    listFreezes(db, orgId, { now }),
  ]);
  const ids = rows.map((c) => c.id);
  const [rels, crds] = ids.length
    ? await Promise.all([
        db.select({ clusterId: observedReleases.clusterId, chart: observedReleases.chart, status: observedReleases.status, health: observedReleases.health }).from(observedReleases).where(inArray(observedReleases.clusterId, ids)),
        db.select({ clusterId: observedCrds.clusterId, name: observedCrds.name, group: observedCrds.group, kind: observedCrds.kind }).from(observedCrds).where(inArray(observedCrds.clusterId, ids)),
      ])
    : [[], []];
  const repoById = new Map(repos.map((r) => [r.id, r]));
  const relsOf = new Map<string, typeof rels>();
  for (const r of rels) relsOf.set(r.clusterId, [...(relsOf.get(r.clusterId) ?? []), r]);
  const crdsOf = new Map<string, typeof crds>();
  for (const c of crds) crdsOf.set(c.clusterId, [...(crdsOf.get(c.clusterId) ?? []), c]);

  const facts = rows.map((c) => {
    const releases = relsOf.get(c.id) ?? [];
    const live = crdsOf.get(c.id) ?? [];
    // Only GitOps drivers deliver from a repo; a direct-driver cluster with a stale repo link doesn't.
    const repo = c.gitopsRepoId && (c.driver === "flux" || c.driver === "argocd") ? repoById.get(c.gitopsRepoId) : undefined;
    return {
      c,
      repo,
      charts: [...new Set(releases.map((r) => r.chart))].sort(),
      crdGroups: [...new Set(live.map((x) => x.group))].sort(),
      crds: live.map((x) => ({ name: x.name, kind: x.kind })),
      releaseCount: releases.length,
      health: clusterHealth(releases.map((r) => releaseHealth({ status: r.status, health: r.health }).state)),
    };
  });

  const active = freezes.filter((f) => f.state === "active").map((f) => ({ ...f, startsAt: new Date(f.startsAt), endsAt: new Date(f.endsAt) }));
  const query = input.highlight?.trim() ?? "";
  const matches = highlightClusters(
    query,
    facts.map((f) => ({ id: f.c.id, charts: f.charts, crds: f.crds })),
  );

  return {
    generatedAt: now.toISOString(),
    stages: pipeline.stages.map((s) => {
      const frozen = inFreeze(now, active, s.name)[0];
      return {
        name: s.name,
        clusters: s.clusters,
        approvalsRequired: s.approvalsRequired,
        bakeMinutes: s.bakeMinutes,
        allowedDrivers: s.allowedDrivers,
        promotion: s.promotion,
        promotionSource: s.promotionSource,
        frozen: frozen ? { reason: frozen.reason, endsAt: frozen.endsAt.toISOString() } : null,
      };
    }),
    unstaged: pipeline.unstaged,
    clusters: facts.map((f) => ({
      id: f.c.id,
      name: f.c.name,
      environment: f.c.environment,
      region: f.c.region,
      labels: f.c.labels,
      driver: f.c.driver,
      kubeVersion: f.c.kubeVersion,
      agentVersion: f.c.agentVersion,
      lastSeenAt: f.c.lastSeenAt?.toISOString() ?? null,
      agent: agentState(f.c.lastSeenAt, now.getTime()),
      health: f.health,
      releaseCount: f.releaseCount,
      crdCount: f.crds.length,
      gitops: f.repo ? { repoId: f.repo.id, repo: f.repo.name, branch: f.repo.baseBranch, path: `${f.repo.pathPrefix ? `${f.repo.pathPrefix}/` : ""}clusters/${f.c.name}` } : null,
    })),
    labelKeys: labelKeys(rows),
    shared: sharedAcross(facts.map((f) => ({ repo: f.repo?.name ?? null, charts: f.charts, crdGroups: f.crdGroups }))),
    highlight: query ? { query, matches: [...matches].map(([clusterId, items]) => ({ clusterId, items })) } : null,
  };
}
