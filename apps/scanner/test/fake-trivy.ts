#!/usr/bin/env bun
/**
 * A deterministic stand-in for trivy (tests only; real trivy is never downloaded here).
 *
 *   image --download-db-only --cache-dir D    writes D/db/metadata.json and D/db/trivy.db
 *   image --format json  <ref>                a report; behaviour picked by the repository's last segment:
 *        sleep   start a child `sleep`, write its pid to <probe dir>/fake-trivy-<digest12>.pid, then hang
 *        flood   write output forever
 *        fail    "UNAUTHORIZED" on stderr (echoes TRIVY_PASSWORD, which the scanner must scrub), exit 1
 *        garbage print something that isn't a report
 *        clean   a report with no vulnerabilities
 *        anything else: two vulnerabilities
 *   image --format cyclonedx <ref>            a tiny CycloneDX document
 *   sbom --format json <path>                 one vulnerability (the stored SBOM re-matched)
 *
 * Every run writes its argv, env keys and cwd to <probe dir>/fake-trivy-<digest12|sbom>.json, where the probe
 * dir is FAKE_TRIVY_PROBE_DIR baked in below at /tmp (the scanner passes no env through).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PROBE_DIR = "/tmp";
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const cache = flag("--cache-dir") ?? "";
const target = args[args.length - 1] ?? "";
const digest = target.match(/sha256:([0-9a-f]{12})/)?.[1] ?? "sbom";
const probe = (extra: Record<string, unknown> = {}) =>
  writeFileSync(join(PROBE_DIR, `fake-trivy-${digest}.json`), JSON.stringify({ args, env: Object.keys(process.env).sort(), cwd: process.cwd(), user: process.env.TRIVY_USERNAME ?? null, ...extra }));

if (args.includes("--download-db-only")) {
  mkdirSync(join(cache, "db"), { recursive: true });
  writeFileSync(join(cache, "db", "trivy.db"), "fake");
  writeFileSync(join(cache, "db", "metadata.json"), JSON.stringify({ Version: 2, UpdatedAt: "2026-12-03T06:00:00Z", DownloadedAt: new Date().toISOString(), NextUpdate: "2026-12-04T00:00:00Z" }));
  process.exit(0);
}

// Scans must use the linked mirror and never update it.
if (!args.includes("--skip-db-update") || !existsSync(join(cache, "db", "metadata.json"))) {
  console.error("fake trivy: no DB in the cache dir, or --skip-db-update missing");
  process.exit(3);
}
probe({ dbLink: readlinkSync(join(cache, "db")) });

const name = target.split("@")[0]!.split("/").pop();
const report = (vulns: unknown[]) => JSON.stringify({ SchemaVersion: 2, ArtifactName: target, Metadata: { OS: { Family: "alpine", Name: "3.20" } }, Results: [{ Target: target, Class: "os-pkgs", Vulnerabilities: vulns }] });

if (args[0] === "sbom") {
  process.stdout.write(report([{ VulnerabilityID: "CVE-2026-55555", PkgName: "zlib", InstalledVersion: "1.3.1-r1", FixedVersion: "1.3.1-r2", Severity: "MEDIUM" }]));
} else if (flag("--format") === "cyclonedx") {
  process.stdout.write(JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.6", components: [{ name: "openssl", version: "3.3.1-r0" }] }));
} else if (name === "sleep") {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  writeFileSync(join(PROBE_DIR, `fake-trivy-${digest}.pid`), String(child.pid));
  setInterval(() => {}, 1000);
} else if (name === "flood") {
  const line = "x".repeat(1023) + "\n";
  const pump = () => {
    while (process.stdout.write(line)) {}
    process.stdout.once("drain", pump);
  };
  pump();
} else if (name === "fail") {
  console.error(`UNAUTHORIZED: authentication required (password ${process.env.TRIVY_PASSWORD ?? "none"})`);
  process.exit(1);
} else if (name === "garbage") {
  process.stdout.write("<html>nope</html>");
} else if (name === "clean") {
  process.stdout.write(report([]));
} else {
  process.stdout.write(
    report([
      { VulnerabilityID: "CVE-2026-31337", PkgName: "golang.org/x/net", InstalledVersion: "0.38.0", FixedVersion: "0.41.0", Severity: "CRITICAL" },
      { VulnerabilityID: "CVE-2026-22914", PkgName: "openssl", InstalledVersion: "3.3.1-r0", Severity: "HIGH" },
    ]),
  );
}
