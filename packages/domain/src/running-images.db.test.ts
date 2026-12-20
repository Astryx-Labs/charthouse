/**
 * Scanning the images that actually run: agent-reported images per release (ingest), the security-scan job
 * picking up their digests, the fleet rollup attributing running-image CVEs to the release's chart without
 * double counting chart defaults or Trivy Operator, the Overview judging releases by what they run, the
 * Security tab's override note, the cluster page's image list, and cross-org isolation.
 *
 * Same harness as scanning.db.test.ts: the real renderer (fake helm), the in-memory registry, the real
 * scanner service in-process (fake trivy: repositories named "clean" have no CVEs, others a KEV critical
 * CVE-2026-31337 and a high CVE-2026-22914).
 */
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { createRenderer } from "../../../apps/renderer/src/server";
import { createScanner } from "../../../apps/scanner/src/server";
import { deriveIssues } from "./issues";
import { postureOverview } from "./overview";
import { getReleaseTree } from "./resource-tree";
import { fleetVulnerabilities, recordClusterVulnerabilities, runningKey, runningReleaseImages, scanTick, versionSecurity, type SecurityDeps } from "./scanning";
import { refreshEpss, refreshKev, refreshTrivyDb } from "./security-feeds";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, cluster, org, report } from "./testing/fixtures";
import { fakeOciRegistry, REGISTRY_HOST, type FakeOciRegistry } from "./testing/registry";

const FAKE_HELM = join(import.meta.dir, "..", "..", "..", "apps", "renderer", "test", "fake-helm.ts");
const FAKE_TRIVY = join(import.meta.dir, "..", "..", "..", "apps", "scanner", "test", "fake-trivy.ts");
const D_VULN = `sha256:${"1".repeat(64)}`;
const D_CLEAN = `sha256:${"2".repeat(64)}`;
/** The FIPS rebuild prod runs instead of the chart's image (vulnerable). */
const D_FIPS = `sha256:${"4".repeat(64)}`;
/** A clean override of a vulnerable default. */
const D_CLEAN_FIPS = `sha256:${"5".repeat(64)}`;
const D_ODD = `sha256:${"6".repeat(64)}`;
let deps: SecurityDeps;
let reg: FakeOciRegistry;
let scanned: string[] = [];
let feedsDir: string;

beforeAll(() => {
  chmodSync(FAKE_HELM, 0o755);
  chmodSync(FAKE_TRIVY, 0o755);
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "running-images-")));
  mkdirSync(join(tmp, "scan"), { recursive: true });
  const renderer = createRenderer({ token: "r".repeat(40), helmBin: FAKE_HELM, tmpDir: tmp, timeoutMs: 10_000, maxOutputBytes: 1 << 20, maxYamlBytes: 1 << 20, maxArchiveBytes: 20 << 20, maxValuesBytes: 1 << 20, concurrency: 2, queue: 16 });
  const scanner = createScanner({ token: "s".repeat(40), trivyBin: FAKE_TRIVY, dbDir: join(tmp, "db"), dbRepository: null, tmpDir: join(tmp, "scan"), timeoutMs: 10_000, dbTimeoutMs: 10_000, maxOutputBytes: 1 << 20, maxSbomBytes: 1 << 20, concurrency: 2, queue: 16 });
  reg = fakeOciRegistry();
  reg.tag("acme/vuln", "1.0", D_VULN);
  reg.tag("acme/clean", "2.0", D_CLEAN);
  feedsDir = join(tmp, "feeds");
  mkdirSync(feedsDir);
  writeFileSync(join(feedsDir, "kev.json"), JSON.stringify({ catalogVersion: "2026.12.03", vulnerabilities: [{ cveID: "CVE-2026-31337", vendorProject: "Go", product: "x/net", dateAdded: "2026-12-01" }] }));
  writeFileSync(join(feedsDir, "epss.csv.gz"), gzipSync("#model_version:v2025.03.14,score_date:2026-12-03T00:00:00+0000\ncve,epss,percentile\nCVE-2026-31337,0.94,0.999\nCVE-2026-22914,0.31,0.97\n"));
  deps = {
    renderer: { url: "http://renderer.test", token: "r".repeat(40), blobs, fetch: (async (i: RequestInfo | URL, init?: RequestInit) => renderer.fetch(new Request(i, init))) as typeof fetch },
    scanner: {
      url: "http://scanner.test",
      token: "s".repeat(40),
      fetch: (async (i: RequestInfo | URL, init?: RequestInit) => {
        if (String(i).endsWith("/scan") && init?.body) {
          const body = JSON.parse(String(init.body)) as { image?: string };
          if (body.image) scanned.push(body.image);
        }
        return scanner.fetch(new Request(i, init));
      }) as typeof fetch,
    },
    registry: reg.imageDeps,
    feeds: { dir: feedsDir },
  };
});

