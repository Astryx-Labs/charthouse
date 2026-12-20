import { describe, expect, test } from "bun:test";

import { countUniqueCves, uniqueCves } from "./cve-counts";
import { formatDuration, formatHours, plural, relativeTime } from "./format";

describe("plural", () => {
  test("singular only for exactly one", () => {
    expect(plural(1, "cluster")).toBe("1 cluster");
    expect(plural(0, "cluster")).toBe("0 clusters");
    expect(plural(2, "policy", "policies")).toBe("2 policies");
    expect(plural(1204, "image")).toBe("1,204 images");
  });
});

describe("formatDuration", () => {
  test("one format from seconds to days", () => {
    expect(formatDuration(0)).toBe("<1 min");
    expect(formatDuration(59_000)).toBe("<1 min");
    expect(formatDuration(2 * 60_000)).toBe("2 min");
    expect(formatDuration(59 * 60_000)).toBe("59 min");
    expect(formatDuration(90 * 60_000)).toBe("1.5 h");
    expect(formatDuration(2 * 3_600_000)).toBe("2 h");
    expect(formatDuration(23.5 * 3_600_000)).toBe("23.5 h");
    expect(formatDuration(36 * 3_600_000)).toBe("1.5 d");
    expect(formatDuration(3 * 86_400_000)).toBe("3 d");
    expect(formatDuration(12.4 * 86_400_000)).toBe("12 d");
  });
  test("bad input reads as under a minute", () => {
    expect(formatDuration(-5)).toBe("<1 min");
    expect(formatDuration(Number.NaN)).toBe("<1 min");
  });
  test("hours: delivery metrics' 0.03 h is <1 min / 2 min, never 0.0 h", () => {
    expect(formatHours(0.004)).toBe("<1 min");
    expect(formatHours(2 / 60)).toBe("2 min");
    expect(formatHours(1.5)).toBe("1.5 h");
  });
});

describe("relativeTime", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  test("past and future", () => {
    expect(relativeTime("2026-12-04T11:59:40Z", now)).toBe("just now");
    expect(relativeTime("2026-12-04T11:55:00Z", now)).toBe("5 min ago");
    expect(relativeTime(new Date("2026-12-01T12:00:00Z"), now)).toBe("3 d ago");
    expect(relativeTime("2026-12-04T12:05:00Z", now)).toBe("in 5 min");
    expect(relativeTime("not a date", now)).toBe("unknown");
  });
});

describe("unique CVE counts", () => {
  test("a CVE in two packages, images or releases counts once, at its worst severity", () => {
    const findings = [
      { cve: "CVE-1", severity: "medium" as const },
      { cve: "CVE-1", severity: "critical" as const },
      { cve: "CVE-2", severity: "high" as const, kev: true },
      { cve: "CVE-2", severity: "high" as const },
      { cve: "CVE-3", severity: "unknown" as const },
    ];
    expect(countUniqueCves(findings)).toEqual({ kev: 1, critical: 1, high: 1, medium: 0, low: 0, total: 3 });
    expect(uniqueCves(findings).get("CVE-1")).toEqual({ severity: "critical", kev: false });
  });
  test("a scope's count is the union of its parts, not their sum", () => {
    const releaseA = [{ cve: "CVE-1", severity: "critical" as const }];
    const releaseB = [{ cve: "CVE-1", severity: "critical" as const }, { cve: "CVE-9", severity: "critical" as const }];
    expect(countUniqueCves([...releaseA, ...releaseB]).critical).toBe(2);
  });
});
