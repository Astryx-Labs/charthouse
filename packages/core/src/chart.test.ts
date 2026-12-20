import { describe, expect, test } from "bun:test";

import { chartFileRole, parseChartYaml, validateChartMetadata } from "./chart";
import { bumpSemVer, sortVersionsDesc } from "./semver";

describe("parseChartYaml", () => {
  test("accepts a valid v2 chart and stringifies a numeric appVersion", () => {
    const { chart, problems } = parseChartYaml("apiVersion: v2\nname: my-app\nversion: 1.2.3\nappVersion: 1.10\n");
    expect(chart).toMatchObject({ name: "my-app", version: "1.2.3", appVersion: "1.1" });
    expect(problems).toEqual([{ field: "appVersion", message: "appVersion should be a quoted string" }]);
  });

  test("rejects a bad name and a non-SemVer version", () => {
    const { chart, problems } = parseChartYaml("apiVersion: v2\nname: My_App\nversion: latest\n");
    expect(chart).toBeNull();
    expect(problems.map((p) => p.field)).toEqual(["name", "version"]);
  });
});

describe("semver", () => {
  test("bumps", () => {
    expect(bumpSemVer("1.2.3", "patch")).toBe("1.2.4");
    expect(bumpSemVer("1.2.3", "minor")).toBe("1.3.0");
    expect(bumpSemVer("1.2.3", "major")).toBe("2.0.0");
    expect(bumpSemVer("1.3.0-rc.1", "minor")).toBe("1.3.0");
  });

  test("sorts newest first with prereleases below their release", () => {
    expect(sortVersionsDesc(["1.0.0", "1.10.0", "1.2.0", "1.10.0-rc.1", "junk"])).toEqual(["1.10.0", "1.10.0-rc.1", "1.2.0", "1.0.0", "junk"]);
  });
});

describe("chartFileRole", () => {
  test.each([
    ["Chart.yaml", "chart"],
    ["values.yaml", "values"],
    ["crds/widgets.yaml", "crd"],
    ["templates/deployment.yaml", "template"],
    ["templates/_helpers.tpl", "helper"],
    ["templates/NOTES.txt", "notes"],
    ["templates/tests/test-connection.yaml", "test"],
    ["charts/redis-18.0.0.tgz", "subchart"],
    ["README.md", "other"],
  ])("%s → %s", (path, role) => {
    expect(chartFileRole(path)).toBe(role as ReturnType<typeof chartFileRole>);
  });
});

describe("chart names", () => {
  const meta = (name: string) => validateChartMetadata({ apiVersion: "v2", name, version: "1.0.0" }).problems.filter((p) => p.field === "name");
  test("a leading digit is allowed, as Helm allows it (2048-game)", () => {
    expect(meta("2048-game")).toEqual([]);
    expect(meta("storefront")).toEqual([]);
    expect(meta("fips-nginx-ingress")).toEqual([]);
  });
  test("uppercase, underscores, and a leading or trailing dash are refused", () => {
    for (const bad of ["Traefik", "my_chart", "-chart", "chart-", "a b"]) expect(meta(bad)).toHaveLength(1);
  });
});
