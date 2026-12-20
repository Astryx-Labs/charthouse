import { describe, expect, test } from "bun:test";

import { misconfigurations } from "./misconfig";
import {
  compareRisk,
  diffFindings,
  displayImage,
  evaluatePolicy,
  isExcepted,
  parseEpssCsv,
  parseImageId,
  parseImageRef,
  parseKevCatalog,
  parseTrivyReport,
  pinnedImageRef,
  podImages,
  rankFindings,
  registryApiHost,
  runningDigest,
  runningImageSource,
  type EnrichedFinding,
  type PolicyFinding,
  type ScanPolicy,
} from "./vulnerabilities";

const D = `sha256:${"a".repeat(64)}`;

describe("parseImageRef", () => {
  test("Docker Hub short names get library/ and latest", () => {
    expect(parseImageRef("nginx")).toEqual({ registry: "docker.io", repository: "library/nginx", tag: "latest", digest: null });
    expect(parseImageRef("traefik:v3.4.0")).toEqual({ registry: "docker.io", repository: "library/traefik", tag: "v3.4.0", digest: null });
    expect(parseImageRef("bitnami/redis:7")?.repository).toBe("bitnami/redis");
    expect(parseImageRef("index.docker.io/library/nginx:1")?.registry).toBe("docker.io");
  });
  test("registries with ports, digests, tag plus digest", () => {
    expect(parseImageRef("localhost:5000/acme/api:1.2")).toEqual({ registry: "localhost:5000", repository: "acme/api", tag: "1.2", digest: null });
    expect(parseImageRef(`ghcr.io/acme/api@${D}`)).toEqual({ registry: "ghcr.io", repository: "acme/api", tag: null, digest: D });
    expect(parseImageRef(`ghcr.io/acme/api:1.2@${D}`)).toEqual({ registry: "ghcr.io", repository: "acme/api", tag: "1.2", digest: D });
  });
  test("refuses templated, flag-like and malformed references", () => {
    for (const bad of ["", "-rm", "{{ .Values.image }}", "acme/API:1", "ghcr.io/a@sha256:xyz", "a b", "ghcr.io/acme/api:"]) expect(parseImageRef(bad)).toBeNull();
  });
  test("pinned and display forms", () => {
    const r = parseImageRef("traefik:v3.4.0")!;
    expect(pinnedImageRef(r, D)).toBe(`docker.io/library/traefik@${D}`);
    expect(() => pinnedImageRef(r, "latest")).toThrow();
    expect(displayImage(r)).toBe("traefik:v3.4.0");
    expect(displayImage(parseImageRef("ghcr.io/acme/api:1")!)).toBe("ghcr.io/acme/api:1");
    expect(registryApiHost("docker.io")).toBe("registry-1.docker.io");
  });
});

const deployment = (spec: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web", ...extra }, spec: { template: { spec } } });

describe("podImages", () => {
  test("containers, init containers, CronJobs, Pods, hooks", () => {
    const objects = [
      deployment({ initContainers: [{ name: "migrate", image: "busybox:1.36" }], containers: [{ name: "app", image: "traefik:v3.4.0" }] }),
      { apiVersion: "batch/v1", kind: "CronJob", metadata: { name: "backup" }, spec: { jobTemplate: { spec: { template: { spec: { containers: [{ name: "b", image: "ghcr.io/acme/backup:2" }] } } } } } },
      { apiVersion: "v1", kind: "Pod", metadata: { name: "test", namespace: "x", annotations: { "helm.sh/hook": "test" } }, spec: { containers: [{ name: "t", image: "bitnami/kubectl:1.33" }] } },
      { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "c" }, data: { image: "nope" } },
    ];
    const images = podImages(objects, "shop");
    expect(images.map((i) => [i.image, i.container, i.init, i.hook, i.object.namespace])).toEqual([
      ["busybox:1.36", "migrate", true, false, "shop"],
      ["traefik:v3.4.0", "app", false, false, "shop"],
      ["ghcr.io/acme/backup:2", "b", false, false, "shop"],
      ["bitnami/kubectl:1.33", "t", false, true, "x"],
    ]);
  });
});

