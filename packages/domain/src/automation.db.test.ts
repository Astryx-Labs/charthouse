/**
 * The automation jobs against a real database: auto-advance through gates and
 * bake time (stopping once on a refusal), promotion proposals, Helm repo
 * source sync, and rollout notifications.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";
import { createTarGzip } from "nanotar";

import { autoAdvanceTick, getRolloutAutomation, listSourceSync, promotionTick, recentLog, setRolloutAutomation, sourceSyncTick } from "./automation";
import { getChart, importFromHelmRepo } from "./charts";
import { createRepo, setClusterRepo } from "./gitops";
import type { FetchLike } from "./helm-repo";
import { saveChannel } from "./notify";
import { createFreeze } from "./policies";
import { createRollout, getRollout, listRollouts } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, cluster, HEALTHY, org, report } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

const HOUR = 3_600_000;

describe.skipIf(!hasTestDb)("automation (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  describe("auto-advance", () => {
    let gitRepo: LocalGitRepo;
    beforeEach(async () => {
      gitRepo = await localGitRepo();
    });
    afterEach(() => gitRepo.cleanup());

    test("an opted-in rollout is started and advanced through gates and bake time, and stops once on a freeze", async () => {
      const db = await testDb();
      const o = await org(db);
      const chart = await authoredChart(db, o.id, "billing-api", [{}, {}]);
      await publish(db, o.id, fakeOciRegistry(), chart.versions[1]!.id);
      const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
      const ids: Record<string, string> = {};
      for (const name of ["dev-a", "dev-b", "dev-c"]) {
        ids[name] = (await cluster(db, o.id, { name, environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }])).id;
        await setClusterRepo(db, o.id, ids[name]!, repo.id);
      }
      // Dev needs no approvals; its default bake time is 10 minutes.
      const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { waves: "each" } }, o.owner);
      await setRolloutAutomation(db, o.id, ref, { autoAdvance: true, autoStart: true }, o.owner);
      const tick = () => autoAdvanceTick(db, gitRepo.deps);
      const wave = async () => (await getRollout(db, o.id, ref)).currentWave;
      /** The cluster reports 0.2.0 healthy, and that was `minutes` ago. */
      const healthyFor = async (name: string, minutes: number) => {
        await report(db, ids[name]!, [{ chart: "billing-api", version: "0.2.0", health: HEALTHY }]);
        const t = (await getRollout(db, o.id, ref)).targets.find((x) => x.name === name)!;
        expect(t.status).toBe("healthy");
        await db.update(schema.rolloutTargets).set({ updatedAt: new Date(Date.now() - minutes * 60_000) }).where(eq(schema.rolloutTargets.id, t.id));
      };

      expect(await tick()).toEqual({ started: 1, advanced: 0, stopped: 0 });
      expect(await wave()).toBe(1);

      // Not through the gate yet, then baking: wait, don't stop.
      expect(await tick()).toEqual({ started: 0, advanced: 0, stopped: 0 });
      await healthyFor("dev-a", 2);
      expect(await tick()).toEqual({ started: 0, advanced: 0, stopped: 0 });
      expect(await wave()).toBe(1);

      await healthyFor("dev-a", 11);
      expect(await tick()).toEqual({ started: 0, advanced: 1, stopped: 0 });
      expect(await wave()).toBe(2);

      // A freeze refuses the next wave: automation stops and says why, once.
      await healthyFor("dev-b", 11);
      await createFreeze(db, o.id, { environment: "dev", startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + HOUR), reason: "quarter end" }, o.owner);
      expect(await tick()).toEqual({ started: 0, advanced: 0, stopped: 1 });
      expect(await tick()).toEqual({ started: 0, advanced: 0, stopped: 0 });
      expect(await wave()).toBe(2);
      expect((await getRolloutAutomation(db, o.id, ref)).stoppedReason).toMatch(/Wave 3 is blocked by policy: dev: .*quarter end/);
      const log = await recentLog(db, o.id);
      expect(log.filter((l) => l.outcome === "skipped").map((l) => l.rule)).toEqual(["auto-advance"]);
      expect(log.filter((l) => l.outcome === "done").map((l) => l.rule)).toEqual(["auto-advance", "auto-start"]);
    });
  });

  describe("promotion proposals", () => {
    /** billing-api 0.2.0 deployed in staging, prod still on 0.1.0 (prod needs 24 h of staging evidence). */
    async function pipeline(db: Db) {
      const o = await org(db);
      const chart = await authoredChart(db, o.id, "billing-api", [{}, {}]);
      const stg = await cluster(db, o.id, { name: "stg-a", environment: "staging" }, [{ chart: "billing-api", version: "0.2.0" }]);
      await cluster(db, o.id, { name: "prod-a", environment: "prod" }, [{ chart: "billing-api", version: "0.1.0" }]);
      const deployedHoursAgo = (h: number) => db.update(schema.observedReleases).set({ updatedAt: new Date(Date.now() - h * HOUR) }).where(eq(schema.observedReleases.clusterId, stg.id));
      return { o, deployedHoursAgo };
    }

    test("nothing is proposed before the evidence is met", async () => {
      const db = await testDb();
      const { o } = await pipeline(db);
      expect(await promotionTick(db)).toEqual({ proposed: 0 });
      expect(await listRollouts(db, o.id)).toEqual([]);
    });

    test("once evidence is met, a planned rollout is proposed for people to approve, only once", async () => {
      const db = await testDb();
      const { o, deployedHoursAgo } = await pipeline(db);
      await deployedHoursAgo(25);

      expect(await promotionTick(db)).toEqual({ proposed: 1 });
      const [proposal] = await listRollouts(db, o.id);
      expect(proposal).toMatchObject({ ref: "R-0001", chart: "billing-api", toVersion: "0.2.0", status: "planned", createdByName: "automation" });
      const r = await getRollout(db, o.id, "R-0001");
      expect(r.approvalsRequired).toBe(2);
      expect(r.targets.map((t) => t.name)).toEqual(["prod-a"]);

      expect(await promotionTick(db)).toEqual({ proposed: 0 });
      expect(await listRollouts(db, o.id)).toHaveLength(1);
    });
  });

  test("source sync imports a newer upstream version from the Helm repo", async () => {
    const db = await testDb();
    const o = await org(db);
    const repoUrl = "https://charts.example.test/stable";
    const tgz = (version: string) => createTarGzip([{ name: "nginx/Chart.yaml", data: `apiVersion: v2\nname: nginx\nversion: ${version}\nappVersion: "1.27"\n` }, { name: "nginx/values.yaml", data: "replicaCount: 1\n" }]);
    const published = ["1.0.0"];
    const fetcher: FetchLike = async (url) => {
      const path = new URL(url).pathname;
      if (path === "/stable/index.yaml") {
        const entries = published.map((v) => `    - name: nginx\n      version: ${v}\n      urls: [nginx-${v}.tgz]`).join("\n");
        return new Response(`apiVersion: v1\nentries:\n  nginx:\n${entries}\n`);
      }
      const m = /^\/stable\/nginx-(.+)\.tgz$/.exec(path);
      if (m && published.includes(m[1]!)) return new Response(new Blob([(await tgz(m[1]!)) as Uint8Array<ArrayBuffer>]));
      return new Response("not found", { status: 404 });
    };
    const first = await importFromHelmRepo(db, o.id, blobs, { repoUrl, chart: "nginx", version: "1.0.0" }, fetcher);

    // Upstream publishes 1.1.0.
    published.push("1.1.0");
    expect(await sourceSyncTick(db, blobs, { fetch: fetcher })).toEqual({ sources: 1, imported: 1, failed: 0 });
    expect((await getChart(db, o.id, first.chartId)).versions.map((v) => v.version).sort()).toEqual(["1.0.0", "1.1.0"]);
    const [src] = await listSourceSync(db, o.id);
    expect(src!.lastResult).toBe("Imported nginx 1.1.0");
    expect((await recentLog(db, o.id)).map((l) => [l.rule, l.subject])).toEqual([["source-sync", "nginx 1.1.0"]]);

    // Not due again until its interval has passed.
    expect(await sourceSyncTick(db, blobs, { fetch: fetcher })).toEqual({ sources: 0, imported: 0, failed: 0 });
  });

  test("a rollout event queues a delivery for the organization's subscribed channels only", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    const subscribed = await saveChannel(db, a.id, { name: "ops", kind: "slack", secretRef: "slack-ops", events: ["rollout.planned"], enabled: true }, "alice");
    await saveChannel(db, a.id, { name: "quiet", kind: "slack", secretRef: "slack-quiet", events: ["rollout.done"], enabled: true }, "alice");
    await saveChannel(db, b.id, { name: "ops", kind: "slack", secretRef: "slack-globex", events: ["rollout.planned"], enabled: true }, "bob");
    const chart = await authoredChart(db, a.id, "billing-api", [{}, {}]);
    await cluster(db, a.id, { name: "dev-a", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);

    await createRollout(db, a.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: {} }, a.owner);

    const queued = await db
      .select({ channelId: schema.notificationDeliveries.channelId, event: schema.notificationDeliveries.event, payload: schema.notificationDeliveries.payload })
      .from(schema.notificationDeliveries)
      .innerJoin(schema.notificationChannels, eq(schema.notificationChannels.id, schema.notificationDeliveries.channelId))
      .where(and(eq(schema.notificationDeliveries.status, "pending")));
    expect(queued.map((q) => [q.channelId, q.event])).toEqual([[subscribed.id, "rollout.planned"]]);
    expect(queued[0]!.payload).toMatchObject({ title: "R-0001 planned: billing-api → 0.2.0", link: "/rollouts/R-0001" });
  });
});
