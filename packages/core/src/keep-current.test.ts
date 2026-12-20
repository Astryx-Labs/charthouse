import { describe, expect, test } from "bun:test";

import {
  applyOverrideUpdates,
  detectImageAutomation,
  followAllows,
  imageOverrideUpdates,
  keepDecision,
  markerPolicies,
  pickTarget,
  readImageMarkers,
  stripImageMarkers,
  supersedeDecision,
  withImageMarkers,
} from "./keep-current";

describe("follow ranges", () => {
  test("patch stays on the minor, minor stays on the major (0.x too), any takes every newer version", () => {
    expect(followAllows("0.99.58", "0.99.63", "patch")).toBe(true);
    expect(followAllows("0.99.58", "0.100.0", "patch")).toBe(false);
    expect(followAllows("0.99.58", "0.100.0", "minor")).toBe(true);
    expect(followAllows("0.99.58", "1.0.0", "minor")).toBe(false);
    expect(followAllows("0.99.58", "1.0.0", "any")).toBe(true);
  });

  test("never older or equal", () => {
    expect(followAllows("1.2.3", "1.2.3", "any")).toBe(false);
    expect(followAllows("1.2.3", "1.2.2", "any")).toBe(false);
  });

  test("stable only, unless the running version names a prerelease of the same release", () => {
    expect(followAllows("1.2.3", "1.2.4-rc.1", "any")).toBe(false);
    expect(followAllows("1.2.4-rc.1", "1.2.4-rc.2", "patch")).toBe(true);
    expect(followAllows("1.2.4-rc.1", "1.2.4", "patch")).toBe(true);
    expect(followAllows("1.2.4-rc.1", "1.2.5-rc.1", "patch")).toBe(false);
  });

  test("pickTarget: the newest version some cluster may follow to", () => {
    expect(pickTarget(["0.99.58"], ["0.99.58", "0.99.62", "0.99.63", "0.100.0"], "patch")).toBe("0.99.63");
    expect(pickTarget(["0.99.58"], ["0.99.58", "0.99.62", "0.100.0"], "minor")).toBe("0.100.0");
    expect(pickTarget(["1.0.0"], ["1.0.0", "2.0.0-rc.1"], "any")).toBeNull();
    expect(pickTarget(["1.0.0"], ["1.0.0"], "any")).toBeNull();
  });
});

describe("propose or auto-start", () => {
  const base = { severity: "safe" as const, crdChanges: false, scan: "pass" as const };
  test("off does nothing; propose proposes", () => {
    expect(keepDecision({ ...base, mode: "off" })).toEqual({ action: "none" });
    expect(keepDecision({ ...base, mode: "propose" }).action).toBe("propose");
  });
  test("auto-start only for non-breaking, no-CRD-change, scan-passing versions", () => {
    expect(keepDecision({ ...base, mode: "auto" })).toEqual({ action: "auto", reason: "non-breaking, no CRD changes, scan policy passing" });
    expect(keepDecision({ ...base, mode: "auto", severity: "breaking", crdChanges: true })).toEqual({ action: "propose", reasons: ["breaking CRD changes always wait for a person", "CRD changes always wait for a person"] });
    expect(keepDecision({ ...base, mode: "auto", crdChanges: true }).action).toBe("propose");
    expect(keepDecision({ ...base, mode: "auto", scan: "warn" }).action).toBe("propose");
  });
  test("Argo CD and direct-driver targets never auto-start (for now): propose, with the reason", () => {
    expect(keepDecision({ ...base, mode: "auto", drivers: ["flux"] }).action).toBe("auto");
    const argo = keepDecision({ ...base, mode: "auto", drivers: ["flux", "argocd"] });
    expect(argo.action).toBe("propose");
    expect(argo.action === "propose" && argo.reasons[0]).toMatch(/Argo CD/);
    const direct = keepDecision({ ...base, mode: "auto", drivers: ["managed"] });
    expect(direct.action === "propose" && direct.reasons[0]).toMatch(/direct drivers/);
    expect(keepDecision({ ...base, mode: "auto", drivers: ["helm"] }).action).toBe("propose");
  });
  test("a blocking scan policy plans nothing", () => {
    expect(keepDecision({ ...base, mode: "auto", scan: "block" })).toEqual({ action: "none" });
  });
});