const trivy = {
  SchemaVersion: 2,
  ArtifactName: `docker.io/library/traefik@${D}`,
  Metadata: { OS: { Family: "alpine", Name: "3.20.1" } },
  Results: [
    {
      Target: "traefik (alpine 3.20.1)",
      Class: "os-pkgs",
      Vulnerabilities: [
        { VulnerabilityID: "CVE-2026-22914", PkgName: "openssl", InstalledVersion: "3.3.1-r0", FixedVersion: "3.3.2-r1", Severity: "HIGH", Title: "openssl: something" },
        { VulnerabilityID: "CVE-2026-22914", PkgName: "openssl", InstalledVersion: "3.3.1-r0", FixedVersion: "3.3.2-r1", Severity: "HIGH" },
        { VulnerabilityID: "CVE-2026-19022", PkgName: "busybox", InstalledVersion: "1.36.1-r29", Severity: "medium", Status: "affected" },
        { VulnerabilityID: "CVE-2026-00001", PkgName: "zlib", InstalledVersion: "1", Severity: "LOW", Status: "not_affected" },
        { VulnerabilityID: "--flag", PkgName: "x" },
      ],
    },
    { Target: "usr/local/bin/traefik", Class: "lang-pkgs", Vulnerabilities: [{ VulnerabilityID: "GHSA-abcd-efgh-ijkl", PkgName: "golang.org/x/net", InstalledVersion: "v0.38.0", FixedVersion: "0.41.0", Severity: "CRITICAL" }] },
    { Target: "empty", Class: "lang-pkgs", Vulnerabilities: null },
  ],
};

describe("parseTrivyReport", () => {
  test("findings de-duplicated, not_affected and invalid ids dropped, severities normalized", () => {
    const out = parseTrivyReport(JSON.stringify(trivy));
    expect(out.os).toBe("alpine 3.20.1");
    expect(out.truncated).toBe(false);
    expect(out.findings).toEqual([
      { cve: "CVE-2026-22914", pkg: "openssl", installed: "3.3.1-r0", fixedIn: "3.3.2-r1", severity: "high", title: "openssl: something", target: "os-pkgs" },
      { cve: "CVE-2026-19022", pkg: "busybox", installed: "1.36.1-r29", fixedIn: null, severity: "medium", title: null, target: "os-pkgs" },
      { cve: "GHSA-abcd-efgh-ijkl", pkg: "golang.org/x/net", installed: "v0.38.0", fixedIn: "0.41.0", severity: "critical", title: null, target: "lang-pkgs" },
    ]);
  });
  test("an image with no vulnerabilities, and non-reports", () => {
    expect(parseTrivyReport({ SchemaVersion: 2, Results: [] }).findings).toEqual([]);
    expect(parseTrivyReport({ SchemaVersion: 2 }).findings).toEqual([]);
    expect(() => parseTrivyReport({ SchemaVersion: 1, Results: [] })).toThrow();
    expect(() => parseTrivyReport({ Results: "x" })).toThrow();
    expect(() => parseTrivyReport("not json")).toThrow();
  });
});

const f = (cve: string, over: Partial<EnrichedFinding> = {}): EnrichedFinding => ({ cve, pkg: "p", installed: "1", fixedIn: "2", severity: "high", title: null, target: null, kev: false, epss: null, ...over });

describe("risk ranking", () => {
  test("KEV first, then EPSS, then severity, then fix available", () => {
    const ranked = rankFindings([
      f("CVE-1-low", { severity: "low" }),
      f("CVE-2-crit", { severity: "critical" }),
      f("CVE-3-epss", { epss: 0.3, severity: "medium" }),
      f("CVE-4-kev", { kev: true, severity: "medium", epss: 0.01 }),
      f("CVE-5-epss-hi", { epss: 0.9, severity: "low" }),
      f("CVE-6-crit-nofix", { severity: "critical", fixedIn: null }),
    ]);
    expect(ranked.map((x) => x.cve)).toEqual(["CVE-4-kev", "CVE-5-epss-hi", "CVE-3-epss", "CVE-2-crit", "CVE-6-crit-nofix", "CVE-1-low"]);
    expect(compareRisk(f("a"), f("a"))).toBe(0);
  });
});

