import { describe, expect, test } from "bun:test";

import { compareIssues, effectiveStatus, isProduction, issueSeverity, LONG_SILENT_MS, nextSteps, priorityRaisedBy, rankIssues, SILENT_AFTER_MS, type RankableIssue } from "./issues";

const now = new Date("2026-12-03T12:00:00Z");

describe("issue severity", () => {
  test("production environments", () => {
    expect(isProduction("prod")).toBe(true);
    expect(isProduction("production")).toBe(true);
    expect(isProduction("staging")).toBe(false);
    expect(isProduction("dev")).toBe(false);
    expect(isProduction(null)).toBe(false);
  });

  test("production bumps one level, capped at critical", () => {
    expect(issueSeverity({ kind: "crd_drift", production: false, drift: "modified" })).toBe("medium");
    expect(issueSeverity({ kind: "crd_drift", production: true, drift: "modified" })).toBe("high");
    expect(issueSeverity({ kind: "rollout_failed", production: false, failedTargets: 1 })).toBe("high");
    expect(issueSeverity({ kind: "rollout_failed", production: true, failedTargets: 1 })).toBe("critical");
    expect(issueSeverity({ kind: "rollout_paused", production: true, auto: true })).toBe("critical");
  });

  test("a person's pause is low; the failure budget's is high", () => {
    expect(issueSeverity({ kind: "rollout_paused", production: false, auto: false })).toBe("low");
    expect(issueSeverity({ kind: "rollout_paused", production: false, auto: true })).toBe("high");
    expect(issueSeverity({ kind: "rollout_paused", production: true, auto: false })).toBe("medium");
  });

  test("silent agents get worse with time; never reported is low", () => {
    expect(issueSeverity({ kind: "agent_silent", production: false, silentMs: null })).toBe("low");
    expect(issueSeverity({ kind: "agent_silent", production: false, silentMs: SILENT_AFTER_MS * 2 })).toBe("medium");
    expect(issueSeverity({ kind: "agent_silent", production: false, silentMs: LONG_SILENT_MS })).toBe("high");
    expect(issueSeverity({ kind: "agent_silent", production: true, silentMs: LONG_SILENT_MS })).toBe("critical");
  });

  test("policy rules", () => {
    expect(issueSeverity({ kind: "policy_violation", production: false, rule: "blocked" })).toBe("high");
    expect(issueSeverity({ kind: "policy_violation", production: false, rule: "eol" })).toBe("high");
    expect(issueSeverity({ kind: "policy_violation", production: false, rule: "not_allowed" })).toBe("medium");
    expect(issueSeverity({ kind: "policy_violation", production: false, rule: "skew" })).toBe("low");
  });

  test("commands, automation and rendered checks", () => {
    expect(issueSeverity({ kind: "command_failed", production: false, status: "failed" })).toBe("high");
    expect(issueSeverity({ kind: "command_failed", production: false, status: "expired" })).toBe("medium");
    // Automation touches no cluster: never bumped.
    expect(issueSeverity({ kind: "automation_failed", source: "image_watch" })).toBe("medium");
    expect(issueSeverity({ kind: "rendered_check", production: false, removedApis: 1, conflicts: 0, unservedApis: 0, missingDependencies: 0 })).toBe("high");
    expect(issueSeverity({ kind: "rendered_check", production: false, removedApis: 0, conflicts: 0, unservedApis: 1, missingDependencies: 0 })).toBe("medium");
  });

  test("vulnerabilities: known exploited in production is critical; likely-exploited ranks by CVE severity", () => {
    const v = { kind: "vulnerability" as const, production: false, kev: false, severity: "medium" as const, fix: null, inCluster: false };
    expect(issueSeverity({ ...v, kev: true, production: true })).toBe("critical");
    expect(issueSeverity({ ...v, kev: true })).toBe("high");
    expect(issueSeverity({ ...v, severity: "critical" })).toBe("high");
    expect(issueSeverity(v)).toBe("medium");
    const withFix = nextSteps({ ...v, kev: true, production: true, fix: { chart: "traefik", version: "43.0.1" } }, ["flux", "helm"]);
    expect(withFix.steps[0]).toContain("traefik 43.0.1");
    expect(withFix.steps.some((s) => s.includes("opens a PR"))).toBe(true);
    expect(withFix.steps.some((s) => s.includes("signed, single-use command"))).toBe(true);
    expect(nextSteps(v, ["flux"]).steps[0]).toContain("No imported chart version fixes it");
  });
});

describe("why a vulnerability ranks above its scanner severity", () => {
  const v = (over: Partial<{ production: boolean; kev: boolean; severity: "critical" | "high" | "medium" | "low" | "unknown"; epss: number | null }>) => ({ kind: "vulnerability" as const, production: false, kev: false, severity: "low" as const, fix: null, inCluster: false, epss: null, ...over });
  test("KEV raises a low CVE to high; the scanner still says low", () => {
    expect(issueSeverity(v({ kev: true }))).toBe("high");
    expect(priorityRaisedBy(v({ kev: true }))).toEqual(["KEV"]);
  });
  test("EPSS raises a low CVE to medium, and names the score", () => {
    expect(issueSeverity(v({ epss: 0.734 }))).toBe("medium");
    expect(priorityRaisedBy(v({ epss: 0.734 }))).toEqual(["EPSS 73%"]);
  });
  test("production is named when it raised it further", () => {
    expect(priorityRaisedBy(v({ severity: "medium", epss: 0.2, production: true }))).toEqual(["production"]);
    expect(priorityRaisedBy(v({ severity: "low", kev: true, production: true }))).toEqual(["KEV", "production"]);
  });
  test("nothing when priority matches the scanner, and for other kinds", () => {
    expect(priorityRaisedBy(v({ severity: "critical", epss: 0.5 }))).toEqual([]);
    expect(priorityRaisedBy(v({ severity: "critical", kev: true, production: true }))).toEqual([]);
    expect(priorityRaisedBy({ kind: "crd_drift", production: true, drift: "behind" })).toEqual([]);
  });
});