describe("supersede", () => {
  test("a newer version aborts pending (planned or approved) older plans", () => {
    expect(supersedeDecision([{ ref: "R-1", version: "1.0.1", status: "planned" }, { ref: "R-2", version: "1.0.2", status: "approved" }], "1.0.3")).toEqual({ skip: null, supersede: ["R-1", "R-2"] });
  });
  test("skips when the same or a newer version is already planned or running; never supersedes a running one", () => {
    expect(supersedeDecision([{ ref: "R-1", version: "1.0.3", status: "planned" }], "1.0.3").skip).toBe("R-1 already plans 1.0.3");
    expect(supersedeDecision([{ ref: "R-1", version: "1.0.4", status: "running" }], "1.0.3").skip).not.toBeNull();
    expect(supersedeDecision([{ ref: "R-1", version: "1.0.1", status: "running" }], "1.0.3")).toEqual({ skip: null, supersede: [] });
    expect(supersedeDecision([{ ref: "R-1", version: "1.0.1", status: "aborted" }], "1.0.3")).toEqual({ skip: null, supersede: [] });
  });
});

describe("image override updates", () => {
  const oldD = { image: { repository: "ghcr.io/acme/app", tag: "v1.0.0" }, api: { image: { tag: "v1.0.0" } }, sidecar: { image: "busybox:1.36" }, replicas: 1 };
  const newD = { image: { repository: "ghcr.io/acme/app", tag: "v1.1.0" }, api: { image: { tag: "v1.1.0" } }, sidecar: { image: "busybox:1.37" }, replicas: 1 };

  test("overrides equal to the old default move to the new default; pinned ones stay and are flagged", () => {
    const out = imageOverrideUpdates(oldD, newD, { image: { tag: "v1.0.0" }, api: { image: { tag: "v0.9-fips" } }, sidecar: { image: "busybox:1.36" }, replicas: 3 });
    expect(out.updates).toEqual([
      { path: "image.tag", from: "v1.0.0", to: "v1.1.0" },
      { path: "sidecar.image", from: "busybox:1.36", to: "busybox:1.37" },
    ]);
    expect(out.pinned).toEqual([{ path: "api.image.tag", value: "v0.9-fips", oldDefault: "v1.0.0", newDefault: "v1.1.0" }]);
  });

  test("unchanged defaults and non-image keys are ignored; already-new values aren't flagged", () => {
    expect(imageOverrideUpdates(oldD, oldD, { image: { tag: "v0.1" } })).toEqual({ updates: [], pinned: [] });
    expect(imageOverrideUpdates(oldD, newD, { image: { tag: "v1.1.0" }, replicas: 2 })).toEqual({ updates: [], pinned: [] });
  });

  test("image automation owns the tags: nothing updated, nothing flagged", () => {
    expect(imageOverrideUpdates(oldD, newD, { image: { tag: "v1.0.0" } }, { automation: true })).toEqual({ updates: [], pinned: [] });
  });

  test("apply only where the value is still the planned one", () => {
    const { values, applied } = applyOverrideUpdates({ image: { tag: "v1.0.0" }, sidecar: { image: "mine:1" } }, [
      { path: "image.tag", from: "v1.0.0", to: "v1.1.0" },
      { path: "sidecar.image", from: "busybox:1.36", to: "busybox:1.37" },
    ]);
    expect(values).toEqual({ image: { tag: "v1.1.0" }, sidecar: { image: "mine:1" } });
    expect(applied).toHaveLength(1);
  });
});

