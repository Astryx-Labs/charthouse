/**
 * Data retention against a real database: what each window removes, and what it must never touch
 * (anything of a rollout still in flight, the scan of a running image, referenced blobs).
 */
import { createHash, randomUUID } from "node:crypto";

import { beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq, inArray } from "drizzle-orm";

import { memoryBlobStore, postgresBlobStore } from "./blobs";
import { collectBlobs, DEFAULT_RETENTION, pruneAudit, retentionSummary, retentionTick } from "./retention";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";

const DAY = 86_400_000;
const ago = (days: number, now = Date.now()) => new Date(now - days * DAY);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const quiet = { log: () => {} };

async function rollout(db: Db, orgId: string, chartId: string, versionId: string, status: "running" | "done" | "aborted" | "paused", updatedDaysAgo: number) {
  const id = randomUUID();
  await db.insert(schema.rollouts).values({
    id,
    organizationId: orgId,
    ref: `R-${id.slice(0, 6)}`,
    chartId,
    toVersionId: versionId,
    status,
    severity: "safe",
    approvalsRequired: 1,
    plan: {},
    createdBy: "u",
    createdByName: "U",
    createdAt: ago(updatedDaysAgo + 1),
    updatedAt: ago(updatedDaysAgo),
  });
  await db.insert(schema.rolloutEvents).values([
    { rolloutId: id, actor: "U", message: "planned", kind: "planned", createdAt: ago(updatedDaysAgo + 1) },
    { rolloutId: id, actor: "U", message: "finished", kind: "done", createdAt: ago(updatedDaysAgo) },
  ]);
  return id;
}

async function command(db: Db, orgId: string, clusterId: string, rolloutId: string | null, status: "queued" | "succeeded" | "failed", daysAgo: number, dependsOn: string | null = null) {
  const id = randomUUID();
  await db.insert(schema.agentCommands).values({
    id,
    organizationId: orgId,
    clusterId,
    rolloutId,
    purpose: "deliver",
    kind: "helm-upgrade",
    payload: {},
    status,
    dependsOn,
    summary: "helm upgrade",
    createdBy: "U",
    createdAt: ago(daysAgo),
    finishedAt: status === "queued" ? null : ago(daysAgo),
    result: status === "queued" ? null : ({ outcome: status } as never),
  });
  return id;
}

const eventsOf = async (db: Db, rolloutId: string) => (await db.select().from(schema.rolloutEvents).where(eq(schema.rolloutEvents.rolloutId, rolloutId))).length;
const commandIds = async (db: Db) => new Set((await db.select({ id: schema.agentCommands.id }).from(schema.agentCommands)).map((r) => r.id));

