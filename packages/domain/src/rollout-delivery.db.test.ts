/**
 * A rollout end to end against a real database and a local GitOps repo:
 * approval, wave delivery on charthouse/ branches, health from agent reports,
 * the failure budget, bake time, and the clusters delivery has to hold.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";

import { createRepo, setClusterRepo } from "./gitops";
import { rollbackTarget } from "./rollback";
import { advance, approve, createRollout, getRollout, redeliver, setPaused, type Slice } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, CRASH_LOOPING, cluster, HEALTHY, org, report, updateStage } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

// These tests drive a real local Git repository (clone, commit, branch) per test;
// on CI runners that takes ~5-6 s, over bun's 5 s default.
setDefaultTimeout(30_000);

const release = { namespace: "billing-api", name: "billing-api" };


/**
 * An organization with an admin, billing-api 0.1.0 → 0.2.0 published to a registry, and two staging
 * clusters on 0.1.0 connected to the local repo. Staging is the pipeline's first stage: one approval.
 */
async function staging(db: Db, gitRepo: LocalGitRepo, extra: { name: string; driver?: "flux" | "helm"; repo?: boolean }[] = []) {
  const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
  const alice = o.members[0]!;
  const chart = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 3 } }]);
  await publish(db, o.id, fakeOciRegistry(), chart.versions[0]!.id, chart.versions[1]!.id);
  const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
  const clusters: Record<string, string> = {};
  for (const c of [{ name: "stg-a" }, { name: "stg-b" }, ...extra]) {
    const { id } = await cluster(db, o.id, { name: c.name, environment: "staging", driver: c.driver ?? "flux" }, [{ chart: "billing-api", version: "0.1.0" }]);
    if (c.repo !== false && (c.driver ?? "flux") === "flux") await setClusterRepo(db, o.id, id, repo.id);
    clusters[c.name] = id;
  }
  const plan = (slice: Slice = { environments: ["staging"], waves: "each" }) => createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice }, o.owner);
  /** Plan, approve (Alice) and deliver wave 1. */
  const started = async (slice?: Slice) => {
    const { ref } = await plan(slice);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    return ref;
  };
  return { o, alice, chart, repo, clusters, plan, started };
}

const target = async (db: Db, orgId: string, ref: string, name: string) => (await getRollout(db, orgId, ref)).targets.find((t) => t.name === name)!;

