/**
 * Scoped reads: a caller sees only the clusters its grants let it read (union of bindings; an API token
 * intersected with its creator), in every per-cluster list, single item and aggregate. Org-wide roles see
 * exactly what they always did, and the catalog (charts, versions, CRD definitions) stays visible to everyone.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { schema, type Db } from "@charthouse/db";
import { and, eq } from "drizzle-orm";

import { createBinding, subjectFor, visibleClusters } from "./access";
import { createToken } from "./api-tokens";
import { listAudit } from "./audit";
import { listCharts } from "./charts";
import { fleetOverview, getCluster, listClusters } from "./clusters";
import { listCrds } from "./crds";
import { DomainError } from "./errors";
import { fleetTable } from "./fleet-table";
import { issueCounts, listIssues } from "./issues";
import { overviewMetrics } from "./metrics";
import { postureOverview } from "./overview";
import { listEnvironments } from "./policies";
import { createRollout, getRollout, listRollouts } from "./rollouts";
import { browseCharts, browseCrds, browseRollouts } from "./list-browse";
import { fleetVulnerabilities } from "./scanning";
import { search } from "./search";
import type { Visible } from "./scope";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, CRASH_LOOPING, crd, org, updateStage } from "./testing/fixtures";
import { topologyMap } from "./topology";

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof DomainError ? e.code : (e as Error).message;
  }
};

const EMPTY_FILTER = { facets: {}, ranges: {} };

/**
 * Three clusters: staging-a (staging), prod-a and prod-b (prod), each running billing-api, prod-a crash looping
 * (its agent silent: an issue only prod sees), and a rollout to prod. Callers: the owner, an admin, Sam (no organization role;
 * Viewer on staging through a direct grant) and the owner's Read token scoped to staging.
 */
async function world(db: Db) {
  const o = await org(db, { members: [{ name: "Ann", role: "admin" }, { name: "Sam", role: "member" }] });
  const ann = o.members[0]!;
  const sam = o.members[1]!;
  const chart = await authoredChart(db, o.id, "billing-api", [{ files: { "crds/widgets.yaml": crd("widgets.example.com") } }, { values: { replicaCount: 3 } }]);
  const staging = await cluster(db, o.id, { name: "staging-a", environment: "staging", labels: { team: "payments" } }, [{ chart: "billing-api", version: "0.1.0" }]);
  const prodA = await cluster(db, o.id, { name: "prod-a", environment: "prod", labels: { team: "payments" } }, [{ chart: "billing-api", version: "0.1.0", health: CRASH_LOOPING }]);
  const prodB = await cluster(db, o.id, { name: "prod-b", environment: "prod", labels: { team: "search" } }, [{ chart: "billing-api", version: "0.1.0" }]);
  // prod-a's agent went silent two hours ago: an issue only prod sees.
  await db.update(schema.clusters).set({ lastSeenAt: new Date(Date.now() - 2 * 3600_000) }).where(eq(schema.clusters.id, prodA.id));
  await updateStage(db, o.id, "staging", { approvalsRequired: 1, promotion: null }, o.owner);
  await updateStage(db, o.id, "prod", { approvalsRequired: 1, promotion: null }, o.owner);
  const prodRollout = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["prod"], waves: "single" } }, o.owner);
  const stagingRollout = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["staging"], waves: "single" } }, o.owner);

  // Sam: no organization-wide role, Viewer on staging only.
  await db.update(schema.member).set({ role: "guest" }).where(and(eq(schema.member.organizationId, o.id), eq(schema.member.userId, sam.id)));
  await createBinding(db, o.id, { userId: sam.id, role: "viewer", scope: { environment: "staging" } }, "Owner");
  const { apiToken } = await createToken(db, { userId: o.owner.id, organizationId: o.id }, { name: "staging dashboard", expiresInDays: 30, level: "read", scope: { environment: "staging" } });

  const visibleFor = async (caller: { userId: string; name: string; tokenId?: string }) => visibleClusters(db, o.id, await subjectFor(db, o.id, caller));
  const v = {
    owner: await visibleFor({ userId: o.owner.id, name: o.owner.name }),
    admin: await visibleFor({ userId: ann.id, name: ann.name }),
    sam: await visibleFor({ userId: sam.id, name: sam.name }),
    token: await visibleFor({ userId: o.owner.id, name: o.owner.name, tokenId: apiToken.id }),
  };
  return { o, ann, sam, chart, staging, prodA, prodB, prodRollout, stagingRollout, v };
}

