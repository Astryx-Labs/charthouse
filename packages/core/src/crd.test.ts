import { describe, expect, test } from "bun:test";

import { diffCrd, extractCrds, type Crd } from "./crd";

const widgetV1 = `
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: widgets.example.com
spec:
  group: example.com
  scope: Namespaced
  names: { kind: Widget, plural: widgets, singular: widget }
  versions:
    - name: v1
      served: true
      storage: true
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              properties:
                size: { type: integer }
                color: { type: string, enum: [red, blue] }
---
apiVersion: v1
kind: ConfigMap
metadata: { name: not-a-crd }
---
`;

function one(source: string): Crd {
  const { crds, errors } = extractCrds(source);
  expect(errors).toEqual([]);
  expect(crds).toHaveLength(1);
  return crds[0]!;
}

describe("extractCrds", () => {
  test("finds CRDs and skips other objects and empty documents", () => {
    const crd = one(widgetV1);
    expect(crd).toMatchObject({ name: "widgets.example.com", group: "example.com", kind: "Widget", plural: "widgets", scope: "Namespaced" });
    expect(crd.versions.map((v) => v.name)).toEqual(["v1"]);
  });

  test("rejects v1beta1 CRDs", () => {
    const { crds, errors } = extractCrds(widgetV1.replace("apiextensions.k8s.io/v1", "apiextensions.k8s.io/v1beta1"));
    expect(crds).toHaveLength(0);
    expect(errors[0]).toContain("removed in Kubernetes 1.22");
  });
});

describe("diffCrd", () => {
  const before = one(widgetV1);

  test("a new CRD is safe", () => {
    expect(diffCrd(null, before).severity).toBe("safe");
  });

  test("identical CRDs have no changes", () => {
    expect(diffCrd(before, one(widgetV1)).changes).toEqual([]);
  });

  test("an added optional field is safe", () => {
    const after = one(widgetV1.replace("size: { type: integer }", "size: { type: integer }\n                label: { type: string }"));
    const diff = diffCrd(before, after);
    expect(diff.severity).toBe("safe");
    expect(diff.changes).toEqual([{ severity: "safe", path: "v1:.spec.label", message: "field added" }]);
  });

  test("removed fields, type changes and enum narrowing are breaking", () => {
    const after = one(
      widgetV1.replace("size: { type: integer }", "size: { type: string }").replace("enum: [red, blue]", "enum: [red]"),
    );
    const diff = diffCrd(before, after);
    expect(diff.severity).toBe("breaking");
    expect(diff.changes.map((c) => c.path)).toEqual(["v1:.spec.size", "v1:.spec.color"]);
  });

  test("adding a version and moving storage is a warning", () => {
    const after = one(
      widgetV1
        .replace("storage: true", "storage: false")
        .replace("    - name: v1\n", "    - name: v2\n      served: true\n      storage: true\n    - name: v1\n"),
    );
    const diff = diffCrd(before, after);
    expect(diff.severity).toBe("warning");
    expect(diff.changes.some((c) => c.path === "storage")).toBe(true);
    expect(diff.changes.some((c) => c.message === "version v2 added")).toBe(true);
  });
});