describe("diffFindings", () => {
  test("fixed, new, unchanged by CVE and package", () => {
    const from = [f("CVE-A", { pkg: "openssl" }), f("CVE-B", { pkg: "zlib" }), f("CVE-C", { pkg: "x" })];
    const to = [f("CVE-A", { pkg: "openssl", installed: "newer" }), f("CVE-C", { pkg: "y" }), f("CVE-D")];
    const d = diffFindings(from, to);
    expect(d.fixed.map((x) => `${x.cve}/${x.pkg}`)).toEqual(["CVE-B/zlib", "CVE-C/x"]);
    expect(d.new.map((x) => `${x.cve}/${x.pkg}`)).toEqual(["CVE-C/y", "CVE-D/p"]);
    expect(d.unchanged.map((x) => x.installed)).toEqual(["newer"]);
  });
});

const pf = (cve: string, over: Partial<PolicyFinding> = {}): PolicyFinding => ({ ...f(cve, over), images: ["docker.io/library/traefik"], ...over });
const policy = (over: Partial<ScanPolicy> = {}): ScanPolicy => ({ environment: "prod", mode: "block", rules: ["block-kev"], epssThreshold: null, blockUnscanned: false, ...over });

describe("evaluatePolicy", () => {
  test("block-kev blocks on exploited CVEs only", () => {
    const v = evaluatePolicy(policy(), { chart: "traefik", scanned: true, findings: [pf("CVE-K", { kev: true }), pf("CVE-X", { severity: "critical" })], exceptions: [] });
    expect(v.decision).toBe("block");
    expect(v.blocking.map((b) => [b.cve, b.rule])).toEqual([["CVE-K", "block-kev"]]);
    expect(v.blocking[0]!.message).toContain("prod: CVE-K");
  });
  test("block-critical-without-fix ignores fixable criticals", () => {
    const p = policy({ rules: ["block-critical-without-fix"] });
    expect(evaluatePolicy(p, { chart: "c", scanned: true, findings: [pf("CVE-1", { severity: "critical" })], exceptions: [] }).decision).toBe("pass");
    expect(evaluatePolicy(p, { chart: "c", scanned: true, findings: [pf("CVE-1", { severity: "critical", fixedIn: null })], exceptions: [] }).decision).toBe("block");
  });
  test("block-epss uses the threshold", () => {
    const p = policy({ rules: ["block-epss"], epssThreshold: 0.5 });
    expect(evaluatePolicy(p, { chart: "c", scanned: true, findings: [pf("CVE-1", { epss: 0.49 })], exceptions: [] }).decision).toBe("pass");
    expect(evaluatePolicy(p, { chart: "c", scanned: true, findings: [pf("CVE-1", { epss: 0.5 })], exceptions: [] }).blocking[0]!.message).toContain("50%");
  });
  test("warn mode never blocks", () => {
    const v = evaluatePolicy(policy({ mode: "warn" }), { chart: "c", scanned: true, findings: [pf("CVE-K", { kev: true })], exceptions: [] });
    expect(v.decision).toBe("warn");
    expect(v.blocking).toEqual([]);
    expect(v.warnings[0]).toContain("warns only");
  });
  test("not-affected exceptions by chart or image", () => {
    const findings = [pf("CVE-K", { kev: true })];
    const byChart = evaluatePolicy(policy(), { chart: "traefik", scanned: true, findings, exceptions: [{ cve: "CVE-K", scope: "chart", chart: "traefik" }] });
    expect(byChart.decision).toBe("pass");
    expect(byChart.excepted).toBe(1);
    expect(evaluatePolicy(policy(), { chart: "traefik", scanned: true, findings, exceptions: [{ cve: "CVE-K", scope: "chart", chart: "other" }] }).decision).toBe("block");
    expect(evaluatePolicy(policy(), { chart: "traefik", scanned: true, findings, exceptions: [{ cve: "CVE-K", scope: "image", image: "docker.io/library/traefik" }] }).decision).toBe("pass");
    expect(isExcepted({ cve: "CVE-K" }, { chart: "a", images: [] }, [{ cve: "CVE-K", scope: "image", image: null }])).toBe(false);
  });
  test("unscanned versions: held only when the policy says so", () => {
    expect(evaluatePolicy(policy(), { chart: "c", scanned: false, findings: [], exceptions: [] }).decision).toBe("warn");
    const v = evaluatePolicy(policy({ blockUnscanned: true }), { chart: "c", scanned: false, findings: [], exceptions: [] });
    expect(v.decision).toBe("block");
    expect(v.blocking[0]!.rule).toBe("unscanned");
  });
  test("no policy: pass, with a note about exploited CVEs", () => {
    expect(evaluatePolicy(null, { chart: "c", scanned: true, findings: [], exceptions: [] }, "dev").decision).toBe("pass");
    const v = evaluatePolicy(null, { chart: "c", scanned: true, findings: [pf("CVE-K", { kev: true })], exceptions: [] }, "dev");
    expect(v.decision).toBe("warn");
    expect(v.warnings[0]).toContain("dev");
  });
});

