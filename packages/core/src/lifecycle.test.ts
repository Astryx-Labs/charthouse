import { describe, expect, test } from "bun:test";

import {
  approvalsFor,
  decidePromotion,
  defaultPipeline,
  driverAllowed,
  eolFor,
  inFreeze,
  newestApproved,
  promotionSource,
  upcomingFreezes,
  validatePolicy,
  versionAllowed,
  versionViolations,
  type VersionPolicy,
} from "./lifecycle";

const H = 3_600_000;
const now = new Date("2026-12-03T12:00:00Z");
const ago = (hours: number) => new Date(now.getTime() - hours * H);

describe("pipeline", () => {
  test("defaults from the fleet's environments, in environmentRank order", () => {
    const p = defaultPipeline(["prod", null, "staging", "dev", "prod"]);
    expect(p.map((s) => s.name)).toEqual(["dev", "staging", "prod"]);
    expect(p.map((s) => s.approvalsRequired)).toEqual([0, 1, 2]);
    expect(p.map((s) => s.bakeMinutes)).toEqual([10, 30, 60]);
    expect(p[0]!.promotion).toBeNull();
    expect(p[2]!.promotion).toEqual({ from: null, minClusters: 3, minHours: 24, noFailures: true });
    expect(p.map((s) => s.rank)).toEqual([10, 20, 30]);
  });

  test("an empty fleet gets dev, staging, prod", () => {
    expect(defaultPipeline([]).map((s) => s.name)).toEqual(["dev", "staging", "prod"]);
  });

  test("promotion source: explicit from, else the previous stage", () => {
    const p = defaultPipeline(["dev", "staging", "prod"]);
    expect(promotionSource(p, "dev")).toBeNull();
    expect(promotionSource(p, "prod")).toBe("staging");
    p[2]!.promotion!.from = "dev";
    expect(promotionSource(p, "prod")).toBe("dev");
    expect(promotionSource(p, "unknown")).toBeNull();
  });

  test("approvals: the stage's number, plus one for breaking; default rule when unset", () => {
    expect(approvalsFor({ approvalsRequired: 0 }, "safe")).toBe(0);
    expect(approvalsFor({ approvalsRequired: 2 }, "breaking")).toBe(3);
    expect(approvalsFor({ approvalsRequired: null }, "breaking")).toBe(2);
    expect(approvalsFor(null, "warning")).toBe(1);
  });

  test("allowed drivers", () => {
    expect(driverAllowed({ allowedDrivers: null }, "helm")).toBe(true);
    expect(driverAllowed({ allowedDrivers: ["flux", "argocd"] }, "helm")).toBe(false);
  });
});

describe("decidePromotion", () => {
  const policy = { from: null, minClusters: 3, minHours: 24, noFailures: true };

  test("allowed with enough clusters healthy long enough, and says why", () => {
    const d = decidePromotion(policy, "staging", [
      { name: "s1", healthySince: ago(30), failed: false },
      { name: "s2", healthySince: ago(25), failed: false },
      { name: "s3", healthySince: ago(24), failed: false },
    ], now);
    expect(d.allowed).toBe(true);
    expect(d.qualified).toBe(3);
    expect(d.reasons[0]).toContain("healthy in staging on 3 clusters for ≥24 h");
    expect(d.reasons).toContain("no failed target in staging");
  });

  test("not yet: names the shortfall and when the evidence completes", () => {
    const d = decidePromotion(policy, "staging", [
      { name: "s1", healthySince: ago(30), failed: false },
      { name: "s2", healthySince: ago(20), failed: false },
      { name: "s3", healthySince: ago(2), failed: false },
      { name: "s4", healthySince: null, failed: false },
    ], now);
    expect(d.allowed).toBe(false);
    expect(d.qualified).toBe(1);
    expect(d.reasons[0]).toBe("healthy in staging for ≥24 h on 1 of 3 required clusters");
    expect(d.readyAt?.toISOString()).toBe(new Date(ago(2).getTime() + 24 * H).toISOString());
  });

  test("a failure blocks even with enough healthy clusters", () => {
    const d = decidePromotion(policy, "staging", [
      { name: "s1", healthySince: ago(30), failed: false },
      { name: "s2", healthySince: ago(30), failed: false },
      { name: "s3", healthySince: ago(30), failed: false },
      { name: "s4", healthySince: null, failed: true },
    ], now);
    expect(d.allowed).toBe(false);
    expect(d.reasons[0]).toBe("failed in staging on s4");
    expect(decidePromotion({ ...policy, minClusters: 1, noFailures: false }, "staging", [{ name: "s1", healthySince: ago(30), failed: false }, { name: "s4", healthySince: null, failed: true }], now).allowed).toBe(true);
  });

  test("a small environment needs all of its clusters, and an empty one blocks", () => {
    const d = decidePromotion(policy, "staging", [{ name: "s1", healthySince: ago(30), failed: false }], now);
    expect(d.allowed).toBe(true);
    expect(d.needed).toBe(1);
    const e = decidePromotion(policy, "staging", [], now);
    expect(e.allowed).toBe(false);
    expect(e.reasons[0]).toBe("no clusters in staging to collect evidence from");
  });
});

