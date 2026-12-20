/**
 * Archiving and deleting charts against a real database: archived charts leave the catalog list and
 * promotions but stay readable; only never-deployed charts can be deleted, with their name typed; owner/admin
 * only; another organization's chart is NOT_FOUND; each change is an audit entry.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";

import type { AuditActor } from "./audit";
import { CHART_MANAGERS_ONLY, deleteChart, getChart, listCharts, setChartArchived } from "./charts";
import { listCrds } from "./crds";
import { promotionBoard } from "./promotions";
import { abort, createRollout } from "./rollouts";
import { search } from "./search";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, crd, org } from "./testing/fixtures";

const person = (a: { id: string; name: string }): AuditActor => ({ kind: "person", id: a.id, label: a.name });

async function auditOf(db: Db, orgId: string, chartId: string) {
  return db
    .select({ action: schema.auditEvents.action, summary: schema.auditEvents.summary, before: schema.auditEvents.before, actor: schema.auditEvents.actorLabel })
    .from(schema.auditEvents)
    .where(and(eq(schema.auditEvents.organizationId, orgId), eq(schema.auditEvents.resourceId, chartId)))
    .orderBy(schema.auditEvents.occurredAt);
}

async function setup(db: Db) {
  const o = await org(db, { members: [{ name: "Ada Admin", role: "admin" }, { name: "Mo Member", role: "member" }] });
  return { o, admin: o.members[0]!, member: o.members[1]! };
}

describe.skipIf(!hasTestDb)("chart archive and delete (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("archiving hides a chart from the list and promotions, warns about running releases, and is audited", async () => {
    const db = await testDb();
    const { o, admin } = await setup(db);
    const chart = await authoredChart(db, o.id, "billing-api", [{}]);
    await cluster(db, o.id, { name: "dev-a", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);

    expect((await promotionBoard(db, o.id)).rows.map((r) => r.chart)).toContain("billing-api");
    expect(await setChartArchived(db, o.id, chart.chartId, true, person(admin))).toEqual({ changed: true, runningReleases: 1 });
    expect(await listCharts(db, o.id)).toEqual([]);
    expect((await listCharts(db, o.id, { includeArchived: true })).map((c) => [c.name, c.archived])).toEqual([["billing-api", true]]);
    expect((await getChart(db, o.id, chart.chartId)).archived).toBe(true);
    expect((await promotionBoard(db, o.id)).rows.map((r) => r.chart)).not.toContain("billing-api");
    expect((await search(db, o.id, "billing")).charts.map((c) => [c.name, c.archived])).toEqual([["billing-api", true]]);
    // Again: nothing to do, no second entry.
    expect((await setChartArchived(db, o.id, chart.chartId, true, person(admin))).changed).toBe(false);

    expect(await setChartArchived(db, o.id, chart.chartId, false, person(o.owner))).toEqual({ changed: true, runningReleases: 1 });
    expect((await listCharts(db, o.id)).map((c) => c.name)).toEqual(["billing-api"]);
    const entries = await auditOf(db, o.id, chart.chartId);
    expect(entries.map((e) => [e.action, e.actor])).toEqual([
      ["chart.archive", "Ada Admin"],
      ["chart.unarchive", `${o.name} owner`],
    ]);
    expect(entries[0]!.summary).toBe("Archived chart billing-api (1 release still run it)");
  });

  test("only owners and admins; another organization's chart is NOT_FOUND", async () => {
    const db = await testDb();
    const { o, member } = await setup(db);
    const chart = await authoredChart(db, o.id, "billing-api", [{}]);
    await expect(setChartArchived(db, o.id, chart.chartId, true, person(member))).rejects.toThrow(CHART_MANAGERS_ONLY);
    await expect(deleteChart(db, o.id, chart.chartId, "billing-api", person(member))).rejects.toThrow(CHART_MANAGERS_ONLY);
    const other = await org(db);
    await expect(setChartArchived(db, other.id, chart.chartId, true, person(other.owner))).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(deleteChart(db, other.id, chart.chartId, "billing-api", person(other.owner))).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await getChart(db, o.id, chart.chartId)).archived).toBe(false);
  });

  test("a never-deployed chart is deleted with its name typed, with its CRDs, and audited", async () => {
    const db = await testDb();
    const { o, admin } = await setup(db);
    const chart = await authoredChart(db, o.id, "widgets", [{ files: { "crds/widgets.yaml": crd("widgets.acme.io") } }, {}]);
    const keeper = await authoredChart(db, o.id, "gadgets", [{ files: { "crds/shared.yaml": crd("shared.acme.io") } }]);
    await authoredChart(db, o.id, "widgets-too", [{ files: { "crds/shared.yaml": crd("shared.acme.io") } }]);
    expect((await getChart(db, o.id, chart.chartId)).deleteBlocker).toBeNull();

    await expect(deleteChart(db, o.id, chart.chartId, "widget", person(admin))).rejects.toThrow("Type the chart's name (widgets) to confirm");
    expect(await deleteChart(db, o.id, chart.chartId, "widgets", person(admin))).toEqual({ name: "widgets" });
    await expect(getChart(db, o.id, chart.chartId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Its own CRD goes; one another chart still ships stays.
    expect((await listCrds(db, o.id)).map((c) => c.name).sort()).toEqual(["shared.acme.io"]);
    expect((await getChart(db, o.id, keeper.chartId)).name).toBe("gadgets");
    const [entry] = await auditOf(db, o.id, chart.chartId);
    expect(entry).toMatchObject({ action: "chart.delete", actor: "Ada Admin", before: { name: "widgets", versions: ["0.2.0", "0.1.0"] } });
  });

  test("a chart that was rolled out, or that releases run, can't be deleted", async () => {
    const db = await testDb();
    const { o } = await setup(db);
    const rolled = await authoredChart(db, o.id, "billing-api", [{}, {}]);
    await cluster(db, o.id, { name: "dev-a", environment: "dev" }, [{ chart: "billing-api", version: "0.1.0" }]);
    const running = await authoredChart(db, o.id, "web", [{}]);
    await cluster(db, o.id, { name: "dev-b", environment: "dev" }, [{ chart: "web", version: "0.1.0" }]);

    expect((await getChart(db, o.id, running.chartId)).deleteBlocker).toBe("1 release on the fleet run web: archive it instead");
    await expect(deleteChart(db, o.id, running.chartId, "web", person(o.owner))).rejects.toThrow("archive it instead");

    const r = await createRollout(db, o.id, { chartId: rolled.chartId, toVersionId: rolled.versions[1]!.id, slice: { environments: ["dev"] } }, o.owner);
    await abort(db, o.id, r.ref, o.owner);
    // Even aborted: the rollout's history keeps its chart.
    expect((await getChart(db, o.id, rolled.chartId)).deleteBlocker).toBe("billing-api has been rolled out (1 rollout) and its history stays: archive it instead");
    await expect(deleteChart(db, o.id, rolled.chartId, "billing-api", person(o.owner))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await auditOf(db, o.id, rolled.chartId)).toEqual([]);
  });
});
