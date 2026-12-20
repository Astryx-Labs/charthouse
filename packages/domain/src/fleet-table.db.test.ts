/** The fleet table against a real database: server-side filter, sort and paging, the shared list filter, bulk labels. */
import { beforeEach, describe, expect, test } from "bun:test";

import { parseListQuery } from "@charthouse/core/list-filter";
import { CLUSTERS } from "@charthouse/core/list-pages";

import { addLabel, fleetTable } from "./fleet-table";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { hasTestDb, resetDb, testDb } from "./testing/db";
import { CRASH_LOOPING, HEALTHY, cluster, org } from "./testing/fixtures";

describe.skipIf(!hasTestDb)("fleet table (database)", () => {
  beforeEach(async () => {
    await resetDb(await testDb());
  });

  test("filters, sorts and pages on the server", async () => {
    const db = await testDb();
    const o = await org(db);
    await cluster(db, o.id, { name: "prod-b", environment: "prod", region: "us-east-1", labels: { tier: "edge" } }, [{ chart: "traefik", version: "42.0.0", health: HEALTHY }]);
    await cluster(db, o.id, { name: "prod-a", environment: "prod", region: "eu-west-1", driver: "argocd" }, [{ chart: "traefik", version: "43.0.0", health: CRASH_LOOPING }]);
    await cluster(db, o.id, { name: "stg-a", environment: "staging", driver: "helm" });

    const all = await fleetTable(db, o.id, o.owner.id);
    expect(all.total).toBe(3);
    expect(all.rows.map((r) => r.name)).toEqual(["prod-a", "prod-b", "stg-a"]);
    expect(all.facets.environments).toEqual(["prod", "staging"]);
    expect(all.facets.labels).toEqual(["tier=edge"]);

    const prod = await fleetTable(db, o.id, o.owner.id, { filter: { environment: "prod", chart: "traefik" }, sort: "name", dir: "desc" });
    expect(prod.rows.map((r) => [r.name, r.chartVersion])).toEqual([
      ["prod-b", "42.0.0"],
      ["prod-a", "43.0.0"],
    ]);
    expect((await fleetTable(db, o.id, o.owner.id, { filter: { health: "degraded" } })).rows.map((r) => r.name)).toEqual(["prod-a"]);
    expect((await fleetTable(db, o.id, o.owner.id, { filter: { label: "tier=edge" } })).rows.map((r) => r.name)).toEqual(["prod-b"]);
    expect((await fleetTable(db, o.id, o.owner.id, { filter: { q: "stg" } })).rows.map((r) => r.name)).toEqual(["stg-a"]);

    const p2 = await fleetTable(db, o.id, o.owner.id, { pageSize: 2, page: 2, includeIds: true });
    expect(p2.rows.map((r) => r.name)).toEqual(["stg-a"]);
    expect(p2.page).toBe(2);
    expect(p2.ids).toHaveLength(3);
  });

  test("the shared list filter: facets with counts that follow the other filters, is none of, deregistered clusters left out", async () => {
    const db = await testDb();
    const o = await org(db);
    const other = await org(db);
    await cluster(db, o.id, { name: "prod-a", environment: "prod", driver: "argocd" });
    await cluster(db, o.id, { name: "prod-b", environment: "prod", driver: "flux" });
    await cluster(db, o.id, { name: "stg-a", environment: "staging", driver: "flux" });
    const gone = await cluster(db, o.id, { name: "old", environment: "prod", driver: "flux" });
    await db.update(schema.clusters).set({ deregisteredAt: new Date() }).where(eq(schema.clusters.id, gone.id));
    await cluster(db, other.id, { name: "theirs", environment: "prod" });

    const q = (s: string) => fleetTable(db, o.id, o.owner.id, { listFilter: parseListQuery(CLUSTERS, new URLSearchParams(s)) });
    const flux = await q("driver=flux");
    expect(flux.rows.map((r) => r.name)).toEqual(["prod-b", "stg-a"]);
    // Environment counts follow the driver filter; driver counts ignore their own.
    expect(flux.counts.env!.values).toEqual([
      { value: "prod", count: 1 },
      { value: "staging", count: 1 },
    ]);
    expect(flux.counts.driver!.values.filter((v) => v.count)).toEqual([
      { value: "flux", label: "Flux", count: 2 },
      { value: "argocd", label: "Argo CD", count: 1 },
    ]);
    expect((await q("env.not=prod")).rows.map((r) => r.name)).toEqual(["stg-a"]);
    expect((await q("q=prod&driver=argocd")).rows.map((r) => r.name)).toEqual(["prod-a"]);
  });

  test("bulk labels set one key on every cluster, and refuse another organization's clusters", async () => {
    const db = await testDb();
    const o = await org(db);
    const other = await org(db);
    const a = await cluster(db, o.id, { name: "a", labels: { tier: "core", team: "pay" } });
    const b = await cluster(db, o.id, { name: "b" });
    const x = await cluster(db, other.id, { name: "x" });
    expect(await addLabel(db, o.id, [a.id, b.id], "tier", "edge")).toEqual({ updated: 2, names: ["a", "b"] });
    const rows = (await fleetTable(db, o.id, o.owner.id)).rows;
    expect(rows.find((r) => r.name === "a")!.labels).toEqual({ tier: "edge", team: "pay" });
    expect(rows.find((r) => r.name === "b")!.labels).toEqual({ tier: "edge" });
    await expect(addLabel(db, o.id, [a.id, x.id], "tier", "edge")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