describe.skipIf(!hasTestDb)("rollout delivery (database + local GitOps repo)", () => {
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  test("the drafter can't approve their own plan; another admin can", async () => {
    const db = await testDb();
    const { o, alice, plan } = await staging(db, gitRepo);
    const { ref } = await plan();
    expect((await getRollout(db, o.id, ref)).status).toBe("planned");

    await expect(approve(db, o.id, ref, o.owner)).rejects.toThrow(/You drafted this plan/);
    await approve(db, o.id, ref, alice);
    const r = await getRollout(db, o.id, ref);
    expect(r.status).toBe("approved");
    expect(r.approvals.map((a) => a.name)).toEqual(["Alice"]);
  });

  test("advance delivers wave 1 on a charthouse/ branch, never the base branch", async () => {
    const db = await testDb();
    const { o, started } = await staging(db, gitRepo);
    const mainBefore = await gitRepo.rev("main");
    const ref = await started();

    const branch = "charthouse/r-0001/wave-1";
    expect(await gitRepo.rev(branch)).not.toBeNull();
    expect(await gitRepo.rev("main")).toBe(mainBefore);
    const files = await gitRepo.files(branch);
    // The version's shared base, and stg-a's own overlay pointing at it; not stg-b (wave 2).
    expect(files).toContain("apps/billing-api/0.2.0/release/helmrelease.yaml");
    expect(files).toContain("clusters/stg-a/billing-api/kustomization.yaml");
    expect(files).toContain("clusters/stg-a/billing-api/values-patch.yaml");
    expect(files.some((f) => f.startsWith("clusters/stg-b/"))).toBe(false);
    expect(await gitRepo.show(branch, "clusters/stg-a/billing-api/kustomization.yaml")).toContain("apps/billing-api/0.2.0/release");

    const r = await getRollout(db, o.id, ref);
    expect(r.status).toBe("running");
    expect(r.currentWave).toBe(1);
    expect(r.targets.map((t) => [t.name, t.status, t.deliveryRef])).toEqual([
      ["stg-a", "delivered", `infra:${branch}`],
      ["stg-b", "pending", null],
    ]);
  });

  test("a healthy agent report marks the target healthy and records its last known good", async () => {
    const db = await testDb();
    const { o, clusters, started } = await staging(db, gitRepo);
    const ref = await started();
    expect(await rollbackTarget(db, clusters["stg-a"]!, release)).toBeNull();

    await report(db, clusters["stg-a"]!, [{ chart: "billing-api", version: "0.2.0", health: HEALTHY }]);
    expect((await target(db, o.id, ref, "stg-a")).status).toBe("healthy");
    const lkg = await rollbackTarget(db, clusters["stg-a"]!, release);
    expect(lkg?.version).toBe("0.2.0");
    expect(lkg?.rolloutId).toBe((await getRollout(db, o.id, ref)).id);
  });

  test("a crash-looping release fails its target and the failure budget pauses the rollout", async () => {
    const db = await testDb();
    const { o, clusters, started } = await staging(db, gitRepo);
    const ref = await started();

    await report(db, clusters["stg-a"]!, [{ chart: "billing-api", version: "0.2.0", health: CRASH_LOOPING }]);
    const r = await getRollout(db, o.id, ref);
    expect(r.status).toBe("paused");
    const t = r.targets.find((x) => x.name === "stg-a")!;
    expect(t.status).toBe("failed");
    expect(t.note).toContain("CrashLoopBackOff");
    expect(r.events.some((e) => /Paused automatically on wave 1: failure budget/.test(e.message))).toBe(true);
    await expect(advance(db, o.id, gitRepo.deps, ref, o.owner)).rejects.toThrow(/Rollout is paused/);
    expect(await rollbackTarget(db, clusters["stg-a"]!, release)).toBeNull();
  });

  test("resuming a paused rollout lets it continue once the wave recovers", async () => {
    const db = await testDb();
    const { o, clusters, started } = await staging(db, gitRepo);
    await updateStage(db, o.id, "staging", { bakeMinutes: 0 }, o.owner);
    const ref = await started();
    await report(db, clusters["stg-a"]!, [{ chart: "billing-api", version: "0.2.0", health: CRASH_LOOPING }]);
    expect((await getRollout(db, o.id, ref)).status).toBe("paused");

    await setPaused(db, o.id, ref, false, o.owner);
    expect((await getRollout(db, o.id, ref)).status).toBe("running");
    await expect(advance(db, o.id, gitRepo.deps, ref, o.owner)).rejects.toThrow(/isn't through its gate/);

    // A fix lands: the failed target turns healthy and the next wave can go.
    await report(db, clusters["stg-a"]!, [{ chart: "billing-api", version: "0.2.0", health: HEALTHY }]);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    expect((await getRollout(db, o.id, ref)).currentWave).toBe(2);
  });

  test("bake time holds the next wave until the current one has been healthy long enough", async () => {
    const db = await testDb();
    const { o, clusters, started } = await staging(db, gitRepo);
    await updateStage(db, o.id, "staging", { bakeMinutes: 45 }, o.owner);
    const ref = await started();
    await report(db, clusters["stg-a"]!, [{ chart: "billing-api", version: "0.2.0", health: HEALTHY }]);
    expect((await target(db, o.id, ref, "stg-a")).status).toBe("healthy");

    await expect(advance(db, o.id, gitRepo.deps, ref, o.owner)).rejects.toThrow(/Wave 1 is baking: \d+ more min of the 45 min bake time/);
    expect(await gitRepo.rev("charthouse/r-0001/wave-2")).toBeNull();

    // 46 minutes later.
    const { id } = await target(db, o.id, ref, "stg-a");
    await db.update(schema.rolloutTargets).set({ updatedAt: new Date(Date.now() - 46 * 60_000) }).where(eq(schema.rolloutTargets.id, id));
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    expect(await gitRepo.rev("charthouse/r-0001/wave-2")).not.toBeNull();
    expect((await target(db, o.id, ref, "stg-b")).status).toBe("delivered");
  });

  test("the rollout is done once the last wave is healthy", async () => {
    const db = await testDb();
    const { o, clusters, started } = await staging(db, gitRepo);
    await updateStage(db, o.id, "staging", { bakeMinutes: 0 }, o.owner);
    const ref = await started();
    await report(db, clusters["stg-a"]!, [{ chart: "billing-api", version: "0.2.0", health: HEALTHY }]);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    expect((await getRollout(db, o.id, ref)).status).toBe("running");

    await report(db, clusters["stg-b"]!, [{ chart: "billing-api", version: "0.2.0", health: HEALTHY }]);
    const r = await getRollout(db, o.id, ref);
    expect(r.status).toBe("done");
    expect(r.events[0]!.message).toBe("Rollout done: every cluster healthy");
    await expect(advance(db, o.id, gitRepo.deps, ref, o.owner)).rejects.toThrow(/Rollout is done/);
  });

  test("direct-driver clusters and clusters without a GitOps repo are held, not delivered", async () => {
    const db = await testDb();
    const { o, started } = await staging(db, gitRepo, [
      { name: "stg-helm", driver: "helm" },
      { name: "stg-norepo", repo: false },
    ]);
    const ref = await started({ environments: ["staging"], waves: "single" });

    const r = await getRollout(db, o.id, ref);
    const byName = Object.fromEntries(r.targets.map((t) => [t.name, t]));
    expect(byName["stg-a"]!.status).toBe("delivered");
    expect(byName["stg-helm"]!.status).toBe("held");
    expect(byName["stg-helm"]!.note).toMatch(/Direct apply is off for stg-helm/);
    expect(byName["stg-norepo"]!.status).toBe("held");
    expect(byName["stg-norepo"]!.note).toMatch(/No GitOps repo connected/);
    expect(r.events.some((e) => /1 held: no GitOps repo, 1 held: direct apply not ready/.test(e.message))).toBe(true);
    // Only the GitOps clusters with a repo are on the branch.
    const files = await gitRepo.files("charthouse/r-0001/wave-1");
    expect(files.some((f) => f.startsWith("clusters/stg-norepo/"))).toBe(false);
    expect(files.some((f) => f.startsWith("stg-helm/"))).toBe(false);
  });

  test("re-delivering after connecting a repo proposes the held cluster", async () => {
    const db = await testDb();
    const { o, repo, clusters, started } = await staging(db, gitRepo, [{ name: "stg-norepo", repo: false }]);
    const ref = await started({ environments: ["staging"], waves: "single" });
    expect((await target(db, o.id, ref, "stg-norepo")).status).toBe("held");

    await setClusterRepo(db, o.id, clusters["stg-norepo"]!, repo.id);
    await redeliver(db, o.id, gitRepo.deps, ref, o.owner);
    const t = await target(db, o.id, ref, "stg-norepo");
    expect(t.status).toBe("delivered");
    expect(t.deliveryRef).toBe("infra:charthouse/r-0001/wave-1");
    expect(await gitRepo.files("charthouse/r-0001/wave-1")).toContain("clusters/stg-norepo/billing-api/kustomization.yaml");
    // Healthy targets aren't re-proposed; the delivered one stays delivered.
    expect((await target(db, o.id, ref, "stg-a")).status).toBe("delivered");
    const [row] = await db.select({ status: schema.rollouts.status }).from(schema.rollouts).where(and(eq(schema.rollouts.organizationId, o.id), eq(schema.rollouts.ref, ref)));
    expect(row!.status).toBe("running");
  });
});
