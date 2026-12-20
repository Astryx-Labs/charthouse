/**
 * Lifecycle policies as rollouts meet them: freezes, the fleet version policy,
 * drivers allowed per environment, and promotion evidence.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";

import { createRepo, setClusterRepo, type GitOpsDeps } from "./gitops";
import { createFreeze, saveChartPolicy } from "./policies";
import { advance, approve, createRollout, getRollout, previewRollout } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, HEALTHY, org, report, updateStage } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

const noGit: GitOpsDeps = { resolveToken: async () => null, localRoot: null };
const HOUR = 3_600_000;
const freeze = (db: Db, orgId: string, actor: { id: string; name: string }, environment: string | null = "dev") =>
  createFreeze(db, orgId, { environment, startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + HOUR), reason: "quarter end" }, actor);

/** billing-api 0.1.0, 0.2.0, 0.3.0 and one dev cluster on 0.1.0. */
async function devFleet(db: Db) {
  const o = await org(db);
  const chart = await authoredChart(db, o.id, "billing-api", [{}, {}, {}]);
  await cluster(db, o.id, { name: "dev-a", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);
  const to = (i: number) => createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[i]!.id, slice: { environments: ["dev"] } }, o.owner);
  return { o, chart, to };
}

describe.skipIf(!hasTestDb)("rollout policies (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("a freeze blocks planning a rollout into the frozen environment", async () => {
    const db = await testDb();
    const { o, to } = await devFleet(db);
    await freeze(db, o.id, o.owner);
    await expect(to(1)).rejects.toThrow(/Blocked by policy: dev: .*quarter end/);
  });

  test("a freeze that starts after planning blocks advancing", async () => {
    const db = await testDb();
    const { o, to } = await devFleet(db);
    const { ref } = await to(1);
    await freeze(db, o.id, o.owner);
    await expect(advance(db, o.id, noGit, ref, o.owner)).rejects.toThrow(/Wave 1 is blocked by policy: dev: .*quarter end/);
    expect((await getRollout(db, o.id, ref)).status).toBe("approved");
  });

  test("a freeze in another environment doesn't block", async () => {
    const db = await testDb();
    const { o, to } = await devFleet(db);
    await freeze(db, o.id, o.owner, "prod");
    expect((await to(1)).ref).toBe("R-0001");
  });

  test("a version in the fleet policy's blocked ranges can't be rolled out", async () => {
    const db = await testDb();
    const { o, chart, to } = await devFleet(db);
    await saveChartPolicy(db, o.id, chart.chartId, { allowed: [], blocked: ["0.2.0"], maxMinorSkew: null, skewEnvironments: [], eol: [] }, o.owner);
    await expect(to(1)).rejects.toThrow(/Blocked by policy: Fleet policy: .*0\.2\.0/);
    expect((await to(2)).ref).toBe("R-0001");
  });

  test("clusters on a driver their environment doesn't allow are held back from the plan", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "billing-api", [{}, {}]);
    await cluster(db, o.id, { name: "dev-flux", environment: "dev", driver: "flux" }, [{ chart: "billing-api", version: "0.1.0" }]);
    await cluster(db, o.id, { name: "dev-helm", environment: "dev", driver: "helm" }, [{ chart: "billing-api", version: "0.1.0" }]);
    await updateStage(db, o.id, "dev", { allowedDrivers: ["flux"] }, o.owner);
    const input = { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["dev"] } };

    const plan = await previewRollout(db, o.id, input);
    expect(plan.blockedBy).toEqual([]);
    expect(plan.targets.map((t) => t.name)).toEqual(["dev-flux"]);
    expect(plan.excluded).toContainEqual(expect.objectContaining({ name: "dev-helm", blocked: true, reason: "dev-helm uses the helm driver, which dev doesn't allow (flux)" }));

    const { ref } = await createRollout(db, o.id, input, o.owner);
    const r = await getRollout(db, o.id, ref);
    expect(r.targets.map((t) => t.name)).toEqual(["dev-flux"]);
    expect(r.events.some((e) => e.message === "1 cluster held back: dev-helm")).toBe(true);
  });

  describe("promotion evidence", () => {
    let gitRepo: LocalGitRepo;
    beforeEach(async () => {
      gitRepo = await localGitRepo();
    });
    afterEach(() => gitRepo.cleanup());

    test("prod proceeds once the version has been healthy in staging for the required hours", async () => {
      const db = await testDb();
      const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
      const chart = await authoredChart(db, o.id, "billing-api", [{}, {}]);
      await publish(db, o.id, fakeOciRegistry(), chart.versions[1]!.id);
      const stg = await cluster(db, o.id, { name: "stg-a", environment: "staging" }, [{ chart: "billing-api", version: "0.1.0" }]);
      await cluster(db, o.id, { name: "prod-a", environment: "prod" }, [{ chart: "billing-api", version: "0.1.0" }]);
      const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
      await setClusterRepo(db, o.id, stg.id, repo.id);
      const toVersionId = chart.versions[1]!.id;
      const prod = { chartId: chart.chartId, toVersionId, slice: { environments: ["prod"] } };

      // Staging first: delivered, then reported healthy.
      const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId, slice: { environments: ["staging"] } }, o.owner);
      await approve(db, o.id, ref, o.members[0]!);
      await advance(db, o.id, gitRepo.deps, ref, o.owner);
      await report(db, stg.id, [{ chart: "billing-api", version: "0.2.0", health: HEALTHY }]);
      const staged = await getRollout(db, o.id, ref);
      expect(staged.status).toBe("done");

      // Healthy only just now: prod (24 h in the default pipeline) has to wait.
      const early = await previewRollout(db, o.id, prod);
      expect(early.blockedBy.join(" ")).toMatch(/prod needs promotion evidence from staging: billing-api 0\.2\.0: healthy in staging for ≥24 ?h on 0 of 1/);
      await expect(createRollout(db, o.id, prod, o.owner)).rejects.toThrow(/Blocked by policy: .*promotion evidence/);

      // 25 hours later: the healthy event and the release's deploy time are both older than the policy.
      const past = new Date(Date.now() - 25 * HOUR);
      await db.update(schema.rolloutEvents).set({ createdAt: past }).where(and(eq(schema.rolloutEvents.rolloutId, staged.id), eq(schema.rolloutEvents.kind, "healthy")));
      await db.update(schema.observedReleases).set({ updatedAt: past }).where(eq(schema.observedReleases.clusterId, stg.id));

      expect((await previewRollout(db, o.id, prod)).blockedBy).toEqual([]);
      const promoted = await getRollout(db, o.id, (await createRollout(db, o.id, prod, o.owner)).ref);
      expect(promoted.status).toBe("planned");
      expect(promoted.approvalsRequired).toBe(2);
      expect(promoted.targets.map((t) => t.name)).toEqual(["prod-a"]);
    });
  });
});
