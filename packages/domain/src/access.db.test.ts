/**
 * Roles and access over the database: tenant isolation of teams, bindings and
 * SSO mappings; "member" reads as Operator; a plan needs the role on every
 * target; tokens never exceed their creator and never approve; nobody approves
 * their own plan; SSO group sync touches only SSO-fed memberships.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { schema, type Db } from "@charthouse/db";
import { and, eq } from "drizzle-orm";

import {
  addTeamMember,
  assertCan,
  checkSubject,
  createBinding,
  createSsoMapping,
  createTeam,
  deleteBinding,
  deleteSsoMapping,
  deleteTeam,
  listBindings,
  listSsoMappings,
  listTeams,
  removeTeamMember,
  subjectFor,
  syncSsoGroups,
  userGrants,
} from "./access";
import { createToken, listTokens } from "./api-tokens";
import { DomainError } from "./errors";
import { approve, createRollout } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org, updateStage } from "./testing/fixtures";
import { fakeOciRegistry, publish } from "./testing/registry";

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof DomainError ? e.code : (e as Error).message;
  }
};

async function fleet(db: Db, opts: { members?: { name: string; role: "owner" | "admin" | "member" }[] } = {}) {
  const o = await org(db, { members: opts.members });
  const chart = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 3 } }]);
  await publish(db, o.id, fakeOciRegistry(), chart.versions[0]!.id, chart.versions[1]!.id);
  const staging = await cluster(db, o.id, { name: "staging-a", environment: "staging", labels: { team: "payments" } }, [{ chart: "billing-api", version: "0.1.0" }]);
  const prod = await cluster(db, o.id, { name: "prod-a", environment: "prod", labels: { team: "payments" } }, [{ chart: "billing-api", version: "0.1.0" }]);
  await updateStage(db, o.id, "prod", { approvalsRequired: 1, promotion: null }, o.owner);
  await updateStage(db, o.id, "staging", { approvalsRequired: 1, promotion: null }, o.owner);
  return { o, chart, staging, prod };
}

const setMemberRole = (db: Db, orgId: string, userId: string, role: string) => db.update(schema.member).set({ role }).where(and(eq(schema.member.organizationId, orgId), eq(schema.member.userId, userId)));

describe.skipIf(!hasTestDb)("roles and access", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("teams, bindings and SSO mappings are per organization (another organization's are NOT_FOUND)", async () => {
    const db = await testDb();
    const a = await org(db, { members: [{ name: "Ann", role: "member" }] });
    const b = await org(db, { members: [{ name: "Bob", role: "member" }] });
    const bCluster = await cluster(db, b.id, { name: "b-prod", environment: "prod" });
    const teamA = await createTeam(db, a.id, { name: "payments" }, "Owner");
    const teamB = await createTeam(db, b.id, { name: "payments" }, "Owner");

    expect((await listTeams(db, a.id)).map((t) => t.id)).toEqual([teamA.id]);
    // Another organization's team, person or cluster can't be used.
    expect(await code(addTeamMember(db, a.id, teamB.id, a.members[0]!.id))).toBe("NOT_FOUND");
    expect(await code(addTeamMember(db, a.id, teamA.id, b.members[0]!.id))).toBe("NOT_FOUND");
    expect(await code(createBinding(db, a.id, { teamId: teamB.id, role: "operator", scope: {} }, "Owner"))).toBe("NOT_FOUND");
    expect(await code(createBinding(db, a.id, { userId: b.members[0]!.id, role: "viewer", scope: {} }, "Owner"))).toBe("NOT_FOUND");
    expect(await code(createBinding(db, a.id, { teamId: teamA.id, role: "operator", scope: { clusterId: bCluster.id } }, "Owner"))).toBe("NOT_FOUND");
    expect(await code(createSsoMapping(db, a.id, { group: "payments-eng", teamId: teamB.id }, "Owner"))).toBe("NOT_FOUND");

    const bindingB = await createBinding(db, b.id, { teamId: teamB.id, role: "approver", scope: { environment: "prod" } }, "Owner");
    const mappingB = await createSsoMapping(db, b.id, { group: "payments-leads", teamId: teamB.id }, "Owner");
    expect(await code(deleteBinding(db, a.id, bindingB.id))).toBe("NOT_FOUND");
    expect(await code(deleteSsoMapping(db, a.id, mappingB.id))).toBe("NOT_FOUND");
    expect(await code(deleteTeam(db, a.id, teamB.id))).toBe("NOT_FOUND");
    expect(await code(removeTeamMember(db, a.id, teamB.id, b.members[0]!.id))).toBe("NOT_FOUND");
    expect((await listBindings(db, a.id)).filter((x) => x.id)).toEqual([]);
    expect(await listSsoMappings(db, a.id)).toEqual([]);

    // A team binding in B never reaches A.
    await addTeamMember(db, b.id, teamB.id, b.members[0]!.id);
    expect((await userGrants(db, b.id, b.members[0]!.id))!.grants.map((g) => g.role)).toEqual(["operator", "approver"]);
    expect(await userGrants(db, a.id, b.members[0]!.id)).toBeNull();
  });

  test("Better Auth's member reads as Operator: plans and delivers, never approves", async () => {
    const db = await testDb();
    const { o, prod } = await fleet(db, { members: [{ name: "Ann", role: "member" }] });
    const ann = await subjectFor(db, o.id, { userId: o.members[0]!.id, name: "Ann" });
    expect(ann.kind === "user" && ann.grants.map((g) => [g.role, g.source.kind])).toEqual([["operator", "member"]]);
    expect((await checkSubject(db, o.id, ann, "plan", { clusterIds: [prod.id] })).allowed).toBe(true);
    expect((await checkSubject(db, o.id, ann, "deliver", { clusterIds: [prod.id] })).allowed).toBe(true);
    expect((await checkSubject(db, o.id, ann, "author")).allowed).toBe(true);
    expect((await checkSubject(db, o.id, ann, "approve", { clusterIds: [prod.id] })).allowed).toBe(false);
    expect((await checkSubject(db, o.id, ann, "settings")).allowed).toBe(false);
  });

  test("planning needs the role on every target cluster; the denial names the cluster and whom to ask", async () => {
    const db = await testDb();
    const { o, chart } = await fleet(db, { members: [{ name: "Ann", role: "member" }] });
    const annId = o.members[0]!.id;
    await setMemberRole(db, o.id, annId, "viewer");
    const payments = await createTeam(db, o.id, { name: "payments" }, "Owner");
    await addTeamMember(db, o.id, payments.id, annId);
    await createBinding(db, o.id, { teamId: payments.id, role: "operator", scope: { environment: "staging" } }, "Owner");
    const leads = await createTeam(db, o.id, { name: "payments-leads" }, "Owner");
    await createBinding(db, o.id, { teamId: leads.id, role: "operator", scope: { environment: "prod", labels: { team: "payments" } } }, "Owner");
    const ann = await subjectFor(db, o.id, { userId: annId, name: "Ann" });
    const authorize = (clusterIds: string[]) => assertCan(db, o.id, ann, "plan", { clusterIds });

    const both = createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["staging", "prod"], waves: "single" } }, { id: annId, name: "Ann" }, { authorize });
    const err = await both.then(() => null, (e: DomainError) => e);
    expect(err?.code).toBe("FORBIDDEN");
    expect(err?.message).toContain("Can't plan rollouts, adoptions and removals on 1 of 2 clusters (prod-a)");
    expect(err?.message).toContain("here comes from team payments-leads");
    // Nothing was written.
    expect(await db.select().from(schema.rollouts).where(eq(schema.rollouts.organizationId, o.id))).toEqual([]);

    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["staging"], waves: "single" } }, { id: annId, name: "Ann" }, { authorize });
    expect(ref).toMatch(/^R-/);
  });

  test("a token can't exceed its creator: at creation, and at use when the creator's access shrinks", async () => {
    const db = await testDb();
    const { o, prod, staging } = await fleet(db, { members: [{ name: "Ann", role: "member" }, { name: "Vic", role: "member" }] });
    const ann = { userId: o.members[0]!.id, organizationId: o.id };
    const vic = { userId: o.members[1]!.id, organizationId: o.id };
    await setMemberRole(db, o.id, vic.userId, "viewer");
    expect(await code(createToken(db, vic, { name: "ci", expiresInDays: 30, level: "deliver" }))).toBe("FORBIDDEN");
    expect(await code(createToken(db, vic, { name: "dash", expiresInDays: 30, level: "read" }))).toBe("ok");

    const { apiToken } = await createToken(db, ann, { name: "ci-staging", expiresInDays: 30, level: "deliver", scope: { environment: "staging" } });
    expect(apiToken).toMatchObject({ level: "deliver", scopeText: "staging clusters", legacy: false });
    const token = () => subjectFor(db, o.id, { userId: ann.userId, name: "Ann", tokenId: apiToken.id });
    expect(await code(assertCan(db, o.id, await token(), "deliver", { clusterIds: [staging.id] }))).toBe("ok");
    // Outside its scope.
    expect(await code(assertCan(db, o.id, await token(), "deliver", { clusterIds: [prod.id] }))).toBe("FORBIDDEN");
    // The creator becomes a Viewer: the token can't deliver any more.
    await setMemberRole(db, o.id, ann.userId, "viewer");
    const r = await checkSubject(db, o.id, await token(), "deliver", { clusterIds: [staging.id] });
    expect(r.allowed).toBe(false);
    expect(r.clusters[0]!.reason).toMatch(/A token can't exceed its creator/);
  });

  test("tokens never approve, legacy ones included", async () => {
    const db = await testDb();
    const { o, chart } = await fleet(db, { members: [{ name: "Ann", role: "member" }] });
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["prod"], waves: "single" } }, { id: o.members[0]!.id, name: "Ann" });
    // A token made before levels: legacy.
    const [legacy] = await db
      .insert(schema.apiTokens)
      .values({ userId: o.owner.id, organizationId: o.id, name: "old", prefix: "chk_abcdef", tokenHash: "0".repeat(64), level: "legacy" })
      .returning({ id: schema.apiTokens.id });
    expect((await listTokens(db, { userId: o.owner.id, organizationId: o.id }))[0]).toMatchObject({ legacy: true, level: "legacy" });
    const subject = await subjectFor(db, o.id, { userId: o.owner.id, name: "Owner", tokenId: legacy!.id });
    const r = await checkSubject(db, o.id, subject, "approve", { rolloutRef: ref }, o.owner.id);
    expect(r.allowed).toBe(false);
    expect(r.clusters[0]!.reason).toMatch(/API tokens never approve/);
    // Legacy keeps what its owner can otherwise do.
    expect((await checkSubject(db, o.id, subject, "settings")).allowed).toBe(true);
    expect((await checkSubject(db, o.id, subject, "clusters")).allowed).toBe(false);
  });

  test("nobody approves their own plan (outside the solo-owner rule)", async () => {
    const db = await testDb();
    const { o, chart } = await fleet(db, { members: [{ name: "Alice", role: "admin" }] });
    const alice = o.members[0]!;
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["prod"], waves: "single" } }, alice);
    const subject = await subjectFor(db, o.id, { userId: alice.id, name: alice.name });
    const r = await checkSubject(db, o.id, subject, "approve", { rolloutRef: ref }, alice.id);
    expect(r.clusters.every((c) => c.allowed)).toBe(true); // Admin has the role…
    expect(r.allowed).toBe(false); // …but drafted the plan.
    expect(r.rules[0]).toMatch(/^Rule: nobody approves their own plan \(they drafted R-/);
    await expect(approve(db, o.id, ref, alice)).rejects.toThrow(/You drafted this plan/);
    // The owner can.
    const owner = await subjectFor(db, o.id, { userId: o.owner.id, name: "Owner" });
    expect((await checkSubject(db, o.id, owner, "approve", { rolloutRef: ref }, o.owner.id)).allowed).toBe(true);
  });

  test("SSO groups at sign-in: only SSO-fed memberships change, only in organizations the person is in", async () => {
    const db = await testDb();
    const a = await org(db, { members: [{ name: "Ann", role: "member" }] });
    const b = await org(db);
    const annId = a.members[0]!.id;
    const eng = await createTeam(db, a.id, { name: "payments" }, "Owner");
    const leads = await createTeam(db, a.id, { name: "payments-leads" }, "Owner");
    const manual = await createTeam(db, a.id, { name: "oncall" }, "Owner");
    await createSsoMapping(db, a.id, { group: "payments-eng", teamId: eng.id }, "Owner");
    await createSsoMapping(db, a.id, { group: "payments-leads", teamId: leads.id }, "Owner");
    await createSsoMapping(db, a.id, { group: "oncall", teamId: manual.id }, "Owner");
    await addTeamMember(db, a.id, manual.id, annId);
    const bTeam = await createTeam(db, b.id, { name: "payments" }, "Owner");
    await createSsoMapping(db, b.id, { group: "payments-eng", teamId: bTeam.id }, "Owner");

    expect(await syncSsoGroups(db, annId, ["payments-eng", "payments-leads"])).toEqual([{ organizationId: a.id, added: ["payments", "payments-leads"], removed: [] }]);
    // Left payments-leads and oncall: the SSO-fed team goes, the hand-added one stays.
    expect(await syncSsoGroups(db, annId, ["payments-eng"])).toEqual([{ organizationId: a.id, added: [], removed: ["payments-leads"] }]);
    const teams = await listTeams(db, a.id);
    expect(teams.find((t) => t.id === eng.id)!.members.map((m) => m.source)).toEqual(["sso"]);
    expect(teams.find((t) => t.id === leads.id)!.members).toEqual([]);
    expect(teams.find((t) => t.id === manual.id)!.members.map((m) => m.source)).toEqual(["manual"]);
    // Never joins an organization the person isn't in.
    expect((await listTeams(db, b.id))[0]!.members).toEqual([]);
    expect(await db.select().from(schema.member).where(and(eq(schema.member.organizationId, b.id), eq(schema.member.userId, annId)))).toEqual([]);
  });
});