describe("diffCrd: tightened validation, CEL, defaults, pruning, conversion", () => {
  const base = () => one(widgetV1);
  const withSize = (size: string) => one(widgetV1.replace("size: { type: integer }", () => `size: ${size}`));
  const withColor = (color: string) => one(widgetV1.replace("color: { type: string, enum: [red, blue] }", () => `color: ${color}`));
  const changesFor = (beforeSize: string, afterSize: string) => diffCrd(withSize(beforeSize), withSize(afterSize)).changes;

  test("tightened bounds are warnings that say only violating objects break", () => {
    const changes = changesFor("{ type: integer, minimum: 0, maximum: 10 }", "{ type: integer, minimum: 1, maximum: 5 }");
    expect(changes.map((c) => [c.severity, c.path])).toEqual([
      ["warning", "v1:.spec.size"],
      ["warning", "v1:.spec.size"],
    ]);
    expect(changes[0]!.message).toContain("minimum tightened 0 → 1");
    expect(changes[0]!.message).toContain("only existing objects that violate it break");
    expect(changes[1]!.message).toContain("maximum tightened 10 → 5");
  });

  test("loosened bounds are not reported", () => {
    expect(changesFor("{ type: integer, minimum: 1, maximum: 5 }", "{ type: integer, minimum: 0, maximum: 10 }")).toEqual([]);
  });

  test("added length and item limits and exclusive bounds are warnings", () => {
    const strings = diffCrd(withColor("{ type: string }"), withColor("{ type: string, maxLength: 8, minLength: 2 }")).changes;
    expect(strings.map((c) => c.message.split(":")[0])).toEqual(["minLength 2 added", "maxLength 8 added"]);
    expect(changesFor("{ type: integer, minimum: 0 }", "{ type: integer, minimum: 0, exclusiveMinimum: true }")[0]!.message).toContain("exclusiveMinimum turned on");
    const arr = (extra: string) => withSize(`{ type: array, items: { type: string }${extra} }`);
    expect(diffCrd(arr(", maxItems: 10"), arr(", maxItems: 3")).changes).toEqual([{ severity: "warning", path: "v1:.spec.size", message: expect.stringContaining("maxItems tightened 10 → 3") }]);
  });

  test("pattern and format added or changed are warnings", () => {
    expect(diffCrd(withColor("{ type: string }"), withColor("{ type: string, pattern: '^[a-z]+$' }")).changes[0]).toMatchObject({ severity: "warning", path: "v1:.spec.color" });
    expect(diffCrd(withColor("{ type: string, pattern: '^[a-z]+$' }"), withColor("{ type: string, pattern: '^[a-z]{1,8}$' }")).changes[0]!.message).toContain("pattern changed");
    expect(diffCrd(withColor("{ type: string }"), withColor("{ type: string, format: date-time }")).changes[0]!.message).toContain("format added (date-time)");
    expect(diffCrd(withColor("{ type: string, format: date-time }"), withColor("{ type: string, format: date-time }")).changes).toEqual([]);
  });

  test("CEL rules added or changed are warnings that mention ratcheting", () => {
    const changes = changesFor("{ type: integer }", "{ type: integer, x-kubernetes-validations: [{ rule: 'self >= 0', message: 'no negatives' }] }");
    expect(changes).toHaveLength(1);
    expect(changes[0]!.severity).toBe("warning");
    expect(changes[0]!.message).toContain("self >= 0");
    expect(changes[0]!.message).toContain("1.30+ ratchets");
    expect(changesFor("{ type: integer, x-kubernetes-validations: [{ rule: 'self >= 0' }] }", "{ type: integer, x-kubernetes-validations: [{ rule: 'self >= 1' }] }")[0]!.message).toContain("added or changed");
    expect(changesFor("{ type: integer, x-kubernetes-validations: [{ rule: 'self >= 0' }] }", "{ type: integer }")).toEqual([]);
  });

  test("a default added or changed is a behavior-change warning", () => {
    expect(changesFor("{ type: integer }", "{ type: integer, default: 3 }")[0]).toMatchObject({ severity: "warning", message: expect.stringContaining("default 3 added") });
    expect(changesFor("{ type: integer, default: 3 }", "{ type: integer, default: 5 }")[0]!.message).toContain("default changed 3 → 5");
    expect(changesFor("{ type: integer, default: 3 }", "{ type: integer, default: 3 }")).toEqual([]);
  });

  test("turning off x-kubernetes-preserve-unknown-fields is breaking (pruning)", () => {
    const loose = one(widgetV1.replace("            spec:\n              type: object\n", "            spec:\n              type: object\n              x-kubernetes-preserve-unknown-fields: true\n"));
    const diff = diffCrd(loose, base());
    expect(diff.severity).toBe("breaking");
    expect(diff.changes[0]).toMatchObject({ path: "v1:.spec", message: expect.stringContaining("prune") });
  });

  test("nullable true → false is a warning", () => {
    expect(changesFor("{ type: integer, nullable: true }", "{ type: integer }")[0]).toMatchObject({ severity: "warning", message: expect.stringContaining("no longer nullable") });
  });

  const twoVersions = (betaSchema: string, conversion = "") =>
    one(widgetV1.replace("  versions:\n", `${conversion}  versions:\n    - name: v1beta1\n      served: true\n      storage: false\n      schema:\n        openAPIV3Schema: ${betaSchema}\n`));

  test("served versions with different schemas and strategy None warn about lossy round-trips", () => {
    const conv = diffCrd(base(), twoVersions("{ type: object }")).changes.find((c) => c.path === "spec.conversion");
    expect(conv).toMatchObject({ severity: "warning", message: expect.stringContaining("conversion strategy is None") });
    expect(diffCrd(twoVersions("{ type: object }"), twoVersions("{ type: object }")).changes).toEqual([]);
  });

  test("a Webhook conversion strategy says the Service must exist first", () => {
    const webhook = "  conversion:\n    strategy: Webhook\n    webhook: { conversionReviewVersions: [v1], clientConfig: { service: { name: widgets-webhook, namespace: default } } }\n";
    const diff = diffCrd(twoVersions("{ type: object }"), twoVersions("{ type: object }", webhook));
    expect(diff.changes).toEqual([{ severity: "warning", path: "spec.conversion", message: expect.stringContaining("webhook Service must exist before the CRD is applied") }]);
  });
});
