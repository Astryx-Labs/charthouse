/**
 * The Overview (fleet posture): posture and categories from drift, currency
 * and policies; charts by risk with their next step; charts × environments;
 * issue snapshots feeding the trend; environment scope; organization isolation.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { crdSpecDigest } from "@charthouse/core/drift";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";
import { parse } from "yaml";

import { ingestReport } from "./clusters";
import { postureOverview, snapshotIssues } from "./overview";
import { saveChartPolicy } from "./policies";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, crd, org } from "./testing/fixtures";

const CRD = "widgets.example.com";
const V1 = crd(CRD, { versions: ["v1"] });
const V2 = crd(CRD, { versions: ["v1", "v2"] });
const digest = (manifest: string) => crdSpecDigest((parse(manifest) as { spec: unknown }).spec);

async function report(db: Db, clusterId: string, releases: { chart: string; version: string }[], specDigest: string | null) {
  await ingestReport(db, clusterId, {
    agentVersion: "test",
    kubeVersion: "v1.33.5",
    releases: releases.map((r) => ({ namespace: r.chart, name: r.chart, chart: r.chart, version: r.version, appVersion: null, status: "deployed", revision: 1, managedBy: "flux" as const, updatedAt: new Date().toISOString() })),
    crds: specDigest ? [{ name: CRD, group: "example.com", kind: "Widget", scope: "Namespaced", servedVersions: ["v1"], storageVersion: "v1", storedVersions: ["v1"], specDigest }] : [],
  });
}

/**
 * widgets 0.1.0/0.2.0 (CRD v1 → v1+v2) and billing-api 0.1.0/0.2.0.
 * dev-a: widgets 0.2.0 with 0.1.0's CRD (behind), billing-api 0.2.0.
 * prod-a (helm): widgets 0.2.0 with a hand-edited CRD (modified), billing-api 0.1.0 (end-of-life).
 * Another organization runs widgets too.
 */
async function fleet(db: Db) {
  const o = await org(db);
  const widgets = await authoredChart(db, o.id, "widgets", [{ files: { "crds/widgets.yaml": V1 } }, { files: { "crds/widgets.yaml": V2 } }]);
  const billing = await authoredChart(db, o.id, "billing-api", [{}, {}]);
  const dev = await cluster(db, o.id, { name: "dev-a", environment: "dev", driver: "flux" });
  const prod = await cluster(db, o.id, { name: "prod-a", environment: "prod", driver: "helm" });
  await report(db, dev.id, [{ chart: "widgets", version: "0.2.0" }, { chart: "billing-api", version: "0.2.0" }], digest(V1));
  await report(db, prod.id, [{ chart: "widgets", version: "0.2.0" }, { chart: "billing-api", version: "0.1.0" }], "0".repeat(64));
  await saveChartPolicy(db, o.id, billing.chartId, { allowed: [], blocked: [], maxMinorSkew: null, skewEnvironments: [], eol: [{ line: "0.1", date: "2020-01-01" }] }, o.owner);

  const other = await org(db);
  await authoredChart(db, other.id, "widgets", [{ files: { "crds/widgets.yaml": V1 } }]);
  const otherCluster = await cluster(db, other.id, { name: "prod-z", environment: "prod" });
  await report(db, otherCluster.id, [{ chart: "widgets", version: "0.1.0" }], "1".repeat(64));
  return { o, other, widgets, billing, dev, prod };
}

