/**
 * The Issues inbox: derivation from drift, agents and policies, triage state
 * (assign, acknowledge, snooze and its expiry), and organization isolation.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { crdSpecDigest } from "@charthouse/core/drift";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";
import { parse } from "yaml";

import { crdOnClusters, ingestReport } from "./clusters";
import { acknowledgeIssue, assignIssue, deriveIssues, issueCounts, listIssues, reopenIssue, snoozeIssue } from "./issues";
import { saveChartPolicy } from "./policies";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, crd, org } from "./testing/fixtures";

const HOUR = 3_600_000;
const CRD = "widgets.example.com";
const V1 = crd(CRD, { versions: ["v1"] });
const V2 = crd(CRD, { versions: ["v1", "v2"] });
const digest = (manifest: string) => crdSpecDigest((parse(manifest) as { spec: unknown }).spec);

/** The agent reports widgets@0.2.0 with this live CRD spec digest. */
async function reportCrd(db: Db, clusterId: string, specDigest: string) {
  await ingestReport(db, clusterId, {
    agentVersion: "test",
    kubeVersion: "v1.33.5",
    releases: [{ namespace: "widgets", name: "widgets", chart: "widgets", version: "0.2.0", appVersion: null, status: "deployed", revision: 2, managedBy: "flux", updatedAt: new Date().toISOString() }],
    crds: [{ name: CRD, group: "example.com", kind: "Widget", scope: "Namespaced", servedVersions: ["v1"], storageVersion: "v1", storedVersions: ["v1"], specDigest }],
  });
}

/** widgets 0.1.0 (CRD v1) and 0.2.0 (CRD v1+v2); dev-a still has 0.1.0's CRD (behind), prod-a a hand-edited one. */
async function driftFleet(db: Db) {
  const o = await org(db, { members: [{ name: "Dana Ops", role: "member" }] });
  const chart = await authoredChart(db, o.id, "widgets", [{ files: { "crds/widgets.yaml": V1 } }, { files: { "crds/widgets.yaml": V2 } }]);
  const dev = await cluster(db, o.id, { name: "dev-a", environment: "dev", driver: "flux" });
  const prod = await cluster(db, o.id, { name: "prod-a", environment: "prod", driver: "helm" });
  await reportCrd(db, dev.id, digest(V1));
  await reportCrd(db, prod.id, "0".repeat(64));
  return { o, chart, dev, prod, devKey: `drift:${dev.id}:${CRD}`, prodKey: `drift:${prod.id}:${CRD}` };
}

