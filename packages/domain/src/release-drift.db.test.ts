/**
 * Release drift against a real database: baselines, what today's agents let the hub detect, what newer agents add
 * (fingerprints, object paths, Flux status) with ignore rules applied hub-side, the three actions, settings, Issues,
 * and scoped reads (other clusters invisible, other organizations NOT_FOUND).
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { valuesFingerprint } from "@charthouse/core/release-drift";
import { schema, type Db } from "@charthouse/db";
import { and, eq } from "drizzle-orm";

import type { AuditActor } from "./audit";
import { getCluster, ingestReport } from "./clusters";
import { DomainError } from "./errors";
import { deriveIssues } from "./issues";
import { postureOverview } from "./overview";
import { acceptDrift, driftCounts, getDrift, getDriftSettings, listDrift, recomputeClusterDrift, restoreDrift, snoozeDrift, updateDriftSettings } from "./release-drift";
import { getRollout } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org, updateStage } from "./testing/fixtures";

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof DomainError ? e.code : (e as Error).message;
  }
};

type Extra = { revision?: number; version?: string; status?: string; valuesFingerprint?: string; flux?: unknown; objectDrift?: unknown };

/** One Flux release (web/web) reported the way an agent would, today's or a newer one (extra fields). */
async function reportWeb(db: Db, clusterId: string, x: Extra = {}) {
  await ingestReport(db, clusterId, {
    agentVersion: "test",
    kubeVersion: "v1.33.5",
    releases: [
      {
        namespace: "web",
        name: "web",
        chart: "web",
        version: x.version ?? "0.1.0",
        appVersion: null,
        status: x.status ?? "deployed",
        revision: x.revision ?? 3,
        managedBy: "flux",
        updatedAt: new Date().toISOString(),
        origin: { chartUrl: null, owner: { kind: "Kustomization", name: "web", namespace: "flux-system", path: "./charthouse/clusters/fixture/web", prune: true, sourceUrl: null } },
        ...(x.valuesFingerprint ? { valuesFingerprint: x.valuesFingerprint } : {}),
        ...(x.flux ? { flux: x.flux } : {}),
        ...(x.objectDrift ? { objectDrift: x.objectDrift } : {}),
      },
    ],
    crds: [],
  } as Parameters<typeof ingestReport>[2]);
}

async function world(db: Db) {
  const o = await org(db, { members: [{ name: "Ann", role: "admin" }] });
  const chart = await authoredChart(db, o.id, "web", [{}, { values: { replicaCount: 3 } }]);
  const prod = await cluster(db, o.id, { name: "prod-a", environment: "prod" });
  const other = await cluster(db, o.id, { name: "staging-a", environment: "staging" });
  // No promotion gate here: restores and accepts still go through approvals (and every other policy).
  await updateStage(db, o.id, "prod", { promotion: null }, o.owner);
  await reportWeb(db, prod.id);
  // The baseline: Charthouse delivered 0.1.0 at Helm revision 3.
  await db.insert(schema.lastKnownGood).values({ clusterId: prod.id, releaseNamespace: "web", releaseName: "web", chartId: chart.chartId, chartVersionId: chart.versions[0]!.id, version: "0.1.0", valuesDigest: "d", revision: 3 });
  await recomputeClusterDrift(db, prod.id);
  const who = { actor: { kind: "person", id: o.owner.id, label: o.owner.name } as AuditActor, id: o.owner.id, name: o.owner.name };
  const ref = { clusterId: prod.id, namespace: "web", name: "web" };
  return { o, chart, prod, other, who, ref };
}