describe.skipIf(!hasTestDb)("retention (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("rollout history: only finished rollouts past the window; in-flight rollouts and their commands stay", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "billing-api");
    const v = chart.versions[0]!.id;
    const c = await cluster(db, o.id, { name: "prod-a", environment: "prod", driver: "helm" });

    const oldDone = await rollout(db, o.id, chart.chartId, v, "done", 200);
    const oldAborted = await rollout(db, o.id, chart.chartId, v, "aborted", 190);
    const recentDone = await rollout(db, o.id, chart.chartId, v, "done", 10);
    const running = await rollout(db, o.id, chart.chartId, v, "running", 200);
    const paused = await rollout(db, o.id, chart.chartId, v, "paused", 300);

    const goneCmd = await command(db, o.id, c.id, oldDone, "succeeded", 200);
    const orphanCmd = await command(db, o.id, c.id, null, "failed", 200);
    const runningCmd = await command(db, o.id, c.id, running, "succeeded", 200);
    const queuedCmd = await command(db, o.id, c.id, null, "queued", 200);
    const dependedOn = await command(db, o.id, c.id, null, "succeeded", 200);
    const dependent = await command(db, o.id, c.id, null, "queued", 1, dependedOn);
    const recentCmd = await command(db, o.id, c.id, null, "succeeded", 10);

    const out = await retentionTick(db, memoryBlobStore(), { ...DEFAULT_RETENTION, blobGc: "off" }, new Date(), quiet);
    expect(out.rolloutEvents).toBe(4);
    expect(await eventsOf(db, oldDone)).toBe(0);
    expect(await eventsOf(db, oldAborted)).toBe(0);
    expect(await eventsOf(db, recentDone)).toBe(2);
    expect(await eventsOf(db, running)).toBe(2);
    expect(await eventsOf(db, paused)).toBe(2);
    // The rollout rows themselves stay.
    expect((await db.select().from(schema.rollouts).where(inArray(schema.rollouts.id, [oldDone, oldAborted]))).length).toBe(2);

    expect(out.commands).toBe(2);
    const left = await commandIds(db);
    expect(left.has(goneCmd) || left.has(orphanCmd)).toBe(false);
    for (const id of [runningCmd, queuedCmd, dependedOn, dependent, recentCmd]) expect(left.has(id)).toBe(true);
  });

  test("scans: old and unreferenced go; a chart version's or a running image's scan stays", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "web");
    const digest = (n: number) => `sha256:${String(n).repeat(64).slice(0, 64)}`;
    const [stale, deployed, running, recent, deregistered] = await db
      .insert(schema.imageScans)
      .values([
        { digest: digest(1), status: "ok", scannedAt: ago(120) },
        { digest: digest(2), status: "ok", scannedAt: ago(120) },
        { digest: digest(3), status: "ok", scannedAt: ago(120) },
        { digest: digest(4), status: "ok", scannedAt: ago(10) },
        { digest: digest(5), status: "ok", scannedAt: ago(120) },
      ])
      .returning();
    await db.insert(schema.imageScanFindings).values({ scanId: stale!.id, cve: "CVE-2026-0001", pkg: "openssl", installed: "1", severity: "high" });
    await db.insert(schema.chartVersionImages).values({ chartVersionId: chart.versions[0]!.id, ref: "ghcr.io/acme/web:1", registry: "ghcr.io", repository: "acme/web", digest: digest(2), status: "scanned", scanId: deployed!.id });
    await cluster(db, o.id, { name: "dev-a" }, [{ chart: "web", version: "0.1.0", images: [{ image: "ghcr.io/acme/web:1", digest: digest(3) }] }]);
    // An image only a deregistered cluster ran doesn't keep its scan.
    const gone = await cluster(db, o.id, { name: "gone-a" }, [{ chart: "web", version: "0.1.0", images: [{ image: "ghcr.io/acme/web:0", digest: digest(5) }] }]);
    await db.update(schema.clusters).set({ deregisteredAt: new Date() }).where(eq(schema.clusters.id, gone.id));

    const out = await retentionTick(db, memoryBlobStore(), { ...DEFAULT_RETENTION, blobGc: "off" }, new Date(), quiet);
    expect(out.scans).toBe(2);
    const left = new Set((await db.select({ id: schema.imageScans.id }).from(schema.imageScans)).map((r) => r.id));
    expect(left.has(stale!.id)).toBe(false);
    expect(left.has(deregistered!.id)).toBe(false);
    for (const s of [deployed!, running!, recent!]) expect(left.has(s.id)).toBe(true);
    expect((await db.select().from(schema.imageScanFindings)).length).toBe(0);
  });

  test("issue snapshots past 90 days; the audit log only when RETENTION_AUDIT_DAYS is set", async () => {
    const db = await testDb();
    const o = await org(db);
    const day = (n: number) => ago(n).toISOString().slice(0, 10);
    await db.insert(schema.issueSnapshots).values([
      { organizationId: o.id, day: day(100) },
      { organizationId: o.id, day: day(10) },
    ]);
    await db.insert(schema.auditEvents).values([
      { organizationId: o.id, actorKind: "person", actorLabel: "U", action: "rollout.approve", resourceType: "rollout", summary: "old", occurredAt: ago(400) },
      { organizationId: o.id, actorKind: "person", actorLabel: "U", action: "rollout.approve", resourceType: "rollout", summary: "new", occurredAt: ago(1) },
    ]);

    const out = await retentionTick(db, memoryBlobStore(), { ...DEFAULT_RETENTION, blobGc: "off" }, new Date(), quiet);
    expect(out.issueSnapshots).toBe(1);
    expect((await db.select().from(schema.issueSnapshots)).map((s) => s.day)).toEqual([day(10)]);
    expect(out.auditEvents).toBe(0);
    expect((await db.select().from(schema.auditEvents)).length).toBe(2);
    expect(retentionSummary(out)).toContain("1 issue snapshots");

    expect((await pruneAudit(db, 365)).auditEvents).toBe(1);
    expect((await db.select().from(schema.auditEvents)).map((e) => e.summary)).toEqual(["new"]);
  });

  test("blob GC: dry run first; deletes only blobs unreferenced and stored for over 7 days", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "api");
    const store = memoryBlobStore();
    const bytes = (s: string) => new TextEncoder().encode(s);
    const kept = bytes("referenced archive");
    const orphan = bytes("orphaned archive");
    const young = bytes("just uploaded");
    await store.put(sha(kept), kept, "application/gzip");
    await store.put(sha(orphan), orphan, "application/gzip");
    await db.update(schema.chartVersions).set({ digest: sha(kept) }).where(eq(schema.chartVersions.id, chart.versions[0]!.id));

    const t0 = Date.now();
    // First sighting: the orphan becomes a candidate, nothing is eligible yet.
    let out = await collectBlobs(db, store, "delete", new Date(t0), quiet);
    expect(out).toMatchObject({ stored: 2, unreferenced: 1, eligible: 0, deleted: 0 });

    // 8 days on: stored long ago, unreferenced for 8 days.
    store.backdate(sha(orphan), new Date(t0 - 30 * DAY));
    store.backdate(sha(kept), new Date(t0 - 30 * DAY));
    await store.put(sha(young), young, "application/gzip");
    const later = new Date(t0 + 8 * DAY);
    const logs: string[] = [];
    out = await collectBlobs(db, store, "dry-run", later, { log: (m: string) => logs.push(m) });
    expect(out).toMatchObject({ eligible: 1, deleted: 0, wouldDelete: [sha(orphan)] });
    expect(logs.join("\n")).toContain("dry run");
    expect(await store.get(sha(orphan))).not.toBeNull();

    out = await collectBlobs(db, store, "delete", later, quiet);
    expect(out).toMatchObject({ eligible: 1, deleted: 1 });
    expect(await store.get(sha(orphan))).toBeNull();
    expect(await store.get(sha(kept))).not.toBeNull();
    // Just uploaded and unreferenced: a candidate, not deleted.
    expect(await store.get(sha(young))).not.toBeNull();
    expect((await db.select().from(schema.blobGcCandidates)).map((c) => c.digest)).toEqual([sha(young)]);

    // Referenced again before its grace ran out: no longer a candidate, never deleted.
    await db.update(schema.chartVersions).set({ digest: sha(young) }).where(eq(schema.chartVersions.id, chart.versions[0]!.id));
    store.backdate(sha(young), new Date(t0 - 30 * DAY));
    out = await collectBlobs(db, store, "delete", new Date(t0 + 30 * DAY), quiet);
    expect(await store.get(sha(young))).not.toBeNull();
    expect((await db.select().from(schema.blobGcCandidates)).map((c) => c.digest)).toEqual([sha(kept)]);
  });

  test("blob GC over the Postgres blob store", async () => {
    const db = await testDb();
    const store = postgresBlobStore(db);
    const orphan = new TextEncoder().encode("orphan in postgres");
    await store.put(sha(orphan), orphan, "application/gzip");
    await db.update(schema.blobs).set({ createdAt: ago(30) }).where(eq(schema.blobs.digest, sha(orphan)));
    const t0 = Date.now();
    await collectBlobs(db, store, "delete", new Date(t0), quiet);
    expect(await store.get(sha(orphan))).not.toBeNull();
    const out = await collectBlobs(db, store, "delete", new Date(t0 + 8 * DAY), quiet);
    expect(out.deleted).toBe(1);
    expect(await store.get(sha(orphan))).toBeNull();
  });
});
