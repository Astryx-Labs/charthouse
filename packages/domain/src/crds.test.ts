import { describe, expect, test } from "bun:test";

import { byUpgradeOrderDesc } from "./crds";

const rev = (chart: string | null, version: string | null, importedAt: string) => ({
  createdAt: new Date(importedAt),
  chartVersion: chart && version ? { version, chart: { name: chart } } : null,
});

describe("byUpgradeOrderDesc", () => {
  test("same chart sorts by SemVer, not import time", () => {
    // 42.0.0 imported last must not become the newest revision.
    const revs = [rev("traefik", "33.0.0", "2026-12-01"), rev("traefik", "43.0.0", "2026-12-02"), rev("traefik", "42.0.0", "2026-12-03")];
    expect(revs.sort(byUpgradeOrderDesc).map((r) => r.chartVersion?.version)).toEqual(["43.0.0", "42.0.0", "33.0.0"]);
  });

  test("different charts, or no chart, fall back to import time", () => {
    const revs = [rev("a", "9.0.0", "2026-12-01"), rev("b", "1.0.0", "2026-12-03"), rev(null, null, "2026-12-02")];
    expect(revs.sort(byUpgradeOrderDesc).map((r) => r.createdAt.toISOString().slice(0, 10))).toEqual(["2026-12-03", "2026-12-02", "2026-12-01"]);
  });
});
