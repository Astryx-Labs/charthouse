import { describe, expect, test } from "bun:test";

import { autoAdvanceAction, classifyAdvanceRefusal, isDue, newestVersion, promotionCandidate, versionsToSync } from "./automation";

describe("versionsToSync", () => {
  const index = ["1.0.0", "1.1.0", "1.2.0-rc.1", "1.2.0", "2.0.0", "0.9.0"].map((version) => ({ version }));

  test("only stable versions newer than the newest in the catalog, oldest first", () => {
    expect(versionsToSync(["1.0.0", "0.9.0"], index)).toEqual(["1.1.0", "1.2.0", "2.0.0"]);
  });

  test("an empty catalog takes the newest few", () => {
    expect(versionsToSync([], index, { max: 2 })).toEqual(["1.2.0", "2.0.0"]);
  });

  test("a range limits what is imported", () => {
    expect(versionsToSync(["1.0.0"], index, { range: "<2.0.0" })).toEqual(["1.1.0", "1.2.0"]);
  });

  test("deprecated versions are skipped", () => {
    expect(versionsToSync(["1.0.0"], [{ version: "1.1.0", deprecated: true }, { version: "1.1.1" }])).toEqual(["1.1.1"]);
  });

  test("nothing newer: nothing to import", () => {
    expect(versionsToSync(["2.0.0"], index)).toEqual([]);
  });
});

describe("promotionCandidate", () => {
  test("the newest healthy source version, when a target cluster runs something older", () => {
    expect(promotionCandidate(["1.2.0", "1.3.0"], ["1.2.0", "1.1.0"])).toBe("1.3.0");
  });

  test("null when every target is already there or ahead", () => {
    expect(promotionCandidate(["1.3.0"], ["1.3.0", "1.4.0"])).toBeNull();
    expect(promotionCandidate([], ["1.0.0"])).toBeNull();
  });

  test("newestVersion ignores non-SemVer", () => {
    expect(newestVersion(["latest", "1.0.0", "0.9.9"])).toBe("1.0.0");
  });
});

describe("autoAdvanceAction", () => {
  const base = { status: "running" as const, autoAdvance: true, autoStart: false, stoppedReason: null, failedInWave: 0 };

  test("running rollouts advance", () => {
    expect(autoAdvanceAction(base)).toEqual({ act: "advance" });
  });

  test("never starts an approved rollout unless a person set autoStart", () => {
    expect(autoAdvanceAction({ ...base, status: "approved" })).toEqual({ act: "none" });
    expect(autoAdvanceAction({ ...base, status: "approved", autoStart: true })).toEqual({ act: "start" });
  });

  test("planned rollouts wait for people", () => {
    expect(autoAdvanceAction({ ...base, status: "planned", autoStart: true })).toEqual({ act: "none" });
  });

  test("a failure stops it; once stopped it stays stopped", () => {
    expect(autoAdvanceAction({ ...base, failedInWave: 2 })).toEqual({ act: "stop", reason: "2 clusters failed in the current wave" });
    expect(autoAdvanceAction({ ...base, stoppedReason: "freeze" })).toEqual({ act: "none" });
  });

  test("paused or off: nothing", () => {
    expect(autoAdvanceAction({ ...base, status: "paused" })).toEqual({ act: "none" });
    expect(autoAdvanceAction({ ...base, autoAdvance: false })).toEqual({ act: "none" });
  });
});

describe("classifyAdvanceRefusal", () => {
  test("gate and bake time mean wait", () => {
    expect(classifyAdvanceRefusal("Wave 1 isn't through its gate: 2 clusters not healthy yet")).toBe("wait");
    expect(classifyAdvanceRefusal("Wave 1 is baking: 12 more min of the 60 min bake time before the next wave")).toBe("wait");
  });

  test("policy and freezes stop", () => {
    expect(classifyAdvanceRefusal("Wave 2 is blocked by policy: prod: frozen until …")).toBe("stop");
    expect(classifyAdvanceRefusal("That was the last wave")).toBe("finished");
  });

  test("isDue", () => {
    const now = new Date("2026-01-01T12:00:00Z");
    expect(isDue(null, 60, now)).toBe(true);
    expect(isDue(new Date("2026-01-01T11:30:00Z"), 60, now)).toBe(false);
    expect(isDue(new Date("2026-01-01T11:00:00Z"), 60, now)).toBe(true);
  });
});
