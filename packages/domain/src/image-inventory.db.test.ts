/**
 * The Images and Misconfigurations pages' reads: distinct running images across an organization's clusters
 * (uses, pinning, signature, findings minus "not affected", what fixing takes) and misconfigurations by rule
 * (chart defaults vs rendered with your values, coverage), and that neither leaks across organizations.
 *
 * Scans, default images and renders are written directly (the scan and render paths have their own tests in
 * scanning.db.test.ts and rendered-checks.db.test.ts): this is about the rollups.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@charthouse/db";

import { imageInventory } from "./image-inventory";
import { misconfigurationRollup } from "./misconfig-rollup";
import { markNotAffected } from "./scanning";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";

const D_WEB = `sha256:${"1".repeat(64)}`;
const D_SIDECAR = `sha256:${"2".repeat(64)}`;
const D_CILIUM = `sha256:${"3".repeat(64)}`;
const D_FIPS = `sha256:${"4".repeat(64)}`;
const WEB = "ghcr.io/acme/web:1.0";
const SIDECAR = `ghcr.io/acme/sidecar@${D_SIDECAR}`;
const CILIUM = "quay.io/cilium/cilium:v1.18.1";
const FIPS = "ghcr.io/me/web-fips:1.0-fips";

const deployment = (container: Record<string, unknown>) => ({
  apiVersion: "apps/v1",
  kind: "Deployment",
  metadata: { name: "web", namespace: "web" },
  spec: { template: { spec: { containers: [{ name: "app", image: WEB, ...container }] } } },
});

describe.skipIf(!hasTestDb)("images and misconfigurations (database)", () => {
  beforeEach(async () => {
    await resetDb(await testDb());
  });

  async function setup() {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    const web = await authoredChart(db, a.id, "web");
    const v1 = web.versions[0]!;
    const prod = await cluster(db, a.id, { name: "prod", environment: "prod" }, [
      { chart: "web", version: v1.version, images: [{ image: WEB, digest: D_WEB }, { image: SIDECAR, digest: D_SIDECAR, containers: ["proxy"] }] },
      { chart: "cilium", version: "1.18.1", namespace: "kube-system", images: [{ image: CILIUM, digest: D_CILIUM }] },
    ]);
    const stage = await cluster(db, a.id, { name: "stage", environment: "stage" }, [{ chart: "web", version: v1.version, images: [{ image: FIPS, digest: D_FIPS }] }]);
    // Another organization runs the same web image: never part of a's uses.
    await cluster(db, b.id, { name: "b-prod" }, [{ chart: "web", version: "0.1.0", images: [{ image: WEB, digest: D_WEB }] }]);

    const [webScan] = await db.insert(schema.imageScans).values({ digest: D_WEB, status: "ok", signed: false, os: "debian 12", findingsTotal: 3 }).returning();
    await db.insert(schema.imageScanFindings).values([
      { scanId: webScan!.id, cve: "CVE-2026-0001", pkg: "openssl", installed: "3.0.1", fixedIn: "3.0.2", severity: "critical" },
      { scanId: webScan!.id, cve: "CVE-2026-0002", pkg: "zlib", installed: "1.2", fixedIn: null, severity: "high" },
      { scanId: webScan!.id, cve: "CVE-2026-0003", pkg: "curl", installed: "8.0", fixedIn: "8.1", severity: "medium" },
    ]);
    await db.insert(schema.imageScans).values({ digest: D_CILIUM, status: "ok", signed: true, findingsTotal: 0 });
    await db.insert(schema.imageScans).values({ digest: D_FIPS, status: "failed", error: "pull denied" });
    // web 0.1.0's default image is the one prod runs.
    await db.insert(schema.chartVersionImages).values({ chartVersionId: v1.id, ref: WEB, registry: "ghcr.io", repository: "acme/web", tag: "1.0", digest: D_WEB, status: "scanned", scanId: webScan!.id });
    return { db, a, b, web, v1, prod, stage };
  }

  test("images: one row per digest with every use, pinning, signature and counts", async () => {
    const { db, a, web, v1, prod, stage } = await setup();
    const inv = await imageInventory(db, a.id);
    expect(inv.images.map((i) => i.display).sort()).toEqual([CILIUM, `ghcr.io/acme/sidecar@${D_SIDECAR.slice(0, 19)}`, FIPS, WEB].sort());
    const w = inv.images.find((i) => i.digest === D_WEB)!;
    expect(w).toMatchObject({ repository: "ghcr.io/acme/web", tag: "1.0", pinned: false, status: "scanned", signed: false, os: "debian 12", counts: { kev: 0, critical: 1, high: 1, medium: 1, low: 0 }, criticalWithFix: 1, notAffected: 0, fixableMatching: 2 });
    expect(w.uses).toHaveLength(1);
    expect(w.uses[0]).toMatchObject({ clusterId: prod.id, cluster: "prod", environment: "prod", namespace: "web", name: "web", chart: "web", version: v1.version, specImage: WEB });
    expect(w.uses[0]!.fix).toEqual({ kind: "chart-default", chart: "web", chartId: web.chartId, chartVersionId: v1.id, version: v1.version });
    expect(w.fixable.map((f) => f.cve)).toEqual(["CVE-2026-0001", "CVE-2026-0003"]);

    const side = inv.images.find((i) => i.digest === D_SIDECAR)!;
    expect(side).toMatchObject({ pinned: true, status: "pending", signed: null, reason: "Waiting for the security-scan job" });
    expect(side.uses[0]!.containers).toEqual(["proxy"]);
    expect(side.uses[0]!.fix.kind).toBe("values-override");

    const fips = inv.images.find((i) => i.digest === D_FIPS)!;
    expect(fips).toMatchObject({ status: "failed", reason: "pull denied" });
    expect(fips.uses[0]).toMatchObject({ clusterId: stage.id, fix: { kind: "values-override", sameRepository: false } });

    const cil = inv.images.find((i) => i.digest === D_CILIUM)!;
    expect(cil).toMatchObject({ signed: true, counts: { critical: 0 } });
    expect(cil.uses[0]!.fix).toEqual({ kind: "chart-not-imported", chart: "cilium" });

    expect(inv.totals).toEqual({ images: 4, unsigned: 1, signatureUnknown: 2, verified: 0, untrusted: 0, criticalWithFix: 1, criticalWithFixCharts: 1, exploited: 0, tagOnly: 3, releases: 3, clusters: 2, scanned: 2, releasesWithoutImages: 0 });
    // Ranked: critical with a fix first.
    expect(inv.images[0]!.digest).toBe(D_WEB);
  });

  test("images: not affected decisions come off the counts", async () => {
    const { db, a } = await setup();
    await markNotAffected(db, a.id, { cve: "CVE-2026-0001", scope: "image", image: "ghcr.io/acme/web", reason: "openssl isn't reachable from the app" }, { id: a.owner.id, name: a.owner.name });
    const w = (await imageInventory(db, a.id)).images.find((i) => i.digest === D_WEB)!;
    expect(w).toMatchObject({ counts: { critical: 0, high: 1, medium: 1 }, criticalWithFix: 0, notAffected: 1, fixableMatching: 1 });
  });

  test("images: another organization sees only its own", async () => {
    const { db, b } = await setup();
    const inv = await imageInventory(db, b.id);
    expect(inv.images).toHaveLength(1);
    expect(inv.images[0]!.uses.map((u) => u.cluster)).toEqual(["b-prod"]);
    expect(inv.images[0]!.uses[0]!.fix).toEqual({ kind: "chart-not-imported", chart: "web" });
    const none = await org(db);
    expect((await imageInventory(db, none.id)).images).toEqual([]);
  });

  test("misconfigurations: chart defaults, rendered with your values, and what isn't checked", async () => {
    const { db, a, b, v1, prod } = await setup();
    await db.insert(schema.chartVersionScans).values({
      chartVersionId: v1.id,
      status: "done",
      finishedAt: new Date(),
      misconfigurations: [{ rule: "run-as-root", severity: "high", message: "Container app can run as root", object: { apiVersion: "apps/v1", kind: "Deployment", name: "web", namespace: "default" }, container: "app", fix: "securityContext.runAsNonRoot: true" }],
    });

    const defaults = await misconfigurationRollup(db, a.id, { view: "defaults" });
    expect(defaults.deployedAvailable).toBe(false);
    expect(defaults.rules.map((r) => [r.rule, r.title, r.severity, r.releases, r.objects, r.fixIn])).toEqual([["run-as-root", "Runs as root", "high", 2, 2, "chart"]]);
    expect(defaults.rules[0]!.occurrences.map((o) => o.release.cluster).sort()).toEqual(["prod", "stage"]);
    expect(defaults.totals).toEqual({ failingRules: 1, criticalOrHigh: 1, fixableInValues: null, releasesFailing: 2, checked: 2, releases: 3, notImported: { releases: 1, charts: ["cilium"] }, versionNotImported: 0, notScanned: 0, notRendered: 2, accepted: { exceptions: 0, expiresSoon: 0, findings: 0 } });

    // prod's web rendered with your values: non-root fixed by your values, but no memory limit.
    const [render] = await db
      .insert(schema.renderCache)
      .values({ organizationId: a.id, chartDigest: "x", releaseName: "web", releaseNamespace: "web", valuesDigest: "v", capabilitiesDigest: "c", manifests: [{ apiVersion: "apps/v1", kind: "Deployment", name: "web", namespace: "web" }], objects: [deployment({ securityContext: { runAsNonRoot: true, allowPrivilegeEscalation: false } })] })
      .returning();
    await db.insert(schema.renderedReleases).values({ clusterId: prod.id, namespace: "web", name: "web", chartVersionId: v1.id, renderId: render!.id });

    const deployed = await misconfigurationRollup(db, a.id, { view: "deployed" });
    expect(deployed.deployedAvailable).toBe(true);
    expect(deployed.rules.map((r) => [r.rule, r.releases, r.fixIn])).toEqual([["no-memory-limit", 1, "values"]]);
    expect(deployed.rules[0]!.occurrences[0]).toMatchObject({ release: { clusterId: prod.id, name: "web" }, object: { kind: "Deployment", name: "web" }, container: "app", fixIn: "values" });
    expect(deployed.totals).toMatchObject({ failingRules: 1, fixableInValues: 1, checked: 1, notRendered: 1 });

    // b runs web 0.1.0 too, but its catalog doesn't have it: nothing of a's leaks in.
    const other = await misconfigurationRollup(db, b.id, { view: "deployed" });
    expect(other.rules).toEqual([]);
    expect(other.deployedAvailable).toBe(false);
    expect(other.totals).toMatchObject({ releases: 1, checked: 0, notImported: { releases: 1, charts: ["web"] } });
  });

  test("misconfigurations: a version whose defaults weren't rendered is not scanned, not clean", async () => {
    const { db, a, v1 } = await setup();
    await db.insert(schema.chartVersionScans).values({ chartVersionId: v1.id, status: "not_configured", finishedAt: new Date(), message: "Images from values.yaml (rendering isn't configured, so misconfigurations weren't checked)", misconfigurations: [] });
    const r = await misconfigurationRollup(db, a.id);
    expect(r.view).toBe("defaults");
    expect(r.rules).toEqual([]);
    expect(r.totals).toMatchObject({ checked: 0, notScanned: 2 });
  });
});
