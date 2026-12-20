/**
 * Relations: live resource tree snapshots (stored per cluster and release by
 * each agent report, read back org-scoped) and the blast radius of a chart
 * upgrade over the organization's releases.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { ReleaseResource } from "@charthouse/core/resource-tree";
import type { Db } from "@charthouse/db";

import { blastRadius } from "./blast-radius";
import { createCluster, ingestReport, type AgentReportInput } from "./clusters";
import { getReleaseTree } from "./resource-tree";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, crd, org } from "./testing/fixtures";

const notFound = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: "NOT_FOUND" });
const DIGEST = "0".repeat(64);

const container = { name: "app", ready: false, restarts: 7, waiting: "CrashLoopBackOff", lastExitCode: 1, lastReason: "Error", lastMessage: "field not found, line 12: providers.kubernetesGateway.experimentalChannel", lastFinishedAt: "2026-12-03T10:00:00.000Z" };
const resources: ReleaseResource[] = [
  { kind: "Deployment", name: "billing-api", namespace: "billing", uid: "d1", owners: [], status: { desired: 2, ready: 1 }, events: [] },
  { kind: "ReplicaSet", name: "billing-api-7d9f", namespace: "billing", uid: "rs1", owners: ["d1"], status: { desired: 2, ready: 1, revision: "3" }, events: [] },
  { kind: "Pod", name: "billing-api-7d9f-a", namespace: "billing", uid: "p1", owners: ["rs1"], status: { phase: "Running", containers: [{ ...container, ready: true, restarts: 0, waiting: null, lastExitCode: null, lastReason: null, lastMessage: null, lastFinishedAt: null }] }, events: [] },
  { kind: "Pod", name: "billing-api-7d9f-b", namespace: "billing", uid: "p2", owners: ["rs1"], status: { phase: "Running", containers: [container] }, events: [{ reason: "BackOff", message: "Back-off restarting failed container", count: 12, lastSeen: "2026-12-03T10:01:00.000Z" }] },
  { kind: "Service", name: "billing-api", namespace: "billing", uid: "s1", owners: [], status: { detail: "ClusterIP · 1 port" }, events: [] },
];

type Release = AgentReportInput["releases"][number];
const release = (version: string, o: Partial<Release> = {}): Release => ({
  namespace: "billing",
  name: "billing-api",
  chart: "billing-api",
  version,
  appVersion: null,
  status: "deployed",
  revision: 3,
  managedBy: "flux",
  updatedAt: null,
  ...o,
});
const send = (db: Db, clusterId: string, releases: Release[], crds: AgentReportInput["crds"] = []) => ingestReport(db, clusterId, { agentVersion: "0.3.0", kubeVersion: "v1.33.5", releases, crds });
const liveCrd = (name: string, objects?: number) => ({
  name,
  group: name.split(".").slice(1).join("."),
  kind: "Widget",
  scope: "Namespaced" as const,
  servedVersions: ["v1"],
  storageVersion: "v1",
  storedVersions: ["v1"],
  specDigest: DIGEST,
  ...(objects !== undefined ? { objects } : {}),
});

describe.skipIf(!hasTestDb)("relations (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("resource tree snapshots: stored per report, read back as a tree, cleared when a report has none", async () => {
    const db = await testDb();
    const a = await org(db);
    const chart = await authoredChart(db, a.id, "billing-api", [{}, {}]);
    const { id } = await createCluster(db, a.id, { name: "prod-a", environment: "prod", driver: "flux" });
    await send(db, id, [release("0.2.0", { resources, resourcesTruncated: true }), release("0.1.0", { name: "other", namespace: "other" })]);

    const tree = await getReleaseTree(db, a.id, { clusterId: id, namespace: "billing", name: "billing-api" });
    expect(tree.cluster).toMatchObject({ id, name: "prod-a", driver: "flux" });
    expect(tree.release).toMatchObject({ chart: "billing-api", version: "0.2.0", revision: 3, managedBy: "flux" });
    expect(tree.truncated).toBe(true);
    expect(tree.reportedAt).not.toBeNull();
    expect(tree.health).toBe("degraded");
    expect(tree.nodes.map((n) => [n.depth, n.kind, n.name, n.health])).toEqual([
      [0, "Deployment", "billing-api", "progressing"],
      [1, "ReplicaSet", "billing-api-7d9f", "progressing"],
      [2, "Pod", "billing-api-7d9f-a", "healthy"],
      [2, "Pod", "billing-api-7d9f-b", "degraded"],
      [0, "Service", "billing-api", "healthy"],
    ]);
    expect(tree.nodes[3]!.events[0]!.reason).toBe("BackOff");
    // The crash reads like a removed values key: compare 0.2.0's values with 0.1.0's.
    expect(tree.valuesHint).toEqual({ chartId: chart.chartId, chartVersionId: chart.versions[1]!.id, againstVersionId: chart.versions[0]!.id, message: container.lastMessage });

    // A release the agent sent no resources for has a tree with no snapshot.
    const other = await getReleaseTree(db, a.id, { clusterId: id, namespace: "other", name: "other" });
    expect(other).toMatchObject({ reportedAt: null, nodes: [], valuesHint: null, health: "unknown" });

    // An older agent (no resources) replaces the snapshot with nothing: no stale tree.
    await send(db, id, [release("0.2.0")]);
    expect((await getReleaseTree(db, a.id, { clusterId: id, namespace: "billing", name: "billing-api" })).reportedAt).toBeNull();
    await notFound(getReleaseTree(db, a.id, { clusterId: id, namespace: "billing", name: "nope" }));
  });

  test("another organization's cluster and its releases are NOT_FOUND", async () => {
    const db = await testDb();
    const a = await org(db, { name: "acme" });
    const b = await org(db, { name: "globex" });
    const { id } = await createCluster(db, a.id, { name: "prod-a", driver: "flux" });
    await send(db, id, [release("0.1.0", { resources })]);
    await notFound(getReleaseTree(db, b.id, { clusterId: id, namespace: "billing", name: "billing-api" }));
    // B's same-named chart doesn't produce a values hint for A's release either.
    await authoredChart(db, b.id, "billing-api", [{}]);
    expect((await getReleaseTree(db, a.id, { clusterId: id, namespace: "billing", name: "billing-api" })).valuesHint).toBeNull();
  });

  test("blast radius: releases by environment, CRD changes per starting version, objects, and what can't be rolled back", async () => {
    const db = await testDb();
    const a = await org(db, { name: "acme" });
    const b = await org(db, { name: "globex" });
    const chart = await authoredChart(db, a.id, "billing-api", [
      { files: { "crds/widgets.yaml": crd("widgets.example.com", { versions: ["v1"] }) } },
      { files: { "crds/widgets.yaml": crd("widgets.example.com", { versions: ["v1", "v2"], storage: "v2" }) } },
    ]);
    const dev = await createCluster(db, a.id, { name: "dev-a", environment: "dev", driver: "flux" });
    const prodHelm = await createCluster(db, a.id, { name: "prod-helm", environment: "prod", driver: "helm" });
    const prodArgo = await createCluster(db, a.id, { name: "prod-argo", environment: "prod", driver: "argocd" });
    await send(db, dev.id, [release("0.1.0", { status: "failed" })], [liveCrd("widgets.example.com", 12)]);
    await send(db, prodHelm.id, [release("0.1.0", { managedBy: "helm" })], [liveCrd("widgets.example.com", 30)]);
    await send(db, prodArgo.id, [release("0.2.0", { managedBy: "argocd" })], [liveCrd("widgets.example.com", 5)]);
    // Another organization's cluster runs a same-named chart: never counted.
    const other = await createCluster(db, b.id, { name: "prod-x", environment: "prod", driver: "helm" });
    await send(db, other.id, [release("0.1.0")], [liveCrd("widgets.example.com", 999)]);

    const r = await blastRadius(db, a.id, { chartId: chart.chartId });
    expect(r.target).toEqual({ id: chart.versions[1]!.id, version: "0.2.0" });
    expect(r.versions.map((v) => v.version)).toEqual(["0.2.0", "0.1.0"]);
    expect(r.environments.map((e) => [e.name, e.clusters.map((c) => [c.cluster, c.driver, c.move, c.health])])).toEqual([
      ["dev", [["dev-a", "flux", "moves", "degraded"]]],
      [
        "prod",
        [
          ["prod-argo", "argocd", "already", "unknown"],
          ["prod-helm", "helm", "moves", "unknown"],
        ],
      ],
    ]);
    expect(r.versionsNow).toEqual([
      { version: "0.2.0", releases: 1, move: "already", inCatalog: true, chartVersionId: chart.versions[1]!.id },
      { version: "0.1.0", releases: 2, move: "moves", inCatalog: true, chartVersionId: chart.versions[0]!.id },
    ]);
    expect(r.crds).toHaveLength(1);
    expect(r.crds[0]).toMatchObject({ name: "widgets.example.com", status: "changed", storageChange: true, fromVersions: ["0.1.0"], releases: 2, objects: 42 });
    expect(r.totals).toMatchObject({ releases: 3, clusters: 3, moving: 2, crdsChanged: 1, crdsTotal: 1, customObjects: 47, affectedObjects: 42, cantRollBack: 2, environments: ["dev", "prod"] });
    expect(r.cantRollBack.map((x) => [x.kind, x.clusters.map((c) => c.name)])).toEqual([
      ["direct-crds", ["prod-helm"]],
      ["storage-version", ["dev-a", "prod-helm"]],
    ]);

    // Targeting the version most releases already run: nothing moves from it.
    const same = await blastRadius(db, a.id, { chartId: chart.chartId, toVersionId: chart.versions[0]!.id });
    expect(same.totals.moving).toBe(0);
    expect(same.environments.flatMap((e) => e.clusters).find((c) => c.cluster === "prod-argo")!.move).toBe("newer");

    // Org scoping: another organization's chart and versions are NOT_FOUND.
    await notFound(blastRadius(db, b.id, { chartId: chart.chartId }));
    const chartB = await authoredChart(db, b.id, "billing-api", [{}]);
    await notFound(blastRadius(db, a.id, { chartId: chartB.chartId }));
    await notFound(blastRadius(db, b.id, { chartId: chartB.chartId, toVersionId: chart.versions[0]!.id }));
    expect((await blastRadius(db, b.id, { chartId: chartB.chartId })).environments.flatMap((e) => e.clusters.map((c) => c.cluster))).toEqual(["prod-x"]);
  });
});
