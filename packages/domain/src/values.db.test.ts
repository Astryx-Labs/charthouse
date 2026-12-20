/**
 * Values layers: precedence when merged for a cluster, the credential guard,
 * and schema errors holding clusters back from a plan.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { parse } from "yaml";

import { previewRollout } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";
import { effectiveValues, saveLayer } from "./values";

describe.skipIf(!hasTestDb)("values layers (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("layers merge environment, then label, then cluster: the most specific wins", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "billing-api", [{}]);
    const gold = await cluster(db, o.id, { name: "prod-gold", environment: "prod", labels: { tier: "gold" } }, [{ chart: "billing-api", version: "0.1.0" }]);
    const plain = await cluster(db, o.id, { name: "prod-plain", environment: "prod" }, [{ chart: "billing-api", version: "0.1.0" }]);
    const layer = (kind: "environment" | "label" | "cluster", value: string, valuesYaml: string) => saveLayer(db, o.id, { chartId: chart.chartId, scope: { kind, value }, valuesYaml, updatedBy: "alice" });
    // Saved most specific first, so precedence can't come from insertion order.
    await layer("cluster", gold.id, "replicaCount: 6\n");
    await layer("label", "tier=gold", "replicaCount: 4\nservice: { port: 9090 }\n");
    await layer("environment", "prod", "replicaCount: 3\nservice: { port: 8443 }\nenv: [{ name: STAGE, value: prod }]\n");

    const eff = await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: gold.id });
    expect(eff.layers.map((l) => l.label)).toEqual(["environment prod", "label tier=gold", "cluster prod-gold"]);
    const merged = parse(eff.mergedYaml);
    expect(merged.replicaCount).toBe(6); // cluster
    expect(merged.service.port).toBe(9090); // label over environment
    expect(merged.env).toEqual([{ name: "STAGE", value: "prod" }]); // environment
    expect(merged.image.repository).toBe("ghcr.io/acme/billing-api"); // chart default
    expect(parse(eff.overridesYaml)).toEqual({ replicaCount: 6, service: { port: 9090 }, env: [{ name: "STAGE", value: "prod" }] });

    // A cluster without the label or its own layer gets the environment's.
    const other = parse((await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: plain.id })).mergedYaml);
    expect([other.replicaCount, other.service.port]).toEqual([3, 8443]);
  });

  test("a layer with a literal credential is refused; a secret reference is fine", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "billing-api", [{}]);
    const save = (valuesYaml: string) => saveLayer(db, o.id, { chartId: chart.chartId, scope: { kind: "environment", value: "prod" }, valuesYaml, updatedBy: "alice" });

    await expect(save("database:\n  password: hunter2\n")).rejects.toMatchObject({ code: "INVALID_CHART", message: expect.stringMatching(/These look like credentials: database\.password/) });
    await expect(save("database:\n  password: ref:billing-db\n")).resolves.toMatchObject({ id: expect.any(String) });
  });

  test("a cluster whose merged values fail the chart's schema is held back from the plan", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "billing-api", [{}, {}]);
    const bad = await cluster(db, o.id, { name: "dev-bad", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);
    await cluster(db, o.id, { name: "dev-good", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);
    await saveLayer(db, o.id, { chartId: chart.chartId, scope: { kind: "cluster", value: bad.id }, valuesYaml: "replicaCount: lots\n", updatedBy: "alice" });

    const eff = await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: bad.id });
    expect(eff.hasSchema).toBe(true);
    expect(eff.schemaErrors).toContainEqual({ path: "replicaCount", message: "must be integer" });

    const plan = await previewRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: {} });
    expect(plan.targets.map((t) => t.name)).toEqual(["dev-good"]);
    expect(plan.excluded).toContainEqual(expect.objectContaining({ name: "dev-bad", blocked: true, reason: "merged values fail 0.2.0's values.schema.json (replicaCount: must be integer)" }));
  });
});
