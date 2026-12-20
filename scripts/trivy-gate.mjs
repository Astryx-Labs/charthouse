#!/usr/bin/env bun
/**
 * Trivy over our release images: fails on any HIGH or CRITICAL vulnerability
 * that has a fix, minus findings we have consciously accepted.
 *
 * Owner's rule (2026-10-27): we respect Trivy's findings and fix them, to keep
 * the code current and the attack surface small. The GitHub Security tab can't
 * take Trivy's SARIF on this private repo (code scanning needs a paid license),
 * which is how v6.59.0 once shipped 13 fixable OS CVEs unnoticed. So the gate
 * runs here, before a release is tagged for Flux.
 *
 * Usage: bun scripts/trivy-gate.mjs <image-ref>...
 * Runs the official aquasec/trivy container (no local install); registry
 * credentials come from TRIVY_USERNAME / TRIVY_PASSWORD in the environment,
 * passed through by name and never printed.
 *
 * Accepting a finding is a decision, not a mute button (same rule as
 * scripts/audit-check.mjs): each entry needs a reason and a `review` date, and
 * an entry past its review date stops counting, so the gate goes red until
 * someone looks again. A bare .trivyignore would record only the id.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Pinned by digest (0.76.1): Trivy's own release tags have been hijacked before.
const TRIVY = "aquasec/trivy@sha256:790fd66d1697395d8693d1acaa1ea702406a20f109b6fc7bac8db623eca6c06c";
const SEVERITIES = "HIGH,CRITICAL";

/** { id, images: RegExp (which images it applies to), package, reason, review: "YYYY-MM-DD" } */
const ACCEPTED = [];

const images = process.argv.slice(2);
if (images.length === 0) {
  console.error("usage: bun scripts/trivy-gate.mjs <image-ref>...");
  process.exit(2);
}

const today = new Date().toISOString().slice(0, 10);
const cache = join(homedir(), ".cache", "charthouse-trivy");
mkdirSync(cache, { recursive: true });

function scan(image) {
  const args = ["run", "--rm", "-v", `${cache}:/root/.cache`, "-v", "/var/run/docker.sock:/var/run/docker.sock"];
  for (const name of ["TRIVY_USERNAME", "TRIVY_PASSWORD"]) if (process.env[name]) args.push("-e", name);
  args.push(TRIVY, "image", "--quiet", "--scanners", "vuln", "--severity", SEVERITIES, "--ignore-unfixed", "--format", "json", image);
  const out = execFileSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] });
  return JSON.parse(out);
}

let failed = 0;
for (const image of images) {
  const report = scan(image);
  const findings = [];
  for (const result of report.Results ?? []) {
    for (const v of result.Vulnerabilities ?? []) {
      findings.push({ id: v.VulnerabilityID, pkg: v.PkgName, installed: v.InstalledVersion, fixed: v.FixedVersion, severity: v.Severity, target: result.Type });
    }
  }
  const open = [];
  const accepted = [];
  for (const f of findings) {
    const entry = ACCEPTED.find((a) => a.id === f.id && a.images.test(image) && (!a.package || a.package === f.pkg));
    if (entry && entry.review >= today) accepted.push({ f, entry });
    else open.push({ f, lapsed: entry ? entry.review : null });
  }
  const os = report.Metadata?.OS ? `${report.Metadata.OS.Family} ${report.Metadata.OS.Name}` : "unknown OS";
  console.log(`${open.length ? "✗" : "✓"} ${image} (${os}): ${open.length} fixable HIGH/CRITICAL${accepted.length ? `, ${accepted.length} accepted` : ""}`);
  for (const { f, lapsed } of open) {
    console.log(`    ${f.severity.padEnd(8)} ${f.id.padEnd(20)} ${f.pkg} ${f.installed} -> ${f.fixed} [${f.target}]${lapsed ? ` (acceptance lapsed ${lapsed})` : ""}`);
  }
  failed += open.length;
}

if (failed) {
  console.error(`\nTrivy gate: ${failed} fixable HIGH/CRITICAL finding(s). Fix them (base image, apt-get upgrade, a dependency bump), or accept one in scripts/trivy-gate.mjs with a reason and a review date.`);
  process.exit(1);
}
console.log("Trivy gate: clean.");