describe("feeds", () => {
  test("KEV catalog", () => {
    const out = parseKevCatalog({
      catalogVersion: "2026.12.03",
      dateReleased: "2026-12-03T14:00:00.000Z",
      vulnerabilities: [
        { cveID: "CVE-2026-31337", vendorProject: "Go", product: "x/net", vulnerabilityName: "HTTP/2 thing", dateAdded: "2026-12-01", dueDate: "2026-12-22", knownRansomwareCampaignUse: "Known" },
        { cveID: "CVE-2021-44228", vendorProject: "Apache", product: "Log4j", dateAdded: "2021-12-10", knownRansomwareCampaignUse: "Unknown" },
        { cveID: "not-a-cve" },
      ],
    });
    expect(out.version).toBe("2026.12.03");
    expect(out.entries).toHaveLength(2);
    expect(out.entries[0]).toEqual({ cve: "CVE-2026-31337", vendor: "Go", product: "x/net", name: "HTTP/2 thing", dateAdded: "2026-12-01", dueDate: "2026-12-22", ransomware: true });
    expect(out.entries[1]!.ransomware).toBe(false);
    expect(() => parseKevCatalog({ foo: 1 })).toThrow();
  });
  test("EPSS CSV", () => {
    const out = parseEpssCsv("#model_version:v2025.03.14,score_date:2026-12-03T00:00:00+0000\ncve,epss,percentile\nCVE-2026-31337,0.94210,0.99901\nCVE-1999-0001,0.01,0.5\nbad,row,x\nCVE-2026-1,2,0.1\n");
    expect(out.model).toBe("v2025.03.14");
    expect(out.date).toBe("2026-12-03");
    expect(out.scores).toEqual([
      { cve: "CVE-2026-31337", epss: 0.9421, percentile: 0.99901 },
      { cve: "CVE-1999-0001", epss: 0.01, percentile: 0.5 },
    ]);
    expect(() => parseEpssCsv("hello\n1,2,3")).toThrow();
  });
});

