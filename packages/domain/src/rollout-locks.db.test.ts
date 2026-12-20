/**
 * Rollout locks: one active rollout per (cluster, release), superseding only
 * while nothing went out, and no two charts shipping the same CRD to the same
 * cluster at once.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";

import { createRepo, setClusterRepo } from "./gitops";
import { abort, advance, createRollout, getRollout } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, crd, org } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

const dev = { environments: ["dev"] };

/** billing-api 0.1.0 → 0.2.0 / 0.3.0 and two dev clusters on 0.1.0 (dev needs no approvals). */
async function fleet(db: Db) {
  const o = await org(db);
  const chart = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 3 } }, { values: { replicaCount: 4 } }]);
  const a = await cluster(db, o.id, { name: "dev-a", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);
  const b = await cluster(db, o.id, { name: "dev-b", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);
  const to = (i: number, slice: Record<string, unknown> = dev, supersede = false) => createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[i]!.id, slice, supersede }, o.owner);
  return { o, chart, a, b, to };
}

describe.skipIf(!hasTestDb)("rollout locks (database)", () => {
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  test("a rollout overlapping an active one is refused, naming it and the clusters", async () => {
    const db = await testDb();
    const { to } = await fleet(db);
    await to(1);
    await expect(to(2)).rejects.toThrow(/R-0001 \(billing-api, approved\) already targets billing-api\/billing-api on dev-a, dev-b/);
  });

  test("a finished or aborted rollout no longer holds the lock", async () => {
    const db = await testDb();
    const { o, to } = await fleet(db);
    const first = await to(1);
    await abort(db, o.id, first.ref, o.owner);
    expect((await to(2)).ref).toBe("R-0002");
  });

  test("clusters outside the active rollout's slice aren't locked", async () => {
    const db = await testDb();
    const { a, b, to } = await fleet(db);
    await to(1, { clusterIds: [a.id] });
    expect((await to(2, { clusterIds: [b.id] })).ref).toBe("R-0002");
  });

  test("superseding aborts the older rollout while it has delivered nothing", async () => {
    const db = await testDb();
    const { o, to } = await fleet(db);
    await to(1);
    const { ref } = await to(2, dev, true);
    expect(ref).toBe("R-0002");

    const older = await getRollout(db, o.id, "R-0001");
    expect(older.status).toBe("aborted");
    expect(older.events[0]!.message).toBe("Superseded by R-0002: aborted before anything was delivered");
    expect((await getRollout(db, o.id, ref)).events.some((e) => e.message === "Supersedes R-0001, which had delivered nothing")).toBe(true);
  });

  test("a rollout that already delivered can't be superseded", async () => {
    const db = await testDb();
    const { o, chart, a, b, to } = await fleet(db);
    await publish(db, o.id, fakeOciRegistry(), chart.versions[1]!.id);
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
    for (const c of [a, b]) await setClusterRepo(db, o.id, c.id, repo.id);
    const first = await to(1);
    await advance(db, o.id, gitRepo.deps, first.ref, o.owner);
    expect((await getRollout(db, o.id, first.ref)).targets.some((t) => t.status === "delivered")).toBe(true);

    await expect(to(2, dev, true)).rejects.toThrow(/Can't supersede R-0001: already delivered to clusters/);
    expect((await getRollout(db, o.id, first.ref)).status).toBe("running");
  });

  test("two charts shipping the same CRD can't roll out to the same cluster at once", async () => {
    const db = await testDb();
    const o = await org(db);
    const widgets = { "crds/widgets.yaml": crd("widgets.example.com") };
    // Both charts add the same CRD in 0.2.0.
    const api = await authoredChart(db, o.id, "widget-api", [{}, { files: widgets }]);
    const ctl = await authoredChart(db, o.id, "widget-controller", [{}, { files: widgets }]);
    const shared = await cluster(db, o.id, { name: "dev-a", environment: "dev" }, [
      { chart: "widget-api", version: "0.1.0" },
      { chart: "widget-controller", version: "0.1.0" },
    ]);
    const other = await cluster(db, o.id, { name: "dev-b", environment: "dev" }, [{ chart: "widget-controller", version: "0.1.0" }]);

    const { ref } = await createRollout(db, o.id, { chartId: api.chartId, toVersionId: api.versions[1]!.id, slice: { clusterIds: [shared.id] } }, o.owner);
    await expect(createRollout(db, o.id, { chartId: ctl.chartId, toVersionId: ctl.versions[1]!.id, slice: { clusterIds: [shared.id] } }, o.owner)).rejects.toThrow(
      new RegExp(`${ref} \\(widget-api, approved\\) also ships widgets.example.com to dev-a`),
    );
    // The other cluster isn't touched by the first rollout, so the same CRD can go there.
    expect((await createRollout(db, o.id, { chartId: ctl.chartId, toVersionId: ctl.versions[1]!.id, slice: { clusterIds: [other.id] } }, o.owner)).ref).toBe("R-0002");
  });
});
