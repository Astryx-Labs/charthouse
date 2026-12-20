import { describe, expect, test } from "bun:test";
import { parse } from "yaml";

import { fluxIndexEntryOf, mergeFluxIndex } from "./flux-index";

const resources = (yaml: string) => (parse(yaml) as { resources: string[] }).resources;

describe("mergeFluxIndex", () => {
  test("creates a new index", () => {
    const out = mergeFluxIndex(null, ["podinfo.flux.yaml"]);
    expect(parse(out)).toEqual({ apiVersion: "kustomize.config.k8s.io/v1beta1", kind: "Kustomization", resources: ["podinfo.flux.yaml"] });
  });

  test("treats an empty file as no index", () => {
    expect(resources(mergeFluxIndex("  \n", ["a.flux.yaml"]))).toEqual(["a.flux.yaml"]);
  });

  test("adds to an existing index without dropping other charts", () => {
    const one = mergeFluxIndex(null, ["podinfo.flux.yaml"]);
    expect(resources(mergeFluxIndex(one, ["cert-manager.flux.yaml"]))).toEqual(["cert-manager.flux.yaml", "podinfo.flux.yaml"]);
  });

  test("is idempotent", () => {
    const once = mergeFluxIndex(null, ["b.flux.yaml", "a.flux.yaml"]);
    expect(mergeFluxIndex(once, ["a.flux.yaml"])).toBe(once);
    expect(mergeFluxIndex(once, ["a.flux.yaml", "a.flux.yaml"])).toBe(once);
  });

  test("keeps hand-added entries, other fields and comments", () => {
    const hand = [
      "# Managed by Charthouse, plus our extras",
      "apiVersion: kustomize.config.k8s.io/v1beta1",
      "kind: Kustomization",
      "commonLabels:",
      "  team: platform",
      "resources:",
      "  - monitoring/",
      "  - podinfo.flux.yaml",
      "  - ../shared/policies.yaml",
      "",
    ].join("\n");
    const out = mergeFluxIndex(hand, ["zz.flux.yaml", "podinfo.flux.yaml"]);
    expect(out).toContain("# Managed by Charthouse, plus our extras");
    const doc = parse(out) as Record<string, unknown>;
    expect(doc.commonLabels).toEqual({ team: "platform" });
    expect(doc.resources).toEqual(["../shared/policies.yaml", "monitoring/", "podinfo.flux.yaml", "zz.flux.yaml"]);
  });

  test("sorts and de-duplicates", () => {
    const messy = "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - c.flux.yaml\n  - a.flux.yaml\n  - c.flux.yaml\n";
    expect(resources(mergeFluxIndex(messy, ["b.flux.yaml"]))).toEqual(["a.flux.yaml", "b.flux.yaml", "c.flux.yaml"]);
  });

  test("removes entries, keeping the rest", () => {
    const two = mergeFluxIndex(null, ["a.flux.yaml", "b.flux.yaml"]);
    expect(resources(mergeFluxIndex(two, [], ["a.flux.yaml"]))).toEqual(["b.flux.yaml"]);
  });

  test("fills in resources when the file has none", () => {
    expect(resources(mergeFluxIndex("apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\n", ["a.flux.yaml"]))).toEqual(["a.flux.yaml"]);
  });

  test("rejects path traversal and anything but <chart>.flux.yaml names", () => {
    for (const bad of ["../a.flux.yaml", "x/a.flux.yaml", "/etc/a.flux.yaml", "a..flux.yaml", "a.yaml", "", "podinfo"]) {
      expect(() => mergeFluxIndex(null, [bad])).toThrow();
      expect(() => mergeFluxIndex(null, [], [bad])).toThrow();
    }
  });

  test("refuses an index it can't merge", () => {
    expect(() => mergeFluxIndex("- just\n- a list\n", ["a.flux.yaml"])).toThrow();
    expect(() => mergeFluxIndex("resources: nope\n", ["a.flux.yaml"])).toThrow();
    expect(() => mergeFluxIndex("resources: [\n", ["a.flux.yaml"])).toThrow();
  });
});

describe("fluxIndexEntryOf", () => {
  test("finds .flux.yaml files directly under clusters/<cluster>", () => {
    expect(fluxIndexEntryOf("clusters/prod-eu/podinfo.flux.yaml")).toEqual({ dir: "clusters/prod-eu", entry: "podinfo.flux.yaml" });
    expect(fluxIndexEntryOf("gitops/clusters/prod-eu/podinfo.flux.yaml", "gitops")).toEqual({ dir: "gitops/clusters/prod-eu", entry: "podinfo.flux.yaml" });
    expect(fluxIndexEntryOf("a/b/clusters/x/p.flux.yaml", "/a/b/")).toEqual({ dir: "a/b/clusters/x", entry: "p.flux.yaml" });
  });

  test("ignores overlays, other files and other prefixes", () => {
    expect(fluxIndexEntryOf("clusters/prod/podinfo/kustomization.yaml")).toBeNull();
    expect(fluxIndexEntryOf("clusters/prod/podinfo.application.yaml")).toBeNull();
    expect(fluxIndexEntryOf("apps/podinfo/1.0.0/release/helmrelease.yaml")).toBeNull();
    expect(fluxIndexEntryOf("other/clusters/prod/podinfo.flux.yaml", "gitops")).toBeNull();
    expect(fluxIndexEntryOf("clusters/prod/kustomization.yaml")).toBeNull();
  });
});
