/**
 * Security scanning end to end: the real renderer (fake helm) lists images, the in-memory registry pins them
 * to digests, the real scanner service (apps/scanner, in-process) runs the fake trivy, feeds come from files
 * (no network). Then: storage per digest, enrichment, diff, fleet rollup, "not affected", the rollout gate,
 * SBOM re-matching, and cross-org isolation.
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
import { createRollout, previewRollout } from "./rollouts";
import { deriveIssues } from "./issues";
import { compareVersions, deleteScanPolicy, fleetVulnerabilities, listExceptions, markNotAffected, recordClusterVulnerabilities, rematchTick, requestScan, revokeNotAffected, saveScanPolicy, scanTick, versionSecurity, vulnerabilityGate, type SecurityDeps } from "./scanning";
import { refreshEpss, refreshKev, refreshTrivyDb, listFeeds } from "./security-feeds";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { parseListQuery } from "@charthouse/core/list-filter";
import { VULNERABILITIES } from "@charthouse/core/list-pages";
import { authoredChart, blobs, cluster, org } from "./testing/fixtures";
import { fakeOciRegistry, REGISTRY_HOST, type FakeOciRegistry } from "./testing/registry";

const FAKE_HELM = join(import.meta.dir, "..", "..", "..", "apps", "renderer", "test", "fake-helm.ts");
const FAKE_TRIVY = join(import.meta.dir, "..", "..", "..", "apps", "scanner", "test", "fake-trivy.ts");
const D_VULN = `sha256:${"1".repeat(64)}`;
const D_CLEAN = `sha256:${"2".repeat(64)}`;
const SIG = `sha256:${"3".repeat(64)}`;
let deps: SecurityDeps;
let reg: FakeOciRegistry;
let scans = 0;
let feedsDir: string;

beforeAll(() => {
  chmodSync(FAKE_HELM, 0o755);
  chmodSync(FAKE_TRIVY, 0o755);
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "scanning-domain-")));
  mkdirSync(join(tmp, "scan"), { recursive: true });
  const renderer = createRenderer({ token: "r".repeat(40), helmBin: FAKE_HELM, tmpDir: tmp, timeoutMs: 10_000, maxOutputBytes: 1 << 20, maxYamlBytes: 1 << 20, maxArchiveBytes: 20 << 20, maxValuesBytes: 1 << 20, concurrency: 2, queue: 16 });
  const scanner = createScanner({ token: "s".repeat(40), trivyBin: FAKE_TRIVY, dbDir: join(tmp, "db"), dbRepository: null, tmpDir: join(tmp, "scan"), timeoutMs: 10_000, dbTimeoutMs: 10_000, maxOutputBytes: 1 << 20, maxSbomBytes: 1 << 20, concurrency: 2, queue: 16 });
  reg = fakeOciRegistry();
  reg.tag("acme/vuln", "1.0", D_VULN);
  reg.tag("acme/clean", "2.0", D_CLEAN);
  reg.tag("acme/vuln", `${D_VULN.replace(":", "-")}.sig`, SIG);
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
        if (String(i).endsWith("/scan")) scans++;
        return scanner.fetch(new Request(i, init));
      }) as typeof fetch,
    },
    registry: reg.imageDeps,
    feeds: { dir: feedsDir },
  };
});

const img = (repo: string, tag: string) => `${REGISTRY_HOST}/acme/${repo}:${tag}`;

describe.skipIf(!hasTestDb)("security scanning (database, fake helm and trivy)", () => {
  beforeEach(async () => {
    await resetDb(await testDb());
    scans = 0;
  });

  async function setup() {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    // web: 0.1.0 clean, 0.2.0 vulnerable (a KEV CVE), 0.3.0 clean again.
    const web = await authoredChart(db, a.id, "web", [{ values: { "fake.image": img("clean", "2.0") } }, { values: { "fake.image": img("vuln", "1.0") } }, { values: { "fake.image": img("clean", "2.0") } }]);
    const other = await authoredChart(db, b.id, "other", [{ values: { "fake.image": img("vuln", "1.0") } }]);
    await refreshTrivyDb(db, deps.scanner);
    await refreshKev(db, deps.feeds);
    await refreshEpss(db, deps.feeds);
    await scanTick(db, deps, { perTick: 10 });
    return { db, a, b, web, other };
  }

  test("scans every version once per digest, ranks, enriches and diffs", async () => {
    const { db, a, b, web, other } = await setup();
    // Four versions, two distinct digests: two image scans (the clean one cached for 0.3.0, the vulnerable one for org B).
    expect(scans).toBe(2);
    expect((await db.select().from(schema.imageScans)).length).toBe(2);

    const v2 = await versionSecurity(db, a.id, { chartVersionId: web.versions[1]!.id });
    expect(v2.scan?.status).toBe("done");
    expect(v2.images.map((i) => [i.display, i.digest, i.signed, i.counts.critical, i.counts.high])).toEqual([[`${REGISTRY_HOST}/acme/vuln:1.0`, D_VULN, null, 1, 1]]);
    expect(v2.findings.map((f) => [f.cve, f.kev, f.epss, f.change])).toEqual([
      ["CVE-2026-31337", true, 0.94, "new"],
      ["CVE-2026-22914", false, 0.31, "new"],
    ]);
    expect(v2.summary).toMatchObject({ images: 1, kev: 1, kevFixable: 1, critical: 1, high: 1, signed: 0 });
    expect(v2.comparedTo).toEqual({ id: web.versions[0]!.id, version: "0.1.0", fixed: 0, new: 2 });
    expect(v2.misconfigurations.map((m) => m.rule)).toContain("run-as-root");

    const v3 = await versionSecurity(db, a.id, { chartVersionId: web.versions[2]!.id, filter: { exploited: true } });
    expect(v3.findings).toEqual([]);
    expect(v3.fixedByThisVersion.map((f) => f.cve).sort()).toEqual(["CVE-2026-22914", "CVE-2026-31337"]);
    // Signatures come from verification against the trust policy now (signatures.ts), not the scan.
    expect(v3.images[0]!.signed).toBe(null);

    const diff = await compareVersions(db, a.id, { chartVersionId: web.versions[2]!.id, againstVersionId: web.versions[1]!.id });
    expect(diff.fixed.map((f) => f.cve)).toEqual(["CVE-2026-31337", "CVE-2026-22914"]);
    expect(diff.new).toEqual([]);

    // Org B's chart shares the digest: same findings, no extra scan; neither org reaches the other's version.
    expect((await versionSecurity(db, b.id, { chartVersionId: other.versions[0]!.id })).summary.kev).toBe(1);
    await expect(versionSecurity(db, b.id, { chartVersionId: web.versions[1]!.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(compareVersions(db, a.id, { chartVersionId: web.versions[1]!.id, againstVersionId: other.versions[0]!.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(requestScan(db, b.id, web.versions[0]!.id, b.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
  }, 30_000);

  test("versions listed while no scanner was configured are scanned once one is", async () => {
    const { db, a, web } = await setup();
    const id = web.versions[1]!.id;
    await db.update(schema.chartVersionScans).set({ status: "not_configured", message: "Image scanning is not configured (SCANNER_URL)" }).where(eq(schema.chartVersionScans.chartVersionId, id));
    await scanTick(db, { ...deps, scanner: null });
    expect((await versionSecurity(db, a.id, { chartVersionId: id })).scan?.status).toBe("not_configured");
    await scanTick(db, deps, { perTick: 10 });
    expect((await versionSecurity(db, a.id, { chartVersionId: id })).scan?.status).toBe("done");
  }, 30_000);

  test("rescans are queued and force a fresh scan", async () => {
    const { db, a, web } = await setup();
    await requestScan(db, a.id, web.versions[1]!.id, a.owner);
    expect((await versionSecurity(db, a.id, { chartVersionId: web.versions[1]!.id })).scan?.status).toBe("queued");
    const before = scans;
    await scanTick(db, deps);
    expect(scans).toBe(before + 1);
    expect((await versionSecurity(db, a.id, { chartVersionId: web.versions[1]!.id })).scan?.status).toBe("done");
  }, 30_000);

  test("policies gate rollouts for the environment, exceptions lift them, other orgs are unaffected", async () => {
    const { db, a, b, web, other } = await setup();
    await cluster(db, a.id, { name: "prod-a", environment: "prod", driver: "helm" }, [{ chart: "web", version: "0.1.0" }]);
    await cluster(db, a.id, { name: "dev-a", environment: "dev", driver: "argocd" }, [{ chart: "web", version: "0.1.0" }]);
    await saveScanPolicy(db, a.id, { environment: "prod", mode: "block", rules: ["block-kev"], epssThreshold: null, blockUnscanned: false }, a.owner);
    await saveScanPolicy(db, a.id, { environment: "dev", mode: "warn", rules: ["block-kev"], epssThreshold: null, blockUnscanned: false }, a.owner);
    await expect(saveScanPolicy(db, a.id, { environment: "dev", mode: "block", rules: ["block-epss"], epssThreshold: null, blockUnscanned: false }, a.owner)).rejects.toMatchObject({ code: "INVALID_CHART" });

    const gate = await vulnerabilityGate(db, a.id, web.versions[1]!.id, "prod");
    expect(gate.decision).toBe("block");
    expect(gate.blocking[0]!.cve).toBe("CVE-2026-31337");
    expect((await vulnerabilityGate(db, a.id, web.versions[1]!.id, "dev")).decision).toBe("warn");
    expect((await vulnerabilityGate(db, a.id, web.versions[2]!.id, "prod")).decision).toBe("pass");

    // The plan says so before anything is delivered (helm and argocd alike).
    const preview = await previewRollout(db, a.id, { chartId: web.chartId, toVersionId: web.versions[1]!.id, slice: {} });
    expect(preview.blockedBy.some((x) => x.includes("vulnerability policy: prod: CVE-2026-31337"))).toBe(true);
    expect(preview.notes.some((n) => n.includes("dev:") && n.includes("warns only"))).toBe(true);
    await expect(createRollout(db, a.id, { chartId: web.chartId, toVersionId: web.versions[1]!.id, slice: { environment: "prod" } }, a.owner)).rejects.toMatchObject({ code: "CONFLICT" });
    // Dev only warns: a rollout there can be planned.
    expect((await createRollout(db, a.id, { chartId: web.chartId, toVersionId: web.versions[1]!.id, slice: { environment: "dev" } }, a.owner)).ref).toBe("R-0001");

    // Version security shows the same verdicts.
    const sec = await versionSecurity(db, a.id, { chartVersionId: web.versions[1]!.id });
    expect(sec.policies.map((p) => [p.environment, p.decision])).toEqual([["dev", "warn"], ["prod", "block"]]);

    // "Not affected" for the chart lifts the block; reason required; another org can't revoke or see it.
    await expect(markNotAffected(db, a.id, { cve: "CVE-2026-31337", scope: "chart", chartId: web.chartId, reason: "short" }, a.owner)).rejects.toMatchObject({ code: "INVALID_CHART" });
    await expect(markNotAffected(db, b.id, { cve: "CVE-2026-31337", scope: "chart", chartId: web.chartId, reason: "we do not use HTTP/2 at all" }, b.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const { id } = await markNotAffected(db, a.id, { cve: "CVE-2026-31337", scope: "chart", chartId: web.chartId, reason: "we do not use HTTP/2 at all" }, a.owner);
    expect((await vulnerabilityGate(db, a.id, web.versions[1]!.id, "prod")).decision).toBe("pass");
    expect((await versionSecurity(db, a.id, { chartVersionId: web.versions[1]!.id })).findings.map((f) => f.cve)).toEqual(["CVE-2026-22914"]);
    expect((await versionSecurity(db, a.id, { chartVersionId: web.versions[1]!.id, filter: { includeNotAffected: true } })).findings[0]!.notAffected?.reason).toBe("we do not use HTTP/2 at all");
    expect(await listExceptions(db, b.id)).toEqual([]);
    await expect(revokeNotAffected(db, b.id, id, b.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Org B's own policy sees its own (unexcepted) finding.
    await saveScanPolicy(db, b.id, { environment: "prod", mode: "block", rules: ["block-kev"], epssThreshold: null, blockUnscanned: false }, b.owner);
    expect((await vulnerabilityGate(db, b.id, other.versions[0]!.id, "prod")).decision).toBe("block");

    // An image-scoped decision works too, and revoking brings the block back.
    await revokeNotAffected(db, a.id, id, a.owner);
    expect((await vulnerabilityGate(db, a.id, web.versions[1]!.id, "prod")).decision).toBe("block");
    await markNotAffected(db, a.id, { cve: "CVE-2026-31337", scope: "image", image: img("vuln", "9.9"), reason: "the vulnerable code path is compiled out" }, a.owner);
    expect((await vulnerabilityGate(db, a.id, web.versions[1]!.id, "prod")).decision).toBe("pass");
    expect((await listExceptions(db, a.id, { includeRevoked: true })).length).toBe(2);

    await deleteScanPolicy(db, a.id, "prod");
    await expect(deleteScanPolicy(db, b.id, "dev")).rejects.toMatchObject({ code: "NOT_FOUND" });
  }, 30_000);

  test("fleet rollup by CVE: environments, drivers, sources, fix version, in-cluster reports, org-scoped", async () => {
    const { db, a, b, web } = await setup();
    const staging = await cluster(db, a.id, { name: "staging-a", environment: "staging", driver: "flux" }, [{ chart: "web", version: "0.2.0" }]);
    await cluster(db, a.id, { name: "prod-a", environment: "prod", driver: "managed" }, [{ chart: "web", version: "0.2.0" }]);
    await cluster(db, b.id, { name: "prod-b", environment: "prod", driver: "flux" }, [{ chart: "other", version: "0.1.0" }]);
    await recordClusterVulnerabilities(db, staging.id, { reports: 1, truncated: false, items: [{ namespace: "monitoring", workloadKind: "ReplicaSet", workloadName: "grafana", container: "grafana", image: "grafana/grafana:11.0.0", digest: null, vulnerabilities: [{ cve: "CVE-2026-17734", severity: "high", pkg: "libexpat", installed: "2.6.2", fixedIn: "2.6.3" }] }] });

    const fleet = await fleetVulnerabilities(db, a.id);
    const top = fleet.rows[0]!;
    expect(top.cve).toBe("CVE-2026-31337");
    expect(top.kev).toBe(true);
    expect(top.clusters).toBe(2);
    expect(top.drivers.map((d) => d.driver).sort()).toEqual(["flux", "managed"]);
    expect(top.sources).toEqual([{ kind: "pre-deploy", chart: "web", chartId: web.chartId, version: "0.2.0", chartVersionId: web.versions[1]!.id, images: [`${REGISTRY_HOST}/acme/vuln:1.0`] }]);
    expect(top.fix).toEqual({ chartId: web.chartId, chart: "web", version: "0.3.0", chartVersionId: web.versions[2]!.id });
    const inCluster = fleet.rows.find((r) => r.cve === "CVE-2026-17734")!;
    expect(inCluster.sources[0]!.kind).toBe("in-cluster");
    expect(fleet.totals.exploited).toBe(1);
    expect(fleet.totals.topEnvironment).toBe("prod");
    expect(fleet.totals.exploitedInTop).toBe(1);

    expect((await fleetVulnerabilities(db, a.id, { exploited: true })).rows.map((r) => r.cve)).toEqual(["CVE-2026-31337", "CVE-2026-22914"]);
    expect((await fleetVulnerabilities(db, a.id, { environment: "prod" })).rows.some((r) => r.cve === "CVE-2026-17734")).toBe(false);
    expect((await fleetVulnerabilities(db, a.id, { driver: "argocd" })).rows).toEqual([]);

    // The Issues inbox carries exploited/likely CVEs, critical when known exploited in production.
    const vulnIssue = (await deriveIssues(db, a.id)).find((i) => i.key === "vuln:CVE-2026-31337")!;
    expect(vulnIssue.kind).toBe("vulnerability");
    expect(vulnIssue.clusters.map((c) => c.name).sort()).toEqual(["prod-a", "staging-a"]);
    expect(vulnIssue.facts).toMatchObject({ kev: true, production: true, fix: { chart: "web", version: "0.3.0" } });
    // Org B runs the same image on its own cluster: its issue lists only that cluster.
    expect((await deriveIssues(db, b.id)).find((i) => i.key === "vuln:CVE-2026-31337")!.clusters.map((c) => c.name)).toEqual(["prod-b"]);

    // Org B sees only its own cluster and its own exception state.
    const fleetB = await fleetVulnerabilities(db, b.id);
    expect(fleetB.totals.clusters).toBe(1);
    expect(fleetB.rows.some((r) => r.cve === "CVE-2026-17734")).toBe(false);
    await markNotAffected(db, a.id, { cve: "CVE-2026-31337", scope: "chart", chartId: web.chartId, reason: "not reachable in our setup" }, a.owner);
    expect((await fleetVulnerabilities(db, a.id)).rows.some((r) => r.cve === "CVE-2026-31337")).toBe(false);
    expect((await deriveIssues(db, a.id)).some((i) => i.key === "vuln:CVE-2026-31337")).toBe(false);
    expect((await fleetVulnerabilities(db, b.id)).rows.some((r) => r.cve === "CVE-2026-31337")).toBe(true);
  }, 30_000);

  test("the shared list filter: nothing hidden by default, risk order, facet counts follow the other filters, is none of, ranges, deregistered clusters excluded", async () => {
    const { db, a, web } = await setup();
    const staging = await cluster(db, a.id, { name: "staging-a", environment: "staging", driver: "flux" }, [{ chart: "web", version: "0.2.0" }]);
    await cluster(db, a.id, { name: "prod-a", environment: "prod", driver: "managed" }, [{ chart: "web", version: "0.2.0" }]);
    const gone = await cluster(db, a.id, { name: "gone", environment: "qa", driver: "argocd" }, [{ chart: "web", version: "0.2.0" }]);
    await db.update(schema.clusters).set({ deregisteredAt: new Date() }).where(eq(schema.clusters.id, gone.id));
    await recordClusterVulnerabilities(db, staging.id, { reports: 1, truncated: false, items: [{ namespace: "monitoring", workloadKind: "ReplicaSet", workloadName: "grafana", container: "grafana", image: "grafana/grafana:11.0.0", digest: null, vulnerabilities: [{ cve: "CVE-2026-17734", severity: "high", pkg: "libexpat", installed: "2.6.2", fixedIn: null }] }] });
    await markNotAffected(db, a.id, { cve: "CVE-2026-22914", scope: "chart", chartId: web.chartId, reason: "not reachable in our setup" }, a.owner);
    const q = (s: string) => fleetVulnerabilities(db, a.id, { list: parseListQuery(VULNERABILITIES, new URLSearchParams(s)) });

    // Default: everything, "not affected" included and last; KEV first, then EPSS.
    const all = await q("");
    expect(all.rows.map((r) => r.cve)).toEqual(["CVE-2026-31337", "CVE-2026-17734", "CVE-2026-22914"]);
    expect(all.rowsMatching).toBe(3);
    // The deregistered cluster's environment and driver never show up.
    expect(all.facets.environment!.values.map((v) => v.value).sort()).toEqual(["prod", "staging"]);
    expect(all.facets.driver!.values.find((v) => v.value === "argocd")!.count).toBe(0);

    // Counts follow the other filters: with KEV on, the decision facet only counts the KEV row; KEV counts ignore their own filter.
    const kev = await q("kev=1");
    expect(kev.rows.map((r) => r.cve)).toEqual(["CVE-2026-31337"]);
    expect(kev.facets.decision!.values).toEqual([
      { value: "open", label: "No decision", count: 1 },
      { value: "not-affected", label: "Not affected", count: 0 },
    ]);
    expect(kev.facets.kev!.values).toEqual([{ value: "1", count: 1 }]);

    // is none of, environment, ranges, old exploited=1 as an explicit filter.
    expect((await q("source.not=in-cluster")).rows.map((r) => r.cve)).toEqual(["CVE-2026-31337", "CVE-2026-22914"]);
    expect((await q("environment=prod")).rows.some((r) => r.cve === "CVE-2026-17734")).toBe(false);
    expect((await q("epss.min=30&epss.max=50")).rows.map((r) => r.cve)).toEqual(["CVE-2026-22914"]);
    expect((await q("exploited=1&decision=open")).rows.map((r) => r.cve)).toEqual(["CVE-2026-31337"]);
    expect((await q("sort=cve")).rows.map((r) => r.cve)).toEqual(["CVE-2026-17734", "CVE-2026-22914", "CVE-2026-31337"]);

    // Group by cluster: labelled by name, a CVE in each cluster it runs on.
    const byCluster = await q("group=cluster");
    expect(byCluster.groups!.map((g) => g.label).sort()).toEqual(["prod-a", "staging-a"]);
    // Cluster facet values are ids (old cluster=<id> links), labelled with names.
    const c = await q(`cluster=${staging.id}`);
    expect(c.facets.cluster!.values.find((v) => v.value === staging.id)!.label).toBe("staging-a");
  }, 30_000);

  test("a Trivy DB update re-matches stored SBOMs without pulling", async () => {
    const { db, a, web } = await setup();
    await db.update(schema.securityFeeds).set({ version: "2099-01-01T00:00:00Z" }).where(eq(schema.securityFeeds.name, "trivy-db"));
    const before = scans;
    expect(await rematchTick(db, deps, 10)).toBe(2);
    // The SBOM re-match is a /scan with an sbom body, not an image pull.
    expect(scans).toBe(before + 2);
    const v2 = await versionSecurity(db, a.id, { chartVersionId: web.versions[1]!.id });
    expect(v2.findings.map((f) => f.cve)).toEqual(["CVE-2026-55555"]);
  }, 30_000);

  test("feeds: status, and a missing air-gapped file is recorded as a failure", async () => {
    const db = await testDb();
    expect((await listFeeds(db)).map((f) => f.status)).toEqual(["never", "never", "never"]);
    const out = await refreshKev(db, { dir: join(feedsDir, "missing") });
    expect(out.ok).toBe(false);
    expect((await listFeeds(db))[0]).toMatchObject({ name: "kev", status: "failed" });
    expect((await refreshKev(db, { dir: feedsDir })).entries).toBe(1);
    expect((await refreshEpss(db, { dir: feedsDir })).entries).toBe(2);
  });
});
