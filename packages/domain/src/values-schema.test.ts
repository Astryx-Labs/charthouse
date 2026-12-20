import { describe, expect, test } from "bun:test";

import { valuesSchemaProblems } from "./authoring";
import { locateLintMessage, schemaProblemsBySource } from "./draft-checks";
import { compileValuesSchema } from "./values-schema";

const schemaFor = (dialect: string | null, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ ...(dialect ? { $schema: dialect } : {}), type: "object", properties: { replicaCount: { type: "integer", minimum: 0 }, image: { type: "object", properties: { tag: { type: "string" } }, required: ["repository"] } }, ...extra });

describe("compileValuesSchema", () => {
  test.each([
    ["no $schema (draft-07)", null, "draft-07"],
    ["draft-07", "http://json-schema.org/draft-07/schema#", "draft-07"],
    ["draft-06", "http://json-schema.org/draft-06/schema#", "draft-06"],
    ["2019-09", "https://json-schema.org/draft/2019-09/schema", "2019-09"],
    ["2020-12", "https://json-schema.org/draft/2020-12/schema", "2020-12"],
  ])("%s", (_, dialect, expected) => {
    const c = compileValuesSchema(schemaFor(dialect));
    if ("error" in c) throw new Error(c.error);
    expect(c.dialect).toBe(expected);
    expect(c.warning).toBeNull();
    expect(c.validate({ replicaCount: 2, image: { repository: "x" } })).toEqual([]);
    expect(c.validate({ replicaCount: "two", image: { tag: 1 } })).toEqual([
      { pointer: "/replicaCount", message: "must be integer" },
      { pointer: "/image", message: 'missing required property "repository"' },
      { pointer: "/image/tag", message: "must be string" },
    ]);
  });

  test("2019-09 and 2020-12 keywords work in their dialects", () => {
    const s2019 = compileValuesSchema(JSON.stringify({ $schema: "https://json-schema.org/draft/2019-09/schema", type: "object", properties: { a: { type: "object" } }, unevaluatedProperties: false }));
    if ("error" in s2019) throw new Error(s2019.error);
    expect(s2019.validate({ a: {}, b: 1 })[0]!.message).toContain("unevaluated");
    const s2020 = compileValuesSchema(JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { ports: { type: "array", prefixItems: [{ type: "integer" }] } } }));
    if ("error" in s2020) throw new Error(s2020.error);
    expect(s2020.validate({ ports: ["80"] })).toEqual([{ pointer: "/ports/0", message: "must be integer" }]);
  });

  test("draft-04 is validated as draft-07 with a warning; formats aren't asserted; broken schemas are errors", () => {
    const d4 = compileValuesSchema(schemaFor("http://json-schema.org/draft-04/schema#"));
    if ("error" in d4) throw new Error(d4.error);
    expect(d4.warning).toContain("validated as draft-07");
    expect(d4.validate({ replicaCount: "x", image: { repository: "r" } }).length).toBe(1);
    const fmt = compileValuesSchema(JSON.stringify({ type: "object", properties: { url: { type: "string", format: "uri-reference-strange" } } }));
    expect("error" in fmt).toBe(false);
    expect(compileValuesSchema("{ nope")).toEqual({ error: expect.stringContaining("Not valid JSON") });
    expect(compileValuesSchema(JSON.stringify({ type: "nonsense" }))).toEqual({ error: expect.stringContaining("can't be used") });
  });
});

describe("valuesSchemaProblems (draft lint)", () => {
  test("errors name the value and its line in values.yaml", () => {
    const values = "replicaCount: two\nimage:\n  tag: 1\n";
    expect(valuesSchemaProblems(values, schemaFor(null))).toEqual([
      { path: "values.yaml", severity: "error", message: "replicaCount: must be integer", line: 1, source: "schema" },
      { path: "values.yaml", severity: "error", message: 'image: missing required property "repository"', line: 2, source: "schema" },
      { path: "values.yaml", severity: "error", message: "image.tag: must be string", line: 3, source: "schema" },
    ]);
    expect(valuesSchemaProblems(values, undefined)).toEqual([]);
    expect(valuesSchemaProblems("a: [", schemaFor(null))).toEqual([]);
    expect(valuesSchemaProblems("", "{")[0]).toMatchObject({ path: "values.schema.json", severity: "error" });
  });
});

describe("schemaProblemsBySource (draft render)", () => {
  test("an error is attributed to the layer that introduced it", () => {
    const out = schemaProblemsBySource(schemaFor(null), "replicaCount: 1\nimage: { repository: r }\n", { replicaCount: 1, image: { repository: "r" } }, [
      { label: "environment prod", values: { replicaCount: "many" } },
      { label: "cluster prod-a", values: { replicaCount: "many", image: { tag: 2 } } },
    ]);
    expect(out).toEqual([
      { source: "environment prod", path: "replicaCount", message: "must be integer", line: null },
      { source: "cluster prod-a", path: "image.tag", message: "must be string", line: null },
    ]);
  });
});

describe("locateLintMessage", () => {
  test("template errors point at the draft file and line", () => {
    expect(locateLintMessage("demo", { severity: "error", path: "templates/", message: 'demo/templates/cm.yaml:6:15\n  executing "demo/templates/cm.yaml" at <.Values.missing.x>:\n    nil pointer' })).toMatchObject({ path: "templates/cm.yaml", line: 6 });
    expect(locateLintMessage("demo", { severity: "info", path: "Chart.yaml", message: "icon is recommended" })).toEqual({ severity: "info", path: "Chart.yaml", message: "icon is recommended", line: null });
  });
});
