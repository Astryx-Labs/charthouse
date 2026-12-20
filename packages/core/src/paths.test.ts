import { describe, expect, test } from "bun:test";

import { findUpgradePath, type PathVersion } from "./paths";

const crd = (served: string[], storage: string) => [{ name: "widgets.example.com", served, storage }];

// 33 stores v1alpha1; 36 and 38.2 serve both; 38.2 and 40 store v1; 43 serves only v1.
const catalog: PathVersion[] = [
  { version: "43.0.0", crds: crd(["v1"], "v1") },
  { version: "33.0.0", crds: crd(["v1alpha1"], "v1alpha1") },
  { version: "36.0.0", crds: crd(["v1alpha1", "v1"], "v1") },
  { version: "38.2.0", crds: crd(["v1alpha1", "v1"], "v1") },
  { version: "40.0.0", crds: crd(["v1"], "v1") },
  { version: "not-semver", crds: crd(["v1alpha1", "v1"], "v1") },
];

describe("findUpgradePath", () => {
  test("goes straight to the target when every stored version stays served", () => {
    const path = findUpgradePath({ versions: catalog, from: "38.2.0", storedVersions: { "widgets.example.com": ["v1"] }, to: "43.0.0" });
    expect(path.ok).toBe(true);
    expect(path.steps).toEqual([{ kind: "upgrade", from: "38.2.0", to: "43.0.0", severity: "breaking", reason: expect.stringContaining("still serves every stored version") }]);
    expect(path.summary).toBe("38.2.0 → 43.0.0");
  });

  test("inserts a storage migration at the last version serving both", () => {
    const path = findUpgradePath({ versions: catalog, from: "33.0.0", storedVersions: { "widgets.example.com": ["v1alpha1"] }, to: "43.0.0" });
    expect(path.ok).toBe(true);
    expect(path.summary).toBe("33.0.0 → 38.2.0 → migrate storage → 43.0.0");
    expect(path.steps.map((s) => s.kind)).toEqual(["upgrade", "migrate", "upgrade"]);
    expect(path.steps[0]!.reason).toBe("38.2.0 is the last version that serves both v1 and v1alpha1 for widgets.example.com");
    expect(path.steps[1]).toMatchObject({ kind: "migrate", version: "38.2.0", crds: [{ crd: "widgets.example.com", from: ["v1", "v1alpha1"], to: "v1" }] });
    expect(path.steps[1]!.reason).toContain("drop v1alpha1 from status.storedVersions");
    expect(path.steps[1]!.reason).toContain("Can't be undone");
    expect(path).toMatchObject({ hops: 2, migrations: 1 });
  });

  test("migrates in place when the current version already stores the new version", () => {
    const path = findUpgradePath({ versions: catalog, from: "36.0.0", storedVersions: { "widgets.example.com": ["v1alpha1", "v1"] }, to: "43.0.0" });
    expect(path.summary).toBe("36.0.0 → migrate storage → 43.0.0");
  });

  test("prefers fewer breaking hops over fewer hops", () => {
    const versions: PathVersion[] = [
      { version: "1.0.0", crds: crd(["v1"], "v1") },
      { version: "1.5.0", crds: crd(["v1"], "v1") },
      { version: "2.0.0", crds: crd(["v1"], "v1") },
    ];
    const severity = (from: string, to: string) => (from === "1.0.0" && to === "2.0.0" ? "breaking" : "safe");
    const path = findUpgradePath({ versions, from: "1.0.0", storedVersions: { "widgets.example.com": ["v1"] }, to: "2.0.0", severity });
    expect(path.summary).toBe("1.0.0 → 1.5.0 → 2.0.0");
    expect(path.breakingHops).toBe(0);
  });

  test("reports no safe path with the blocking CRD and version", () => {
    const versions = catalog.filter((v) => v.version !== "36.0.0" && v.version !== "38.2.0" && v.version !== "not-semver");
    const path = findUpgradePath({ versions, from: "33.0.0", storedVersions: { "widgets.example.com": ["v1alpha1"] }, to: "43.0.0" });
    expect(path.ok).toBe(false);
    expect(path.blocking).toMatchObject({ crd: "widgets.example.com", version: "v1alpha1" });
    expect(path.summary).toContain("no safe path");
  });

  test("uses live CRDs when the current version isn't in the catalog", () => {
    const path = findUpgradePath({
      versions: catalog,
      from: "34.0.0",
      fromCrds: crd(["v1alpha1"], "v1alpha1"),
      storedVersions: { "widgets.example.com": ["v1alpha1"] },
      to: "43.0.0",
    });
    expect(path.summary).toBe("34.0.0 → 38.2.0 → migrate storage → 43.0.0");
  });

  test("CRDs new to the chart and stored versions of CRDs a version doesn't ship don't block", () => {
    const versions: PathVersion[] = [
      { version: "1.0.0", crds: [] },
      { version: "2.0.0", crds: crd(["v1"], "v1") },
    ];
    const path = findUpgradePath({ versions, from: "1.0.0", storedVersions: { "gadgets.example.com": ["v1beta1"] }, to: "2.0.0" });
    expect(path.ok).toBe(true);
    expect(path.steps[0]!.reason).toBe("no stored CRD versions to keep served");
  });

  test("refuses downgrades and unknown targets", () => {
    expect(findUpgradePath({ versions: catalog, from: "43.0.0", storedVersions: {}, to: "38.2.0" }).ok).toBe(false);
    expect(findUpgradePath({ versions: catalog, from: "33.0.0", storedVersions: {}, to: "99.0.0" }).summary).toContain("isn't in the catalog");
    expect(findUpgradePath({ versions: catalog, from: "43.0.0", storedVersions: {}, to: "43.0.0" })).toMatchObject({ ok: true, steps: [] });
  });
});
