/**
 * The cluster detail's derived fields against a real database: deliveredBy
 * from rollout targets (org-scoped), the cluster's rollouts and activity,
 * CRD "shipped by", attention items and the bootstrap/GitOps facts.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";

import { recordAudit } from "./audit";
import { getCluster, ingestReport } from "./clusters";
import { createRepo, setClusterRepo } from "./gitops";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";

type Release = Parameters<typeof ingestReport>[2]["releases"][number];
const rel = (name: string, chart: string, version: string, over: Partial<Release> = {}): Release => ({
  namespace: "apps",
  name,
  chart,
  version,
  appVersion: null,
  status: "deployed",
  revision: 1,
  managedBy: "flux",
  updatedAt: null,
  health: { workloads: 1, ready: 1, restarts: 0, crashLooping: 0, imagePullBackOff: 0 },
  ...over,
});
const liveCrd = (name: string) => ({ name, group: name.slice(name.indexOf(".") + 1), kind: "Thing", scope: "Namespaced" as const, servedVersions: ["v1"], storageVersion: "v1", storedVersions: ["v1"], specDigest: "x" });

async function rollout(db: Db, orgId: string, input: { ref: string; chartId: string; toVersionId: string; clusterId: string; kind?: "upgrade" | "remove"; status: "pending" | "delivered" | "held" | "healthy" | "failed"; release: string; at: Date }) {
  const [r] = await db
    .insert(schema.rollouts)
    .values({
      organizationId: orgId,
      ref: input.ref,
      kind: input.kind ?? "upgrade",
      chartId: input.chartId,
      toVersionId: input.toVersionId,
      status: "done",
      severity: "safe",
      approvalsRequired: 1,
      plan: {},
      createdBy: "u",
      createdByName: "Alice",
      createdAt: input.at,
    })
    .returning({ id: schema.rollouts.id });
  await db.insert(schema.rolloutTargets).values({ rolloutId: r!.id, clusterId: input.clusterId, wave: 1, releaseName: input.release, releaseNamespace: "apps", status: input.status, prUrl: `https://git.example/pr/${input.ref}` });
  await db.insert(schema.rolloutEvents).values({ rolloutId: r!.id, actor: "Alice", message: `${input.ref} planned`, createdAt: input.at });
  return r!.id;
}

describe.skipIf(!hasTestDb)("cluster detail (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("deliveredBy, rollouts, activity, shipped by and attention", async () => {
    const db = await testDb();
    const o = await org(db);
    const podinfo = await authoredChart(db, o.id, "podinfo", [{}]);
    const c = await cluster(db, o.id, { name: "k8s-prod", environment: "prod" });
    await ingestReport(db, c.id, {
      agentVersion: "0.4.0",
      kubeVersion: "v1.34.5",
      releases: [
        rel("podinfo", "podinfo", "0.1.0"),
        rel("legacy", "podinfo", "0.1.0"),
        rel("external-secrets", "external-secrets", "0.20.4", { health: { workloads: 3, ready: 3, restarts: 10, crashLooping: 0, imagePullBackOff: 0 } }),
        rel("cilium", "cilium", "1.18.1", { managedBy: "helm", namespace: "kube-system" }),
      ],
      crds: [liveCrd("secretstores.external-secrets.io"), liveCrd("helmreleases.helm.toolkit.fluxcd.io"), liveCrd("certificates.cert-manager.io")],
    });
    const v = podinfo.versions[0]!.id;
    await rollout(db, o.id, { ref: "R-0001", chartId: podinfo.chartId, toVersionId: v, clusterId: c.id, status: "healthy", release: "podinfo", at: new Date("2026-12-01T10:00:00Z") });
    // Only proposed (an open PR): doesn't make `legacy` Charthouse's.
    await rollout(db, o.id, { ref: "R-0002", chartId: podinfo.chartId, toVersionId: v, clusterId: c.id, status: "delivered", release: "legacy", at: new Date("2026-12-02T10:00:00Z") });
    await recordAudit(db, o.id, { actor: { kind: "person", label: "Alice" }, action: "cluster.token_rotate", resourceType: "cluster", resourceId: c.id, summary: "Rotated the agent token", clusterId: c.id });

    const d = await getCluster(db, o.id, c.id);
    const by = Object.fromEntries(d.releases.map((r) => [r.name, r.deliveredBy]));
    expect(by).toEqual({ podinfo: { kind: "charthouse", rolloutRef: "R-0001" }, legacy: { kind: "gitops" }, "external-secrets": { kind: "gitops" }, cilium: { kind: "outside" } });

    expect(d.rollouts.map((r) => [r.ref, r.targetStatus, r.chart, r.toVersion])).toEqual([
      ["R-0002", "delivered", "podinfo", "0.1.0"],
      ["R-0001", "healthy", "podinfo", "0.1.0"],
    ]);
    expect(d.activity.map((a) => [a.source, a.message, a.rolloutRef])).toContainEqual(["rollout", "R-0001 planned", "R-0001"]);
    expect(d.activity.map((a) => a.message)).toContain("Rotated the agent token");

    const shipped = Object.fromEntries(d.crds.map((x) => [x.name, x.shippedBy]));
    expect(shipped["secretstores.external-secrets.io"]).toEqual({ kind: "running", name: "external-secrets", version: "0.20.4", chartId: null });
    expect(shipped["helmreleases.helm.toolkit.fluxcd.io"]).toMatchObject({ kind: "source", name: "Flux" });
    expect(shipped["certificates.cert-manager.io"]).toBeNull();
    expect(d.crds[0]!.group).toBe("cert-manager.io");

    expect(d.attention.map((a) => a.kind)).toEqual(["stability", "coverage"]);
    expect(d.attention[1]!.charts).toEqual(["cilium", "external-secrets"]);
    // No scans of running images yet: no vulnerability numbers.
    expect(d.vulnerabilities).toBeNull();
    expect(d.releases.every((r) => r.security === null)).toBe(true);
    expect(d.gitopsRepo).toBeNull();
    expect(d.bootstrap).toBeNull();
  });

  test("rollouts of another organization never count", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    const chartB = await authoredChart(db, b.id, "podinfo", [{}]);
    const c = await cluster(db, a.id, { name: "a-prod" }, [{ chart: "podinfo", version: "0.1.0", namespace: "apps", owner: "repo" }]);
    // A bogus row: B's rollout pointing at A's cluster.
    await rollout(db, b.id, { ref: "R-0001", chartId: chartB.chartId, toVersionId: chartB.versions[0]!.id, clusterId: c.id, status: "healthy", release: "podinfo", at: new Date() });
    const d = await getCluster(db, a.id, c.id);
    expect(d.releases[0]!.deliveredBy).toEqual({ kind: "gitops" });
    expect(d.rollouts).toEqual([]);
    expect(d.activity).toEqual([]);
  });

  test("GitOps repo path", async () => {
    const db = await testDb();
    const o = await org(db);
    const c = await cluster(db, o.id, { name: "k8s-prod" });
    const repo = await createRepo(db, o.id, { name: "infrastructure", provider: "local", url: "file:///tmp/none.git", pathPrefix: "/charthouse/" } as Parameters<typeof createRepo>[2]);
    await setClusterRepo(db, o.id, c.id, repo.id);
    const d = await getCluster(db, o.id, c.id);
    expect(d.gitopsRepo).toMatchObject({ name: "infrastructure", baseBranch: "main", clusterPath: "charthouse/clusters/k8s-prod" });
  });
});
