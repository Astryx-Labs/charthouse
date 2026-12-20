import { describe, expect, test } from "bun:test";

import { compareCrdSets, sortBySemVerDesc, type VersionCrd } from "./versions";

const manifest = (plural: string, props: Record<string, unknown>) => `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: ${plural}.example.com }
spec:
  group: example.com
  scope: Namespaced
  names: { kind: K, plural: ${plural} }
  versions:
    - name: v1
      served: true
      storage: true
      schema:
        openAPIV3Schema:
          type: object
          properties: ${JSON.stringify(props)}
`;

let n = 0;
const rev = (plural: string, props: Record<string, unknown>, digest: string): VersionCrd => ({
  revisionId: `rev-${++n}`,
  name: `${plural}.example.com`,
  kind: "K",
  subchart: null,
  templated: false,
  digest,
  manifest: manifest(plural, props),
});

describe("compareCrdSets", () => {
  test("added, changed (graded), unchanged by digest, and removed", () => {
    const before = [
      rev("keeps", { a: { type: "string" } }, "d1"),
      rev("tightens", { mode: { type: "string" } }, "d2"),
      rev("grows", { a: { type: "string" } }, "d3"),
      rev("dropped", {}, "d4"),
    ];
    const after = [
      rev("keeps", { a: { type: "string" } }, "d1"),
      rev("tightens", { mode: { type: "string", enum: ["a", "b"] } }, "d2b"),
      rev("grows", { a: { type: "string" }, b: { type: "string" } }, "d3b"),
      rev("fresh", {}, "d5"),
    ];
    const cmp = compareCrdSets(before, after);
    expect(cmp.crds.map((c) => [c.name.split(".")[0], c.status, c.severity])).toEqual([
      ["tightens", "changed", "breaking"],
      ["fresh", "added", "safe"],
      ["grows", "changed", "safe"],
      ["keeps", "unchanged", "safe"],
    ]);
    expect(cmp.removed.map((r) => r.name)).toEqual(["dropped.example.com"]);
    expect(cmp.summary).toEqual({ added: 1, changed: 2, unchanged: 1, removed: 1, breaking: 1, warning: 0, worst: "breaking" });
  });

  test("a first version: every CRD is added, nothing to grade", () => {
    const cmp = compareCrdSets(null, [rev("a", {}, "x")]);
    expect(cmp.summary).toMatchObject({ added: 1, changed: 0, removed: 0, worst: null });
  });

  test("only removals still count as a warning", () => {
    expect(compareCrdSets([rev("gone", {}, "g")], []).summary.worst).toBe("warning");
  });
});

describe("sortBySemVerDesc", () => {
  test("SemVer order, non-SemVer last", () => {
    const d = new Date();
    const rows = [{ version: "33.0.0", createdAt: d }, { version: "nightly", createdAt: d }, { version: "43.0.0", createdAt: d }, { version: "42.0.0", createdAt: d }];
    expect(sortBySemVerDesc(rows).map((r) => r.version)).toEqual(["43.0.0", "42.0.0", "33.0.0", "nightly"]);
  });
});
