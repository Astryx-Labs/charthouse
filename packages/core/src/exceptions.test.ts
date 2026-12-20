import { describe, expect, test } from "bun:test";

import {
  acceptanceApproval,
  applies,
  approvalProblem,
  covers,
  DEFAULT_EXCEPTION_POLICY,
  defaultDays,
  exceptionStatus,
  needsSecondApprover,
  reasonProblem,
  relativeDays,
  resolveExpiry,
  type ExceptionTarget,
  type FindingOccurrence,
} from "./exceptions";

const DAY = 86_400_000;
const now = new Date("2026-12-04T12:00:00Z");
const P = DEFAULT_EXCEPTION_POLICY;

describe("expiry and reason", () => {
  test("High and critical are capped at the policy's maximum; others at the longer one", () => {
    expect(resolveExpiry({ days: 90 }, "high", P, now)).toEqual({ expiresAt: new Date(now.getTime() + 90 * DAY) });
    expect(resolveExpiry({ days: 180 }, "critical", P, now)).toEqual({ problem: expect.stringMatching(/90 days at most/) });
    expect("expiresAt" in resolveExpiry({ days: 180 }, "medium", P, now)).toBe(true);
    expect(resolveExpiry({ days: 200 }, "low", P, now)).toEqual({ problem: expect.stringMatching(/180 days at most/) });
    expect(resolveExpiry({ expiresAt: new Date(now.getTime() - 1) }, "low", P, now)).toEqual({ problem: expect.stringMatching(/future/) });
    expect(resolveExpiry({}, "low", P, now)).toEqual({ problem: expect.stringMatching(/Pick/) });
  });

  test("the proposed expiry is 90 days unless the policy allows less", () => {
    expect(defaultDays("high", P)).toBe(90);
    expect(defaultDays("high", { ...P, maxDaysHigh: 30 })).toBe(30);
  });

  test("a reason needs 20 characters", () => {
    expect(reasonProblem("too short")).toMatch(/20 characters/);
    expect(reasonProblem("   padded                 ")).toMatch(/20/);
    expect(reasonProblem("PSP blocks root at admission time")).toBeNull();
  });
});

describe("second approver", () => {
  test("High and critical in production need one by default; medium never", () => {
    expect(needsSecondApprover("high", true, P)).toBe(true);
    expect(needsSecondApprover("critical", false, P)).toBe(false);
    expect(needsSecondApprover("medium", true, P)).toBe(false);
    expect(needsSecondApprover("high", false, { ...P, secondApprover: "high_everywhere" })).toBe(true);
    expect(needsSecondApprover("critical", true, { ...P, secondApprover: "never" })).toBe(false);
  });

  test("pending, unless the actor is the organization's only member and its owner (never by token)", () => {
    expect(acceptanceApproval({ needsSecond: false, members: 3, actorRole: "member", viaToken: true })).toEqual({ status: "active", solo: false });
    expect(acceptanceApproval({ needsSecond: true, members: 2, actorRole: "owner", viaToken: false })).toEqual({ status: "pending", solo: false });
    expect(acceptanceApproval({ needsSecond: true, members: 1, actorRole: "owner", viaToken: false })).toEqual({ status: "active", solo: true });
    expect(acceptanceApproval({ needsSecond: true, members: 1, actorRole: "owner", viaToken: true })).toEqual({ status: "pending", solo: false });
    expect(acceptanceApproval({ needsSecond: true, members: 1, actorRole: "admin", viaToken: false })).toEqual({ status: "pending", solo: false });
  });

  test("approvers are owners and admins other than the requester", () => {
    expect(approvalProblem({ actorId: "b", requestedBy: "a", actorRole: "admin", members: 2, viaToken: false })).toEqual({ solo: false });
    expect(approvalProblem({ actorId: "b", requestedBy: "a", actorRole: "member", members: 2, viaToken: false })).toEqual({ problem: expect.stringMatching(/owners and admins/) });
    expect(approvalProblem({ actorId: "a", requestedBy: "a", actorRole: "owner", members: 2, viaToken: false })).toEqual({ problem: expect.stringMatching(/another owner or admin/) });
    expect(approvalProblem({ actorId: "a", requestedBy: "a", actorRole: "owner", members: 1, viaToken: false })).toEqual({ solo: true });
    expect(approvalProblem({ actorId: "a", requestedBy: "a", actorRole: "owner", members: 1, viaToken: true })).toEqual({ problem: expect.stringMatching(/API token/) });
  });
});