const img = (repo: string, tag: string) => `${REGISTRY_HOST}/acme/${repo}:${tag}`;
const FIPS = `${REGISTRY_HOST}/acme/debian-fips-vuln:1.0-fips`;
const CLEAN_FIPS = `${REGISTRY_HOST}/fips/clean:2.0-fips`;

describe.skipIf(!hasTestDb)("running images (database, fake helm and trivy)", () => {
  beforeEach(async () => {
    await resetDb(await testDb());
    scanned = [];
  });

  /** web 0.1.0 clean defaults, 0.2.0 vulnerable defaults, 0.3.0 clean; all scanned. */
  async function setup() {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    const web = await authoredChart(db, a.id, "web", [{ values: { "fake.image": img("clean", "2.0") } }, { values: { "fake.image": img("vuln", "1.0") } }, { values: { "fake.image": img("clean", "2.0") } }]);
    await refreshTrivyDb(db, deps.scanner);
    await refreshKev(db, deps.feeds);
    await refreshEpss(db, deps.feeds);
    await scanTick(db, deps, { perTick: 10, running: 0 });
    scanned = [];
    return { db, a, b, web };
  }

  test("ingest: stored per release; a report without images keeps them; a gone release clears them", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    const c = await cluster(db, a.id, { name: "prod-a", environment: "prod" }, [
      { chart: "web", version: "0.1.0", images: [{ image: FIPS, digest: D_FIPS, containers: ["controller"] }, { image: "busybox:1.36", digest: null, init: true, containers: ["init"] }, { image: "Not A Ref", digest: D_ODD }] },
      { chart: "api", version: "1.0.0", images: [{ image: "ghcr.io/acme/api:2", digest: D_CLEAN }] },
    ]);
    const rows = await db.select().from(schema.observedReleaseImages).where(eq(schema.observedReleaseImages.clusterId, c.id));
    expect(rows.length).toBe(4);
    const fips = rows.find((r) => r.digest === D_FIPS)!;
    expect(fips).toMatchObject({ managedBy: "flux", namespace: "web", name: "web", image: FIPS, registry: REGISTRY_HOST, repository: "acme/debian-fips-vuln", tag: "1.0-fips", containers: ["controller"], init: false });
    expect(rows.find((r) => r.image === "busybox:1.36")).toMatchObject({ registry: "docker.io", repository: "library/busybox", digest: null, init: true });
    expect(rows.find((r) => r.image === "Not A Ref")).toMatchObject({ registry: null, repository: null, digest: D_ODD });

    const running = await runningReleaseImages(db, a.id, [c.id]);
    const web = running.get(runningKey(c.id, { managedBy: "flux", namespace: "web", name: "web" }))!;
    expect(web.images.map((i) => [i.display, i.status])).toEqual([
      ["Not A Ref", "no_repository"],
      ["busybox:1.36", "no_digest"],
      [`${REGISTRY_HOST}/acme/debian-fips-vuln:1.0-fips`, "pending"],
    ]);
    expect(web.images[0]!.reason).toContain("no repository");
    expect(web.known).toBe(false);

    // An older agent (no images field): kept while the release exists.
    await report(db, c.id, [{ chart: "web", version: "0.1.0" }, { chart: "api", version: "1.0.0" }]);
    expect((await db.select().from(schema.observedReleaseImages).where(eq(schema.observedReleaseImages.clusterId, c.id))).length).toBe(4);
    // A new list replaces that release's; api is gone, so its images go too.
    await report(db, c.id, [{ chart: "web", version: "0.1.0", images: [{ image: FIPS, digest: D_FIPS }] }]);
    const after = await db.select().from(schema.observedReleaseImages).where(eq(schema.observedReleaseImages.clusterId, c.id));
    expect(after.map((r) => [r.name, r.digest])).toEqual([["web", D_FIPS]]);
    // An empty list clears it.
    await report(db, c.id, [{ chart: "web", version: "0.1.0", images: [] }]);
    expect((await db.select().from(schema.observedReleaseImages).where(eq(schema.observedReleaseImages.clusterId, c.id))).length).toBe(0);

    // Another organization never reads them.
    await report(db, c.id, [{ chart: "web", version: "0.1.0", images: [{ image: FIPS, digest: D_FIPS }] }]);
    expect((await runningReleaseImages(db, b.id, [c.id])).size).toBe(0);
  });

  test("the scan job scans running digests the cache lacks, a few per tick, and skips what it can't pull", async () => {
    const { db, a } = await setup();
    const c = await cluster(db, a.id, { name: "prod-a", environment: "prod" }, [
      {
        chart: "web",
        version: "0.1.0",
        images: [
          { image: FIPS, digest: D_FIPS },
          // Already in the cache from the chart scan: not scanned again.
          { image: img("clean", "2.0"), digest: D_CLEAN },
          { image: "Not A Ref", digest: D_ODD },
          { image: "busybox:1.36", digest: null },
        ],
      },
    ]);
    const key = runningKey(c.id, { managedBy: "flux", namespace: "web", name: "web" });
    // No scanner: nothing happens, still pending.
    expect((await scanTick(db, { ...deps, scanner: null })).running).toEqual({ scanned: 0, failed: 0 });
    expect((await runningReleaseImages(db, a.id, [c.id])).get(key)!.known).toBe(false);

    const out = await scanTick(db, deps, { perTick: 3 });
    expect(out.running).toEqual({ scanned: 1, failed: 0 });
    // Pulled by digest from the spec image's repository.
    expect(scanned).toEqual([`${REGISTRY_HOST}/acme/debian-fips-vuln@${D_FIPS}`]);
    const [cached] = await db.select().from(schema.imageScans).where(eq(schema.imageScans.digest, D_FIPS));
    expect(cached!.status).toBe("ok");

    const rel = (await runningReleaseImages(db, a.id, [c.id])).get(key)!;
    expect(rel.known).toBe(true);
    expect(Object.fromEntries(rel.images.map((i) => [i.image, i.status]))).toEqual({ [FIPS]: "scanned", [img("clean", "2.0")]: "scanned", "Not A Ref": "no_repository", "busybox:1.36": "no_digest" });
    expect(rel.images.find((i) => i.image === FIPS)!.counts).toMatchObject({ kev: 1, critical: 1, high: 1 });
    expect(rel.findings.map((f) => [f.cve, f.kev])).toEqual([
      ["CVE-2026-31337", true],
      ["CVE-2026-22914", false],
    ]);

    // Nothing left to do on the next tick.
    scanned = [];
    expect((await scanTick(db, deps)).running.scanned).toBe(0);
    expect(scanned).toEqual([]);

    // The cluster page lists them next to the resource tree; another org can't reach the release.
    const tree = await getReleaseTree(db, a.id, { clusterId: c.id, namespace: "web", name: "web" });
    expect(tree.images.find((i) => i.image === FIPS)).toMatchObject({ digest: D_FIPS, status: "scanned", counts: { kev: 1, critical: 1, high: 1 } });
    expect(tree.images.find((i) => i.image === "Not A Ref")!.reason).toContain("no repository");
  }, 30_000);

  test("fleet: running-image CVEs attributed to the chart, chart defaults only where running isn't known, no double count", async () => {
    const { db, a, b, web } = await setup();
    // prod runs web 0.1.0 (clean defaults) with a vulnerable FIPS override.
    const prod = await cluster(db, a.id, { name: "prod-a", environment: "prod", driver: "flux" }, [{ chart: "web", version: "0.1.0", images: [{ image: FIPS, digest: D_FIPS }] }]);
    // dev runs web 0.2.0 with its default (vulnerable) image, reported by the agent.
    const dev = await cluster(db, a.id, { name: "dev-a", environment: "dev", driver: "argocd" }, [{ chart: "web", version: "0.2.0", images: [{ image: img("vuln", "1.0"), digest: D_VULN }] }]);
    // staging runs web 0.2.0 with an older agent: judged by the chart's defaults.
    await cluster(db, a.id, { name: "staging-a", environment: "staging", driver: "helm" }, [{ chart: "web", version: "0.2.0" }]);
    // Trivy Operator on dev reports the same CVE in the same digest.
    await recordClusterVulnerabilities(db, dev.id, { reports: 1, truncated: false, items: [{ namespace: "web", workloadKind: "ReplicaSet", workloadName: "web", container: "app", image: img("vuln", "1.0"), digest: D_VULN, vulnerabilities: [{ cve: "CVE-2026-31337", severity: "critical", pkg: "golang.org/x/net", installed: "0.38.0", fixedIn: "0.41.0" }] }] });
    // Org B runs the FIPS image too, on its own cluster.
    await cluster(db, b.id, { name: "prod-b", environment: "prod" }, [{ chart: "other", version: "9.9.9", images: [{ image: FIPS, digest: D_FIPS }] }]);
    await scanTick(db, deps, { perTick: 5 });

    const fleet = await fleetVulnerabilities(db, a.id);
    const top = fleet.rows.find((r) => r.cve === "CVE-2026-31337")!;
    expect(top.clusters).toBe(3);
    expect(top.sources).toEqual([
      { kind: "running", chart: "web", chartId: web.chartId, version: "0.1.0", chartVersionId: web.versions[0]!.id, images: [`${REGISTRY_HOST}/acme/debian-fips-vuln:1.0-fips`] },
      { kind: "running", chart: "web", chartId: web.chartId, version: "0.2.0", chartVersionId: web.versions[1]!.id, images: [`${REGISTRY_HOST}/acme/vuln:1.0`] },
    ]);
    // The default image's fix (0.3.0) comes from dev, which runs the chart's own image; the FIPS override has none.
    expect(top.fix).toMatchObject({ version: "0.3.0" });
    expect(fleet.totals).toMatchObject({ releases: 3, releasesOnRunningImages: 2, runningImages: 2, runningImagesScanned: 2, runningVersions: 2 });

    // Only the FIPS override: its CVE has no chart fix.
    const prodOnly = await fleetVulnerabilities(db, a.id, { environment: "prod" });
    expect(prodOnly.rows.find((r) => r.cve === "CVE-2026-31337")!.fix).toBeNull();
    // Staging alone falls back to the chart's defaults (pre-deploy).
    const staging = await fleetVulnerabilities(db, a.id, { environment: "staging" });
    expect(staging.rows.find((r) => r.cve === "CVE-2026-31337")!.sources.map((s) => s.kind)).toEqual(["pre-deploy"]);
    // Dev alone: Trivy Operator's report of the same digest isn't a second source.
    const devOnly = await fleetVulnerabilities(db, a.id, { environment: "dev" });
    expect(devOnly.rows.find((r) => r.cve === "CVE-2026-31337")!.sources.map((s) => s.kind)).toEqual(["running"]);

    // The Issues inbox names the running image and links to the chart's vulnerabilities.
    const issue = (await deriveIssues(db, a.id)).find((i) => i.key === "vuln:CVE-2026-31337")!;
    expect(issue.title).toContain("web (");
    expect(issue.resource.href).toBe("/vulnerabilities?chart=web");
    expect(issue.clusters.map((x) => x.name).sort()).toEqual(["dev-a", "prod-a", "staging-a"]);

    // Org B: its own cluster only, and no view of org A's.
    const fleetB = await fleetVulnerabilities(db, b.id);
    expect(fleetB.rows.find((r) => r.cve === "CVE-2026-31337")!.sources).toEqual([{ kind: "running", chart: "other", chartId: null, version: "9.9.9", chartVersionId: null, images: [`${REGISTRY_HOST}/acme/debian-fips-vuln:1.0-fips`] }]);
    expect(fleetB.totals.clusters).toBe(1);
    await expect(getReleaseTree(db, b.id, { clusterId: prod.id, namespace: "web", name: "web" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }, 30_000);

  test("overview and Security tab judge releases by what they run, over chart defaults", async () => {
    const { db, a, b, web } = await setup();
    // prod: clean defaults (0.1.0) but runs the vulnerable FIPS image. staging: vulnerable defaults (0.2.0) but runs a clean override.
    await cluster(db, a.id, { name: "prod-a", environment: "prod" }, [{ chart: "web", version: "0.1.0", images: [{ image: FIPS, digest: D_FIPS }] }]);
    await cluster(db, a.id, { name: "staging-a", environment: "staging" }, [{ chart: "web", version: "0.2.0", images: [{ image: CLEAN_FIPS, digest: D_CLEAN_FIPS }] }]);
    await scanTick(db, deps, { perTick: 5 });

    const o = await postureOverview(db, a.id, { userId: "" });
    const row = o.chartsByRisk.find((c) => c.name === "web")!;
    expect(row.cves).toMatchObject({ kev: 1, critical: 1, high: 1, scanned: true, runningReleases: 2 });
    const cells = o.matrix.rows.find((r) => r.name === "web")!.cells;
    // KEV where the running image has it (prod), not where only the chart default does (staging).
    expect(cells.prod!.flags).toContain("KEV");
    expect(cells.staging!.flags).not.toContain("KEV");
    // Posture security: prod has a KEV (0), staging is clean (1).
    expect(o.posture.security).toBe(50);

    // Without running images the same fleet reads the other way round (chart defaults).
    await db.delete(schema.observedReleaseImages);
    const fallback = await postureOverview(db, a.id, { userId: "" });
    const fbCells = fallback.matrix.rows.find((r) => r.name === "web")!.cells;
    expect(fbCells.prod!.flags).not.toContain("KEV");
    expect(fbCells.staging!.flags).toContain("KEV");

    // The Security tab of 0.1.0 says prod runs an image that isn't among its defaults.
    await report(db, (await db.select().from(schema.clusters).where(eq(schema.clusters.name, "prod-a")))[0]!.id, [{ chart: "web", version: "0.1.0", images: [{ image: FIPS, digest: D_FIPS }, { image: img("clean", "2.0"), digest: D_CLEAN }] }]);
    const sec = await versionSecurity(db, a.id, { chartVersionId: web.versions[0]!.id });
    expect(sec.runningOverrides).toEqual([{ environment: "prod", clusters: 1, images: [`${REGISTRY_HOST}/acme/debian-fips-vuln:1.0-fips`] }]);
    expect((await versionSecurity(db, a.id, { chartVersionId: web.versions[2]!.id })).runningOverrides).toEqual([]);

    // Org B: none of it.
    const ob = await postureOverview(db, b.id, { userId: "" });
    expect(ob.chartsByRisk).toEqual([]);
    expect(ob.clusters).toBe(0);
  }, 30_000);
});
