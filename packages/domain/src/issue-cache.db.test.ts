/**
 * The issue cache (issues.cachedIssues / issueCacheTick): readers take a recent snapshot instead of deriving
 * every source, a dirty mark re-derives at most once per 10 s, the job keeps every organization fresh, and the
 * counts from a snapshot match deriving on the spot. Also: crd_revisions.spec_digest (stored at import,
 * backfilled for old rows, used by cluster state).
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { crdSpecDigest } from "@charthouse/core/drift";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq, isNull } from "drizzle-orm";
import { parse } from "yaml";

import { crdOnClusters, ingestReport } from "./clusters";
import { backfillSpecDigests } from "./crd-spec-digests";
import { cachedIssues, deriveIssues, ISSUE_CACHE_COALESCE_MS, ISSUE_CACHE_FRESH_MS, ISSUE_CACHE_REFRESH_MS, issueCacheTick, issueCounts, refreshIssueCache, snoozeIssue } from "./issues";
import { markIssuesDirty } from "./realtime";
import { search } from "./search";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, crd, org } from "./testing/fixtures";

const HOUR = 3_600_000;
const CRD = "widgets.example.com";
const V1 = crd(CRD, { versions: ["v1"] });
const V2 = crd(CRD, { versions: ["v1", "v2"] });
/** How cluster state digested a revision before spec_digest existed. */
const oldDigest = (manifest: string) => crdSpecDigest((parse(manifest) as { spec: unknown }).spec);

async function reportCrd(db: Db, clusterId: string, specDigest: string) {
  await ingestReport(db, clusterId, {
    agentVersion: "test",
    kubeVersion: "v1.33.5",
    releases: [{ namespace: "widgets", name: "widgets", chart: "widgets", version: "0.2.0", appVersion: null, status: "deployed", revision: 2, managedBy: "flux", updatedAt: null }],
    crds: [{ name: CRD, group: "example.com", kind: "Widget", scope: "Namespaced", servedVersions: ["v1"], storageVersion: "v1", storedVersions: ["v1"], specDigest }],
  });
}

/** widgets 0.1.0 (CRD v1) and 0.2.0 (v1+v2); dev-a runs 0.2.0 with 0.1.0's CRD (behind), prod-a a hand-edited one. */
async function fleet(db: Db) {
  const o = await org(db);
  const chart = await authoredChart(db, o.id, "widgets", [{ files: { "crds/widgets.yaml": V1 } }, { files: { "crds/widgets.yaml": V2 } }]);
  const dev = await cluster(db, o.id, { name: "dev-a", environment: "dev" });
  const prod = await cluster(db, o.id, { name: "prod-a", environment: "prod", driver: "helm" });
  await reportCrd(db, dev.id, oldDigest(V1));
  await reportCrd(db, prod.id, "0".repeat(64));
  return { o, chart, dev, prod };
}

const cacheRow = async (db: Db, orgId: string) => (await db.select().from(schema.issueCache).where(eq(schema.issueCache.organizationId, orgId)))[0];

