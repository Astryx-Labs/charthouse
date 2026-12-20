import { describe, expect, test } from "bun:test";

import { parse } from "yaml";

import { parseChartYaml } from "./chart";
import { extractCrds } from "./crd";
import { scaffoldChart, type ChartTemplate } from "./scaffold";

describe("scaffoldChart", () => {
  const templates: ChartTemplate[] = ["web", "worker", "cron", "operator", "library", "blank"];

  test.each(templates)("%s: valid Chart.yaml, values parse, schema is JSON", (template) => {
    const s = scaffoldChart({ template, name: "billing-api", appVersion: "1.2.3" });
    const chart = parseChartYaml(s.chartYaml);
    expect(chart.problems).toEqual([]);
    expect(chart.chart).toMatchObject({ name: "billing-api", version: "0.1.0", type: template === "library" ? "library" : "application" });
    expect(() => parse(s.valuesYaml)).not.toThrow();
    const schema = s.files.find((f) => f.path === "values.schema.json");
    if (template !== "library" && template !== "blank") expect(() => JSON.parse(schema!.content)).not.toThrow();
  });

  test("blank template: only Chart.yaml and an empty values.yaml, nothing else", () => {
    const s = scaffoldChart({ template: "blank", name: "from-scratch", description: "Designed by hand", appVersion: "2.0.0" });
    expect(s.files).toEqual([]);
    expect(parse(s.valuesYaml)).toBeNull();
    expect(parseChartYaml(s.chartYaml).chart).toMatchObject({ name: "from-scratch", type: "application", appVersion: "2.0.0", description: "Designed by hand" });
  });

  test("web template: the chosen extras, and the values each one reads", () => {
    const s = scaffoldChart({ template: "web", name: "web", include: ["httproute", "servicemonitor"], port: 9000 });
    const paths = s.files.map((f) => f.path);
    expect(paths).toContain("templates/httproute.yaml");
    expect(paths).toContain("templates/servicemonitor.yaml");
    expect(paths).not.toContain("templates/hpa.yaml");
    const values = parse(s.valuesYaml);
    expect(values.service.port).toBe(9000);
    expect(values.httpRoute.enabled).toBe(true);
    expect(values.autoscaling).toBeUndefined();
  });

  test("operator template ships a CRD Charthouse can track", () => {
    const s = scaffoldChart({ template: "operator", name: "widget-operator" });
    const crd = s.files.find((f) => f.path.startsWith("crds/"))!;
    expect(extractCrds(crd.content).crds.map((c) => c.name)).toEqual(["widgets.example.com"]);
  });

  test("rejects names Helm wouldn't accept", () => {
    expect(() => scaffoldChart({ template: "web", name: "Billing_API" })).toThrow();
  });
});