describe.skipIf(!hasTestDb)("issues (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("a CRD's clusters (CRD panel): drift per cluster, owning release, and only the organization's own", async () => {
    const db = await testDb();
    const { o, dev, prod } = await driftFleet(db);
    const other = await org(db);
    const theirs = await cluster(db, other.id, { name: "b-prod" });
    await reportCrd(db, theirs.id, digest(V2));

    const rows = await crdOnClusters(db, o.id, CRD);
    expect(rows.map((r) => [r.cluster, r.drift])).toEqual([
      ["dev-a", "behind"],
      ["prod-a", "modified"],
    ]);
    expect(rows[0]).toMatchObject({ clusterId: dev.id, environment: "dev", driver: "flux", storedVersions: ["v1"], objects: null, ownedBy: { release: "widgets", namespace: "widgets", chart: "widgets", version: "0.2.0", managedBy: "flux" } });
    expect(rows[1]!.clusterId).toBe(prod.id);
    expect((await crdOnClusters(db, other.id, CRD)).map((r) => r.cluster)).toEqual(["b-prod"]);
    expect(await crdOnClusters(db, o.id, "nothing.example.com")).toEqual([]);
  });

  test("CRD drift: behind and modified, ranked, with driver-aware steps", async () => {
    const db = await testDb();
    const { o, devKey, prodKey } = await driftFleet(db);
    const { issues } = await listIssues(db, o.id, { userId: o.owner.id });
    const drift = issues.filter((i) => i.kind === "crd_drift");
    expect(drift.map((i) => i.key)).toEqual([prodKey, devKey]);

    const [prod, dev] = drift as [(typeof drift)[number], (typeof drift)[number]];
    expect(prod).toMatchObject({ severity: "high", status: "open", title: `CRD ${CRD} modified live on prod-a`, drivers: ["helm"], environments: ["prod"], resource: { href: `/crds/${CRD}` } });
    expect(prod.steps.join("\n")).toMatch(/approved plan.*signed/);
    expect(prod.irreversible).toMatch(/can't be recovered/);
    expect(dev).toMatchObject({ severity: "medium", title: `CRD ${CRD} behind its chart on dev-a`, drivers: ["flux"] });
    expect(dev.steps.join("\n")).toMatch(/opens a PR/);
    expect(dev.irreversible).toMatch(/helm rollback doesn't revert CRDs/);
  });

  test("agent version skew: more than one minor behind, or newer than the hub; dev builds never", async () => {
    const db = await testDb();
    const o = await org(db);
    const old = await cluster(db, o.id, { name: "old-a", environment: "prod", driver: "helm" });
    const near = await cluster(db, o.id, { name: "near-a", environment: "dev" });
    const ahead = await cluster(db, o.id, { name: "ahead-a", environment: "dev" });
    const dev = await cluster(db, o.id, { name: "dev-build", environment: "dev" });
    const set = (id: string, agentVersion: string) => db.update(schema.clusters).set({ agentVersion }).where(eq(schema.clusters.id, id));
    await set(old.id, "0.2.4");
    await set(near.id, "0.3.9");
    await set(ahead.id, "0.5.0");
    await set(dev.id, "0.1.0-dev");
    const gone = await cluster(db, o.id, { name: "gone-a", environment: "dev" });
    await db.update(schema.clusters).set({ agentVersion: "0.1.0", deregisteredAt: new Date() }).where(eq(schema.clusters.id, gone.id));
    const before = process.env.CHARTHOUSE_VERSION;
    process.env.CHARTHOUSE_VERSION = "v0.4.1";
    try {
      const skew = (await listIssues(db, o.id, { userId: o.owner.id })).issues.filter((i) => i.kind === "agent_version_skew");
      expect(skew.map((i) => [i.key, i.severity]).sort()).toEqual([
        [`agent-version:${ahead.id}:0.5.0`, "low"],
        [`agent-version:${old.id}:0.2.4`, "medium"],
      ].sort());
      const o2 = skew.find((i) => i.clusters[0]!.id === old.id)!;
      expect(o2.title).toBe("Agent on old-a is out of date (0.2.4, hub 0.4.1)");
      expect(o2.steps.join("\n")).toMatch(/-agent tags/);
      expect(o2.steps.join("\n")).toMatch(/signed commands/);
      // A dev hub compares nothing.
      process.env.CHARTHOUSE_VERSION = "";
      expect((await deriveIssues(db, o.id)).filter((i) => i.kind === "agent_version_skew")).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.CHARTHOUSE_VERSION;
      else process.env.CHARTHOUSE_VERSION = before;
    }
  });

  test("silent agents and policy violations", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "billing-api", [{}, {}]);
    const quiet = await cluster(db, o.id, { name: "qa-a", environment: "qa" }, [{ chart: "billing-api", version: "0.1.0" }]);
    const gone = await cluster(db, o.id, { name: "prod-b", environment: "prod", driver: "managed" }, [{ chart: "billing-api", version: "0.1.0" }]);
    await cluster(db, o.id, { name: "dev-ok", environment: "dev" }, [{ chart: "billing-api", version: "0.2.0" }]);
    await db.update(schema.clusters).set({ lastSeenAt: new Date(Date.now() - 2 * HOUR) }).where(eq(schema.clusters.id, quiet.id));
    await db.update(schema.clusters).set({ lastSeenAt: new Date(Date.now() - 30 * HOUR) }).where(eq(schema.clusters.id, gone.id));
    await saveChartPolicy(db, o.id, chart.chartId, { allowed: [], blocked: ["0.1.0"], maxMinorSkew: null, skewEnvironments: [], eol: [] }, o.owner);

    const { issues } = await listIssues(db, o.id, { userId: o.owner.id });
    const silent = issues.filter((i) => i.kind === "agent_silent");
    expect(silent.map((i) => [i.key, i.severity])).toEqual([
      [`silent:${gone.id}`, "critical"],
      [`silent:${quiet.id}`, "medium"],
    ]);
    expect(silent[0]!.steps.join("\n")).toMatch(/Direct deliveries to this cluster wait/);

    const policy = issues.find((i) => i.kind === "policy_violation")!;
    expect(policy).toMatchObject({ key: `policy:${chart.chartId}:blocked`, severity: "critical", title: "2 clusters run billing-api versions its policy blocks", drivers: ["flux", "managed"] });
    // Worst first.
    expect(issues[0]!.severity).toBe("critical");
    expect(await issueCounts(db, o.id)).toEqual({ critical: 2, high: 0, medium: 1, low: 0, total: 3, byKind: { agent_silent: 2, policy_violation: 1 } });
  });

  test("triage: assign, acknowledge, snooze until it runs out, reopen", async () => {
    const db = await testDb();
    const { o, devKey, prodKey } = await driftFleet(db);
    const dana = o.members[0]!;

    await assignIssue(db, o.id, devKey, dana.id, o.owner);
    await acknowledgeIssue(db, o.id, prodKey, "looking into it", o.owner);
    let list = await listIssues(db, o.id, { userId: dana.id });
    const dev = list.issues.find((i) => i.key === devKey)!;
    expect(dev.assignee).toEqual({ id: dana.id, name: "Dana Ops" });
    expect(dev.updatedBy).toBe(o.owner.name);
    expect(list.issues.find((i) => i.key === prodKey)).toMatchObject({ status: "acknowledged", note: "looking into it" });
    expect((await listIssues(db, o.id, { userId: dana.id }, { assignee: "me" })).issues.map((i) => i.key)).toEqual([devKey]);
    expect(list.totals).toMatchObject({ active: 2, open: 1, acknowledged: 1, snoozed: 0, mine: 1 });
    expect(list.members.map((m) => m.name).sort()).toEqual([o.owner.name, "Dana Ops"].sort());

    const until = new Date(Date.now() + 2 * HOUR);
    await snoozeIssue(db, o.id, devKey, until, null, dana);
    list = await listIssues(db, o.id, { userId: dana.id });
    expect(list.issues.map((i) => i.key)).toEqual([prodKey]);
    expect(list.totals.snoozed).toBe(1);
    expect((await listIssues(db, o.id, { userId: dana.id }, { status: "snoozed" })).issues[0]).toMatchObject({ key: devKey, status: "snoozed", snoozedUntil: until.toISOString() });
    expect((await issueCounts(db, o.id)).total).toBe(1);

    // Once the snooze runs out the issue is open again, still assigned.
    const later = new Date(until.getTime() + 60_000);
    const back = (await listIssues(db, o.id, { userId: dana.id }, {}, later)).issues.find((i) => i.key === devKey);
    expect(back).toMatchObject({ status: "open", snoozedUntil: null, assignee: { id: dana.id } });
    expect((await issueCounts(db, o.id, later)).total).toBeGreaterThanOrEqual(2);

    await reopenIssue(db, o.id, prodKey, o.owner);
    expect((await listIssues(db, o.id, { userId: dana.id }, { status: "acknowledged" })).issues).toEqual([]);

    await expect(snoozeIssue(db, o.id, devKey, new Date(Date.now() - 1000), null, dana)).rejects.toThrow(/future/);
    await expect(snoozeIssue(db, o.id, devKey, new Date(Date.now() + 100 * 24 * HOUR), null, dana)).rejects.toThrow(/90 days/);
  });

  test("a resolved issue drops out and forgets its triage", async () => {
    const db = await testDb();
    const { o, dev, devKey } = await driftFleet(db);
    await acknowledgeIssue(db, o.id, devKey, null, o.owner);
    await reportCrd(db, dev.id, digest(V2));
    const { issues } = await listIssues(db, o.id, { userId: o.owner.id });
    expect(issues.some((i) => i.key === devKey)).toBe(false);
    const rows = await db.select().from(schema.issueStates).where(eq(schema.issueStates.issueKey, devKey));
    expect(rows).toEqual([]);
    await expect(acknowledgeIssue(db, o.id, devKey, null, o.owner)).rejects.toThrow(/Issue not found/);
  });

  test("organizations never see or triage each other's issues", async () => {
    const db = await testDb();
    const a = await driftFleet(db);
    const b = await org(db);

    expect(await deriveIssues(db, b.id)).toEqual([]);
    expect((await listIssues(db, b.id, { userId: b.owner.id })).issues).toEqual([]);
    expect((await issueCounts(db, b.id)).total).toBe(0);
    await expect(acknowledgeIssue(db, b.id, a.devKey, null, b.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(snoozeIssue(db, b.id, a.devKey, new Date(Date.now() + HOUR), null, b.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Assignees must be members of the issue's organization.
    await expect(assignIssue(db, a.o.id, a.devKey, b.owner.id, a.o.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Org B's listing doesn't touch org A's triage.
    await acknowledgeIssue(db, a.o.id, a.devKey, null, a.o.owner);
    await listIssues(db, b.id, { userId: b.owner.id });
    expect((await listIssues(db, a.o.id, { userId: a.o.owner.id })).issues.find((i) => i.key === a.devKey)?.status).toBe("acknowledged");
    expect((await listIssues(db, a.o.id, { userId: a.o.owner.id })).members.map((m) => m.id)).not.toContain(b.owner.id);
  });
});