describe("freezes", () => {
  const freezes = [
    { environment: "prod", startsAt: new Date("2026-12-20T00:00:00Z"), endsAt: new Date("2027-01-03T00:00:00Z"), reason: "holidays" },
    { environment: null, startsAt: ago(1), endsAt: ago(-1), reason: "incident" },
  ];

  test("inFreeze: matching environment or all, within the window (end exclusive)", () => {
    expect(inFreeze(now, freezes, "dev").map((f) => f.reason)).toEqual(["incident"]);
    expect(inFreeze(now, freezes, null).map((f) => f.reason)).toEqual(["incident"]);
    expect(inFreeze(new Date("2026-12-25T00:00:00Z"), freezes, "prod").map((f) => f.reason)).toEqual(["holidays"]);
    expect(inFreeze(new Date("2027-01-03T00:00:00Z"), freezes, "prod")).toEqual([]);
    expect(inFreeze(new Date("2026-12-25T00:00:00Z"), freezes, "staging")).toEqual([]);
  });

  test("upcomingFreezes: starting within the window", () => {
    expect(upcomingFreezes(new Date("2026-12-19T12:00:00Z"), freezes, "prod", 24 * H).map((f) => f.reason)).toEqual(["holidays"]);
    expect(upcomingFreezes(now, freezes, "prod", 24 * H)).toEqual([]);
  });
});

describe("fleet version policy", () => {
  const policy: VersionPolicy = {
    allowed: ["^1.0.0 || ^2.0.0"],
    blocked: ["1.4.0", ">=2.1.0 <2.1.3"],
    maxMinorSkew: 2,
    skewEnvironments: ["prod"],
    eol: [
      { line: "1", date: "2027-06-01" },
      { line: "1.2", date: "2026-11-01" },
    ],
  };

  test("validatePolicy names every problem", () => {
    expect(validatePolicy(policy)).toEqual([]);
    expect(validatePolicy({ ...policy, allowed: ["^1.x.3"], maxMinorSkew: -1, eol: [{ line: "one", date: "never" }] })).toEqual([
      'allowed: "^1.x.3" isn\'t a version range',
      "max skew must be a whole number of minor versions",
      'EOL: "one" isn\'t a version line (use 1 or 1.4)',
      'EOL: "never" isn\'t a date',
    ]);
  });

  test("allowed and blocked ranges", () => {
    expect(versionAllowed(policy, "1.3.0")).toBeNull();
    expect(versionAllowed(policy, "1.4.0")?.rule).toBe("blocked");
    expect(versionAllowed(policy, "2.1.1")?.message).toBe("2.1.1 is blocked by policy (>=2.1.0 <2.1.3)");
    expect(versionAllowed(policy, "3.0.0")?.rule).toBe("not_allowed");
    expect(versionAllowed({ allowed: [], blocked: [] }, "9.9.9")).toBeNull();
  });

  test("EOL: the most specific line wins", () => {
    expect(eolFor("1.2.5", policy.eol)?.line).toBe("1.2");
    expect(eolFor("1.3.0", policy.eol)?.line).toBe("1");
    expect(eolFor("2.0.0", policy.eol)).toBeNull();
  });

  test("newest approved skips blocked, EOL and prereleases", () => {
    expect(newestApproved(policy, ["1.2.9", "1.4.0", "2.1.2", "2.0.4", "2.2.0-rc.1", "3.0.0"], now)).toBe("2.0.4");
    expect(newestApproved(policy, ["1.2.9"], now)).toBeNull();
  });

  test("violations per cluster: EOL, skew only in its environments, majors behind always exceed", () => {
    const ctx = { environment: "prod", newestApproved: "2.5.0", now };
    expect(versionViolations(policy, "2.5.0", ctx)).toEqual([]);
    expect(versionViolations(policy, "2.3.0", ctx)).toEqual([]);
    expect(versionViolations(policy, "2.2.0", ctx).map((v) => v.message)).toEqual(["2.2.0 is 3 minor versions behind 2.5.0, the newest approved (max 2)"]);
    expect(versionViolations(policy, "2.2.0", { ...ctx, environment: "dev" })).toEqual([]);
    expect(versionViolations(policy, "1.2.0", ctx).map((v) => v.rule)).toEqual(["eol", "skew"]);
    expect(versionViolations(policy, "1.4.0", { ...ctx, environment: "dev" }).map((v) => v.rule)).toEqual(["blocked"]);
  });
});
