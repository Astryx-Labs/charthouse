/**
 * Solo-owner approval: the only member of an organization (its owner) may
 * approve their own plan on GitOps clusters; never with a second member,
 * never for direct drivers, never through an API token.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";

import { approve, createRollout, getRollout } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org, updateStage } from "./testing/fixtures";
import { fakeOciRegistry, publish } from "./testing/registry";

async function setup(db: Db, opts: { members?: { name: string; role: "owner" | "admin" | "member" }[]; driver?: "flux" | "helm" } = {}) {
  const o = await org(db, { members: opts.members });
  const chart = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 3 } }]);
  await publish(db, o.id, fakeOciRegistry(), chart.versions[0]!.id, chart.versions[1]!.id);
  await cluster(db, o.id, { name: "prod-a", environment: "prod", driver: opts.driver ?? "flux" }, [{ chart: "billing-api", version: "0.1.0" }]);
  // Two approvals and no promotion evidence, so only the approval rule is under test.
  await updateStage(db, o.id, "prod", { approvalsRequired: 2, promotion: null }, o.owner);
  const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["prod"], waves: "single" } }, o.owner);
  return { o, ref };
}

describe.skipIf(!hasTestDb)("solo-owner approval", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("the only member (owner) approves their own plan; one approval stands in for all required", async () => {
    const db = await testDb();
    const { o, ref } = await setup(db);
    const before = await getRollout(db, o.id, ref, o.owner.id);
    expect(before.approvalsRequired).toBe(2);
    expect(before.soloApproval).toEqual({ allowed: true, reason: null, confirm: null });
    expect(before.soloApproved).toBe(false);

    expect(await approve(db, o.id, ref, o.owner)).toMatchObject({ solo: true });
    const r = await getRollout(db, o.id, ref, o.owner.id);
    expect(r.status).toBe("approved");
    expect(r.approvals.map((a) => a.userId)).toEqual([o.owner.id]);
    expect(r.events.some((e) => /Solo-owner approval/.test(e.message))).toBe(true);
    // One approval of two required: the page says the solo-owner approval stood in, not "1 of 2".
    expect(r.soloApproved).toBe(true);
    expect(r.soloApproval.allowed).toBe(false); // no longer planned
  });

  test("with a second member, the drafter still can't approve", async () => {
    const db = await testDb();
    const { o, ref } = await setup(db, { members: [{ name: "Alice", role: "member" }] });
    expect((await getRollout(db, o.id, ref, o.owner.id)).soloApproval.allowed).toBe(false);
    await expect(approve(db, o.id, ref, o.owner)).rejects.toThrow(/You drafted this plan: Someone else/);
    expect((await getRollout(db, o.id, ref, o.owner.id)).soloApproved).toBe(false);
  });

  test("never for direct drivers", async () => {
    const db = await testDb();
    const { o, ref } = await setup(db, { driver: "helm" });
    const r = await getRollout(db, o.id, ref, o.owner.id);
    expect(r.soloApproval.allowed).toBe(false);
    expect(r.soloApproval.reason).toMatch(/direct-driver/);
    await expect(approve(db, o.id, ref, o.owner)).rejects.toThrow(/direct-driver/);
  });

  test("never through an API token", async () => {
    const db = await testDb();
    const { o, ref } = await setup(db);
    await expect(approve(db, o.id, ref, o.owner, { allowSolo: false })).rejects.toThrow(/API token/);
    expect((await getRollout(db, o.id, ref)).status).toBe("planned");
  });
});