describe("status", () => {
  const at = (days: number) => new Date(now.getTime() + days * DAY);
  test("computed on read: expiry stops it applying with no job", () => {
    expect(exceptionStatus({ state: "active", expiresAt: at(83), matches: 1, unmatchedSince: null }, now)).toBe("active");
    expect(exceptionStatus({ state: "active", expiresAt: at(6), matches: 1, unmatchedSince: null }, now)).toBe("expires_soon");
    expect(exceptionStatus({ state: "pending", expiresAt: at(41), matches: 1, unmatchedSince: null }, now)).toBe("pending_approval");
    expect(exceptionStatus({ state: "active", expiresAt: at(-1), matches: 1, unmatchedSince: null }, now)).toBe("expired");
    expect(exceptionStatus({ state: "pending", expiresAt: at(-1), matches: 1, unmatchedSince: null }, now)).toBe("expired");
    expect(exceptionStatus({ state: "revoked", expiresAt: at(-1), matches: 1, unmatchedSince: null }, now)).toBe("revoked");
    expect(exceptionStatus({ state: "active", expiresAt: at(30), matches: 0, unmatchedSince: at(-2) }, now)).toBe("fixed");
    expect(exceptionStatus({ state: "active", expiresAt: at(30), matches: 0, unmatchedSince: at(-8) }, now)).toBe("closed");
    expect(exceptionStatus({ state: "active", expiresAt: null, matches: null, unmatchedSince: null }, now)).toBe("active");
  });

  test("only approved, unexpired acceptances apply", () => {
    expect(applies({ state: "active", expiresAt: at(1) }, now)).toBe(true);
    expect(applies({ state: "active", expiresAt: now }, now)).toBe(false);
    expect(applies({ state: "pending", expiresAt: at(10) }, now)).toBe(false);
    expect(applies({ state: "revoked", expiresAt: at(10) }, now)).toBe(false);
  });

  test("relative days", () => {
    expect(relativeDays(at(83), now)).toBe("in 83 days");
    expect(relativeDays(at(1), now)).toBe("in 1 day");
    expect(relativeDays(now, now)).toBe("today");
    expect(relativeDays(at(-3), now)).toBe("3 days ago");
  });
});

describe("covers", () => {
  const f: FindingOccurrence = { rule: "run-as-root", release: { clusterId: "c1", namespace: "web", name: "storefront", chart: "storefront" }, object: { kind: "Deployment", name: "api", namespace: "web" }, container: "api" };
  const none = { chart: null, clusterId: null, namespace: null, release: null, objectKind: null, objectName: null, objectNamespace: null, container: null };
  const obj: ExceptionTarget = { ...none, rule: "run-as-root", scope: "object", clusterId: "c1", namespace: "web", release: "storefront", objectKind: "Deployment", objectName: "api", objectNamespace: "web", container: "api" };

  test("object scope: that object and container only", () => {
    expect(covers(obj, f)).toBe(true);
    expect(covers(obj, { ...f, container: "sidecar" })).toBe(false);
    expect(covers(obj, { ...f, object: { ...f.object, name: "worker" } })).toBe(false);
    expect(covers(obj, { ...f, rule: "privileged" })).toBe(false);
    // A defaults render puts the object in a scratch namespace: still the same object of the release.
    expect(covers(obj, { ...f, object: { ...f.object, namespace: "charthouse-scan" } })).toBe(true);
  });

  test("release scope: every object of that release on that cluster, not elsewhere", () => {
    const rel: ExceptionTarget = { ...none, rule: "run-as-root", scope: "release", clusterId: "c1", namespace: "web", release: "storefront" };
    expect(covers(rel, { ...f, object: { kind: "StatefulSet", name: "db", namespace: "web" }, container: "pg" })).toBe(true);
    expect(covers(rel, { ...f, release: { ...f.release, clusterId: "c2" } })).toBe(false);
  });

  test("chart scope: every release of the chart, on every cluster", () => {
    const chart: ExceptionTarget = { ...none, rule: "run-as-root", scope: "chart", chart: "storefront" };
    expect(covers(chart, { ...f, release: { clusterId: "c9", namespace: "x", name: "other-name", chart: "storefront" } })).toBe(true);
    expect(covers(chart, { ...f, release: { ...f.release, chart: "traefik" } })).toBe(false);
  });
});
