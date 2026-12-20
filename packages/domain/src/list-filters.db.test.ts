/**
 * The shared filter bar against a real database: saved views (CRUD, sharing, defaults, org scoping), and the
 * list procedures that aren't covered next to their own module (charts, CRDs, rollouts, issues, audit).
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { parseListQuery, type ListPageDef } from "@charthouse/core/list-filter";
import { AUDIT, CHARTS, CRDS, ISSUES, ROLLOUTS } from "@charthouse/core/list-pages";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { auditCounts, listAudit, recordAudit } from "./audit";
import { listIssues } from "./issues";
import { browseCharts, browseCrds, browseRollouts } from "./list-browse";
import { createView, defaultView, deleteView, listViews, setDefaultView, updateView } from "./saved-views";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, crd, org } from "./testing/fixtures";

const f = (def: ListPageDef, s: string) => parseListQuery(def, new URLSearchParams(s));

describe.skipIf(!hasTestDb)("saved views (database)", () => {
  beforeEach(async () => {
    await resetDb(await testDb());
  });

  test("per person by default; owners/admins share; members manage their own; one default per page; other orgs are NOT_FOUND", async () => {
    const db = await testDb();
    const o = await org(db, { members: [{ name: "Bea", role: "member" }, { name: "Ada", role: "admin" }] });
    const other = await org(db);
    const owner = { userId: o.owner.id, canManage: true };
    const bea = { userId: o.members[0]!.id, canManage: false };
    const ada = { userId: o.members[1]!.id, canManage: true };

    // The query is canonicalised through the page's rules (unknown params and defaults dropped).
    const mine = await createView(db, o.id, bea, { page: "vulnerabilities", name: "Prod KEV", query: "?panel=x&kev=1&environment=prod&sort=risk" });
    expect((await listViews(db, o.id, bea, "vulnerabilities"))[0]).toMatchObject({ id: mine.id, query: "kev=1&environment=prod", shared: false, mine: true, canEdit: true, isDefault: false });
    await expect(createView(db, o.id, bea, { page: "vulnerabilities", name: "prod kev", query: "" })).rejects.toMatchObject({ code: "CONFLICT" });
    // Members can't share.
    await expect(createView(db, o.id, bea, { page: "vulnerabilities", name: "Team", query: "", shared: true })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(updateView(db, o.id, bea, { id: mine.id, shared: true })).rejects.toMatchObject({ code: "CONFLICT" });

    // Unshared views are private: others (and other orgs) get NOT_FOUND.
    expect(await listViews(db, o.id, owner, "vulnerabilities")).toEqual([]);
    await expect(deleteView(db, o.id, owner, mine.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(deleteView(db, other.id, { userId: other.owner.id, canManage: true }, mine.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(setDefaultView(db, other.id, other.owner.id, "vulnerabilities", mine.id)).rejects.toMatchObject({ code: "NOT_FOUND" });

    // An owner shares one: everyone in the org sees it; only owners/admins change it.
    const shared = await createView(db, o.id, owner, { page: "vulnerabilities", name: "Exploited", query: "exploited=1", shared: true });
    const seen = await listViews(db, o.id, bea, "vulnerabilities");
    expect(seen.map((v) => [v.name, v.mine, v.canEdit])).toEqual([
      ["Prod KEV", true, true],
      ["Exploited", false, false],
    ]);
    await expect(updateView(db, o.id, bea, { id: shared.id, name: "Mine now" })).rejects.toMatchObject({ code: "CONFLICT" });
    await updateView(db, o.id, ada, { id: shared.id, name: "Exploited or likely" });
    expect(await listViews(db, other.id, { userId: other.owner.id, canManage: true }, "vulnerabilities")).toEqual([]);

    // One default per page: a shared view can be your default; picking another replaces it.
    await setDefaultView(db, o.id, bea.userId, "vulnerabilities", shared.id);
    expect((await defaultView(db, o.id, bea.userId, "vulnerabilities"))?.query).toBe("exploited=1");
    await setDefaultView(db, o.id, bea.userId, "vulnerabilities", mine.id);
    expect((await listViews(db, o.id, bea, "vulnerabilities")).filter((v) => v.isDefault).map((v) => v.id)).toEqual([mine.id]);
    // A view of another page can't be this page's default.
    const issuesView = await createView(db, o.id, bea, { page: "issues", name: "Mine", query: "mine=1", isDefault: true });
    await expect(setDefaultView(db, o.id, bea.userId, "vulnerabilities", issuesView.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await defaultView(db, o.id, bea.userId, "issues"))?.id).toBe(issuesView.id);

    // Unsharing drops it as other people's default; deleting your own works.
    await setDefaultView(db, o.id, ada.userId, "vulnerabilities", shared.id);
    await updateView(db, o.id, owner, { id: shared.id, shared: false });
    expect(await defaultView(db, o.id, ada.userId, "vulnerabilities")).toBeNull();
    expect(await deleteView(db, o.id, bea, mine.id)).toMatchObject({ name: "Prod KEV" });
    expect(await defaultView(db, o.id, bea.userId, "vulnerabilities")).toBeNull();
    await setDefaultView(db, o.id, bea.userId, "issues", null);
    expect(await defaultView(db, o.id, bea.userId, "issues")).toBeNull();
  });
});

describe.skipIf(!hasTestDb)("list pages (database)", () => {
  beforeEach(async () => {
    await resetDb(await testDb());
  });

  test("charts: everything by default (archived too), behind per release, facet counts follow the other filters", async () => {
    const db = await testDb();
    const o = await org(db);
    const web = await authoredChart(db, o.id, "web", [{}, {}]);
    const lib = await authoredChart(db, o.id, "lib", [{ files: { "crds/widget.yaml": crd("widgets.example.com") } }]);
    await db.update(schema.charts).set({ archived: true }).where(eq(schema.charts.id, lib.chartId));
    await cluster(db, o.id, { name: "a" }, [{ chart: "web", version: "0.1.0" }]);
    await cluster(db, o.id, { name: "b" }, [{ chart: "web", version: "0.2.0", namespace: "web" }]);

    const all = await browseCharts(db, o.id, f(CHARTS, ""));
    expect(all.rows.map((c) => c.name)).toEqual(["web", "lib"]);
    const w = all.rows[0]!;
    expect(w).toMatchObject({ deployed: 2, releases: 2, behindReleases: 1, behind: true });
    expect(w.running).toEqual([
      { version: "0.2.0", releases: 1, behind: false, appCurrent: 0 },
      { version: "0.1.0", releases: 1, behind: true, appCurrent: 0 },
    ]);
    expect(all.facets.behind!.values).toEqual([{ value: "1", count: 1 }]);
    expect((await browseCharts(db, o.id, f(CHARTS, "behind=1"))).rows.map((c) => c.name)).toEqual(["web"]);
    const noArchived = await browseCharts(db, o.id, f(CHARTS, "archived.not=yes"));
    expect(noArchived.rows.map((c) => c.name)).toEqual(["web"]);
    expect(noArchived.facets.crds!.values).toEqual([{ value: "1", count: 0 }]);
    void web;
  });

  test("CRDs: grouped by chart by default; shipped and drift facets", async () => {
    const db = await testDb();
    const o = await org(db);
    await authoredChart(db, o.id, "ops", [{ files: { "crds/widget.yaml": crd("widgets.example.com") } }]);
    const r = await browseCrds(db, o.id, f(CRDS, ""));
    expect(r.rows.map((c) => c.name)).toEqual(["widgets.example.com"]);
    expect(r.groups!.map((g) => g.label)).toEqual(["ops"]);
    expect(r.facets.shipped!.values.map((v) => [v.value, v.count])).toEqual([
      ["yes", 1],
      ["no", 0],
    ]);
    expect((await browseCrds(db, o.id, f(CRDS, "shipped=no"))).rows).toEqual([]);
    expect((await browseCrds(db, o.id, f(CRDS, "group=none"))).groups).toBeNull();
  });

  test("rollouts: empty organization lists nothing; filters parse", async () => {
    const db = await testDb();
    const o = await org(db);
    const r = await browseRollouts(db, o.id, { userId: o.owner.id }, f(ROLLOUTS, "status=running&mine=1"));
    expect(r).toMatchObject({ rows: [], matching: 0, total: 0 });
    expect(r.facets.status!.values.every((v) => v.count === 0)).toBe(true);
  });

  test("issues: the visible default status, status=all, and facet counts", async () => {
    const db = await testDb();
    const o = await org(db);
    const old = new Date(Date.now() - 2 * 3_600_000);
    await cluster(db, o.id, { name: "silent-a", environment: "prod" });
    await db.update(schema.clusters).set({ lastSeenAt: old });
    const def = await listIssues(db, o.id, { userId: o.owner.id }, { list: f(ISSUES, "") });
    expect(def.issues.length).toBeGreaterThan(0);
    expect(def.facets.status!.values.find((v) => v.value === "open")!.count).toBe(def.issues.length);
    const none = await listIssues(db, o.id, { userId: o.owner.id }, { list: f(ISSUES, "status=snoozed") });
    expect(none.issues).toEqual([]);
    const all = await listIssues(db, o.id, { userId: o.owner.id }, { list: f(ISSUES, "status=all&env=prod") });
    expect(all.issues.length).toBe(def.issues.length);
    expect((await listIssues(db, o.id, { userId: o.owner.id }, { list: f(ISSUES, "env.not=prod") })).issues).toEqual([]);
  });

  test("audit: facet counts in SQL follow the other filters, is none of, date range, outcome", async () => {
    const db = await testDb();
    const o = await org(db);
    const other = await org(db);
    const p = (label: string) => ({ kind: "person" as const, id: `u-${label}`, label });
    await recordAudit(db, o.id, { actor: p("maya"), action: "rollout.create", resourceType: "rollout", summary: "a" });
    await recordAudit(db, o.id, { actor: p("maya"), action: "rollout.approve", resourceType: "rollout", summary: "b" });
    await recordAudit(db, o.id, { actor: p("jon"), action: "cluster.register", resourceType: "cluster", summary: "c" });
    await recordAudit(db, o.id, { actor: { kind: "token", id: "t", label: "ci (API token)" }, action: "command.failed", resourceType: "command", summary: "d" });
    await recordAudit(db, other.id, { actor: p("eve"), action: "rollout.create", resourceType: "rollout", summary: "x" });

    const list = f(AUDIT, "actor=maya");
    const counts = await auditCounts(db, o.id, { list });
    // Actor counts ignore the actor filter; action counts follow it.
    expect(counts.actor!.values).toEqual([
      { value: "maya", count: 2 },
      { value: "ci (API token)", count: 1 },
      { value: "jon", count: 1 },
    ]);
    expect(counts.action!.values.map((v) => v.value).sort()).toEqual(["rollout.approve", "rollout.create"]);
    expect((await listAudit(db, o.id, { list: f(AUDIT, "action=rollout.") })).events.map((e) => e.summary)).toEqual(["b", "a"]);
    expect((await listAudit(db, o.id, { list: f(AUDIT, "actor.not=maya") })).events.map((e) => e.summary)).toEqual(["d", "c"]);
    expect((await listAudit(db, o.id, { list: f(AUDIT, "outcome=failure") })).events.map((e) => e.summary)).toEqual(["d"]);
    expect((await listAudit(db, o.id, { list: f(AUDIT, "via=token") })).events.map((e) => e.summary)).toEqual(["d"]);
    const today = new Date().toISOString().slice(0, 10);
    expect((await listAudit(db, o.id, { list: f(AUDIT, `at.min=${today}&at.max=${today}`) })).events).toHaveLength(4);
    expect((await listAudit(db, o.id, { list: f(AUDIT, "at.max=2000-01-01") })).events).toEqual([]);
    expect((await auditCounts(db, o.id, { list: f(AUDIT, "") })).outcome!.values).toEqual([
      { value: "success", label: "Succeeded", count: 3 },
      { value: "failure", label: "Failed or refused", count: 1 },
    ]);
  });
});