describe("Flux image automation markers", () => {
  const hr = [
    "apiVersion: helm.toolkit.fluxcd.io/v2",
    "kind: HelmRelease",
    "metadata:",
    "  name: app",
    "spec:",
    "  values:",
    "    image:",
    "      repository: ghcr.io/acme/app # {\"$imagepolicy\": \"flux-system:app:name\"}",
    "      tag: v0.99.62 # {\"$imagepolicy\": \"flux-system:app:tag\"}",
    "    api:",
    "      image:",
    "        tag: v0.99.62 # {\"$imagepolicy\": \"flux-system:app-api:tag\"}",
    "    replicas: 2 # two",
    "",
  ].join("\n");

  test("read markers under spec.values with their policy", () => {
    expect(readImageMarkers(hr)).toEqual([
      { path: "image.repository", policy: "flux-system:app:name" },
      { path: "image.tag", policy: "flux-system:app:tag" },
      { path: "api.image.tag", policy: "flux-system:app-api:tag" },
    ]);
    expect(markerPolicies(readImageMarkers(hr))).toEqual(["flux-system/app", "flux-system/app-api"]);
  });

  test("strip removes only the markers, line by line", () => {
    const out = stripImageMarkers(hr);
    expect(out).not.toContain("$imagepolicy");
    expect(out).toContain("      tag: v0.99.62\n");
    expect(out).toContain("replicas: 2 # two");
  });

  test("withImageMarkers puts them back on a rendered values patch", () => {
    const patch = "apiVersion: helm.toolkit.fluxcd.io/v2\nkind: HelmRelease\nmetadata:\n  name: app\nspec:\n  values:\n    image:\n      tag: v0.99.63\n";
    const out = withImageMarkers(patch, readImageMarkers(hr));
    expect(out).toContain('tag: v0.99.63 # {"$imagepolicy": "flux-system:app:tag"}');
    expect(withImageMarkers(patch, [])).toBe(patch);
  });
});

describe("external image automation", () => {
  test("Argo CD Image Updater: from the Application's annotations", () => {
    expect(detectImageAutomation({ managedBy: "argocd", annotations: { "argocd-image-updater.argoproj.io/image-list": "app=ghcr.io/acme/app" }, differsFromChartDefaults: null, runningImages: [], policies: null })).toEqual({
      kind: "argocd-image-updater",
      images: "app=ghcr.io/acme/app",
    });
    expect(detectImageAutomation({ managedBy: "argocd", annotations: { other: "x" }, differsFromChartDefaults: true, runningImages: [], policies: null })).toBeNull();
  });

  test("Flux: images differ from the chart defaults AND a policy for an image it runs exists", () => {
    const policies = [
      { namespace: "flux-system", name: "app", image: "ghcr.io/acme/app:v0.99.62" },
      { namespace: "flux-system", name: "other", image: "ghcr.io/acme/other:v1" },
    ];
    expect(detectImageAutomation({ managedBy: "flux", differsFromChartDefaults: true, runningImages: ["ghcr.io/acme/app:v0.99.62"], policies })).toEqual({ kind: "flux", policies: ["flux-system/app"] });
    expect(detectImageAutomation({ managedBy: "flux", differsFromChartDefaults: false, runningImages: ["ghcr.io/acme/app:v0.99.62"], policies })).toBeNull();
    expect(detectImageAutomation({ managedBy: "flux", differsFromChartDefaults: true, runningImages: ["ghcr.io/acme/third:v1"], policies })).toBeNull();
  });

  test("no policies reported (an agent without the read rules): no detection", () => {
    expect(detectImageAutomation({ managedBy: "flux", differsFromChartDefaults: true, runningImages: ["a:1"], policies: null })).toBeNull();
    expect(detectImageAutomation({ managedBy: "flux", differsFromChartDefaults: true, runningImages: ["a:1"], policies: [] })).toBeNull();
  });
});
