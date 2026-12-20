/**
 * Agent report ingestion writes only what changed (clusters.ingestReport): per-section digests kept on the
 * cluster row decide which of observed_releases, observed_crds, release_resource_snapshots,
 * observed_release_images, cluster_api_resources and cluster_vulnerabilities are rewritten. A row's xmin (the
 * transaction that wrote it) shows whether it was touched.
 */
import { beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq, sql } from "drizzle-orm";

import { createCluster, ingestReport, reportSectionDigests, type AgentReportInput } from "./clusters";
import { cachedIssues } from "./issues";
import { recordClusterVulnerabilities } from "./scanning";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { org } from "./testing/fixtures";

setDefaultTimeout(30_000);

const TABLES = ["observed_releases", "observed_crds", "release_resource_snapshots", "observed_release_images", "cluster_api_resources", "cluster_vulnerabilities"] as const;
type Table = (typeof TABLES)[number];

const DIGEST = `sha256:${"a".repeat(64)}`;

function fullReport(): AgentReportInput {
  const release = (name: string, image: string) => ({
    namespace: name,
    name,
    chart: name,
    version: "1.0.0",
    appVersion: null,
    status: "deployed",
    revision: 3,
    managedBy: "flux" as const,
    updatedAt: "2026-12-01T10:00:00.000Z",
    health: { workloads: 1, ready: 1, restarts: 0, crashLooping: 0, imagePullBackOff: 0 },
    resources: [{ kind: "Deployment", name, namespace: name, status: "ready" }] as unknown as NonNullable<AgentReportInput["releases"][number]["resources"]>,
    images: [{ image, digest: DIGEST, containers: ["app"], init: false }],
  });
  return {
    agentVersion: "0.9.0",
    kubeVersion: "v1.33.5",
    releases: [release("web", "ghcr.io/acme/web:1.0.0"), release("api", "ghcr.io/acme/api:2.0.0")],
    crds: [
      { name: "widgets.acme.io", group: "acme.io", kind: "Widget", scope: "Namespaced", servedVersions: ["v1"], storageVersion: "v1", storedVersions: ["v1"], specDigest: "d1", objects: 3 },
      { name: "gadgets.acme.io", group: "acme.io", kind: "Gadget", scope: "Cluster", servedVersions: ["v1"], storageVersion: "v1", storedVersions: ["v1"], specDigest: "d2" },
    ],
    apiResources: ["v1", "apps/v1", "acme.io/v1"],
    vulnerabilityReports: {
      reports: 1,
      truncated: false,
      items: [{ namespace: "web", workloadKind: "ReplicaSet", workloadName: "web", container: "app", image: "ghcr.io/acme/web:1.0.0", digest: DIGEST, vulnerabilities: [{ cve: "CVE-2026-0001", severity: "high", pkg: "openssl", installed: "3.0.0", fixedIn: "3.0.1" }] }],
    },
  };
}

