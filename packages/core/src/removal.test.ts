import { describe, expect, test } from "bun:test";

import { clusterChartPaths, REMOVE_SEVERITY, removalApprovals, removalNotes, removalRollbackRows, removalState, sharedReferences, unreferenced } from "./removal";
import { requiredApprovals } from "./rollout";

describe("severity and approvals", () => {
  test("a removal is at least a warning, never safe", () => {
    expect(REMOVE_SEVERITY).toBe("warning");
  });
  test("always at least one approver besides the drafter, even where a stage needs none", () => {
    expect(removalApprovals()).toBe(requiredApprovals("warning"));
    expect(removalApprovals(0)).toBe(1);
    expect(removalApprovals(2)).toBe(2);
  });
});

describe("plan notes", () => {
  test("CRDs that stay are named; PVCs and no-undo always; one note per driver in the slice", () => {
    const notes = removalNotes({ chart: "cert-manager", crds: ["certificates.cert-manager.io", "issuers.cert-manager.io"], drivers: ["flux", "helm"] });
    expect(notes[0]).toMatch(/Helm never deletes CRDs.*certificates\.cert-manager\.io, issuers\.cert-manager\.io/);
    expect(notes[1]).toMatch(/PersistentVolumeClaims created from a StatefulSet/);
    expect(notes[2]).toMatch(/can't be undone/);
    expect(notes.some((n) => n.startsWith("Flux:") && /prune: false, so the CRDs stay/.test(n))).toBe(true);
    expect(notes.some((n) => n.startsWith("Helm and managed:") && /--wait/.test(n))).toBe(true);
    expect(notes.some((n) => n.startsWith("Argo CD:"))).toBe(false);
  });
  test("no CRDs: says so; Argo CD states what really happens without the finalizer", () => {
    const notes = removalNotes({ chart: "podinfo", crds: [], drivers: ["argocd"] });
    expect(notes[0]).toMatch(/ships none/);
    expect(notes.find((n) => n.startsWith("Argo CD:"))).toMatch(/resources-finalizer\.argocd\.argoproj\.io.*don't, so by default the Application goes and the workloads keep running/);
  });
});

describe("revert", () => {
  test("every wave of a removal is irreversible, pointing at a fresh install instead", () => {
    const rows = removalRollbackRows([{ n: 1, name: "Canary: a", clusterIds: ["a"] }], [{ clusterId: "a", name: "a", wave: 1, fromVersion: "1.0.0", driver: "helm" }]);
    expect(rows).toEqual([{ wave: 1, name: "Canary: a", clusters: ["a"], class: "irreversible", reasons: ["a: release removed (was 1.0.0)"], action: expect.stringMatching(/^Not revertable\. A removal can't be reverted.*Install where it isn't running/) }]);
  });
});

describe("completion", () => {
  const deliveredAt = new Date("2026-12-01T10:00:00Z");
  const at = (min: number) => new Date(deliveredAt.getTime() + min * 60_000);
  test("gone from the agent's report: removed", () => {
    expect(removalState({ present: false, observedAt: null, deliveredAt, direct: true })).toBe("removed");
    expect(removalState({ present: false, observedAt: null, deliveredAt, direct: false })).toBe("removed");
  });
  test("a direct uninstall still reported in a report after the timeout: stuck", () => {
    expect(removalState({ present: true, observedAt: at(16), deliveredAt, direct: true, now: at(16) })).toBe("stuck");
    // An old report (from before the deadline) isn't evidence yet.
    expect(removalState({ present: true, observedAt: at(5), deliveredAt, direct: true, now: at(30) })).toBe("waiting");
    expect(removalState({ present: true, observedAt: at(1), deliveredAt, direct: true, now: at(2) })).toBe("waiting");
  });
  test("GitOps targets wait for the merge, however long", () => {
    expect(removalState({ present: true, observedAt: at(600), deliveredAt, direct: false, now: at(600) })).toBe("waiting");
  });
});

describe("GitOps paths", () => {
  test("a cluster's own paths, under the prefix, slugged like renderDelivery", () => {
    const p = clusterChartPaths({ prefix: "/fleet/", cluster: "Prod EU", chart: "podinfo" });
    expect(p).toMatchObject({ clusterDir: "fleet/clusters/prod-eu", overlayDir: "fleet/clusters/prod-eu/podinfo", fluxFile: "fleet/clusters/prod-eu/podinfo.flux.yaml", fluxEntry: "podinfo.flux.yaml", applicationFile: "fleet/clusters/prod-eu/podinfo.application.yaml" });
  });
  test("references: version bases from overlays and Flux files, value files from Applications; other charts ignored", () => {
    expect(sharedReferences("resources:\n  - ../../../apps/podinfo/0.1.0/release\n", "podinfo")).toEqual(["apps/podinfo/0.1.0"]);
    expect(sharedReferences("path: ./fleet/apps/podinfo/0.2.0/crds\n", "podinfo")).toEqual(["apps/podinfo/0.2.0"]);
    const app = "valueFiles:\n  - $values/apps/podinfo/values/env-prod.yaml\n  - $values/apps/podinfo-extra/values/x.yaml\npath: apps/podinfo/0.2.0/crds\n";
    expect(sharedReferences(app, "podinfo")).toEqual(["apps/podinfo/0.2.0", "apps/podinfo/values/env-prod.yaml"]);
  });
  test("a shared base is deleted only when no remaining file references it", () => {
    const other = "resources:\n  - ../../../apps/podinfo/0.1.0/release\n";
    expect(unreferenced(["apps/podinfo/0.1.0"], [other], "podinfo")).toEqual([]);
    expect(unreferenced(["apps/podinfo/0.1.0", "apps/podinfo/0.2.0"], [other], "podinfo")).toEqual(["apps/podinfo/0.2.0"]);
    expect(unreferenced(["apps/podinfo/0.1.0"], [], "podinfo")).toEqual(["apps/podinfo/0.1.0"]);
  });
});