describe.skipIf(!hasTestDb)("release drift", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("in sync: nothing listed; a release without a baseline is never compared", async () => {
    const db = await testDb();
    const { o, other } = await world(db);
    await reportWeb(db, other.id, { version: "0.2.0", revision: 9 });
    expect((await listDrift(db, o.id, undefined, null)).items).toEqual([]);
  });

  test("today's agents: a new Helm revision is 'changed outside Charthouse', and the other checks need a newer agent", async () => {
    const db = await testDb();
    const { o, prod, ref } = await world(db);
    await reportWeb(db, prod.id, { revision: 4 });
    const list = await listDrift(db, o.id, undefined, null);
    expect(list.items).toHaveLength(1);
    const row = list.items[0]!;
    expect(row).toMatchObject({ kinds: ["outside"], severity: "warning", delivered: { version: "0.1.0", revision: 3 }, live: { version: "0.1.0", revision: 4 } });
    expect(row.needsNewerAgent).toEqual(["values", "objects", "flux"]);
    expect(list.tiles.outside).toBe(1);
    // The release row and the cluster page carry it too.
    const page = await getCluster(db, o.id, prod.id);
    expect(page.releases.find((r) => r.name === "web")?.drift).toEqual({ kinds: ["outside"], severity: "warning" });
    expect(page.attention.some((a) => a.kind === "drift" && a.release?.name === "web")).toBe(true);
    expect((await getDrift(db, o.id, ref, null)).timeline.length).toBeGreaterThan(0);
  });

  test("version moved is Breaking, and raises a release_drift issue (not with Track only)", async () => {
    const db = await testDb();
    const { o, prod } = await world(db);
    await reportWeb(db, prod.id, { version: "0.2.0", revision: 5 });
    const [row] = (await listDrift(db, o.id, undefined, null)).items;
    expect(row).toMatchObject({ kinds: ["version"], severity: "breaking" });
    expect(await driftCounts(db, o.id)).toEqual({ total: 1, breaking: 1 });
    const issues = (await deriveIssues(db, o.id)).filter((i) => i.kind === "release_drift");
    expect(issues).toHaveLength(1);
    const overview = await postureOverview(db, o.id, { userId: o.owner.id });
    expect(overview.categories.drift).toMatchObject({ releases: 1, releasesBreaking: 1 });

    await updateDriftSettings(db, o.id, { kind: "environment", environment: "prod" }, { response: "track" }, { actor: { kind: "person", label: "Owner" }, id: o.owner.id, name: "Owner" });
    expect((await deriveIssues(db, o.id)).filter((i) => i.kind === "release_drift")).toEqual([]);
    expect((await listDrift(db, o.id, undefined, null)).items[0]?.tracked).toBe(true);
  });

  test("newer agents: values fingerprints, Flux status and object paths with ignore rules applied hub-side", async () => {
    const db = await testDb();
    const { o, prod, who } = await world(db);
    const fp = (v: unknown) => valuesFingerprint("chagent_token", v);
    // Same revision: the baseline takes the fingerprint (backfill).
    await reportWeb(db, prod.id, { valuesFingerprint: fp({ a: 1 }), flux: { suspended: false, ready: true, reason: null, driftDetection: null } });
    const [lkg] = await db.select().from(schema.lastKnownGood).where(eq(schema.lastKnownGood.clusterId, prod.id));
    expect(lkg!.valuesFingerprint).toBe(fp({ a: 1 }));

    const objectDrift = { revision: 4, compared: 3, objects: [{ kind: "Deployment", namespace: "web", name: "web", fieldPaths: ["spec.template.spec.containers[name=app].image", 'spec.template.metadata.annotations["kubectl.kubernetes.io/restartedAt"]'] }] };
    await reportWeb(db, prod.id, { revision: 4, valuesFingerprint: fp({ a: 2 }), flux: { suspended: true, ready: true, reason: null, driftDetection: null }, objectDrift });
    let [row] = (await listDrift(db, o.id, undefined, null)).items;
    expect(row!.kinds.sort()).toEqual(["objects", "paused", "values"]);
    expect(row!.needsNewerAgent).toEqual([]);
    let detail = await getDrift(db, o.id, { clusterId: prod.id, namespace: "web", name: "web" }, null);
    // The built-in restartedAt rule dropped one path; only paths, never values.
    expect(detail.objects).toEqual([{ kind: "Deployment", namespace: "web", name: "web", fieldPaths: ["spec.template.spec.containers[name=app].image"] }]);

    // A custom rule on the cluster drops the image path too: objects edited goes away.
    await updateDriftSettings(db, o.id, { kind: "cluster", clusterId: prod.id }, { addRule: { kind: "Deployment", path: "spec.template.spec.containers[*].image", namespace: "we*" } }, who);
    [row] = (await listDrift(db, o.id, undefined, null)).items;
    expect(row!.kinds.sort()).toEqual(["paused", "values"]);
    const settings = await getDriftSettings(db, o.id, { kind: "cluster", clusterId: prod.id }, { allowed: true, reason: null });
    expect(settings.rules.filter((r) => r.source === "cluster")).toHaveLength(1);
    expect(settings.rules.some((r) => r.source === "builtin")).toBe(true);
    expect(await code(updateDriftSettings(db, o.id, { kind: "cluster", clusterId: prod.id }, { removeRuleId: "builtin:ca-bundle" }, who))).toBe("CONFLICT");
    expect(await code(updateDriftSettings(db, o.id, { kind: "cluster", clusterId: prod.id }, { addRule: { path: "spec replicas" } }, who))).toBe("CONFLICT");
    detail = await getDrift(db, o.id, { clusterId: prod.id, namespace: "web", name: "web" }, null);
    expect(detail.objects).toEqual([]);
  });

  test("snooze hides it (shown with Include snoozed) until the drift changes", async () => {
    const db = await testDb();
    const { o, prod, who, ref } = await world(db);
    await reportWeb(db, prod.id, { revision: 4 });
    expect(await code(snoozeDrift(db, o.id, { ...ref, reason: "maintenance", until: new Date(Date.now() - 1000) }, who))).toBe("CONFLICT");
    await snoozeDrift(db, o.id, { ...ref, reason: "maintenance window", until: new Date(Date.now() + 86_400_000) }, who);
    expect((await listDrift(db, o.id, undefined, null)).items).toEqual([]);
    const withSnoozed = await listDrift(db, o.id, { facets: { snoozed: { op: "any", values: ["1"] } }, ranges: {} }, null);
    expect(withSnoozed.items[0]?.snoozed?.reason).toBe("maintenance window");
    expect((await deriveIssues(db, o.id)).filter((i) => i.kind === "release_drift")).toEqual([]);
    // Something else changed: it's back.
    await reportWeb(db, prod.id, { revision: 5 });
    expect((await listDrift(db, o.id, undefined, null)).items).toHaveLength(1);
    const audit = await db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.organizationId, o.id), eq(schema.auditEvents.action, "drift.snooze")));
    expect(audit).toHaveLength(1);
  });

  test("accept records the live state as the new baseline (with the reason and an audit entry)", async () => {
    const db = await testDb();
    const { o, prod, who, ref } = await world(db);
    await reportWeb(db, prod.id, { revision: 4 });
    const out = await acceptDrift(db, o.id, { ...ref, reason: "hotfix applied by on-call" }, who, null);
    expect(out.ref).toBeNull();
    expect(out.note).toContain("never sees release values");
    expect((await listDrift(db, o.id, undefined, null)).items).toEqual([]);
    const rows = await db.select().from(schema.lastKnownGood).where(eq(schema.lastKnownGood.source, "accepted"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ version: "0.1.0", revision: 4, reason: "hotfix applied by on-call", acceptedBy: o.owner.name });
    expect((await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, "drift.accept"))).length).toBe(1);
  });

  test("accept on GitOps version drift plans a rollout so Git matches the live version", async () => {
    const db = await testDb();
    const { o, prod, who, ref } = await world(db);
    await reportWeb(db, prod.id, { version: "0.2.0", revision: 5 });
    const out = await acceptDrift(db, o.id, { ...ref, reason: "keep the upgrade" }, who, null);
    expect(out.ref).toMatch(/^R-/);
    const r = await getRollout(db, o.id, out.ref!);
    expect(r.status).toBe("planned");
  });

  test("restore plans a rollout back to the baseline that waits for an approval and says it overwrites", async () => {
    const db = await testDb();
    const { o, prod, who, ref } = await world(db);
    await reportWeb(db, prod.id, { version: "0.2.0", revision: 5 });
    const { ref: rolloutRef } = await restoreDrift(db, o.id, { ...ref, reason: "nobody should have upgraded by hand" }, who);
    const r = await getRollout(db, o.id, rolloutRef);
    expect(r.status).toBe("planned");
    expect(r.toVersion.version).toBe("0.1.0");
    expect(JSON.stringify(r)).toContain("overwrites the changes made outside Charthouse");
    expect((await listDrift(db, o.id, undefined, null)).items[0]?.restoreRef).toBe(rolloutRef);
    expect((await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, "drift.restore"))).length).toBe(1);
  });

  test("notify and plan a restore drafts one restore per drift state, never approved by itself", async () => {
    const db = await testDb();
    const { o, prod, who } = await world(db);
    await updateDriftSettings(db, o.id, { kind: "cluster", clusterId: prod.id }, { response: "notify_and_plan" }, who);
    await reportWeb(db, prod.id, { version: "0.2.0", revision: 5 });
    const [row] = (await listDrift(db, o.id, undefined, null)).items;
    expect(row?.restoreRef).toMatch(/^R-/);
    expect((await getRollout(db, o.id, row!.restoreRef!)).status).toBe("planned");
    await recomputeClusterDrift(db, prod.id);
    expect((await db.select().from(schema.rollouts).where(eq(schema.rollouts.organizationId, o.id))).length).toBe(1);
  });

  test("turning drift detection off for an environment clears its rows", async () => {
    const db = await testDb();
    const { o, prod, who } = await world(db);
    await reportWeb(db, prod.id, { revision: 4 });
    await updateDriftSettings(db, o.id, { kind: "environment", environment: "prod" }, { enabled: false }, who);
    expect((await listDrift(db, o.id, undefined, null)).items).toEqual([]);
    expect(await db.select().from(schema.releaseDrift)).toEqual([]);
  });

  test("scoped reads: other clusters aren't listed, and are NOT_FOUND by key; other organizations too", async () => {
    const db = await testDb();
    const { o, prod, other, who, ref } = await world(db);
    await reportWeb(db, prod.id, { revision: 4 });
    const onlyStaging = new Set([other.id]);
    expect((await listDrift(db, o.id, undefined, onlyStaging)).items).toEqual([]);
    expect(await driftCounts(db, o.id, onlyStaging)).toEqual({ total: 0, breaking: 0 });
    expect(await code(getDrift(db, o.id, ref, onlyStaging))).toBe("NOT_FOUND");
    expect(await code(snoozeDrift(db, o.id, { ...ref, reason: "x y z", until: new Date(Date.now() + 3600_000) }, who, onlyStaging))).toBe("NOT_FOUND");

    const stranger = await org(db);
    const strangerWho = { ...who, id: stranger.owner.id, name: stranger.owner.name };
    expect((await listDrift(db, stranger.id, undefined, null)).items).toEqual([]);
    expect(await code(getDrift(db, stranger.id, ref, null))).toBe("NOT_FOUND");
    expect(await code(restoreDrift(db, stranger.id, { ...ref, reason: "not mine" }, strangerWho))).toBe("NOT_FOUND");
    expect(await code(acceptDrift(db, stranger.id, { ...ref, reason: "not mine" }, strangerWho, null))).toBe("NOT_FOUND");
    expect(await code(snoozeDrift(db, stranger.id, { ...ref, reason: "not mine", until: new Date(Date.now() + 3600_000) }, strangerWho))).toBe("NOT_FOUND");
    expect(await code(getDriftSettings(db, stranger.id, { kind: "cluster", clusterId: prod.id }, { allowed: true, reason: null }))).toBe("NOT_FOUND");
  });
});
