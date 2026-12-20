import { describe, expect, test } from "bun:test";

import { chartVersionsFromTags, newestChartVersion, parseOciChartRef, tagToVersion, versionToTag } from "./oci-chart";

describe("parseOciChartRef", () => {
  test("oci:// and scheme-less references", () => {
    for (const input of ["oci://ghcr.io/acme/charts/storefront", "ghcr.io/acme/charts/storefront", " OCI://GHCR.io/acme/charts/storefront/ "]) {
      const r = parseOciChartRef(input);
      expect(r).toEqual({
        ok: true,
        value: { host: "ghcr.io", repository: "acme/charts/storefront", chart: "storefront", sourceUrl: "oci://ghcr.io/acme/charts", ref: "oci://ghcr.io/acme/charts/storefront", tag: null },
      });
    }
  });

  test("a port, a root-level chart and a tag", () => {
    expect(parseOciChartRef("oci://localhost:5001/podinfo:6.7.0")).toEqual({
      ok: true,
      value: { host: "localhost:5001", repository: "podinfo", chart: "podinfo", sourceUrl: "oci://localhost:5001", ref: "oci://localhost:5001/podinfo", tag: "6.7.0" },
    });
    const r = parseOciChartRef("registry.example.com:8443/team/app:1.0.0_build.5");
    expect(r.ok && r.value).toMatchObject({ host: "registry.example.com:8443", repository: "team/app", tag: "1.0.0_build.5" });
  });

  test("refuses what isn't a chart reference", () => {
    for (const input of ["https://ghcr.io/acme/app", "ghcr.io", "ghcr.io/", "acme/app", "ghcr.io/Acme/App", "ghcr.io/acme/app@sha256:abc", "ghcr.io/acme//app", "ghcr.io/acme/app:bad tag", ""]) {
      expect(parseOciChartRef(input).ok).toBe(false);
    }
  });
});

describe("chart versions from tags", () => {
  test("SemVer only, newest first, + restored from _", () => {
    const versions = chartVersionsFromTags(["latest", "1.2.0", "1.10.0", "sha256-abc.sig", "1.10.0-rc.1", "2.0.0_build.7", "main", "1.2", "0.9.1"]);
    expect(versions).toEqual([
      { version: "2.0.0+build.7", tag: "2.0.0_build.7", prerelease: false },
      { version: "1.10.0", tag: "1.10.0", prerelease: false },
      { version: "1.10.0-rc.1", tag: "1.10.0-rc.1", prerelease: true },
      { version: "1.2.0", tag: "1.2.0", prerelease: false },
      { version: "0.9.1", tag: "0.9.1", prerelease: false },
    ]);
  });

  test("newest stable, else newest prerelease", () => {
    expect(newestChartVersion(chartVersionsFromTags(["2.0.0-rc.1", "1.9.0"]))?.version).toBe("1.9.0");
    expect(newestChartVersion(chartVersionsFromTags(["2.0.0-rc.1", "2.0.0-rc.2"]))?.version).toBe("2.0.0-rc.2");
    expect(newestChartVersion([])).toBeNull();
  });

  test("tag mapping round-trips", () => {
    expect(versionToTag("1.0.0+meta.1")).toBe("1.0.0_meta.1");
    expect(tagToVersion("1.0.0_meta.1")).toBe("1.0.0+meta.1");
  });
});
