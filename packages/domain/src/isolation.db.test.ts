/**
 * Tenant isolation: two organizations side by side. Same names coexist; one
 * organization can't list, read, change or reference the other's data, and
 * every miss is NOT_FOUND (never a hint that the row exists).
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";

import { createToken, listTokens, revokeToken } from "./api-tokens";
import { createAuthoredChart, getDraft, publishDraft, saveDraftFile } from "./authoring";
import { exportChartVersion, getChart, getChartFile, listCharts } from "./charts";
import { authenticateAgent, fleetOverview, getCluster, listClusters, rotateAgentToken } from "./clusters";
import { diffCrdRevisions, getCrd, listCrds } from "./crds";
import { createRepo, deleteRepo, listRepos, setClusterRepo } from "./gitops";
import { createWatch, deleteWatch, listEvents, listWatches, updateWatch, watchOrganization } from "./images";
import { overviewMetrics } from "./metrics";
import { listChannels, notify, saveChannel } from "./notify";
import { createRegistry, deleteRegistry, listRegistries, publishChartVersion } from "./oci";
import { createFreeze, deleteFreeze, getChartPolicy, listEnvironments, listFreezes, policyViolations, saveChartPolicy } from "./policies";
import { checkRegistry } from "./registries";
import { abort, createRollout, getRollout, listRollouts, previewRollout } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, cluster, org } from "./testing/fixtures";
import { deleteLayer, effectiveValues, listLayers, saveLayer } from "./values";
import { getChartVersion } from "./versions";

const notFound = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: "NOT_FOUND" });

const CRD = `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: widgets.example.com }
spec:
  group: example.com
  scope: Namespaced
  names: { kind: Widget, plural: widgets }
  versions:
    - name: v1
      served: true
      storage: true
      schema:
        openAPIV3Schema: { type: object }
`;

/** Two organizations, each with a "billing-api" chart (two versions) and a "prod-a" cluster running the first. */
async function twoTenants(db: Db) {
  const a = await org(db, { name: "acme", members: [{ name: "Alice", role: "admin" }] });
  const b = await org(db, { name: "globex", members: [{ name: "Bob", role: "admin" }] });
  const chartA = await authoredChart(db, a.id, "billing-api", [{}, { values: { replicaCount: 3 } }]);
  const chartB = await authoredChart(db, b.id, "billing-api", [{}, { values: { replicaCount: 2 } }]);
  const clusterA = await cluster(db, a.id, { name: "prod-a", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);
  const clusterB = await cluster(db, b.id, { name: "prod-a", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);
  return { a, b, chartA, chartB, clusterA, clusterB };
}

describe.skipIf(!hasTestDb)("tenant isolation (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("same-named charts and clusters coexist; each organization sees only its own", async () => {
    const db = await testDb();
    const { a, b, chartA, chartB, clusterA, clusterB } = await twoTenants(db);
    expect(chartA.chartId).not.toBe(chartB.chartId);
    expect(clusterA.id).not.toBe(clusterB.id);

    expect((await listCharts(db, a.id)).map((c) => c.id)).toEqual([chartA.chartId]);
    expect((await listCharts(db, b.id)).map((c) => c.id)).toEqual([chartB.chartId]);
    expect((await listClusters(db, a.id)).map((c) => c.id)).toEqual([clusterA.id]);
    expect((await listClusters(db, b.id)).map((c) => c.id)).toEqual([clusterB.id]);

    // A's cluster matches A's catalog only: the release is tracked against A's chart.
    const seen = await getCluster(db, a.id, clusterA.id);
    expect(seen.releases[0]!.catalog?.chartId).toBe(chartA.chartId);
    expect((await fleetOverview(db, b.id, {})).clusters.map((c) => c.id)).toEqual([clusterB.id]);
    expect((await overviewMetrics(db, b.id)).clusters.total).toBe(1);

    // Agents act for their cluster's organization.
    expect(await authenticateAgent(db, clusterA.agentToken)).toEqual({ clusterId: clusterA.id, organizationId: a.id });
  });

  test("another organization's charts, versions, files and archives are NOT_FOUND", async () => {
    const db = await testDb();
    const { b, chartA } = await twoTenants(db);
    const v = chartA.versions[0]!.id;
    await notFound(getChart(db, b.id, chartA.chartId));
    await notFound(getChartVersion(db, b.id, { chartVersionId: v }));
    await notFound(getChartFile(db, b.id, v, "values.yaml"));
    await notFound(exportChartVersion(db, b.id, blobs, v));
  });

  test("another organization's clusters are NOT_FOUND", async () => {
    const db = await testDb();
    const { b, clusterA } = await twoTenants(db);
    await notFound(getCluster(db, b.id, clusterA.id));
    await notFound(rotateAgentToken(db, b.id, clusterA.id));
  });

  test("CRDs are identified per organization", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    const revisions: string[] = [];
    for (const o of [a, b]) {
      const { draftId } = await createAuthoredChart(db, o.id, { template: "web", name: "widgets", image: "ghcr.io/acme/widgets" });
      await saveDraftFile(db, o.id, draftId, "crds/widgets.yaml", CRD);
      await publishDraft(db, o.id, blobs, draftId, "patch");
      const crd = await getCrd(db, o.id, "widgets.example.com");
      expect(crd.revisionCount).toBe(1);
      revisions.push(crd.revisions[0]!.id);
    }
    const [listA, listB] = [await listCrds(db, a.id), await listCrds(db, b.id)];
    expect(listA).toHaveLength(1);
    expect(listB).toHaveLength(1);
    expect(listA[0]!.id).not.toBe(listB[0]!.id);
    await notFound(diffCrdRevisions(db, b.id, { toRevisionId: revisions[0]! }));
    await notFound(diffCrdRevisions(db, a.id, { toRevisionId: revisions[0]!, fromRevisionId: revisions[1]! }));
  });

  test("drafts of another organization's charts can't be read or edited", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    const { draftId } = await createAuthoredChart(db, a.id, { template: "web", name: "api", image: "ghcr.io/acme/api" });
    await notFound(getDraft(db, b.id, draftId));
    await notFound(saveDraftFile(db, b.id, draftId, "values.yaml", "x: 1\n"));
    await notFound(publishDraft(db, b.id, blobs, draftId, "patch"));
  });

  test("rollouts: refs number per organization; another organization's are NOT_FOUND", async () => {
    const db = await testDb();
    const { a, b, chartA, chartB } = await twoTenants(db);
    const slice = { environments: ["dev"] };
    const first = await createRollout(db, a.id, { chartId: chartA.chartId, toVersionId: chartA.versions[1]!.id, slice }, a.owner);
    expect(first.ref).toBe("R-0001");
    await abort(db, a.id, first.ref, a.owner);
    const second = await createRollout(db, a.id, { chartId: chartA.chartId, toVersionId: chartA.versions[1]!.id, slice }, a.owner);
    expect(second.ref).toBe("R-0002");
    const theirs = await createRollout(db, b.id, { chartId: chartB.chartId, toVersionId: chartB.versions[1]!.id, slice }, b.owner);
    expect(theirs.ref).toBe("R-0001");

    expect((await getRollout(db, b.id, "R-0001")).chart.id).toBe(chartB.chartId);
    expect((await getRollout(db, a.id, "R-0001")).chart.id).toBe(chartA.chartId);
    expect((await listRollouts(db, b.id)).map((r) => r.ref)).toEqual(["R-0001"]);
    await notFound(getRollout(db, b.id, "R-0002"));
    await notFound(abort(db, b.id, "R-0002", b.owner));
  });

  test("planning with another organization's chart or clusters is refused", async () => {
    const db = await testDb();
    const { a, b, chartA, clusterB } = await twoTenants(db);
    await notFound(previewRollout(db, b.id, { chartId: chartA.chartId, toVersionId: chartA.versions[1]!.id, slice: {} }));
    await notFound(previewRollout(db, a.id, { chartId: chartA.chartId, toVersionId: chartA.versions[1]!.id, slice: { clusterIds: [clusterB.id] } }));
    await notFound(createRollout(db, a.id, { chartId: chartA.chartId, toVersionId: chartA.versions[1]!.id, slice: { clusterIds: [clusterB.id] } }, a.owner));
    await notFound(effectiveValues(db, a.id, { chartId: chartA.chartId, clusterId: clusterB.id }));
  });

  test("registries: listed, used and deleted only by their organization", async () => {
    const db = await testDb();
    const { a, b, chartA } = await twoTenants(db);
    const reg = await createRegistry(db, a.id, { name: "ghcr", url: "oci://ghcr.io/acme" });
    // The same name is free in the other organization.
    await createRegistry(db, b.id, { name: "ghcr", url: "oci://ghcr.io/globex" });
    expect((await listRegistries(db, a.id)).map((r) => r.id)).toEqual([reg.id]);
    expect((await listRegistries(db, b.id)).map((r) => r.id)).not.toContain(reg.id);
    await notFound(checkRegistry(db, b.id, {}, { id: reg.id }));
    await notFound(deleteRegistry(db, b.id, reg.id));
    // Publishing another organization's version, or to its registry.
    await notFound(publishChartVersion(db, b.id, blobs, {}, { chartVersionId: chartA.versions[0]!.id, registryId: reg.id, publishedBy: "x" }));
  });

  test("GitOps repos: a cluster can only use a repo of its own organization", async () => {
    const db = await testDb();
    const { a, b, clusterA, clusterB } = await twoTenants(db);
    const repo = await createRepo(db, a.id, { name: "infra", provider: "local", url: "file:///tmp/infra.git" });
    await createRepo(db, b.id, { name: "infra", provider: "local", url: "file:///tmp/globex.git" });
    expect((await listRepos(db, b.id)).map((r) => r.id)).not.toContain(repo.id);
    await setClusterRepo(db, a.id, clusterA.id, repo.id);
    await notFound(setClusterRepo(db, b.id, clusterB.id, repo.id));
    await notFound(setClusterRepo(db, b.id, clusterA.id, null));
    await notFound(deleteRepo(db, b.id, repo.id));
  });

  test("image watches: same-organization chart and registries only; others' watches are NOT_FOUND", async () => {
    const db = await testDb();
    const { a, b, chartA, chartB } = await twoTenants(db);
    const regA = await createRegistry(db, a.id, { name: "ghcr", url: "oci://ghcr.io/acme" });
    const regB = await createRegistry(db, b.id, { name: "ghcr", url: "oci://ghcr.io/globex" });
    const policy = { kind: "semver" as const, range: "^1.0.0" };
    const watch = await createWatch(db, a.id, { chartId: chartA.chartId, registryId: regA.id, repository: "acme/billing-api", policy }, "alice");
    expect(await watchOrganization(db, watch.id)).toBe(a.id);

    await notFound(createWatch(db, b.id, { chartId: chartB.chartId, registryId: regA.id, repository: "acme/billing-api", policy }, "bob"));
    await notFound(createWatch(db, b.id, { chartId: chartA.chartId, registryId: regB.id, repository: "globex/api", policy }, "bob"));
    await notFound(createWatch(db, b.id, { chartId: chartB.chartId, registryId: regB.id, repository: "globex/api", policy, publishRegistryId: regA.id }, "bob"));
    expect(await listWatches(db, b.id)).toEqual([]);
    expect((await listWatches(db, a.id)).map((w) => w.id)).toEqual([watch.id]);
    await notFound(updateWatch(db, b.id, watch.id, { enabled: false }));
    await notFound(updateWatch(db, a.id, watch.id, { registryId: regB.id }));
    await notFound(listEvents(db, b.id, watch.id));
    await notFound(deleteWatch(db, b.id, watch.id));
  });

  test("values layers: scoped by chart; a cluster layer needs a cluster of the same organization", async () => {
    const db = await testDb();
    const { a, b, chartA, clusterA, clusterB } = await twoTenants(db);
    const layer = await saveLayer(db, a.id, { chartId: chartA.chartId, scope: { kind: "cluster", value: clusterA.id }, valuesYaml: "replicaCount: 5\n", updatedBy: "alice" });
    await notFound(saveLayer(db, a.id, { chartId: chartA.chartId, scope: { kind: "cluster", value: clusterB.id }, valuesYaml: "x: 1\n", updatedBy: "alice" }));
    await notFound(saveLayer(db, b.id, { chartId: chartA.chartId, scope: { kind: "environment", value: "dev" }, valuesYaml: "x: 1\n", updatedBy: "bob" }));
    await notFound(listLayers(db, b.id, chartA.chartId));
    await notFound(deleteLayer(db, b.id, layer.id));
    expect((await listLayers(db, a.id, chartA.chartId)).map((l) => l.id)).toEqual([layer.id]);
  });

  test("chart policies, freezes and environments belong to one organization", async () => {
    const db = await testDb();
    const { a, b, chartA, chartB } = await twoTenants(db);
    await cluster(db, a.id, { name: "stg-a", environment: "staging" });
    await notFound(getChartPolicy(db, b.id, chartA.chartId));
    await notFound(saveChartPolicy(db, b.id, chartA.chartId, { allowed: [], blocked: ["0.1.0"], maxMinorSkew: null, skewEnvironments: [], eol: [] }, b.owner));
    await saveChartPolicy(db, a.id, chartA.chartId, { allowed: [], blocked: ["0.1.0"], maxMinorSkew: null, skewEnvironments: [], eol: [] }, a.owner);
    expect((await policyViolations(db, a.id)).length).toBe(1);
    expect(await policyViolations(db, b.id)).toEqual([]);

    // A freeze in A holds A's rollouts, not B's.
    const now = Date.now();
    const freeze = await createFreeze(db, a.id, { environment: null, startsAt: new Date(now - 60_000), endsAt: new Date(now + 3_600_000), reason: "quarter end" }, a.owner);
    expect((await listFreezes(db, b.id)).map((f) => f.id)).toEqual([]);
    await notFound(deleteFreeze(db, b.id, freeze.id));
    const slice = { environments: ["dev"] };
    expect((await previewRollout(db, a.id, { chartId: chartA.chartId, toVersionId: chartA.versions[1]!.id, slice })).blockedBy.join(" ")).toContain("quarter end");
    expect((await previewRollout(db, b.id, { chartId: chartB.chartId, toVersionId: chartB.versions[1]!.id, slice })).blockedBy).toEqual([]);

    // Each pipeline is seeded from its own fleet.
    const [envA, envB] = [await listEnvironments(db, a.id), await listEnvironments(db, b.id)];
    expect(envA.stages.map((s) => s.name)).toContain("staging");
    expect(envB.stages.map((s) => s.name)).not.toContain("staging");
  });

  test("notification channels: listed and notified per organization", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    await saveChannel(db, a.id, { name: "ops", kind: "slack", secretRef: "slack-ops", events: ["rollout.done"], enabled: true }, "alice");
    await saveChannel(db, b.id, { name: "ops", kind: "slack", secretRef: "slack-globex", events: [], enabled: true }, "bob");
    expect((await listChannels(db, b.id)).map((c) => c.secretRef)).toEqual(["slack-globex"]);
    expect(await notify(db, b.id, { type: "rollout.done", title: "t", text: "x" })).toBe(0);
    expect(await notify(db, a.id, { type: "rollout.done", title: "t", text: "x" })).toBe(1);
  });

  test("API tokens are per organization", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    const mine = { userId: a.owner.id, organizationId: a.id };
    const { apiToken } = await createToken(db, mine, { name: "ci", expiresInDays: null, level: "read" });
    expect(await listTokens(db, { userId: a.owner.id, organizationId: b.id })).toEqual([]);
    await notFound(revokeToken(db, { userId: a.owner.id, organizationId: b.id }, apiToken.id));
    await notFound(revokeToken(db, { userId: b.owner.id, organizationId: b.id }, apiToken.id));
    expect((await listTokens(db, mine)).map((t) => t.id)).toEqual([apiToken.id]);
  });
});