describe("effective status", () => {
  test("no state is open; acknowledged stays", () => {
    expect(effectiveStatus(null, now)).toBe("open");
    expect(effectiveStatus({ status: "acknowledged", snoozedUntil: null }, now)).toBe("acknowledged");
  });

  test("a snooze holds until it runs out", () => {
    expect(effectiveStatus({ status: "snoozed", snoozedUntil: new Date(now.getTime() + 1000) }, now)).toBe("snoozed");
    expect(effectiveStatus({ status: "snoozed", snoozedUntil: new Date(now.getTime()).toISOString() }, now)).toBe("open");
    expect(effectiveStatus({ status: "snoozed", snoozedUntil: null }, now)).toBe("open");
  });
});

describe("ranking", () => {
  const issue = (key: string, over: Partial<RankableIssue> = {}): RankableIssue => ({ key, severity: "medium", status: "open", clusters: 1, firstSeenAt: now, ...over });

  test("severity first", () => {
    const out = rankIssues([issue("a", { severity: "low" }), issue("b", { severity: "critical" }), issue("c", { severity: "high" }), issue("d")]);
    expect(out.map((i) => i.key)).toEqual(["b", "c", "d", "a"]);
  });

  test("open before acknowledged before snoozed within a severity", () => {
    const out = rankIssues([issue("ack", { status: "acknowledged" }), issue("snz", { status: "snoozed" }), issue("open")]);
    expect(out.map((i) => i.key)).toEqual(["open", "ack", "snz"]);
  });

  test("then more clusters, then oldest, then key", () => {
    const old = new Date(now.getTime() - 3_600_000);
    const out = rankIssues([issue("z"), issue("wide", { clusters: 5 }), issue("old", { firstSeenAt: old }), issue("a")]);
    expect(out.map((i) => i.key)).toEqual(["wide", "old", "a", "z"]);
  });

  test("an acknowledged critical still outranks an open high", () => {
    expect(compareIssues(issue("a", { severity: "critical", status: "acknowledged" }), issue("b", { severity: "high" }))).toBeLessThan(0);
  });
});

describe("next steps", () => {
  const drift = { kind: "crd_drift" as const, production: false, drift: "behind" as const };

  test("GitOps clusters get a PR, never a direct apply", () => {
    const s = nextSteps(drift, ["flux"]);
    expect(s.steps.join("\n")).toMatch(/opens a PR/);
    expect(s.steps.join("\n")).not.toMatch(/signed/);
  });

  test("direct drivers need an approved plan and a signed command, and the CRD opt-in", () => {
    const s = nextSteps(drift, ["helm"]);
    expect(s.steps.join("\n")).toMatch(/approved plan.*signed/);
    expect(s.steps.join("\n")).toMatch(/CRD apply opt-in/);
    expect(s.steps.join("\n")).not.toMatch(/opens a PR/);
  });

  test("mixed fleets get both", () => {
    const s = nextSteps({ kind: "policy_violation", production: false, rule: "eol" }, ["argocd", "managed", "argocd"]);
    expect(s.steps.filter((x) => /opens a PR|signed/.test(x))).toHaveLength(2);
  });

  test("says when an action can't be rolled back", () => {
    expect(nextSteps(drift, ["flux"]).irreversible).toMatch(/can't be rolled back/);
    expect(nextSteps({ kind: "crd_drift", production: false, drift: "modified" }, ["flux"]).irreversible).toMatch(/can't be recovered/);
    expect(nextSteps({ kind: "agent_silent", production: false, silentMs: 1 }, ["flux"]).irreversible).toBeNull();
  });

  test("a silent agent on a direct cluster holds its deliveries", () => {
    expect(nextSteps({ kind: "agent_silent", production: false, silentMs: SILENT_AFTER_MS }, ["helm"]).steps.join("\n")).toMatch(/Direct deliveries to this cluster wait/);
  });
});

describe("acceptance expiring", () => {
  test("low or medium by the finding's severity, one level worse in production", () => {
    expect(issueSeverity({ kind: "exception_expiring", production: false, severity: "medium" })).toBe("low");
    expect(issueSeverity({ kind: "exception_expiring", production: true, severity: "medium" })).toBe("medium");
    expect(issueSeverity({ kind: "exception_expiring", production: false, severity: "critical" })).toBe("medium");
  });

  test("steps: fix, renew or revoke; production mentions the rollout hold", () => {
    const steps = nextSteps({ kind: "exception_expiring", production: true, severity: "high" }, ["flux"]).steps.join("\n");
    expect(steps).toMatch(/renew it/);
    expect(steps).toMatch(/revoke it/);
    expect(steps).toMatch(/holds the next rollout/);
  });
});
