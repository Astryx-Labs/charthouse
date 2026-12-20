/**
 * Rendered checks and object diffs end to end: the real renderer service (apps/renderer, in-process)
 * running the fake helm (apps/renderer/test/fake-helm.ts), so nothing is downloaded and output is
 * deterministic. The fake emits a Deployment per release plus objects switched on by `fake.*` values.
 */
import { beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { schema } from "@charthouse/db";

import { createRenderer } from "../../../apps/renderer/src/server";
import { ingestReport } from "./clusters";
import { createRollout, getRollout, previewRollout } from "./rollouts";
import { chartVersionDependencies, renderedManifests } from "./rendering";
import type { RendererDeps } from "./render";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, cluster, crd, fixtureOrigin, org } from "./testing/fixtures";

// Each preview renders through the in-process renderer and a spawned fake helm; on CI runners
// that takes ~5 s, over bun's 5 s default. A timed-out test kept rendering and wrote to
// render_cache after the next test's reset (an FK error between tests).
setDefaultTimeout(30_000);

const FAKE_HELM = join(import.meta.dir, "..", "..", "..", "apps", "renderer", "test", "fake-helm.ts");
const TOKEN = "r".repeat(40);
let renderer: RendererDeps;
let calls = 0;

beforeAll(() => {
  chmodSync(FAKE_HELM, 0o755);
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "render-domain-")));
  const service = createRenderer({ token: TOKEN, helmBin: FAKE_HELM, tmpDir: tmp, timeoutMs: 10_000, maxOutputBytes: 1 << 20, maxYamlBytes: 1 << 20, maxArchiveBytes: 20 << 20, maxValuesBytes: 1 << 20, concurrency: 2, queue: 16 });
  renderer = {
    url: "http://renderer.test",
    token: TOKEN,
    blobs,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      return service.fetch(new Request(input, init));
    }) as typeof fetch,
  };
});

async function reportAs(db: Awaited<ReturnType<typeof testDb>>, clusterId: string, kubeVersion: string, releases: { chart: string; version: string }[], crds: string[] = []) {
  await ingestReport(db, clusterId, {
    agentVersion: "test",
    kubeVersion,
    releases: releases.map((r) => ({ namespace: r.chart, name: r.chart, chart: r.chart, version: r.version, appVersion: null, status: "deployed", revision: 1, managedBy: "flux" as const, updatedAt: null, origin: fixtureOrigin(r)! })),
    crds: crds.map((name) => ({ name, group: name.split(".").slice(1).join("."), kind: "Certificate", scope: "Namespaced" as const, servedVersions: ["v1"], storageVersion: "v1", storedVersions: ["v1"], specDigest: "0".repeat(64) })),
  });
}