describe.skipIf(!hasTestDb)("issue cache (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("counts from the snapshot match deriving now, triage applied live on top", async () => {
    const db = await testDb();
    const { o, dev } = await fleet(db);
    const now = new Date();
    const derived = await issueCounts(db, o.id, now);
    const cached = await issueCounts(db, o.id, now, { maxAgeMs: ISSUE_CACHE_FRESH_MS });
    expect(cached).toEqual(derived);
    expect(cached.total).toBeGreaterThan(0);
    expect((await cachedIssues(db, o.id, now)).map((d) => d.key).sort()).toEqual((await deriveIssues(db, o.id, now)).map((d) => d.key).sort());

    // A snooze is triage state: the badge drops at once, without re-deriving.
    const before = (await cacheRow(db, o.id))!.computedAt;
    await snoozeIssue(db, o.id, `drift:${dev.id}:${CRD}`, new Date(now.getTime() + HOUR), null, o.owner, now);
    const after = await issueCounts(db, o.id, new Date(now.getTime() + 1000), { maxAgeMs: ISSUE_CACHE_FRESH_MS });
    expect(after.total).toBe(cached.total - 1);
    expect((await cacheRow(db, o.id))!.computedAt).toEqual(before);
  });

  test("a fresh snapshot is served until it's too old; startedAt survives the round trip", async () => {
    const db = await testDb();
    const { o, dev } = await fleet(db);
    const t0 = new Date();
    const first = await cachedIssues(db, o.id, t0);
    const silentKey = `silent:${dev.id}`;
    expect(first.some((d) => d.key === silentKey)).toBe(false);

    // dev-a goes silent, but nothing marked the cache: readers keep the snapshot while it's fresh…
    await db
      .update(schema.clusters)
      .set({ lastSeenAt: new Date(t0.getTime() - 3 * HOUR) })
      .where(eq(schema.clusters.id, dev.id));
    const served = await cachedIssues(db, o.id, new Date(t0.getTime() + 60_000));
    expect(served.some((d) => d.key === silentKey)).toBe(false);
    for (const d of served) expect(d.startedAt === null || d.startedAt instanceof Date).toBe(true);
    // …and re-derive once it's older than ISSUE_CACHE_FRESH_MS (or when asked to derive now).
    expect((await cachedIssues(db, o.id, new Date(t0.getTime() + 60_000), 0)).some((d) => d.key === silentKey)).toBe(true);
    // A snapshot computed at t0 is re-derived by a reader once it's older than ISSUE_CACHE_FRESH_MS.
    await refreshIssueCache(db, o.id, t0);
    const stale = await cachedIssues(db, o.id, new Date(t0.getTime() + ISSUE_CACHE_FRESH_MS + 1000));
    expect(stale.some((d) => d.key === silentKey)).toBe(true);
    expect((await cacheRow(db, o.id))!.computedAt.getTime()).toBe(t0.getTime() + ISSUE_CACHE_FRESH_MS + 1000);
  });

  test("a dirty snapshot is re-derived at most once per 10 s, and a mark made while deriving survives", async () => {
    const db = await testDb();
    const { o } = await fleet(db);
    const t0 = new Date();
    await refreshIssueCache(db, o.id, t0);
    await markIssuesDirty(db, o.id, new Date(t0.getTime() + 1000));
    // Within the window: still served (coalesced).
    await cachedIssues(db, o.id, new Date(t0.getTime() + 5000));
    expect((await cacheRow(db, o.id))!.computedAt.getTime()).toBe(t0.getTime());
    // Past it: re-derived, and clean.
    await cachedIssues(db, o.id, new Date(t0.getTime() + ISSUE_CACHE_COALESCE_MS + 1000));
    let row = (await cacheRow(db, o.id))!;
    expect(row.computedAt.getTime()).toBe(t0.getTime() + ISSUE_CACHE_COALESCE_MS + 1000);
    expect(row.dirtyAt).toBeNull();

    // A change marked after a derivation started (its `now`) stays marked when that derivation stores.
    const t1 = new Date(t0.getTime() + 20_000);
    await markIssuesDirty(db, o.id, new Date(t1.getTime() + 500));
    await refreshIssueCache(db, o.id, t1);
    row = (await cacheRow(db, o.id))!;
    expect(row.dirtyAt!.getTime()).toBe(t1.getTime() + 500);
  });

  test("the job: missing and stale snapshots are derived, fresh ones left alone, dirty ones after the window", async () => {
    const db = await testDb();
    const { o } = await fleet(db);
    const other = await org(db);
    const t0 = new Date();
    let out = await issueCacheTick(db, t0);
    expect(out).toEqual({ organizations: 2, refreshed: 2, failed: 0 });
    expect(await cacheRow(db, other.id)).toBeDefined();

    out = await issueCacheTick(db, new Date(t0.getTime() + 15_000));
    expect(out.refreshed).toBe(0);

    await markIssuesDirty(db, o.id, new Date(t0.getTime() + 16_000));
    out = await issueCacheTick(db, new Date(t0.getTime() + 20_000));
    expect(out.refreshed).toBe(1);
    expect((await cacheRow(db, o.id))!.computedAt.getTime()).toBe(t0.getTime() + 20_000);

    out = await issueCacheTick(db, new Date(t0.getTime() + ISSUE_CACHE_REFRESH_MS + 1000));
    expect(out.refreshed).toBe(1); // `other`; `o` was re-derived at +20 s
  });

  test("a changed agent report marks the cache dirty; an unchanged one doesn't", async () => {
    const db = await testDb();
    const { o, prod } = await fleet(db);
    await refreshIssueCache(db, o.id);
    await reportCrd(db, prod.id, "0".repeat(64));
    expect((await cacheRow(db, o.id))!.dirtyAt).toBeNull();
    await reportCrd(db, prod.id, oldDigest(V2));
    expect((await cacheRow(db, o.id))!.dirtyAt).not.toBeNull();
  });

  test("search finds issue titles in the snapshot", async () => {
    const db = await testDb();
    const { o } = await fleet(db);
    const derived = await search(db, o.id, "widgets");
    const cached = await search(db, o.id, "widgets", 5, { issueMaxAgeMs: ISSUE_CACHE_FRESH_MS });
    expect(cached.issues.length).toBeGreaterThan(0);
    expect(cached.issues).toEqual(derived.issues);
  });
});

describe.skipIf(!hasTestDb)("crd_revisions.spec_digest (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("stored at import, equal to the digest cluster state used to compute from the manifest", async () => {
    const db = await testDb();
    await fleet(db);
    const revs = await db.select({ manifest: schema.crdRevisions.manifest, specDigest: schema.crdRevisions.specDigest }).from(schema.crdRevisions);
    expect(revs.length).toBe(2);
    for (const r of revs) expect(r.specDigest).toBe(oldDigest(r.manifest));
  });

  test("revisions from before the column: cluster state still classifies drift (and fills them in); the job backfills the rest", async () => {
    const db = await testDb();
    const { o } = await fleet(db);
    const expected = (await crdOnClusters(db, o.id, CRD)).map((r) => [r.cluster, r.drift]);
    expect(expected).toEqual([
      ["dev-a", "behind"],
      ["prod-a", "modified"],
    ]);

    await db.update(schema.crdRevisions).set({ specDigest: null });
    expect((await crdOnClusters(db, o.id, CRD)).map((r) => [r.cluster, r.drift])).toEqual(expected);
    expect((await db.select().from(schema.crdRevisions).where(isNull(schema.crdRevisions.specDigest))).length).toBe(0);

    await db.update(schema.crdRevisions).set({ specDigest: null });
    expect(await backfillSpecDigests(db, 1)).toEqual({ filled: 1, remaining: true });
    expect(await backfillSpecDigests(db)).toEqual({ filled: 1, remaining: false });
    expect(await backfillSpecDigests(db)).toEqual({ filled: 0, remaining: false });
    const revs = await db.select({ manifest: schema.crdRevisions.manifest, specDigest: schema.crdRevisions.specDigest }).from(schema.crdRevisions);
    for (const r of revs) expect(r.specDigest).toBe(oldDigest(r.manifest));
  });
});
