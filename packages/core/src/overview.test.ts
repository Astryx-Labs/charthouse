import { describe, expect, test } from "bun:test";

import { chartRisk, issueTrend, matrixCell, posture, postureLabel, riskCombinations, trendChange, type OverviewIssue } from "./overview";

const prod = { id: "c1", name: "prod-use2-a", environment: "prod", driver: "flux" as const };
const prodHelm = { id: "c2", name: "prod-apse1-a", environment: "prod", driver: "helm" as const };
const dev = { id: "c3", name: "dev-use1", environment: "dev", driver: "argocd" as const };
const issue = (key: string, kind: OverviewIssue["kind"], severity: OverviewIssue["severity"], clusters: OverviewIssue["clusters"]): OverviewIssue => ({ key, kind, severity, clusters });

describe("riskCombinations", () => {
  test("two kinds on one cluster combine; one kind doesn't", () => {
    const out = riskCombinations([issue("v", "vulnerability", "critical", [prod, dev]), issue("d", "crd_drift", "high", [prod]), issue("d2", "crd_drift", "medium", [dev])]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ cluster: "prod-use2-a", severity: "critical", kinds: ["vulnerability", "crd_drift"], conditions: ["production"] });
    expect(out[1]).toMatchObject({ cluster: "dev-use1", severity: "critical", kinds: ["vulnerability", "crd_drift"], conditions: [] });
    expect(riskCombinations([issue("d", "crd_drift", "high", [prod]), issue("d2", "crd_drift", "high", [prod])])).toEqual([]);
  });
  test("three kinds, or production with no Git review, stack one level worse", () => {
    const three = riskCombinations([issue("a", "crd_drift", "medium", [dev]), issue("b", "agent_silent", "medium", [dev]), issue("c", "policy_violation", "low", [dev])]);
    expect(three[0]!.severity).toBe("high");
    const direct = riskCombinations([issue("a", "crd_drift", "high", [prodHelm]), issue("b", "command_failed", "medium", [prodHelm])]);
    expect(direct[0]).toMatchObject({ severity: "critical", conditions: ["production", "direct driver"] });
  });
  test("a person's pause isn't a risk factor", () => {
    expect(riskCombinations([issue("p", "rollout_paused", "low", [dev]), issue("d", "crd_drift", "medium", [dev])])).toEqual([]);
  });
});

describe("issueTrend", () => {
  const zero = { critical: 0, high: 0, medium: 0, low: 0 };
  test("one point per day ending today; gaps are null; today is live", () => {
    const pts = issueTrend([{ day: "2026-12-01", critical: 4, high: 10, medium: 0, low: 0, byEnvironment: { prod: { ...zero, critical: 3 } } }], { day: "2026-12-04", counts: { ...zero, critical: 2, high: 8 }, byEnvironment: { prod: { ...zero, critical: 1 } } }, 4);
    expect(pts).toEqual([
      { day: "2026-12-01", critical: 4, high: 10, medium: 0 },
      { day: "2026-12-02", critical: null, high: null, medium: null },
      { day: "2026-12-03", critical: null, high: null, medium: null },
      { day: "2026-12-04", critical: 2, high: 8, medium: 0 },
    ]);
    expect(trendChange(pts)).toBeCloseTo(-0.2857, 3);
    expect(issueTrend([{ day: "2026-12-03", ...zero, critical: 3, byEnvironment: { prod: { ...zero, critical: 3 } } }], { day: "2026-12-04", counts: zero, byEnvironment: { prod: { ...zero, critical: 1 } } }, 2, "prod").map((p) => p.critical)).toEqual([3, 1]);
  });
  test("no change without two measured points or from zero", () => {
    expect(trendChange([{ day: "d", critical: 1, high: 1, medium: 0 }])).toBeNull();
    expect(trendChange([{ day: "a", critical: 0, high: 0, medium: 0 }, { day: "b", critical: 1, high: 0, medium: 0 }])).toBeNull();
  });
});

describe("posture", () => {
  test("sub-scores are shares of the fleet in good shape; overall is weighted; drag is the lowest", () => {
    const p = posture({
      releases: [{ kev: 1, critical: 0, high: 0 }, { kev: 0, critical: 0, high: 2 }, { kev: 0, critical: 0, high: 0 }, { kev: 0, critical: 0, high: 0 }],
      clusters: [{ behind: 0, modified: 0 }, { behind: 3, modified: 0 }],
      currency: { tracked: 10, onLatest: 6, endOfLife: 2 },
      versions: [{ critical: 0, high: 1, medium: 0 }, { critical: 0, high: 0, medium: 0 }],
      deliverySuccess: 0.9,
    });
    expect(p).toMatchObject({ security: 70, drift: 75, currency: 70, configuration: 70, delivery: 90 });
    expect(p.overall).toBe(Math.round(70 * 0.3 + 75 * 0.2 + 70 * 0.2 + 70 * 0.15 + 90 * 0.15));
    expect(p.drag).toBe("security");
    expect(postureLabel(p.overall)).toBe("Fair");
  });
  test("unmeasured areas are null and left out of the overall", () => {
    const p = posture({ releases: [], clusters: [{ behind: 0, modified: 0 }], currency: { tracked: 0, onLatest: 0, endOfLife: 0 }, versions: [], deliverySuccess: null });
    expect(p).toMatchObject({ security: null, drift: 100, currency: null, configuration: null, delivery: null, overall: 100, drag: "drift" });
    expect(posture({ releases: [], clusters: [], currency: { tracked: 0, onLatest: 0, endOfLife: 0 }, versions: [], deliverySuccess: null }).overall).toBeNull();
  });
});

describe("chartRisk", () => {
  const clean = { kev: 0, critical: 0, high: 0, misconfigHigh: 0, driftModified: 0, driftBehind: 0, endOfLife: 0, behindShare: 0 };
  test("a known-exploited CVE or a hand-edited CRD is critical on its own", () => {
    expect(chartRisk({ ...clean, kev: 1 })).toEqual({ score: 75, severity: "critical" });
    expect(chartRisk({ ...clean, driftModified: 1 }).severity).toBe("critical");
  });
  test("otherwise by score", () => {
    expect(chartRisk({ ...clean, endOfLife: 3, behindShare: 1 })).toEqual({ score: 45, severity: "high" });
    expect(chartRisk({ ...clean, critical: 1, high: 4 })).toEqual({ score: 20, severity: "medium" });
    expect(chartRisk(clean)).toEqual({ score: 0, severity: "low" });
  });
});

describe("matrixCell", () => {
  const base = { latest: "43.0.0", kev: false, modified: false, failing: false, driftBehind: false, endOfLife: false };
  test("latest and clean is ok; behind or drift warns; KEV, modified or failing is bad; nothing running is none", () => {
    expect(matrixCell({ ...base, versions: ["43.0.0", "43.0.0"] })).toEqual({ status: "ok", label: "43.0.0", flags: [] });
    expect(matrixCell({ ...base, versions: ["42.0.0"], driftBehind: true })).toEqual({ status: "warn", label: "42.0.0", flags: ["drift", "behind"] });
    expect(matrixCell({ ...base, versions: ["42.0.0", "43.0.0"], kev: true })).toMatchObject({ status: "bad", label: "2 versions" });
    expect(matrixCell({ ...base, versions: [] }).status).toBe("none");
  });
});
