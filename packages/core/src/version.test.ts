import { describe, expect, test } from "bun:test";

import { buildVersion, normalizeVersion, versionSkew } from "./version";

describe("build version", () => {
  test("release tags are normalized; dev builds fall back to <package>-dev", () => {
    expect(normalizeVersion("v0.4.1")).toBe("0.4.1");
    expect(normalizeVersion("main")).toBeNull();
    expect(buildVersion("v0.4.1", "0.1.0")).toBe("0.4.1");
    expect(buildVersion(undefined, "0.1.0")).toBe("0.1.0-dev");
    expect(buildVersion("", "nonsense")).toBe("0.0.0-dev");
  });
});

describe("version skew", () => {
  const s = (a: string | null, h: string) => versionSkew(a, h).status;
  test("same, patch or one minor behind: not flagged", () => {
    expect(s("0.4.1", "0.4.1")).toBe("current");
    expect(s("v0.4.1", "0.4.1")).toBe("current");
    expect(s("0.4.0", "0.4.3")).toBe("behind");
    expect(s("0.3.9", "0.4.3")).toBe("behind");
    expect(versionSkew("0.3.9", "0.4.3").flagged).toBe(false);
  });
  test("more than one minor or a major behind: outdated", () => {
    expect(s("0.2.9", "0.4.0")).toBe("outdated");
    expect(s("1.9.0", "2.0.0")).toBe("outdated");
    expect(versionSkew("0.2.0", "0.4.0").flagged).toBe(true);
  });
  test("newer than the hub: ahead", () => {
    expect(s("0.4.2", "0.4.1")).toBe("ahead");
    expect(versionSkew("0.5.0", "0.4.1").flagged).toBe(true);
  });
  test("dev builds, junk and missing versions are never flagged", () => {
    for (const [a, h] of [
      ["0.1.0-dev", "0.4.0"],
      ["0.4.0", "0.0.0-dev"],
      ["test", "0.4.0"],
      [null, "0.4.0"],
      ["0.0.0", "0.4.0"],
    ] as const) {
      expect(versionSkew(a, h)).toMatchObject({ status: "unknown", flagged: false });
    }
  });
  test("release candidates compare", () => {
    expect(s("0.5.0-rc.1", "0.4.0")).toBe("ahead");
  });
});
