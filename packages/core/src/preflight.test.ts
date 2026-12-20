import { describe, expect, test } from "bun:test";

import { chooseSchema, errorPath, topPaths, validationSchema } from "./preflight";

const schemaA = { type: "object", properties: { spec: { type: "object" } } };
const schemaB = { type: "object", properties: { spec: { type: "object", required: ["tls"] } } };

describe("chooseSchema", () => {
  const versions = [
    { name: "v1alpha1", served: false, storage: false, schema: { openAPIV3Schema: schemaA } },
    { name: "v1", served: true, storage: true, schema: { openAPIV3Schema: schemaB } },
  ];

  test("the object's own version when the target serves it", () => {
    expect(chooseSchema(versions, "v1")).toEqual({ version: "v1", rule: "same-version", schema: schemaB });
  });

  test("the target's storage version when it stops serving the object's version", () => {
    expect(chooseSchema(versions, "v1alpha1")).toEqual({ version: "v1", rule: "version-not-served", schema: schemaB });
    expect(chooseSchema(versions, "v0")?.rule).toBe("version-not-served");
  });

  test("no versions, no choice", () => {
    expect(chooseSchema([], "v1")).toBeNull();
  });
});

describe("validationSchema", () => {
  test("leaves metadata to the API server and doesn't mutate the input", () => {
    const input = { type: "object", required: ["metadata", "spec"], properties: { metadata: { type: "object", required: ["name"] }, spec: { type: "object" } } };
    expect(validationSchema(input)).toEqual({ type: "object", required: ["spec"], properties: { spec: { type: "object" } } });
    expect(input.properties.metadata).toBeDefined();
  });
});

describe("errorPath", () => {
  test("folds array indices and names missing properties", () => {
    expect(errorPath("/spec/rules/3/host")).toBe("spec.rules[].host");
    expect(errorPath("/spec/tls", "secretName")).toBe("spec.tls.secretName");
    expect(errorPath("", "spec")).toBe("spec");
    expect(errorPath("/spec/items/0/1")).toBe("spec.items[][]");
    expect(errorPath("/spec/a~1b~0c")).toBe("spec.a/b~c");
    expect(errorPath("")).toBe("(object)");
  });
});

describe("topPaths", () => {
  test("most frequent first, ties by path, capped", () => {
    const counts = new Map([
      ["spec.b", 2],
      ["spec.a", 2],
      ["spec.c", 9],
      ["spec.d", 1],
    ]);
    expect(topPaths(counts, 3)).toEqual([
      { path: "spec.c", count: 9 },
      { path: "spec.a", count: 2 },
      { path: "spec.b", count: 2 },
    ]);
  });
});
