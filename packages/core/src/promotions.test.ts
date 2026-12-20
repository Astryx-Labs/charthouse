import { describe, expect, test } from "bun:test";

import { behindCatalog, evidenceSource, idleLabel, matchesPromotionFilter, promotionSteps, rowStatus, stepVerdict, summarizeCell, type BoardStage } from "./promotions";

const at = (h: number) => new Date(Date.UTC(2026, 11, 4, h));

describe("summarizeCell", () => {
  test("per version, newest first: clusters, healthy, failing and the latest deploy among healthy clusters", () => {
    const cell = summarizeCell([
      { clusterId: "a", version: "1.2.0", state: "healthy", deployedAt: at(1) },
      { clusterId: "b", version: "1.2.0", state: "healthy", deployedAt: at(3) },
      { clusterId: "c", version: "1.2.0", state: "degraded", deployedAt: at(4) },
      { clusterId: "d", version: "1.10.0", state: "progressing", deployedAt: at(5) },
    ]);
    expect(cell).toEqual([
      { version: "1.10.0", clusters: 1, healthy: 0, failing: 0, runningSince: null },
      { version: "1.2.0", clusters: 3, healthy: 2, failing: 1, runningSince: at(3) },
    ]);
  });

  test("a cluster counts once per version, healthy only when every release on it is", () => {
    const cell = summarizeCell([
      { clusterId: "a", version: "1.0.0", state: "healthy", deployedAt: at(1) },
      { clusterId: "a", version: "1.0.0", state: "unknown", deployedAt: at(1) },
    ]);
    expect(cell).toEqual([{ version: "1.0.0", clusters: 1, healthy: 0, failing: 0, runningSince: null }]);
  });

  test("no deploy time reported: running since is unknown, not invented", () => {
    expect(summarizeCell([{ clusterId: "a", version: "1.0.0", state: "healthy", deployedAt: null }])[0]!.runningSince).toBeNull();
  });
});

const pipeline: BoardStage[] = [
  { name: "prod", rank: 30, promotion: null },
  { name: "dev", rank: 10, promotion: null },
  { name: "staging", rank: 20, promotion: { from: null, minClusters: 1, minHours: 1, noFailures: true } },
];

describe("evidenceSource", () => {
  test("the policy's source when there is one, else the previous stage (not required), none for the first", () => {
    expect(evidenceSource(pipeline, "dev")).toBeNull();
    expect(evidenceSource(pipeline, "staging")).toEqual({ from: "dev", required: true });
    expect(evidenceSource(pipeline, "prod")).toEqual({ from: "staging", required: false });
    expect(evidenceSource(pipeline, "nope")).toBeNull();
  });
});

describe("promotionSteps", () => {
  const v = (version: string, healthy = 1, failing = 0) => ({ version, clusters: 1, healthy, failing, runningSince: null });

  test("the newest healthy source version newer than what the target runs", () => {
    const steps = promotionSteps(pipeline, { dev: [v("1.3.0"), v("1.2.0")], staging: [v("1.1.0")], prod: [v("1.1.0")] });
    expect(steps).toEqual([
      { from: "dev", to: "staging", required: true, candidate: "1.3.0" },
      { from: "staging", to: "prod", required: false, candidate: null },
    ]);
  });

  test("failing or unhealthy source versions and unpromotable ones are skipped", () => {
    const steps = promotionSteps(pipeline, { dev: [v("1.4.0", 1, 1), v("1.3.0", 0), v("1.2.0")], staging: [v("1.1.0")] }, (x) => x !== "1.2.0");
    expect(steps[0]!.candidate).toBeNull();
    expect(promotionSteps(pipeline, { dev: [v("1.4.0", 1, 1), v("1.2.0")], staging: [v("1.1.0")] })[0]!.candidate).toBe("1.2.0");
  });

  test("a chart the target doesn't run has no candidate (first installs are a plan, not a promotion)", () => {
    expect(promotionSteps(pipeline, { dev: [v("1.0.0")] })[0]!.candidate).toBeNull();
  });
});

describe("verdicts", () => {
  const step = { from: "dev", to: "staging", required: true, candidate: "1.3.0" };

  test("ready when evidence is met (or not required) and nothing is frozen", () => {
    expect(stepVerdict(step, { evidenceAllowed: true, frozen: false })).toBe("ready");
    expect(stepVerdict({ ...step, required: false }, { evidenceAllowed: null, frozen: false })).toBe("ready");
  });

  test("held on missing evidence or a freeze; no candidate, no verdict", () => {
    expect(stepVerdict(step, { evidenceAllowed: false, frozen: false })).toBe("held");
    expect(stepVerdict({ ...step, required: false }, { evidenceAllowed: null, frozen: true })).toBe("held");
    expect(stepVerdict({ ...step, candidate: null }, { evidenceAllowed: true, frozen: false })).toBeNull();
  });

  test("row status and filters", () => {
    expect(rowStatus(["held", "ready"])).toBe("ready");
    expect(rowStatus(["held", null])).toBe("held");
    expect(rowStatus([null])).toBe("current");
    expect(matchesPromotionFilter({ status: "held", behind: true }, "behind")).toBe(true);
    expect(matchesPromotionFilter({ status: "held", behind: false }, "ready")).toBe(false);
    expect(matchesPromotionFilter({ status: "current", behind: false }, "all")).toBe(true);
  });

  test("idleLabel: a chart running nowhere is not deployed, not up to date", () => {
    expect(idleLabel({ behind: false, cells: [{ versions: [] }, { versions: [] }] })).toBe("not deployed");
    expect(idleLabel({ behind: false, cells: [{ versions: [] }, { versions: [{}] }] })).toBe("up to date");
    expect(idleLabel({ behind: true, cells: [{ versions: [{}] }] })).toBe("behind the catalog");
  });

  test("behindCatalog compares by SemVer", () => {
    expect(behindCatalog("1.10.0", ["1.9.0"])).toBe(true);
    expect(behindCatalog("1.10.0", ["1.10.0", "2.0.0"])).toBe(false);
    expect(behindCatalog(null, ["1.0.0"])).toBe(false);
  });
});
