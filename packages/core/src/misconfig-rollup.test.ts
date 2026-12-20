import { describe, expect, test } from "bun:test";

import { MISCONFIG_SEVERITY } from "./misconfig";
import { MISCONFIG_RULES, misconfigRuleTitle, misconfigTotals, rollupMisconfigurations, type RolledFinding, type RollupInput } from "./misconfig-rollup";

const f = (rule: string, name = "web", container: string | null = "app"): RolledFinding => ({
  rule,
  severity: "medium",
  message: `${rule} in ${name}`,
  object: { apiVersion: "apps/v1", kind: "Deployment", name, namespace: "web" },
  container,
  fix: "x",
});
const rel = (name: string, clusterId = "k1") => ({ clusterId, cluster: "prod", managedBy: "flux" as const, namespace: name, name, chart: name, version: "1.0.0" });

test("every rule has a title and a reason", () => {
  for (const rule of Object.keys(MISCONFIG_SEVERITY) as (keyof typeof MISCONFIG_RULES)[]) {
    expect(MISCONFIG_RULES[rule].title.length).toBeGreaterThan(3);
    expect(MISCONFIG_RULES[rule].why.length).toBeGreaterThan(10);
  }
  expect(misconfigRuleTitle("privileged")).toBe("Privileged container");
  expect(misconfigRuleTitle("made-up")).toBe("made-up");
});

describe("rollupMisconfigurations", () => {
  const inputs: RollupInput[] = [
    // Defaults fail run-as-root; your values add missing memory limits.
    { release: rel("web"), defaults: [f("run-as-root")], deployed: [f("run-as-root"), f("no-memory-limit"), f("no-memory-limit", "web-worker")] },
    // Same chart on another cluster, not rendered with your values.
    { release: rel("web", "k2"), defaults: [f("run-as-root"), f("privileged")], deployed: null },
    // Not checked at all (chart not imported).
    { release: rel("cilium"), defaults: null, deployed: null },
    // Rendered with your values, defaults unknown.
    { release: rel("api"), defaults: null, deployed: [f("no-memory-limit", "api")] },
  ];

  test("defaults: grouped by rule, severity from the rule, fix in the chart", () => {
    const r = rollupMisconfigurations(inputs, "defaults");
    expect(r.checked).toBe(2);
    expect(r.failing).toBe(2);
    expect(r.rules.map((x) => [x.rule, x.severity, x.releases, x.objects, x.fixIn])).toEqual([
      ["privileged", "critical", 1, 1, "chart"],
      ["run-as-root", "high", 2, 2, "chart"],
    ]);
    expect(r.rules[1]!.title).toBe("Runs as root");
  });

  test("deployed: values when defaults pass, chart when they fail, unknown without defaults", () => {
    const r = rollupMisconfigurations(inputs, "deployed");
    expect(r.checked).toBe(2);
    const by = Object.fromEntries(r.rules.map((x) => [x.rule, x]));
    expect(by["run-as-root"]).toMatchObject({ releases: 1, objects: 1, fixIn: "chart" });
    // web: values (2 objects); api: defaults unknown, so the rule's location can't be told.
    expect(by["no-memory-limit"]).toMatchObject({ releases: 2, objects: 3, fixIn: null });
    expect(by["no-memory-limit"]!.occurrences.map((o) => o.fixIn)).toEqual(["values", "values", null]);
    expect(by["privileged"]).toBeUndefined();
  });

  test("mixed locations are both; all values counts as fixable in values", () => {
    const r = rollupMisconfigurations(
      [
        { release: rel("a"), defaults: [f("host-port")], deployed: [f("host-port"), f("no-memory-limit")] },
        { release: rel("b"), defaults: [], deployed: [f("host-port")] },
      ],
      "deployed",
    );
    const by = Object.fromEntries(r.rules.map((x) => [x.rule, x]));
    expect(by["host-port"]!.fixIn).toBe("both");
    expect(by["no-memory-limit"]!.fixIn).toBe("values");
    expect(misconfigTotals(r)).toEqual({ failingRules: 2, criticalOrHigh: 0, fixableInValues: 1, releasesFailing: 2 });
  });

  test("nothing checked", () => {
    expect(rollupMisconfigurations([{ release: rel("x"), defaults: null, deployed: null }], "defaults")).toEqual({ rules: [], checked: 0, failing: 0 });
  });
});