describe.skipIf(!hasTestDb)("agent report ingestion (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  async function setup() {
    const db = await testDb();
    const o = await org(db);
    const { id } = await createCluster(db, o.id, { name: "prod-a", driver: "flux" });
    return { db, o, clusterId: id };
  }

  /** Each table's rows for the cluster, as "ctid@xmin": equal before and after means not rewritten. */
  async function rowVersions(db: Db, clusterId: string): Promise<Record<Table | "clusters", string[]>> {
    const out = {} as Record<Table | "clusters", string[]>;
    for (const t of TABLES) {
      const rows = (await db.execute(sql.raw(`select ctid::text || '@' || xmin::text as v from ${t} where cluster_id = '${clusterId}' order by 1`))) as unknown as { v: string }[];
      out[t] = rows.map((r) => r.v);
    }
    const c = (await db.execute(sql.raw(`select ctid::text || '@' || xmin::text as v from clusters where id = '${clusterId}'`))) as unknown as { v: string }[];
    out.clusters = c.map((r) => r.v);
    return out;
  }

  const rewritten = (a: Record<string, string[]>, b: Record<string, string[]>) =>
    Object.keys(a)
      .filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
      .sort();

  test("the first report writes every section; the same report again writes only last_seen_at", async () => {
    const { db, clusterId } = await setup();
    const first = await ingestReport(db, clusterId, fullReport());
    expect(first.changed.sort()).toEqual(["apiResources", "crds", "images", "meta", "releases", "trees", "vulnerabilities"]);
    const before = await rowVersions(db, clusterId);
    for (const t of TABLES) expect(before[t].length).toBeGreaterThan(0);
    const [seen1] = await db.select({ at: schema.clusters.lastSeenAt }).from(schema.clusters).where(eq(schema.clusters.id, clusterId));

    await Bun.sleep(5);
    const again = await ingestReport(db, clusterId, fullReport());
    expect(again.changed).toEqual([]);
    const after = await rowVersions(db, clusterId);
    // Only the cluster row (last_seen_at) was written.
    expect(rewritten(before, after)).toEqual(["clusters"]);
    const [seen2] = await db.select({ at: schema.clusters.lastSeenAt }).from(schema.clusters).where(eq(schema.clusters.id, clusterId));
    expect(seen2!.at!.getTime()).toBeGreaterThan(seen1!.at!.getTime());
  });

  test("order doesn't matter: the same releases and CRDs shuffled are unchanged", async () => {
    const { db, clusterId } = await setup();
    await ingestReport(db, clusterId, fullReport());
    const r = fullReport();
    r.releases.reverse();
    r.crds.reverse();
    r.apiResources!.reverse();
    expect((await ingestReport(db, clusterId, r)).changed).toEqual([]);
  });

  test("a changed section rewrites only that section", async () => {
    const { db, clusterId } = await setup();
    await ingestReport(db, clusterId, fullReport());

    // A CRD's object count moved: only observed_crds.
    let before = await rowVersions(db, clusterId);
    const crdChange = fullReport();
    crdChange.crds[0]!.objects = 4;
    expect((await ingestReport(db, clusterId, crdChange)).changed).toEqual(["crds"]);
    let after = await rowVersions(db, clusterId);
    expect(rewritten(before, after)).toEqual(["clusters", "observed_crds"]);
    const [widget] = await db.select({ n: schema.observedCrds.objectCount }).from(schema.observedCrds).where(eq(schema.observedCrds.name, "widgets.acme.io"));
    expect(widget!.n).toBe(4);

    // A release runs a new image digest: only its images (the release rows and trees stay).
    before = after;
    const imageChange = structuredClone(crdChange);
    imageChange.releases[0]!.images = [{ image: "ghcr.io/acme/web:1.0.1", digest: `sha256:${"b".repeat(64)}`, containers: ["app"], init: false }];
    expect((await ingestReport(db, clusterId, imageChange)).changed).toEqual(["images"]);
    after = await rowVersions(db, clusterId);
    expect(rewritten(before, after)).toEqual(["clusters", "observed_release_images"]);

    // A release's health changed: releases only.
    before = after;
    const healthChange = structuredClone(imageChange);
    healthChange.releases[1]!.health = { workloads: 1, ready: 0, restarts: 4, crashLooping: 1, imagePullBackOff: 0 };
    expect((await ingestReport(db, clusterId, healthChange)).changed).toEqual(["releases"]);
    after = await rowVersions(db, clusterId);
    expect(rewritten(before, after)).toEqual(["clusters", "observed_releases"]);

    // A release left the cluster: releases, its tree and its images go; CRDs, API resources and vulnerabilities stay.
    before = after;
    const gone = structuredClone(healthChange);
    gone.releases = gone.releases.slice(0, 1);
    expect((await ingestReport(db, clusterId, gone)).changed.sort()).toEqual(["images", "releases", "trees"]);
    after = await rowVersions(db, clusterId);
    expect(rewritten(before, after)).toEqual(["clusters", "observed_release_images", "observed_releases", "release_resource_snapshots"]);
    expect(after.observed_releases.length).toBe(1);

    // A new agent version: metadata only (on the cluster row).
    const upgraded = structuredClone(gone);
    upgraded.agentVersion = "0.10.0";
    expect((await ingestReport(db, clusterId, upgraded)).changed).toEqual(["meta"]);
    const [c] = await db.select({ v: schema.clusters.agentVersion }).from(schema.clusters).where(eq(schema.clusters.id, clusterId));
    expect(c!.v).toBe("0.10.0");
  });

  test("Argo CD sync/health and the Helm release identity are part of the releases section", async () => {
    const { db, clusterId } = await setup();
    const argoApp = (sync: string, health: string) => {
      const r = fullReport();
      r.releases.push({
        namespace: "argocd",
        name: "shop",
        chart: "shop",
        version: "1.0.0",
        appVersion: null,
        status: "deployed",
        revision: null,
        managedBy: "argocd",
        updatedAt: null,
        release: { name: "shop", namespace: "shop" },
        argo: { project: "default", destination: { server: "https://kubernetes.default.svc", name: null, namespace: "shop" }, syncStatus: sync, healthStatus: health, targetRevision: "1.0.0" } as NonNullable<AgentReportInput["releases"][number]["argo"]>,
      });
      return r;
    };
    await ingestReport(db, clusterId, argoApp("Synced", "Healthy"));
    expect((await ingestReport(db, clusterId, argoApp("Synced", "Healthy"))).changed).toEqual([]);
    expect((await ingestReport(db, clusterId, argoApp("OutOfSync", "Healthy"))).changed).toContain("releases");
    expect((await ingestReport(db, clusterId, argoApp("OutOfSync", "Degraded"))).changed).toContain("releases");
    const [row] = await db.select({ argo: schema.observedReleases.argo }).from(schema.observedReleases).where(eq(schema.observedReleases.name, "shop"));
    expect(row!.argo).toMatchObject({ syncStatus: "OutOfSync", healthStatus: "Degraded" });

    const moved = argoApp("OutOfSync", "Degraded");
    moved.releases.at(-1)!.release = { name: "shop", namespace: "shop-v2" };
    expect((await ingestReport(db, clusterId, moved)).changed).toContain("releases");
    const [after] = await db.select({ ns: schema.observedReleases.releaseNamespace }).from(schema.observedReleases).where(eq(schema.observedReleases.name, "shop"));
    expect(after!.ns).toBe("shop-v2");
  });

  test("vulnerabilities: unchanged reports leave the rows alone; absent keeps what was stored; a change rewrites them", async () => {
    const { db, clusterId } = await setup();
    await ingestReport(db, clusterId, fullReport());
    const before = await rowVersions(db, clusterId);

    // An agent that stops sending them (older, or Trivy Operator gone) keeps the last ones.
    const without = fullReport();
    delete without.vulnerabilityReports;
    delete without.apiResources;
    expect((await ingestReport(db, clusterId, without)).changed).toEqual([]);
    expect((await rowVersions(db, clusterId)).cluster_vulnerabilities).toEqual(before.cluster_vulnerabilities);

    // The direct entry point honours the same digest.
    expect(await recordClusterVulnerabilities(db, clusterId, fullReport().vulnerabilityReports)).toBe(false);
    expect((await rowVersions(db, clusterId)).cluster_vulnerabilities).toEqual(before.cluster_vulnerabilities);

    const changed = fullReport();
    changed.vulnerabilityReports!.items[0]!.vulnerabilities.push({ cve: "CVE-2026-0002", severity: "critical", pkg: "zlib", installed: "1.2", fixedIn: null });
    expect((await ingestReport(db, clusterId, changed)).changed).toEqual(["vulnerabilities"]);
    const rows = await db.select({ cve: schema.clusterVulnerabilities.cve }).from(schema.clusterVulnerabilities).where(eq(schema.clusterVulnerabilities.clusterId, clusterId));
    expect(rows.map((r) => r.cve).sort()).toEqual(["CVE-2026-0001", "CVE-2026-0002"]);
  });

  test("signals (and marks the issue cache dirty) only when something changed or the agent was silent", async () => {
    const { db, o, clusterId } = await setup();
    expect((await ingestReport(db, clusterId, fullReport())).signalled).toBe(true);
    await cachedIssues(db, o.id); // the cache row exists now, clean
    const clean = async () => {
      const [row] = await db.select().from(schema.issueCache).where(eq(schema.issueCache.organizationId, o.id));
      return !row!.dirtyAt || row!.dirtyAt < row!.computedAt;
    };
    expect(await clean()).toBe(true);

    expect((await ingestReport(db, clusterId, fullReport())).signalled).toBe(false);
    expect(await clean()).toBe(true);

    const changed = fullReport();
    changed.kubeVersion = "v1.34.0";
    expect((await ingestReport(db, clusterId, changed)).signalled).toBe(true);
    expect(await clean()).toBe(false);

    // Back after 10 minutes of silence: signalled although nothing changed.
    await db
      .update(schema.clusters)
      .set({ lastSeenAt: new Date(Date.now() - 10 * 60_000) })
      .where(eq(schema.clusters.id, clusterId));
    const back = await ingestReport(db, clusterId, changed);
    expect(back).toEqual({ changed: [], signalled: true });
  });

  test("concurrent identical reports of one cluster apply one after the other and agree", async () => {
    const { db, clusterId } = await setup();
    const outcomes = await Promise.all([ingestReport(db, clusterId, fullReport()), ingestReport(db, clusterId, fullReport()), ingestReport(db, clusterId, fullReport())]);
    // Exactly one wrote the sections; the others found them already applied.
    expect(outcomes.filter((o) => o.changed.length).length).toBe(1);
    const releases = await db.select().from(schema.observedReleases).where(eq(schema.observedReleases.clusterId, clusterId));
    expect(releases.length).toBe(2);
    const [c] = await db.select({ d: schema.clusters.reportDigests }).from(schema.clusters).where(eq(schema.clusters.id, clusterId));
    expect(c!.d).toEqual(reportSectionDigests(fullReport()));
  });

  test("deregistering clears the digests with the rows", async () => {
    const { db, o, clusterId } = await setup();
    await ingestReport(db, clusterId, fullReport());
    const { deregisterCluster } = await import("./clusters");
    await deregisterCluster(db, o.id, clusterId, "prod-a", { kind: "person", id: o.owner.id, label: o.owner.name });
    const [c] = await db.select({ d: schema.clusters.reportDigests }).from(schema.clusters).where(eq(schema.clusters.id, clusterId));
    expect(c!.d).toBeNull();
  });
});