describe("misconfigurations", () => {
  test("flags root, privileged, escalation, memory, hostPath, hostPort, hostNetwork", () => {
    const out = misconfigurations(
      [
        deployment({
          hostNetwork: true,
          volumes: [{ name: "logs", hostPath: { path: "/var/log" } }],
          containers: [{ name: "app", image: "x", ports: [{ containerPort: 8443, hostPort: 8443 }], securityContext: { privileged: true } }],
        }),
      ],
      "ns",
    );
    expect(out.map((m) => m.rule).sort()).toEqual(["host-network", "host-path", "host-port", "no-memory-limit", "privileged", "run-as-root"]);
    expect(out[0]!.severity).toBe("critical");
    expect(out.find((m) => m.rule === "host-port")!.severity).toBe("low");
  });
  test("a hardened pod passes", () => {
    const out = misconfigurations(
      [deployment({ securityContext: { runAsNonRoot: true }, containers: [{ name: "app", image: "x", resources: { limits: { memory: "128Mi" } }, securityContext: { allowPrivilegeEscalation: false } }] })],
      "ns",
    );
    expect(out).toEqual([]);
  });
  test("runAsUser 0 overrides runAsNonRoot hints", () => {
    const out = misconfigurations([deployment({ securityContext: { runAsUser: 0 }, containers: [{ name: "app", image: "x", resources: { limits: { memory: "1Gi" } }, securityContext: { allowPrivilegeEscalation: false } }] })], "ns");
    expect(out.map((m) => m.message)).toEqual(["Container app runs as root (runAsUser: 0)"]);
  });
});

describe("parseImageId", () => {
  const B = `sha256:${"b".repeat(64)}`;
  test("docker-pullable:// with a repository", () => {
    expect(parseImageId(`docker-pullable://ghcr.io/acme/debian-fips-nginx-ingress@${B}`)).toEqual({ repository: "ghcr.io/acme/debian-fips-nginx-ingress", digest: B });
  });
  test("containerd repo@digest, Docker Hub names normalized", () => {
    expect(parseImageId(`docker.io/library/nginx@${B}`)).toEqual({ repository: "docker.io/library/nginx", digest: B });
    expect(parseImageId(`nginx@${B}`)).toEqual({ repository: "docker.io/library/nginx", digest: B });
    expect(parseImageId(`registry.local:5000/team/app@${B}`)).toEqual({ repository: "registry.local:5000/team/app", digest: B });
  });
  test("a digest alone has no repository", () => {
    expect(parseImageId(B)).toEqual({ repository: null, digest: B });
    expect(parseImageId(`docker://${B}`)).toEqual({ repository: null, digest: B });
  });
  test("no digest, or not a sha256 one: null", () => {
    expect(parseImageId("")).toBeNull();
    expect(parseImageId(undefined)).toBeNull();
    expect(parseImageId(null)).toBeNull();
    expect(parseImageId("nginx:1.27")).toBeNull();
    expect(parseImageId("ghcr.io/x@sha256:short")).toBeNull();
    expect(parseImageId(`ghcr.io/x@sha512:${"c".repeat(128)}`)).toBeNull();
    expect(parseImageId(`@${B}`)).toBeNull();
  });
  test("an unparseable repository keeps the digest", () => {
    expect(parseImageId(`UPPER/Case@${B}`)).toEqual({ repository: null, digest: B });
  });
});

describe("runningDigest / runningImageSource", () => {
  const B = `sha256:${"b".repeat(64)}`;
  test("the status digest wins, then the spec's pinned digest", () => {
    expect(runningDigest("nginx:1.27", `docker.io/library/nginx@${B}`)).toBe(B);
    expect(runningDigest(`nginx@${D}`, "")).toBe(D);
    expect(runningDigest("nginx:1.27", undefined)).toBeNull();
  });
  test("the scan source is the spec image's repository", () => {
    expect(runningImageSource("ghcr.io/acme/debian-fips-nginx-ingress:1.12.1")).toEqual({ registry: "ghcr.io", repository: "acme/debian-fips-nginx-ingress", tag: "1.12.1" });
    expect(runningImageSource(`nginx@${D}`)).toEqual({ registry: "docker.io", repository: "library/nginx", tag: null });
    expect(runningImageSource("{{ .Values.image }}")).toBeNull();
  });
});
