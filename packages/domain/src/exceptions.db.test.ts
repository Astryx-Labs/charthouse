/**
 * Exceptions ("accept with a reason"): scoping (another organization's acceptances, clusters and charts are
 * NOT_FOUND), the second approver and the solo owner, expiry computed on read (and recorded once), scope
 * matching, renew and revoke, and the effects: failing counts, the rollout hold, the Issues inbox.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";

import { listAudit } from "./audit";
import { accept, applyingExceptions, approve, chartScopeRoles, getException, listAllExceptions, misconfigChecks, renew, revoke, savePolicy } from "./exceptions";
import { listIssues, snoozeIssue } from "./issues";
import { misconfigurationRollup } from "./misconfig-rollup";
import { markNotAffected, saveScanPolicy } from "./scanning";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";

const DAY = 86_400_000;
const REASON = "PodSecurity admission enforces restricted in this namespace";

const finding = (rule: string, severity: string, kind: string, name: string, container: string | null) => ({ rule, severity, message: `${rule} on ${name}`, object: { apiVersion: "apps/v1", kind, name, namespace: "charthouse-scan" }, container, fix: "see the rule" });

async function setup(db: Db, members: { name: string; role: "owner" | "admin" | "member" }[] = [{ name: "Ada Admin", role: "admin" }, { name: "Mo Member", role: "member" }]) {
  const a = await org(db, { members });
  const b = await org(db);
  const chart = await authoredChart(db, a.id, "web");
  const v1 = chart.versions[0]!;
  const prod = await cluster(db, a.id, { name: "prod-a", environment: "prod" }, [{ chart: "web", version: v1.version }]);
  const dev = await cluster(db, a.id, { name: "dev-a", environment: "dev" }, [{ chart: "web", version: v1.version }]);
  const bProd = await cluster(db, b.id, { name: "b-prod", environment: "prod" }, [{ chart: "web", version: "0.1.0" }]);
  await db.insert(schema.chartVersionScans).values({
    chartVersionId: v1.id,
    status: "done",
    finishedAt: new Date(),
    misconfigurations: [finding("privileged", "critical", "Deployment", "web", "app"), finding("run-as-root", "high", "Deployment", "web", "app"), finding("no-memory-limit", "medium", "Deployment", "web", "app")],
  });
  const actor = (p: { id: string; name: string }) => ({ id: p.id, name: p.name });
  const admin = a.members.find((m) => m.role === "admin");
  const memberActor = a.members.find((m) => m.role === "member");
  const rel = (clusterId: string) => ({ clusterId, managedBy: "flux" as const, namespace: "web", name: "web" });
  const object = { kind: "Deployment", name: "web", namespace: "charthouse-scan" };
  return { a, b, chart, v1, prod, dev, bProd, owner: actor(a.owner), admin: admin && actor(admin), member: memberActor && actor(memberActor), rel, object };
}

const rule = (r: Awaited<ReturnType<typeof misconfigurationRollup>>, id: string) => r.rules.find((x) => x.rule === id);

describe.skipIf(!hasTestDb)("exceptions", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("a medium finding in prod is accepted at once and stops counting as failing", async () => {
    const db = await testDb();
    const s = await setup(db);
    const before = await misconfigurationRollup(db, s.a.id);
    expect(rule(before, "no-memory-limit")).toMatchObject({ releases: 2, objects: 2, accepted: 0 });

    const out = await accept(db, s.a.id, { rule: "no-memory-limit", scope: "object", release: s.rel(s.prod.id), object: s.object, container: "app", reasonKind: "compensating_control", reason: REASON, days: 90 }, s.member!);
    expect(out).toMatchObject({ status: "active", soloOwner: false });

    const after = await misconfigurationRollup(db, s.a.id);
    expect(rule(after, "no-memory-limit")).toMatchObject({ releases: 1, objects: 1, accepted: 1 });
    expect(rule(after, "no-memory-limit")!.occurrences.find((o) => o.exceptionId)?.exceptionId).toBe(out.id);
    expect(after.totals.accepted).toEqual({ exceptions: 1, expiresSoon: 0, findings: 1 });

    const detail = await getException(db, s.a.id, out.id, { id: s.member!.id });
    expect(detail).toMatchObject({ status: "active", matches: 1, reasonKind: "compensating_control", secondApprover: false, production: true, covers: { label: "web · Deployment/web · app on prod-a" } });
    expect(detail.history.map((h) => h.kind)).toEqual(["accepted"]);
  });

  test("High in prod waits for a second owner or admin; the requester and plain members can't approve", async () => {
    const db = await testDb();
    const s = await setup(db);
    const out = await accept(db, s.a.id, { rule: "run-as-root", scope: "release", release: s.rel(s.prod.id), reasonKind: "accepted_risk", reason: REASON, days: 30 }, s.owner);
    expect(out.status).toBe("pending_approval");
    // Pending doesn't apply.
    expect(rule(await misconfigurationRollup(db, s.a.id), "run-as-root")).toMatchObject({ objects: 2, accepted: 0 });

    await expect(approve(db, s.a.id, out.id, s.owner)).rejects.toThrow(/another owner or admin/);
    await expect(approve(db, s.a.id, out.id, s.member!)).rejects.toThrow(/Only owners and admins/);
    expect((await getException(db, s.a.id, out.id, { id: s.admin!.id })).viewer).toMatchObject({ canApprove: true });
    expect((await getException(db, s.a.id, out.id, { id: s.owner.id })).viewer).toMatchObject({ canApprove: false, approveProblem: expect.stringMatching(/another owner/) });

    expect(await approve(db, s.a.id, out.id, s.admin!)).toMatchObject({ status: "active", soloOwner: false, renewal: false });
    expect(rule(await misconfigurationRollup(db, s.a.id), "run-as-root")).toMatchObject({ objects: 1, accepted: 1 });
    const d = await getException(db, s.a.id, out.id, { id: s.owner.id });
    expect(d).toMatchObject({ approvedBy: "Ada Admin", status: "active" });
    expect(d.history.map((h) => h.kind)).toEqual(["accepted", "approved"]);
  });

  test("High outside prod needs no second approver by default; the policy can ask for one everywhere", async () => {
    const db = await testDb();
    const s = await setup(db);
    expect((await accept(db, s.a.id, { rule: "run-as-root", scope: "release", release: s.rel(s.dev.id), reasonKind: "accepted_risk", reason: REASON, days: 30 }, s.member!)).status).toBe("active");
    await savePolicy(db, s.a.id, { maxDaysHigh: 60, maxDaysOther: 180, secondApprover: "high_everywhere", chartScope: "admins" }, s.owner);
    expect((await accept(db, s.a.id, { rule: "privileged", scope: "release", release: s.rel(s.dev.id), reasonKind: "accepted_risk", reason: REASON, days: 30 }, s.member!)).status).toBe("pending_approval");
  });

  test("the organization's only member, its owner, is recorded as a solo-owner acceptance (never by API token)", async () => {
    const db = await testDb();
    const s = await setup(db, []);
    const solo = await accept(db, s.a.id, { rule: "privileged", scope: "object", release: s.rel(s.prod.id), object: s.object, container: "app", reasonKind: "does_not_apply", reason: REASON, days: 90 }, s.owner);
    expect(solo).toMatchObject({ status: "active", soloOwner: true });
    const d = await getException(db, s.a.id, solo.id, { id: s.owner.id });
    expect(d).toMatchObject({ soloOwner: true, approvedBy: s.owner.name, secondApprover: true });
    expect(d.history.map((h) => h.kind)).toEqual(["accepted", "approved"]);

    const viaToken = await accept(db, s.a.id, { rule: "run-as-root", scope: "object", release: s.rel(s.prod.id), object: s.object, container: "app", reasonKind: "does_not_apply", reason: REASON, days: 90 }, s.owner, { viaToken: true });
    expect(viaToken.status).toBe("pending_approval");
    await expect(approve(db, s.a.id, viaToken.id, s.owner, { viaToken: true })).rejects.toThrow(/API token/);
    expect(await approve(db, s.a.id, viaToken.id, s.owner)).toMatchObject({ status: "active", soloOwner: true });
  });

  test("reason and expiry rules: 20 characters, High and critical capped by the policy", async () => {
    const db = await testDb();
    const s = await setup(db);
    const base = { rule: "run-as-root", scope: "release" as const, release: s.rel(s.dev.id), reasonKind: "accepted_risk" as const };
    await expect(accept(db, s.a.id, { ...base, reason: "too short", days: 30 }, s.owner)).rejects.toThrow(/20 characters/);
    await expect(accept(db, s.a.id, { ...base, reason: REASON, days: 120 }, s.owner)).rejects.toThrow(/90 days at most/);
    await expect(accept(db, s.a.id, { ...base, rule: "no-memory-limit", reason: REASON, days: 200 }, s.owner)).rejects.toThrow(/180 days at most/);
    await expect(accept(db, s.a.id, { ...base, rule: "not-a-rule", reason: REASON, days: 30 }, s.owner)).rejects.toThrow(/Unknown misconfiguration rule/);
    await expect(savePolicy(db, s.a.id, { maxDaysHigh: 200, maxDaysOther: 100, secondApprover: "high_in_production", chartScope: "admins" }, s.owner)).rejects.toThrow(/longer than the others/);
    await savePolicy(db, s.a.id, { maxDaysHigh: 120, maxDaysOther: 180, secondApprover: "high_in_production", chartScope: "members" }, s.owner);
    expect((await accept(db, s.a.id, { ...base, reason: REASON, days: 120 }, s.owner)).status).toBe("active");
    expect(await chartScopeRoles(db, s.a.id)).toEqual(["owner", "admin", "member"]);
    // The same target twice is a conflict.
    await expect(accept(db, s.a.id, { ...base, reason: REASON, days: 30 }, s.owner)).rejects.toThrow(/already accepted/);
  });

  test("scope matching: a release on one cluster, or the chart on every cluster", async () => {
    const db = await testDb();
    const s = await setup(db);
    await accept(db, s.a.id, { rule: "no-memory-limit", scope: "release", release: s.rel(s.dev.id), reasonKind: "false_positive", reason: REASON, days: 30 }, s.member!);
    expect(rule(await misconfigurationRollup(db, s.a.id), "no-memory-limit")).toMatchObject({ releases: 1, accepted: 1 });
    expect(rule(await misconfigurationRollup(db, s.a.id), "no-memory-limit")!.occurrences.filter((o) => !o.exceptionId).map((o) => o.release.cluster)).toEqual(["prod-a"]);

    await accept(db, s.a.id, { rule: "no-memory-limit", scope: "chart", chart: "web", reasonKind: "false_positive", reason: REASON, days: 30 }, s.owner);
    const r = await misconfigurationRollup(db, s.a.id);
    expect(rule(r, "no-memory-limit")).toMatchObject({ releases: 0, objects: 0, accepted: 2 });
    expect(r.totals.failingRules).toBe(2);
  });

  test("expiry is computed on read and recorded once (history and audit log)", async () => {
    const db = await testDb();
    const s = await setup(db);
    const past = new Date(Date.now() - 40 * DAY);
    const out = await accept(db, s.a.id, { rule: "no-memory-limit", scope: "release", release: s.rel(s.dev.id), reasonKind: "accepted_risk", reason: REASON, days: 30 }, s.member!, {}, past);
    // Expired ten days ago: it doesn't apply, the finding fails again.
    expect(rule(await misconfigurationRollup(db, s.a.id), "no-memory-limit")).toMatchObject({ releases: 2, accepted: 0 });
    expect(await applyingExceptions(db, s.a.id)).toEqual([]);
    const list = await listAllExceptions(db, s.a.id);
    expect(list.items.find((i) => i.id === out.id)?.status).toBe("expired");
    await listAllExceptions(db, s.a.id);
    const d = await getException(db, s.a.id, out.id, { id: s.member!.id });
    expect(d.history.filter((h) => h.kind === "expired")).toHaveLength(1);
    const audit = await listAudit(db, s.a.id, { action: "misconfig.acceptance.expired" });
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]!.actor.kind).toBe("automation");

    // Renewing an expired acceptance brings it back.
    await renew(db, s.a.id, out.id, { reasonKind: "accepted_risk", reason: REASON, days: 60 }, s.member!);
    expect(rule(await misconfigurationRollup(db, s.a.id), "no-memory-limit")).toMatchObject({ releases: 1, accepted: 1 });
  });

  test("renew asks for a second approver again for High in prod, and keeps applying meanwhile; revoke stops it", async () => {
    const db = await testDb();
    const s = await setup(db);
    const out = await accept(db, s.a.id, { rule: "run-as-root", scope: "release", release: s.rel(s.prod.id), reasonKind: "accepted_risk", reason: REASON, days: 10 }, s.owner);
    await approve(db, s.a.id, out.id, s.admin!);
    const first = (await getException(db, s.a.id, out.id, { id: s.owner.id })).expiresAt!;

    const renewed = await renew(db, s.a.id, out.id, { reasonKind: "compensating_control", reason: `${REASON} (renewed)`, days: 90 }, s.owner);
    expect(renewed).toMatchObject({ pendingApproval: true, status: "expires_soon" });
    let d = await getException(db, s.a.id, out.id, { id: s.admin!.id });
    expect(d.expiresAt).toBe(first);
    expect(d.pendingRenewal).toMatchObject({ reasonKind: "compensating_control", requestedBy: s.owner.name });
    expect(d.viewer.canApprove).toBe(true);
    expect(rule(await misconfigurationRollup(db, s.a.id), "run-as-root")).toMatchObject({ accepted: 1 });

    expect(await approve(db, s.a.id, out.id, s.admin!)).toMatchObject({ renewal: true, status: "active" });
    d = await getException(db, s.a.id, out.id, { id: s.owner.id });
    expect(new Date(d.expiresAt!).getTime()).toBeGreaterThan(new Date(first).getTime() + 70 * DAY);
    expect(d).toMatchObject({ reasonKind: "compensating_control", pendingRenewal: null });

    await revoke(db, s.a.id, out.id, "Fixed upstream in 0.2.0", s.member!);
    expect(rule(await misconfigurationRollup(db, s.a.id), "run-as-root")).toMatchObject({ objects: 2, accepted: 0 });
    d = await getException(db, s.a.id, out.id, { id: s.owner.id });
    expect(d).toMatchObject({ status: "revoked", revokedBy: s.member!.name, revokeNote: "Fixed upstream in 0.2.0", viewer: { canChange: false } });
    expect(d.history.map((h) => h.kind)).toEqual(["accepted", "approved", "renewal_requested", "renewed", "revoked"]);
    await expect(revoke(db, s.a.id, out.id, "again please", s.owner)).rejects.toThrow(/already revoked/);
    expect((await listAllExceptions(db, s.a.id)).items.some((i) => i.id === out.id)).toBe(false);
    expect((await listAllExceptions(db, s.a.id, { status: "all" })).items.find((i) => i.id === out.id)?.status).toBe("revoked");
  });

  test("an acceptance that no longer matches anything shows as fixed", async () => {
    const db = await testDb();
    const s = await setup(db);
    const out = await accept(db, s.a.id, { rule: "no-memory-limit", scope: "object", release: s.rel(s.dev.id), object: { kind: "Deployment", name: "gone", namespace: "web" }, container: "app", reasonKind: "accepted_risk", reason: REASON, days: 30 }, s.member!);
    const v = (await listAllExceptions(db, s.a.id)).items.find((i) => i.id === out.id)!;
    expect(v).toMatchObject({ status: "fixed", matches: 0 });
    const [row] = await db.select().from(schema.exceptions).where(eq(schema.exceptions.id, out.id));
    expect(row!.unmatchedSince).not.toBeNull();
  });

  test("another organization's acceptances, clusters and charts are NOT_FOUND", async () => {
    const db = await testDb();
    const s = await setup(db);
    const out = await accept(db, s.a.id, { rule: "no-memory-limit", scope: "release", release: s.rel(s.dev.id), reasonKind: "accepted_risk", reason: REASON, days: 30 }, s.member!);
    const bOwner = { id: s.b.owner.id, name: s.b.owner.name };
    await expect(getException(db, s.b.id, out.id, { id: bOwner.id })).rejects.toThrow(/not found/);
    await expect(approve(db, s.b.id, out.id, bOwner)).rejects.toThrow(/not found/);
    await expect(renew(db, s.b.id, out.id, { reasonKind: "accepted_risk", reason: REASON, days: 30 }, bOwner)).rejects.toThrow(/not found/);
    await expect(revoke(db, s.b.id, out.id, "not yours", bOwner)).rejects.toThrow(/not found/);
    // b can't accept against a's cluster, nor a chart only a has imported.
    await expect(accept(db, s.b.id, { rule: "no-memory-limit", scope: "release", release: s.rel(s.dev.id), reasonKind: "accepted_risk", reason: REASON, days: 30 }, bOwner)).rejects.toThrow(/Cluster not found/);
    await expect(accept(db, s.b.id, { rule: "no-memory-limit", scope: "chart", chart: "web", reasonKind: "accepted_risk", reason: REASON, days: 30 }, bOwner)).rejects.toThrow(/Chart not found/);
    await expect(accept(db, s.a.id, { rule: "no-memory-limit", scope: "release", release: s.rel(s.bProd.id), reasonKind: "accepted_risk", reason: REASON, days: 30 }, s.owner)).rejects.toThrow(/Cluster not found/);
    expect((await listAllExceptions(db, s.b.id)).items).toEqual([]);
    expect(await applyingExceptions(db, s.b.id)).toEqual([]);
    // a's acceptance doesn't touch b's counts (b's chart isn't imported, nothing checked).
    expect((await misconfigurationRollup(db, s.b.id)).totals.accepted).toEqual({ exceptions: 0, expiresSoon: 0, findings: 0 });
  });

  test("CVE not-affected decisions are listed beside acceptances, with no expiry", async () => {
    const db = await testDb();
    const s = await setup(db);
    await markNotAffected(db, s.a.id, { cve: "CVE-2026-0001", scope: "chart", chartId: s.chart.chartId, reason: "openssl isn't reachable from the app" }, s.owner);
    await accept(db, s.a.id, { rule: "no-memory-limit", scope: "release", release: s.rel(s.dev.id), reasonKind: "accepted_risk", reason: REASON, days: 30 }, s.member!);
    const all = await listAllExceptions(db, s.a.id);
    expect(all.totals).toMatchObject({ all: 2, misconfiguration: 1, cve: 1, applying: 1 });
    expect(all.items.find((i) => i.kind === "cve")).toMatchObject({ finding: "CVE-2026-0001", reasonKind: "not_affected", expiresAt: null, status: "active", covers: { label: "chart web" } });
    expect((await listAllExceptions(db, s.a.id, { kind: "cve" })).items).toHaveLength(1);
  });

  test("an acceptance expiring within 7 days is an issue that can't be snoozed and resolves on revoke", async () => {
    const db = await testDb();
    const s = await setup(db);
    const out = await accept(db, s.a.id, { rule: "no-memory-limit", scope: "release", release: s.rel(s.prod.id), reasonKind: "accepted_risk", reason: REASON, days: 5 }, s.member!);
    const key = `exception-expiring:${out.id}`;
    const issue = (await listIssues(db, s.a.id, { userId: s.owner.id }, { status: "all" })).issues.find((i) => i.key === key);
    expect(issue).toMatchObject({ kind: "exception_expiring", severity: "medium", title: expect.stringMatching(/Acceptance expires in 5 days: No memory limit/) });
    await expect(snoozeIssue(db, s.a.id, key, new Date(Date.now() + DAY), null, s.owner)).rejects.toThrow(/can't be snoozed/);
    await revoke(db, s.a.id, out.id, "Limits set now", s.member!);
    expect((await listIssues(db, s.a.id, { userId: s.owner.id }, { status: "all" })).issues.some((i) => i.key === key)).toBe(false);
  });

  test("the rollout hold: critical or high misconfigurations block unless accepted; the plan notes the acceptance and warns when it expires during the bake", async () => {
    const db = await testDb();
    const s = await setup(db);
    await saveScanPolicy(db, s.a.id, { environment: "prod", mode: "block", rules: ["block-misconfig-high"], epssThreshold: null, blockUnscanned: false }, s.owner);
    const targets = [{ clusterId: s.prod.id, name: "prod-a", environment: "prod", release: { namespace: "web", name: "web" } }];
    const held = await misconfigChecks(db, s.a.id, { chartVersionId: s.v1.id, targets });
    expect(held.blocked).toHaveLength(1);
    expect(held.blocked[0]).toMatch(/prod: critical or high misconfigurations not accepted: prod-a: Privileged container .*Runs as root/);

    // Medium findings never hold; accept the two high/critical ones.
    const p = await accept(db, s.a.id, { rule: "privileged", scope: "chart", chart: "web", reasonKind: "does_not_apply", reason: REASON, days: 2 }, s.owner);
    await approve(db, s.a.id, p.id, s.admin!);
    const r = await accept(db, s.a.id, { rule: "run-as-root", scope: "release", release: s.rel(s.prod.id), reasonKind: "compensating_control", reason: REASON, days: 60 }, s.owner);
    // Still pending: it holds.
    expect((await misconfigChecks(db, s.a.id, { chartVersionId: s.v1.id, targets })).blocked[0]).toMatch(/Runs as root/);
    await approve(db, s.a.id, r.id, s.admin!);

    const through = await misconfigChecks(db, s.a.id, { chartVersionId: s.v1.id, targets, bakeMinutesByEnvironment: { prod: 3 * 24 * 60 } });
    expect(through.blocked).toEqual([]);
    expect(through.warnings.some((w) => /"Privileged container" in web is accepted until .*approved by Ada Admin\): not held/.test(w))).toBe(true);
    expect(through.warnings.some((w) => /"Privileged container" expires .*during this rollout's bake/.test(w))).toBe(true);
    expect(through.warnings.some((w) => /"Runs as root" expires/.test(w))).toBe(false);

    // dev has no such policy: nothing to say there.
    expect(await misconfigChecks(db, s.a.id, { chartVersionId: s.v1.id, targets: [{ ...targets[0]!, clusterId: s.dev.id, environment: "dev" }] })).toEqual({ blocked: [], warnings: [] });
    // Revoked: held again.
    await revoke(db, s.a.id, r.id, "no longer true", s.owner);
    expect((await misconfigChecks(db, s.a.id, { chartVersionId: s.v1.id, targets })).blocked[0]).toMatch(/Runs as root/);
    expect(await db.select().from(schema.exceptions).where(and(eq(schema.exceptions.organizationId, s.a.id), eq(schema.exceptions.state, "revoked")))).toHaveLength(1);
  });
});