describe.skipIf(!hasTestDb)("scoped reads", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("org-wide roles resolve to no filter; a scoped Viewer and a scoped Read token to their clusters", async () => {
    const db = await testDb();
    const { staging, v } = await world(db);
    expect(v.owner).toBeNull();
    expect(v.admin).toBeNull();
    expect([...v.sam!]).toEqual([staging.id]);
    expect([...v.token!]).toEqual([staging.id]);
  });

  test("clusters, fleet table, fleet overview and topology show only in-scope clusters", async () => {
    const db = await testDb();
    const { o, staging, prodA, v } = await world(db);
    const names = (rows: { name: string }[]) => rows.map((r) => r.name).sort();

    for (const visible of [v.owner, v.admin, undefined]) {
      expect(names(await listClusters(db, o.id, visible))).toEqual(["prod-a", "prod-b", "staging-a"]);
      const table = await fleetTable(db, o.id, o.owner.id, {}, visible);
      expect([table.total, table.clusters]).toEqual([3, 3]);
      expect(table.facets.environments).toEqual(["prod", "staging"]);
      expect(await code(getCluster(db, o.id, prodA.id, visible))).toBe("ok");
    }
    for (const visible of [v.sam, v.token]) {
      expect(names(await listClusters(db, o.id, visible))).toEqual(["staging-a"]);
      const table = await fleetTable(db, o.id, o.owner.id, { listFilter: { ...EMPTY_FILTER } }, visible);
      expect([table.total, table.clusters]).toEqual([1, 1]);
      expect(table.rows.map((r) => r.name)).toEqual(["staging-a"]);
      expect(table.facets).toEqual({ environments: ["staging"], regions: [], labels: ["team=payments"], charts: ["billing-api"] });
      expect(await code(getCluster(db, o.id, prodA.id, visible))).toBe("NOT_FOUND");
      expect(await code(getCluster(db, o.id, staging.id, visible))).toBe("ok");
      const overview = await fleetOverview(db, o.id, {}, visible);
      expect(JSON.stringify(overview)).not.toContain(prodA.id);
      const map = await topologyMap(db, o.id, {}, new Date(), visible);
      expect(names(map.clusters)).toEqual(["staging-a"]);
      expect(Object.fromEntries(map.stages.map((s) => [s.name, s.clusters]))).toMatchObject({ staging: 1, prod: 0 });
      const envs = await listEnvironments(db, o.id, visible);
      expect(JSON.stringify(envs)).not.toContain("prod-a");
    }
  });

  test("rollouts: a scoped caller sees only rollouts touching its clusters; others are NOT_FOUND", async () => {
    const db = await testDb();
    const { o, prodRollout, stagingRollout, v } = await world(db);
    const refs = (rows: { ref: string }[]) => rows.map((r) => r.ref).sort();

    expect(refs(await listRollouts(db, o.id, v.owner))).toEqual([prodRollout.ref, stagingRollout.ref].sort());
    expect(refs(await listRollouts(db, o.id, v.admin))).toEqual([prodRollout.ref, stagingRollout.ref].sort());
    for (const visible of [v.sam, v.token]) {
      expect(refs(await listRollouts(db, o.id, visible))).toEqual([stagingRollout.ref]);
      const browse = await browseRollouts(db, o.id, { userId: o.owner.id }, { ...EMPTY_FILTER }, visible);
      expect(JSON.stringify(browse)).not.toContain(prodRollout.ref);
      expect(await code(getRollout(db, o.id, prodRollout.ref, null, visible))).toBe("NOT_FOUND");
      expect(await code(getRollout(db, o.id, stagingRollout.ref, null, visible))).toBe("ok");
    }
  });

  test("issues, counts, metrics and the posture overview count only in-scope clusters", async () => {
    const db = await testDb();
    const { o, prodA, v } = await world(db);
    const now = new Date();

    const all = await listIssues(db, o.id, { userId: o.owner.id }, {}, now, {}, v.owner);
    const prodIssue = all.issues.find((i) => i.clusters.some((c) => c.id === prodA.id));
    expect(prodIssue).toBeDefined();
    expect((await issueCounts(db, o.id, now, {}, v.admin)).total).toBe((await issueCounts(db, o.id, now, {})).total);

    for (const visible of [v.sam, v.token]) {
      const mine = await listIssues(db, o.id, { userId: o.owner.id }, {}, now, {}, visible);
      expect(mine.issues.every((i) => i.clusters.every((c) => visible!.has(c.id)))).toBe(true);
      expect(mine.issues.map((i) => i.key)).not.toContain(prodIssue!.key);
      expect(mine.environments).not.toContain("prod");
      const counts = await issueCounts(db, o.id, now, {}, visible);
      expect(counts.total).toBe(mine.totals.active);
      expect(counts.total).toBeLessThan((await issueCounts(db, o.id, now, {})).total);

      const metrics = await overviewMetrics(db, o.id, now, visible);
      expect(JSON.stringify(metrics)).not.toContain(prodA.id);
      const owners = await overviewMetrics(db, o.id, now, v.owner);
      expect(metrics).not.toEqual(owners);

      const posture = await postureOverview(db, o.id, { userId: o.owner.id }, {}, now, visible);
      expect(JSON.stringify(posture)).not.toContain("prod-a");
      expect(JSON.stringify(posture)).not.toContain(prodA.id);

      const vulns = await fleetVulnerabilities(db, o.id, {}, visible);
      expect(JSON.stringify(vulns)).not.toContain(prodA.id);
    }
  });

  test("search hides out-of-scope clusters and releases; the catalog stays visible to everyone", async () => {
    const db = await testDb();
    const { o, v } = await world(db);
    const ownerHits = await search(db, o.id, "prod", 10, {}, v.owner);
    expect(ownerHits.clusters.map((c) => c.name).sort()).toEqual(["prod-a", "prod-b"]);
    for (const visible of [v.sam, v.token]) {
      const hits = await search(db, o.id, "prod", 10, {}, visible);
      expect(hits.clusters).toEqual([]);
      expect(hits.releases.every((r) => visible!.has(r.clusterId))).toBe(true);
      const billing = await search(db, o.id, "billing", 10, {}, visible);
      expect(billing.charts.map((c) => c.name)).toEqual(["billing-api"]);
      expect(billing.releases.map((r) => r.cluster)).toEqual(["staging-a"]);
    }
    // Catalog reads take no visibility at all: the same for everyone.
    expect((await listCharts(db, o.id)).map((c) => c.name)).toEqual(["billing-api"]);
    expect((await listCrds(db, o.id)).map((c) => c.name)).toContain("widgets.example.com");
  });

  test("the Charts and CRDs lists count deployments and name clusters only within scope", async () => {
    const db = await testDb();
    const { o, v } = await world(db);
    const deployed = async (visible: Visible | undefined) => (await browseCharts(db, o.id, EMPTY_FILTER, visible)).rows.find((c) => c.name === "billing-api")!;
    for (const visible of [v.owner, v.admin, undefined]) expect((await deployed(visible)).deployed).toBe(3);
    for (const visible of [v.sam, v.token]) {
      const row = await deployed(visible);
      expect([row.deployed, row.releases]).toEqual([1, 1]);
      const crds = await browseCrds(db, o.id, EMPTY_FILTER, visible);
      expect(crds.rows.map((c) => c.name)).toContain("widgets.example.com");
      expect(JSON.stringify(crds)).not.toContain("prod-a");
      expect(JSON.stringify(crds)).not.toContain("prod-b");
    }
  });

  test("the audit log hides entries about out-of-scope clusters", async () => {
    const db = await testDb();
    const { o, prodA, staging, v } = await world(db);
    const { recordAudit } = await import("./audit");
    const actor = { kind: "person" as const, id: o.owner.id, label: "Owner" };
    await recordAudit(db, o.id, { action: "cluster.update", resourceType: "cluster", resourceId: prodA.id, summary: "prod change", clusterId: prodA.id, actor });
    await recordAudit(db, o.id, { action: "cluster.update", resourceType: "cluster", resourceId: staging.id, summary: "staging change", clusterId: staging.id, actor });
    await recordAudit(db, o.id, { action: "chart.import", resourceType: "chart", resourceId: null, summary: "org change", actor });
    const summaries = async (visible: Visible | undefined) => (await listAudit(db, o.id, {}, undefined, 50, visible)).events.map((e) => e.summary).sort();
    expect(await summaries(v.owner)).toEqual(["org change", "prod change", "staging change"]);
    expect(await summaries(v.sam)).toEqual(["org change", "staging change"]);
    expect(await summaries(v.token)).toEqual(["org change", "staging change"]);
  });
});
