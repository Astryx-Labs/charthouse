import { describe, expect, test } from "bun:test";

import { gitSourceName, isValidGitRef, normalizeChartPath, parseGitRepoUrl, shortSha, unvendoredDependencies } from "./git-source";

describe("parseGitRepoUrl", () => {
  test("https repository URLs, canonicalized", () => {
    expect(parseGitRepoUrl("https://github.com/acme/charts.git")).toEqual({ host: "github.com", segments: ["acme", "charts"], url: "https://github.com/acme/charts" });
    expect(parseGitRepoUrl(" https://gitlab.com/acme/platform/charts/ ")?.segments).toEqual(["acme", "platform", "charts"]);
    expect(parseGitRepoUrl("https://git.acme.example:8443/acme/charts")?.host).toBe("git.acme.example:8443");
  });

  test("no SSH, no http, no credentials, no traversal or hidden segments", () => {
    for (const bad of ["git@github.com:acme/charts.git", "ssh://git@github.com/acme/charts", "http://github.com/acme/charts", "https://user:pw@github.com/acme/charts", "https://github.com/acme", "https://github.com/acme/../etc", "https://github.com/.acme/charts", "file:///srv/repo"]) {
      expect(parseGitRepoUrl(bad)).toBeNull();
    }
  });
});

describe("isValidGitRef", () => {
  test("branches, tags and commits", () => {
    for (const ok of ["main", "release/1.x", "v1.2.0", "feature/foo-bar_baz", "a".repeat(40), "0123456789abcdef0123456789abcdef01234567"]) expect(isValidGitRef(ok)).toBe(true);
  });
  test("what git refuses", () => {
    for (const bad of ["", "-rf", "a..b", "a b", "a~1", "a^", "a:b", "a?", "a*", "a[b", "a\\b", "a@{1}", "@", "/main", "main/", "main.", "x.lock", "a//b", ".hidden", "a/.b", "a\nb", "x".repeat(256)]) {
      expect(isValidGitRef(bad)).toBe(false);
    }
  });
});

describe("normalizeChartPath", () => {
  test("relative to the repo root, normalized", () => {
    expect(normalizeChartPath("")).toBe("");
    expect(normalizeChartPath(".")).toBe("");
    expect(normalizeChartPath("./charts/demo/")).toBe("charts/demo");
    expect(normalizeChartPath("/charts/demo")).toBe("charts/demo");
    expect(normalizeChartPath("charts\\demo")).toBe("charts/demo");
  });
  test("nothing that climbs or hides", () => {
    for (const bad of ["..", "charts/../..", "charts//demo", "charts/.git", "a/\u0000b"]) expect(normalizeChartPath(bad)).toBeNull();
  });
});

test("source names and short SHAs", () => {
  expect(gitSourceName({ host: "github.com", segments: ["acme", "charts"] }, "charts/demo", "main")).toBe("github.com/acme/charts/charts/demo@main");
  expect(gitSourceName({ host: "github.com", segments: ["acme", "demo"] }, "", "v1")).toBe("github.com/acme/demo@v1");
  expect(shortSha("0123456789abcdef0123456789abcdef01234567")).toBe("0123456789ab");
});

test("unvendoredDependencies: by name or alias", () => {
  const deps = [
    { name: "redis", version: "18.x" },
    { name: "postgresql", version: "15.x", alias: "db" },
    { name: "common", version: "2.x" },
  ];
  expect(unvendoredDependencies(deps, [{ name: "redis" }, { name: "db" }])).toEqual(["common"]);
  expect(unvendoredDependencies(undefined, [])).toEqual([]);
});
