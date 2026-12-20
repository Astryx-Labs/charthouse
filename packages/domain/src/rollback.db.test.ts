/**
 * Rollbacks: the per-wave rollback plan (what a revert can and can't undo),
 * and reverting a wave through Git to each cluster's last known good version.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createRepo, setClusterRepo } from "./gitops";
import { recordLastKnownGood } from "./rollback";
import { advance, createRollout, getRollout, revertWave } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, CRASH_LOOPING, cluster, crd, org, report } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

describe.skipIf(!hasTestDb)("rollbacks (database)", () => {
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  test("the rollback plan classes each wave by the CRD changes of its clusters' upgrade paths", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "widgets", [
      {},
      { files: { "crds/widgets.yaml": crd("widgets.example.com", { versions: ["v1"] }) } },
      { files: { "crds/widgets.yaml": crd("widgets.example.com", { versions: ["v1", "v2"], storage: "v2" }) } },
      { values: { replicaCount: 3 } },
    ]);
    // One cluster per starting version; "each" puts them in waves by name.
    await cluster(db, o.id, { name: "a-old", environment: "dev" }, [{ chart: "widgets", version: "0.1.0" }]);
    await cluster(db, o.id, { name: "b-mid", environment: "dev" }, [{ chart: "widgets", version: "0.2.0" }]);
    await cluster(db, o.id, { name: "c-new", environment: "dev" }, [{ chart: "widgets", version: "0.3.0" }]);

    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[3]!.id, slice: { waves: "each" } }, o.owner);
    const plan = (await getRollout(db, o.id, ref)).rollbackPlan;
    expect(plan.map((w) => [w.wave, w.clusters, w.class])).toEqual([
      [1, ["a-old"], "crds-stay"], // 0.1.0 → 0.4.0 adds the CRD, which stays installed
      [2, ["b-mid"], "irreversible"], // 0.2.0 → 0.4.0 moves the storage version
      [3, ["c-new"], "reversible"], // 0.3.0 → 0.4.0 changes values only
    ]);
    expect(plan[0]!.reasons).toContain("widgets.example.com is new and stays installed");
    expect(plan[1]!.reasons.join(" ")).toMatch(/widgets.example.com changes storage version/);
    expect(plan[1]!.action).toMatch(/^Roll forward only/);
    expect(plan[2]!.action).toMatch(/^Fully reversible: a revert PR restores each cluster's overlay/);
    expect(plan[2]!.lastKnownGood).toEqual([{ cluster: "c-new", version: null }]);
  });

  test("revertWave proposes charthouse/<ref>/revert-wave-<n>: the cluster's overlay back to its last known good, shared bases left alone", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 3 } }]);
    await publish(db, o.id, fakeOciRegistry(), chart.versions[0]!.id, chart.versions[1]!.id);
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
    const a = await cluster(db, o.id, { name: "dev-a", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);
    const b = await cluster(db, o.id, { name: "dev-b", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);
    for (const c of [a, b]) await setClusterRepo(db, o.id, c.id, repo.id);
    // 0.1.0's base is already in the repo (other clusters use it), and dev-a was last healthy on 0.1.0.
    const base010 = "apps/billing-api/0.1.0/release/helmrelease.yaml";
    await gitRepo.commitToMain({ [base010]: "# 0.1.0 base, shared with other clusters\n" });
    await recordLastKnownGood(db, { clusterId: a.id, release: { namespace: "billing-api", name: "billing-api" }, chartId: chart.chartId, chartVersionId: chart.versions[0]!.id, version: "0.1.0", files: [], rolloutId: null });

    // Wave 1 (dev-a) is delivered and merged, then crash-loops.
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { waves: "each" } }, o.owner);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    await gitRepo.merge("charthouse/r-0001/wave-1");
    await report(db, a.id, [{ chart: "billing-api", version: "0.2.0", health: CRASH_LOOPING }]);
    expect((await getRollout(db, o.id, ref)).status).toBe("paused");
    const mainBefore = await gitRepo.rev("main");
    const base020 = await gitRepo.show("main", "apps/billing-api/0.2.0/release/helmrelease.yaml");
    expect(base020).toContain("version: 0.2.0");

    await revertWave(db, o.id, gitRepo.deps, ref, 1, o.owner);

    const branch = "charthouse/r-0001/revert-wave-1";
    expect(await gitRepo.rev(branch)).not.toBeNull();
    expect(await gitRepo.rev("main")).toBe(mainBefore);
    // dev-a's overlay points at 0.1.0 again.
    expect(await gitRepo.show(branch, "clusters/dev-a/billing-api/kustomization.yaml")).toContain("apps/billing-api/0.1.0/release");
    // Shared bases: the existing 0.1.0 one isn't rewritten, the 0.2.0 one isn't removed or changed.
    expect(await gitRepo.show(branch, base010)).toBe("# 0.1.0 base, shared with other clusters");
    expect(await gitRepo.show(branch, "apps/billing-api/0.2.0/release/helmrelease.yaml")).toBe(base020);
    // Wave 2 isn't touched.
    expect((await gitRepo.files(branch)).some((f) => f.startsWith("clusters/dev-b/"))).toBe(false);

    const r = await getRollout(db, o.id, ref);
    expect(r.targets.find((t) => t.name === "dev-a")!.note).toMatch(/^revert proposed: back to 0.1.0 in infra:charthouse\/r-0001\/revert-wave-1/);
    expect(r.events[0]!.message).toMatch(/^Revert of wave 1 proposed: infra charthouse\/r-0001\/revert-wave-1 \(1\)/);
  });

  test("a wave that hasn't been delivered can't be reverted", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "billing-api", [{}, {}]);
    await cluster(db, o.id, { name: "dev-a", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: {} }, o.owner);
    await expect(revertWave(db, o.id, gitRepo.deps, ref, 1, o.owner)).rejects.toThrow(/Only running, paused or aborted rollouts/);
  });
});