describe.skipIf(!hasTestDb)("overview (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("posture, categories, charts by risk and charts × environments", async () => {
    const db = await testDb();
    const { o, widgets, billing } = await fleet(db);
    const v = await postureOverview(db, o.id, { userId: o.owner.id });

    expect(v.clusters).toBe(2);
    expect(v.charts).toBe(2);
    // Drift: dev-a behind (0.5), prod-a modified (0) → 25. Currency: 3 of 4 releases on latest, 1 end-of-life → 75.
    expect(v.posture).toMatchObject({ drift: 25, currency: 75, security: null, configuration: null, drag: "drift" });
    expect(v.posture.overall).not.toBeNull();
    expect(v.categories.drift).toEqual({ clusters: 2, modifiedClusters: 1, crdsBehind: 1, crdsModified: 1, releases: 0, releasesBreaking: 0 });
    expect(v.categories.currency).toMatchObject({ releases: 4, onLatest: 3, behind: 1, endOfLife: 1 });
    expect(v.categories.coverage).toMatchObject({ agentsReporting: 2, agentsSilent: 0, releasesNotInCatalog: 0 });

    const [first, second] = v.chartsByRisk;
    expect(first).toMatchObject({ name: "widgets", risk: { severity: "critical" }, drift: { behind: 1, modified: 1 }, action: { label: "Compare CRDs", href: `/charts/${widgets.chartId}?tab=crds` } });
    expect(first!.environments).toEqual([{ name: "prod", clusters: 1 }, { name: "dev", clusters: 1 }]);
    expect(second).toMatchObject({ name: "billing-api", currency: { releases: 2, onLatest: 1, endOfLife: 1 }, action: { label: "Plan 0.2.0", href: `/rollouts/new?chart=${billing.chartId}&to=${billing.versions[1]!.id}` } });

    expect(v.matrix.environments).toEqual(["prod", "dev"]);
    const w = v.matrix.rows.find((r) => r.name === "widgets")!;
    expect(w.cells.prod).toMatchObject({ status: "bad", label: "0.2.0", flags: ["modified"] });
    expect(w.cells.dev).toMatchObject({ status: "warn", flags: ["drift"] });
    const b = v.matrix.rows.find((r) => r.name === "billing-api")!;
    expect(b.cells.prod).toMatchObject({ status: "warn", label: "0.1.0", flags: ["EOL", "behind"] });
    expect(b.cells.dev).toMatchObject({ status: "ok", label: "0.2.0" });

    // Issues: drift on both clusters; prod-a's modified CRD plus its policy violation on a helm cluster stack.
    expect(v.activeIssues).toBeGreaterThanOrEqual(2);
    expect(v.combinations.find((c) => c.cluster === "prod-a")).toMatchObject({ conditions: ["production", "direct driver"] });
  });

  test("a Flux artifact suffix (0.2.0+<digest>) is kept as the artifact and the version still matches the catalog", async () => {
    const db = await testDb();
    const o = await org(db);
    await authoredChart(db, o.id, "billing-api", [{}, {}]);
    const c = await cluster(db, o.id, { name: "prod-oci", environment: "prod", driver: "flux" });
    await report(db, c.id, [{ chart: "billing-api", version: "0.2.0+25ff5a9a1907" }], null);
    const stored = await db.select().from(schema.observedReleases).where(eq(schema.observedReleases.clusterId, c.id));
    expect(stored[0]).toMatchObject({ version: "0.2.0", artifact: "25ff5a9a1907" });
    const v = await postureOverview(db, o.id, { userId: o.owner.id });
    expect(v.chartsByRisk[0]).toMatchObject({ name: "billing-api", currency: { releases: 1, onLatest: 1 } });
    expect(v.matrix.rows[0]!.cells.prod).toMatchObject({ status: "ok", label: "0.2.0", flags: [] });
  });

  test("environment scope and organization isolation", async () => {
    const db = await testDb();
    const { o, other } = await fleet(db);
    const prodOnly = await postureOverview(db, o.id, { userId: o.owner.id }, { environment: "prod" });
    expect(prodOnly.clusters).toBe(1);
    expect(prodOnly.matrix.environments).toEqual(["prod"]);
    expect(prodOnly.categories.drift).toMatchObject({ clusters: 1, modifiedClusters: 1 });

    const theirs = await postureOverview(db, other.id, { userId: other.owner.id });
    expect(theirs.clusters).toBe(1);
    expect(theirs.chartsByRisk.map((c) => c.name)).toEqual(["widgets"]);
    expect(theirs.categories.currency.releases).toBe(1);
  });

  test("issue snapshots feed the trend; today is live; a day's latest run wins", async () => {
    const db = await testDb();
    const { o } = await fleet(db);
    const yesterday = new Date(Date.now() - 86_400_000);
    expect((await snapshotIssues(db, yesterday)).organizations).toBe(2);
    await snapshotIssues(db, yesterday);
    const rows = await db.select().from(schema.issueSnapshots).where(eq(schema.issueSnapshots.organizationId, o.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.byEnvironment.prod).toBeDefined();

    const v = await postureOverview(db, o.id, { userId: o.owner.id }, { days: 7 });
    expect(v.trend.points).toHaveLength(7);
    const [prev, today] = v.trend.points.slice(-2);
    expect(prev!.high).toBe(rows[0]!.high);
    expect(today!.critical).not.toBeNull();
    expect(v.trend.points[0]!.critical).toBeNull();
  });
});