describe.skipIf(!hasTestDb)("rendered checks (database, fake helm)", () => {
  beforeEach(async () => {
    await resetDb(await testDb());
    calls = 0;
  });

  async function setup() {
    const db = await testDb();
    const o = await org(db);
    await authoredChart(db, o.id, "cert-manager", [{ files: { "crds/certificates.yaml": crd("certificates.cert-manager.io") } }]);
    const chart = await authoredChart(db, o.id, "billing-api", [
      { values: { "fake.probe": false, "fake.image": "web:1" } },
      { values: { "fake.probe": false, "fake.image": "web:2", "fake.legacyIngress": true, "fake.certificate": true, "fake.secret": { password: "s3cret-value" }, "fake.extra": [{ apiVersion: "v1", kind: "ConfigMap", name: "shared" }] } },
    ]);
    const from = chart.versions[0]!.version;
    const old = await cluster(db, o.id, { name: "old-a", environment: "dev" });
    const fresh = await cluster(db, o.id, { name: "new-a", environment: "dev" });
    await reportAs(db, old.id, "v1.21.14", [{ chart: "billing-api", version: from }], ["certificates.cert-manager.io"]);
    await reportAs(db, fresh.id, "v1.33.5", [{ chart: "billing-api", version: from }]);
    return { db, o, chart, old, fresh, input: { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["dev"] } } };
  }

  test("removed APIs and missing dependencies hold a cluster; the other gets an object diff", async () => {
    const { db, o, input } = await setup();
    const plan = await previewRollout(db, o.id, input, renderer);

    expect(plan.targets.map((t) => t.name)).toEqual(["old-a"]);
    const held = plan.excluded.find((e) => e.name === "new-a")!;
    expect(held.blocked).toBe(true);
    expect(held.reason).toContain("Ingress");
    expect(held.reason).toContain("removed in Kubernetes 1.22");
    expect(held.reason).toContain("billing-api renders Certificate (cert-manager.io/v1): cert-manager must be installed first; new-a doesn't run it");

    const checks = plan.renderedChecks!;
    expect(checks.configured).toBe(true);
    const oldCheck = checks.clusters.find((c) => c.name === "old-a")!;
    expect(oldCheck.status).toBe("ok");
    expect(oldCheck.removedApis).toEqual([{ apiVersion: "extensions/v1beta1", kind: "Ingress", name: "billing-api/billing-api", removedIn: "1.22", replacement: "networking.k8s.io/v1", removed: false }]);
    expect(oldCheck.dependencies).toEqual([{ chart: "cert-manager", crd: "certificates.cert-manager.io", apiVersion: "cert-manager.io/v1", kind: "Certificate", installed: true }]);
    expect(plan.notes.some((n) => n.includes("deprecated APIs"))).toBe(true);

    const diff = plan.targets[0]!.objectDiff!;
    expect(diff.status).toBe("ok");
    if (diff.status !== "ok") throw new Error("no diff");
    expect(diff).toMatchObject({ changed: 1, added: 4, removed: 0 });
    const dep = diff.objects.find((x) => x.kind === "Deployment")!;
    expect(dep.changes).toContainEqual({ path: "spec.template.spec.containers[app].image", kind: "changed", before: "web:1", after: "web:2" });
    const secret = diff.objects.find((x) => x.kind === "Secret")!;
    expect(secret.status).toBe("added");
    // (The values diff shows chart defaults as before; values layers refuse credentials. The object diff never shows Secret data.)
    expect(JSON.stringify(plan.targets[0]!.objectDiff)).not.toContain("s3cret-value");
    expect(JSON.stringify(plan.renderedChecks)).not.toContain("s3cret-value");

    // Stored with the rollout, shown on its page.
    const { ref } = await createRollout(db, o.id, input, o.owner, { renderer });
    const r = await getRollout(db, o.id, ref);
    expect(r.renderedChecks?.clusters.map((c) => c.status).sort()).toEqual(["held", "ok"]);
    expect(r.targets[0]!.objectDiff?.status).toBe("ok");
    // The render cache never keeps Secret values.
    const cached = await db.select({ objects: schema.renderCache.objects }).from(schema.renderCache);
    expect(JSON.stringify(cached)).not.toContain("s3cret-value");
  });

  test("renders are cached: a second preview calls the renderer for nothing", async () => {
    const { db, o, input } = await setup();
    await previewRollout(db, o.id, input, renderer);
    const first = calls;
    expect(first).toBeGreaterThan(0);
    await previewRollout(db, o.id, input, renderer);
    expect(calls).toBe(first);
  });

  test("another release's last render owning the same object holds the cluster", async () => {
    const { db, o, old, input } = await setup();
    const [render] = await db
      .insert(schema.renderCache)
      .values({ organizationId: o.id, chartDigest: "f".repeat(64), releaseName: "legacy", releaseNamespace: "billing-api", valuesDigest: "a", capabilitiesDigest: "b", manifests: [{ apiVersion: "v1", kind: "ConfigMap", name: "shared", namespace: "billing-api" }] })
      .returning({ id: schema.renderCache.id });
    const legacy = await authoredChart(db, o.id, "legacy");
    await db.insert(schema.renderedReleases).values({ clusterId: old.id, namespace: "billing-api", name: "legacy", chartVersionId: legacy.versions[0]!.id, renderId: render!.id });
    await db.insert(schema.observedReleases).values({ clusterId: old.id, namespace: "billing-api", name: "legacy", releaseNamespace: "billing-api", releaseName: "legacy", chart: "legacy", version: legacy.versions[0]!.version, status: "deployed", managedBy: "flux", observedAt: new Date() });

    const plan = await previewRollout(db, o.id, input, renderer);
    expect(plan.targets).toEqual([]);
    const held = plan.excluded.find((e) => e.name === "old-a")!;
    expect(held.reason).toContain("ConfigMap billing-api/shared is already rendered by release billing-api/legacy");
  });

  test("not configured: the plan is unchanged and says so", async () => {
    const { db, o, input } = await setup();
    const plan = await previewRollout(db, o.id, input, null);
    expect(plan.targets.map((t) => t.name).sort()).toEqual(["new-a", "old-a"]);
    expect(plan.renderedChecks).toEqual({ configured: false, message: expect.stringContaining("not configured"), clusters: [] });
    expect(plan.targets[0]!.objectDiff).toBeUndefined();
  });

  test("a renderer that's down never holds anything", async () => {
    const { db, o, input } = await setup();
    const down: RendererDeps = { ...renderer, fetch: (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch };
    const plan = await previewRollout(db, o.id, input, down);
    expect(plan.targets).toHaveLength(2);
    expect(plan.notes.some((n) => n.includes("couldn't run for 2 clusters"))).toBe(true);
    expect(plan.targets[0]!.objectDiff?.status).toBe("unavailable");
  });

  test("chart pages: rendered manifests for a cluster, and the dependency graph both ways", async () => {
    const { db, o, chart, old } = await setup();
    const out = await renderedManifests(db, o.id, renderer, { chartVersionId: chart.versions[1]!.id, clusterId: old.id });
    expect(out.status).toBe("ok");
    expect(out.manifests.map((m) => m.kind).sort()).toEqual(["Certificate", "ConfigMap", "Deployment", "Ingress", "Secret"]);
    expect((await renderedManifests(db, o.id, null, { chartVersionId: chart.versions[1]!.id })).status).toBe("not_configured");

    // Nothing rendered for a release yet: the graph comes from template text (the authored chart has no Certificate).
    expect((await chartVersionDependencies(db, o.id, chart.versions[1]!.id)).source).toBe("templates");
    await previewRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["dev"] } }, renderer);
    // The plan recorded the running version's render; a version that rendered a Certificate depends on cert-manager.
    const deps = await chartVersionDependencies(db, o.id, chart.versions[0]!.id);
    expect(deps.source).toBe("rendered");
  });
});
