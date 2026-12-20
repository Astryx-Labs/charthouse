/**
 * The audit log against a real database: record and list, every filter,
 * cursor paging across both trails (audit_events and command_audit),
 * sanitized snapshots, and organizations never seeing each other's events.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { auditFacets, exportAudit, listAudit, recordAudit, REDACTED } from "./audit";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { cluster, org } from "./testing/fixtures";

const person = (label: string) => ({ kind: "person" as const, id: `u-${label}`, label });

describe.skipIf(!hasTestDb)("audit log (database)", () => {
  beforeEach(async () => {
    await resetDb(await testDb());
  });

  test("records an event and lists it, newest first, with its cluster and environment", async () => {
    const db = await testDb();
    const o = await org(db);
    const c = await cluster(db, o.id, { name: "prod-a", environment: "prod" });
    await recordAudit(db, o.id, { actor: person("maya"), action: "rollout.create", resourceType: "rollout", resourceId: "R-1", resourceLabel: "R-1", summary: "Created rollout R-1" });
    await recordAudit(db, o.id, { actor: person("jon"), action: "cluster.register", resourceType: "cluster", resourceId: c.id, resourceLabel: "prod-a", summary: "Registered prod-a", clusterId: c.id, after: { name: "prod-a" }, context: { ip: "10.0.0.1" } });
    const { events, nextCursor } = await listAudit(db, o.id);
    expect(nextCursor).toBeNull();
    expect(events.map((e) => e.action)).toEqual(["cluster.register", "rollout.create"]);
    expect(events[0]!.cluster).toEqual({ id: c.id, name: "prod-a" });
    expect(events[0]!.environment).toBe("prod");
    expect(events[0]!.after).toEqual({ name: "prod-a" });
    expect(events[0]!.context).toEqual({ ip: "10.0.0.1" });
    expect(events[0]!.source).toBe("audit");
  });

  test("snapshots are sanitized before they are stored", async () => {
    const db = await testDb();
    const o = await org(db);
    await recordAudit(db, o.id, {
      actor: person("maya"),
      action: "token.create",
      resourceType: "token",
      summary: "Created API token ci (chk_abcdefghijklmnopqrst)",
      after: { name: "ci", token: "chk_abcdefghijklmnopqrst", values: { password: "p" }, ciphertext: "ENC[AES256_GCM,data:x]" },
      context: { ip: "10.0.0.1", cookie: "better-auth.session_token=abc" },
    });
    const [row] = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.organizationId, o.id));
    expect(row!.after).toEqual({ name: "ci", token: REDACTED, values: REDACTED, ciphertext: REDACTED });
    expect(row!.context).toEqual({ ip: "10.0.0.1", cookie: REDACTED });
    expect(row!.summary).toBe(`Created API token ci (${REDACTED})`);
    expect(JSON.stringify(row)).not.toContain("chk_abcdefghijklmnopqrst");
  });

  test("filters: time range, actor kind, actor, action (exact and prefix), resource type, search", async () => {
    const db = await testDb();
    const o = await org(db);
    await recordAudit(db, o.id, { actor: person("maya"), action: "rollout.approve", resourceType: "rollout", resourceId: "R-9", summary: "Approved R-9" });
    await recordAudit(db, o.id, { actor: { kind: "token", label: "ci-release" }, action: "chart.import", resourceType: "chart", resourceLabel: "traefik", summary: "Imported traefik 43.0.0" });
    await recordAudit(db, o.id, { actor: { kind: "automation", label: "delivery" }, action: "rollout.advance", resourceType: "rollout", resourceId: "R-9", summary: "Advanced R-9 to wave 2" });
    const actions = async (f: Parameters<typeof listAudit>[2]) => (await listAudit(db, o.id, f)).events.map((e) => e.action).sort();

    expect(await actions({ actorKinds: ["token"] })).toEqual(["chart.import"]);
    expect(await actions({ actorKinds: ["person", "automation"] })).toEqual(["rollout.advance", "rollout.approve"]);
    expect(await actions({ actor: "maya" })).toEqual(["rollout.approve"]);
    expect(await actions({ actor: "u-maya" })).toEqual(["rollout.approve"]);
    expect(await actions({ action: "rollout." })).toEqual(["rollout.advance", "rollout.approve"]);
    expect(await actions({ action: "rollout.approve" })).toEqual(["rollout.approve"]);
    expect(await actions({ resourceTypes: ["chart"] })).toEqual(["chart.import"]);
    expect(await actions({ q: "TRAEFIK" })).toEqual(["chart.import"]);
    expect(await actions({ q: "100%" })).toEqual([]);
    expect(await actions({ from: new Date(Date.now() + 60_000).toISOString() })).toEqual([]);
    expect(await actions({ to: new Date(Date.now() - 60 * 60_000).toISOString() })).toEqual([]);
    expect(await actions({ from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() })).toHaveLength(3);
  });

  test("cursor paging walks every event exactly once, across both trails", async () => {
    const db = await testDb();
    const o = await org(db);
    const c = await cluster(db, o.id, { name: "edge-1", environment: "prod", driver: "helm" });
    for (let i = 0; i < 7; i++) {
      await recordAudit(db, o.id, { actor: person("maya"), action: "cluster.label", resourceType: "cluster", resourceId: c.id, summary: `label ${i}`, clusterId: c.id });
      await db.insert(schema.commandAudit).values({ organizationId: o.id, clusterId: c.id, actor: i % 2 ? "agent" : "charthouse", action: i % 2 ? "succeeded" : "queued", message: `command ${i}` });
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listAudit(db, o.id, {}, cursor, 3);
      seen.push(...page.events.map((e) => e.id));
      // Newest first within and across pages.
      for (let i = 1; i < page.events.length; i++) expect(page.events[i - 1]!.occurredAt >= page.events[i]!.occurredAt).toBe(true);
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor && pages < 20);
    expect(seen).toHaveLength(14);
    expect(new Set(seen).size).toBe(14);

    const commands = (await listAudit(db, o.id, { action: "command." }, undefined, 50)).events;
    expect(commands).toHaveLength(7);
    expect(commands.every((e) => e.source === "commands" && e.cluster?.name === "edge-1" && e.environment === "prod")).toBe(true);
    expect((await listAudit(db, o.id, { actorKinds: ["agent"] })).events.map((e) => e.action)).toEqual(["command.succeeded", "command.succeeded", "command.succeeded"]);
    expect((await listAudit(db, o.id, { actorKinds: ["token"] })).events).toEqual([]);
    expect((await auditFacets(db, o.id)).actions).toEqual(["cluster.label", "command.queued", "command.succeeded"]);
  });

  test("organizations never see each other's events, and can't attach another's cluster", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    const cb = await cluster(db, b.id, { name: "b-only" });
    await recordAudit(db, a.id, { actor: person("a"), action: "freeze.create", resourceType: "freeze", summary: "A's freeze" });
    await recordAudit(db, b.id, { actor: person("b"), action: "freeze.create", resourceType: "freeze", summary: "B's freeze", clusterId: cb.id });
    await db.insert(schema.commandAudit).values({ organizationId: b.id, clusterId: cb.id, actor: "agent", action: "succeeded", message: "B's command" });

    expect((await listAudit(db, a.id)).events.map((e) => e.summary)).toEqual(["A's freeze"]);
    expect((await listAudit(db, a.id, { q: "B's" })).events).toEqual([]);
    expect((await auditFacets(db, a.id)).actions).toEqual(["freeze.create"]);
    await expect(recordAudit(db, a.id, { actor: person("a"), action: "cluster.label", resourceType: "cluster", summary: "x", clusterId: cb.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("export: CSV with a header, formula cells neutralized; JSON with the events", async () => {
    const db = await testDb();
    const o = await org(db);
    await recordAudit(db, o.id, { actor: person("maya"), action: "freeze.create", resourceType: "freeze", resourceLabel: "=HYPERLINK(\"x\")", summary: 'Created freeze "Black Friday", prod' });
    const csv = await exportAudit(db, o.id, {}, "csv");
    expect(csv.count).toBe(1);
    expect(csv.truncated).toBe(false);
    const [head, line] = csv.body.trim().split("\n");
    expect(head).toStartWith("occurred_at,id,actor_kind");
    expect(line).toContain(`"'=HYPERLINK(""x"")"`);
    expect(line).toContain(`"Created freeze ""Black Friday"", prod"`);
    const json = await exportAudit(db, o.id, {}, "json");
    expect(JSON.parse(json.body).events).toHaveLength(1);
  });
});
