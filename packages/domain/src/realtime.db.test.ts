/**
 * Live update signals against a real database: a LISTEN connection hears
 * what the publish points send (an approval → the rollout; an agent report →
 * the cluster, and its delivered rollout finishes from the report alone; an
 * issue triaged → issues), each tagged with its organization, ids only.
 * A failed NOTIFY never fails the operation.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { ingestReport } from "./clusters";
import { createRepo, setClusterRepo } from "./gitops";
import { acknowledgeIssue, listIssues } from "./issues";
import { publishRealtime, REALTIME_CHANNEL, type RealtimePayload } from "./realtime";
import { advance, approve, createRollout } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org, report, updateStage } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

setDefaultTimeout(30_000);

describe.skipIf(!hasTestDb)("realtime signals (database)", () => {
  let unlisten: (() => Promise<void>) | null = null;
  let heard: RealtimePayload[] = [];
  let gitRepo: LocalGitRepo;

  beforeAll(async () => {
    // postgres.js keeps a dedicated connection for LISTEN, as the API's stream does.
    const sub = await (await testDb()).$client.listen(REALTIME_CHANNEL, (payload) => heard.push(JSON.parse(payload) as RealtimePayload));
    unlisten = sub.unlisten;
  });
  afterAll(async () => {
    await unlisten?.();
  });
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo();
    heard = [];
  });
  afterEach(() => gitRepo.cleanup());

  /** NOTIFY is asynchronous: wait until a matching signal arrives (or fail after a while). */
  async function hear(match: (p: RealtimePayload) => boolean, ms = 3000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const found = heard.find(match);
      if (found) return found;
      await Bun.sleep(20);
    }
    throw new Error(`no matching signal; heard ${JSON.stringify(heard)}`);
  }

  async function setup(db: Db) {
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    const chart = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 3 } }]);
    await publish(db, o.id, fakeOciRegistry(), chart.versions[0]!.id, chart.versions[1]!.id);
    const c = await cluster(db, o.id, { name: "stg-a", environment: "staging" }, [{ chart: "billing-api", version: "0.1.0" }]);
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
    await setClusterRepo(db, o.id, c.id, repo.id);
    await updateStage(db, o.id, "staging", { approvalsRequired: 1, promotion: null }, o.owner);
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { clusterIds: [c.id], waves: "single" } }, o.owner);
    return { o, alice: o.members[0]!, c, ref };
  }

  test("an approval signals the rollout to its organization, with its target clusters and nothing else", async () => {
    const db = await testDb();
    const { o, alice, c, ref } = await setup(db);
    heard = [];
    await approve(db, o.id, ref, alice);
    const s = await hear((p) => p.type === "rollout");
    expect(s).toEqual({ type: "rollout", ref, clusters: [c.id], org: o.id });
  });

  test("an agent report signals the cluster; a delivered rollout finishes from the report, without anyone opening it", async () => {
    const db = await testDb();
    const { o, alice, c, ref } = await setup(db);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    heard = [];
    await report(db, c.id, [{ chart: "billing-api", version: "0.2.0" }]);
    expect(await hear((p) => p.type === "cluster")).toEqual({ type: "cluster", id: c.id, org: o.id });
    await hear((p) => p.type === "rollout" && p.ref === ref);
    const [r] = await db.select({ status: schema.rollouts.status }).from(schema.rollouts).where(eq(schema.rollouts.ref, ref));
    expect(r!.status).toBe("done");
  });

  test("the same report again doesn't signal; a changed one does", async () => {
    const db = await testDb();
    const o = await org(db);
    const c = await cluster(db, o.id, { name: "dev-a" }, [{ chart: "web", version: "1.0.0" }]);
    const releases = [{ namespace: "web", name: "web", chart: "web", version: "1.0.0", appVersion: null, status: "deployed", revision: 1, managedBy: "flux" as const, updatedAt: null }];
    const send = (version: string) => ingestReport(db, c.id, { agentVersion: "test", kubeVersion: "v1.33.5", releases: releases.map((r) => ({ ...r, version })), crds: [] });
    await send("1.0.0");
    await Bun.sleep(100);
    heard = [];
    await send("1.0.0");
    await Bun.sleep(200);
    expect(heard.filter((p) => p.type === "cluster")).toEqual([]);
    await send("1.1.0");
    await hear((p) => p.type === "cluster" && p.id === c.id);
  });

  test("triaging an issue signals issues to that organization", async () => {
    const db = await testDb();
    const o = await org(db);
    // An agent that never reported is an issue to triage.
    await cluster(db, o.id, { name: "silent" });
    await db.update(schema.clusters).set({ lastSeenAt: new Date(Date.now() - 3 * 3_600_000) });
    const { issues } = await listIssues(db, o.id, { userId: o.owner.id });
    expect(issues.length).toBeGreaterThan(0);
    heard = [];
    await acknowledgeIssue(db, o.id, issues[0]!.key, null, o.owner);
    expect(await hear((p) => p.type === "issues")).toEqual({ type: "issues", org: o.id });
  });

  test("a failed NOTIFY is logged, never thrown", async () => {
    const failing = { execute: async () => Promise.reject(new Error("connection lost")) } as unknown as Db;
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      await publishRealtime(failing, "org", { type: "issues" });
    } finally {
      console.error = original;
    }
    expect(errors.length).toBe(1);
  });
});
