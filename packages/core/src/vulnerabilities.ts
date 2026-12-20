/**
 * Image vulnerability rules (the security-scanning feature). Pure: the scanner
 * service (apps/scanner) runs Trivy, the domain stores and enriches results,
 * and these decide.
 *
 *   parseImageRef       an image reference as a chart writes it → registry, repository, tag, digest
 *   podImages           container images of rendered objects (every pod template, init and ephemeral too)
 *   parseImageId        a pod status imageID (what actually runs) → repository and digest
 *   parseTrivyReport    `trivy image --format json` (or `trivy sbom`) → findings
 *   compareRisk         KEV first, then EPSS, then severity (then: a fix exists)
 *   diffFindings        one version against another: fixed / new / unchanged
 *   evaluatePolicy      a per-environment scan policy over enriched findings, "not affected" exceptions applied
 *   parseKevCatalog     CISA KEV JSON → entries
 *   parseEpssCsv        FIRST EPSS CSV → scores
 */
import { CLUSTER_SCOPED_KINDS, type RenderedObject } from "./rendered";

export const VULN_SEVERITIES = ["critical", "high", "medium", "low", "unknown"] as const;
export type VulnSeverity = (typeof VULN_SEVERITIES)[number];
export const SEVERITY_RANK: Record<VulnSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1, unknown: 0 };

export const CVE_ID = /^(CVE-\d{4}-\d{4,}|GHSA(-[0-9a-z]{4}){3}|[A-Z][A-Z0-9]{1,15}-[0-9A-Za-z:._-]{1,64})$/;
const KEV_CVE = /^CVE-\d{4}-\d{4,}$/;

// ---------------------------------------------------------------------------
// Image references

export type ImageRef = {
  /** Registry host as written, `docker.io` when none. */
  registry: string;
  /** Repository path on the registry (`library/nginx` for Docker Hub official images). */
  repository: string;
  tag: string | null;
  /** `sha256:<64 hex>` when the reference pins one. */
  digest: string | null;
};

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REPO_PART = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const HOST = /^(localhost|[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+|[A-Za-z0-9-]+)(:\d{1,5})?$/;
const MAX_REF = 512;

/** `nginx`, `ghcr.io/acme/api:1.2`, `registry:5000/x@sha256:…` → parts; null when it isn't a valid reference (templated, empty, flag-like). */
export function parseImageRef(input: string): ImageRef | null {
  const ref = input.trim();
  if (!ref || ref.length > MAX_REF || ref.startsWith("-") || /[\s{}$"'`\\]/.test(ref)) return null;
  let rest = ref;
  let digest: string | null = null;
  const at = rest.indexOf("@");
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!DIGEST.test(digest)) return null;
  }
  let tag: string | null = null;
  const slash = rest.lastIndexOf("/");
  const colon = rest.lastIndexOf(":");
  if (colon > slash) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (!TAG.test(tag)) return null;
  }
  const parts = rest.split("/");
  let registry = "docker.io";
  if (parts.length > 1 && (parts[0]!.includes(".") || parts[0]!.includes(":") || parts[0] === "localhost")) {
    registry = parts.shift()!;
    if (!HOST.test(registry)) return null;
  }
  if (registry === "index.docker.io" || registry === "registry-1.docker.io") registry = "docker.io";
  if (registry === "docker.io" && parts.length === 1) parts.unshift("library");
  if (!parts.length || !parts.every((p) => REPO_PART.test(p))) return null;
  return { registry, repository: parts.join("/"), tag: tag ?? (digest ? null : "latest"), digest };
}

/** The reference as written back: `registry/repository[:tag][@digest]`. */
export function formatImageRef(r: ImageRef): string {
  return `${r.registry}/${r.repository}${r.tag ? `:${r.tag}` : ""}${r.digest ? `@${r.digest}` : ""}`;
}

/** What the scanner gets: always pinned by digest, so a scan matches what deploys. */
export function pinnedImageRef(r: ImageRef, digest: string): string {
  if (!DIGEST.test(digest)) throw new Error(`not a sha256 digest: ${digest}`);
  return `${r.registry}/${r.repository}@${digest}`;
}

/** The host the registry API answers on (Docker Hub's API isn't docker.io). */
export const registryApiHost = (registry: string) => (registry === "docker.io" ? "registry-1.docker.io" : registry);

/** Short display form: `traefik:v3.4.0` for Docker Hub official images, `ghcr.io/acme/api:1.2` otherwise. */
export function displayImage(r: ImageRef): string {
  const repo = r.registry === "docker.io" ? r.repository.replace(/^library\//, "") : `${r.registry}/${r.repository}`;
  return `${repo}${r.tag ? `:${r.tag}` : r.digest ? `@${r.digest.slice(0, 19)}` : ""}`;
}

// ---------------------------------------------------------------------------
// Images in rendered objects

export type PodSpecRef = { object: RenderedObject; spec: Record<string, unknown>; hook: boolean };
export type ContainerImage = { image: string; object: RenderedObject; container: string; init: boolean; hook: boolean };

const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** Every pod spec in rendered objects: Pods, workload templates (any kind with spec.template.spec.containers), CronJobs. */
export function podSpecs(objects: readonly unknown[], releaseNamespace: string): PodSpecRef[] {
  const out: PodSpecRef[] = [];
  for (const o of objects) {
    const obj = asRecord(o);
    const meta = asRecord(obj?.metadata);
    if (!obj || typeof obj.kind !== "string" || typeof obj.apiVersion !== "string" || typeof meta?.name !== "string") continue;
    const ns = typeof meta.namespace === "string" && meta.namespace ? meta.namespace : CLUSTER_SCOPED_KINDS.has(obj.kind) ? null : releaseNamespace;
    const identity: RenderedObject = { apiVersion: obj.apiVersion, kind: obj.kind, name: meta.name, namespace: ns };
    const hook = typeof asRecord(meta.annotations)?.["helm.sh/hook"] === "string";
    const spec = asRecord(obj.spec);
    const candidates = [
      obj.kind === "Pod" ? spec : null,
      asRecord(asRecord(spec?.template)?.spec),
      asRecord(asRecord(asRecord(asRecord(spec?.jobTemplate)?.spec)?.template)?.spec),
    ];
    for (const c of candidates) if (c && Array.isArray(c.containers)) out.push({ object: identity, spec: c, hook });
  }
  return out;
}

/** Container images (containers, initContainers, ephemeralContainers), in object order. */
export function podImages(objects: readonly unknown[], releaseNamespace: string): ContainerImage[] {
  const out: ContainerImage[] = [];
  for (const p of podSpecs(objects, releaseNamespace)) {
    for (const [field, init] of [["initContainers", true], ["containers", false], ["ephemeralContainers", false]] as const) {
      const list = p.spec[field];
      if (!Array.isArray(list)) continue;
      for (const c of list) {
        const rec = asRecord(c);
        if (typeof rec?.image === "string" && rec.image.trim()) out.push({ image: rec.image.trim(), object: p.object, container: typeof rec.name === "string" ? rec.name : "", init, hook: p.hook });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Images that run (pod status)

/**
 * A container status `imageID` → the digest that runs, and the repository when the runtime names one:
 *   `docker-pullable://ghcr.io/acme/api@sha256:…`   (dockershim / cri-dockerd)
 *   `ghcr.io/acme/api@sha256:…`                      (containerd, CRI-O)
 *   `sha256:…`                                       (digest only: pair it with the spec image's repository)
 * null when there is no sha256 digest in it (an empty ID while the image is still pulling, a foreign format).
 */
export function parseImageId(input: string | null | undefined): { repository: string | null; digest: string } | null {
  if (typeof input !== "string") return null;
  const id = input.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  if (!id || id.length > MAX_REF) return null;
  if (DIGEST.test(id)) return { repository: null, digest: id };
  const at = id.lastIndexOf("@");
  if (at <= 0) return null;
  const digest = id.slice(at + 1);
  if (!DIGEST.test(digest)) return null;
  const ref = parseImageRef(id.slice(0, at));
  return { repository: ref ? `${ref.registry}/${ref.repository}` : null, digest };
}

/**
 * The digest one container runs: from its status `imageID`, else the digest its spec image pins
 * (`repo@sha256:…`), else null (not started yet).
 */
export function runningDigest(specImage: string, imageID: string | null | undefined): string | null {
  return parseImageId(imageID)?.digest ?? parseImageRef(specImage)?.digest ?? null;
}

/**
 * Where a running image is pulled from for a scan: the spec image's registry and repository (a digest-only
 * imageID carries none), with the tag as written. null when the spec image isn't a valid reference.
 */
export function runningImageSource(specImage: string): { registry: string; repository: string; tag: string | null } | null {
  const ref = parseImageRef(specImage);
  return ref ? { registry: ref.registry, repository: ref.repository, tag: ref.tag } : null;
}

// ---------------------------------------------------------------------------
// Trivy reports

export type Finding = {
  cve: string;
  pkg: string;
  installed: string;
  /** Lowest version that fixes it, as Trivy says (may list several); null: no fix yet. */
  fixedIn: string | null;
  severity: VulnSeverity;
  title: string | null;
  /** os-pkgs, lang-pkgs, … (Trivy's result class). */
  target: string | null;
};

export const MAX_FINDINGS = 5000;

type TrivyVuln = { VulnerabilityID?: unknown; PkgName?: unknown; InstalledVersion?: unknown; FixedVersion?: unknown; Severity?: unknown; Title?: unknown; Status?: unknown };
type TrivyReport = { SchemaVersion?: unknown; ArtifactName?: unknown; Metadata?: { RepoDigests?: unknown; ImageID?: unknown; OS?: { Family?: unknown; Name?: unknown } }; Results?: { Target?: unknown; Class?: unknown; Vulnerabilities?: TrivyVuln[] | null }[] | null };

const str = (v: unknown, max = 256): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

export function normalizeSeverity(v: unknown): VulnSeverity {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  return (VULN_SEVERITIES as readonly string[]).includes(s) ? (s as VulnSeverity) : "unknown";
}

export type ParsedReport = { findings: Finding[]; truncated: boolean; os: string | null; artifact: string | null };

/**
 * Findings of one Trivy JSON report, de-duplicated by (CVE, package, installed version). Findings Trivy marks
 * `not_affected` are dropped. Throws on something that isn't a Trivy report.
 */
export function parseTrivyReport(input: string | unknown): ParsedReport {
  const report = (typeof input === "string" ? JSON.parse(input) : input) as TrivyReport;
  if (!report || typeof report !== "object" || (report.Results !== undefined && report.Results !== null && !Array.isArray(report.Results))) throw new Error("not a Trivy JSON report");
  if (report.SchemaVersion !== undefined && report.SchemaVersion !== 2) throw new Error(`unsupported Trivy report schema ${String(report.SchemaVersion)}`);
  const seen = new Map<string, Finding>();
  let truncated = false;
  for (const r of report.Results ?? []) {
    for (const v of r?.Vulnerabilities ?? []) {
      const cve = str(v?.VulnerabilityID, 80);
      const pkg = str(v?.PkgName);
      if (!cve || !pkg || !CVE_ID.test(cve)) continue;
      if (v.Status === "not_affected") continue;
      const installed = str(v.InstalledVersion, 128) ?? "";
      const key = `${cve}\u0000${pkg}\u0000${installed}`;
      if (seen.has(key)) continue;
      if (seen.size >= MAX_FINDINGS) {
        truncated = true;
        break;
      }
      seen.set(key, { cve, pkg, installed, fixedIn: str(v.FixedVersion, 256), severity: normalizeSeverity(v.Severity), title: str(v.Title, 300), target: str(r.Class, 32) });
    }
  }
  const os = report.Metadata?.OS ? [str(report.Metadata.OS.Family, 32), str(report.Metadata.OS.Name, 32)].filter(Boolean).join(" ") || null : null;
  return { findings: [...seen.values()], truncated, os, artifact: str(report.ArtifactName, MAX_REF) };
}

// ---------------------------------------------------------------------------
// Risk

export type EnrichedFinding = Finding & {
  /** On CISA's Known Exploited Vulnerabilities list. */
  kev: boolean;
  /** FIRST EPSS: probability of exploitation in the next 30 days (0..1); null when not scored. */
  epss: number | null;
};

/** Negative: `a` is riskier (sorts first). KEV, then EPSS, then severity, then "has a fix", then CVE id. */
export function compareRisk(a: Pick<EnrichedFinding, "cve" | "kev" | "epss" | "severity" | "fixedIn">, b: Pick<EnrichedFinding, "cve" | "kev" | "epss" | "severity" | "fixedIn">): number {
  if (a.kev !== b.kev) return a.kev ? -1 : 1;
  const ea = a.epss ?? -1;
  const eb = b.epss ?? -1;
  if (ea !== eb) return eb - ea;
  const s = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
  if (s) return s;
  if (!!a.fixedIn !== !!b.fixedIn) return a.fixedIn ? -1 : 1;
  return a.cve.localeCompare(b.cve);
}

/**
 * The fleet list's risk order: CVEs with a "not affected" decision after the rest, then KEV, EPSS (highest first),
 * severity, and a fix being available (a newer chart version or a package fix).
 */
export function compareFleetRisk(
  a: Pick<EnrichedFinding, "cve" | "kev" | "epss" | "severity" | "fixedIn"> & { fix?: unknown; notAffected?: boolean },
  b: Pick<EnrichedFinding, "cve" | "kev" | "epss" | "severity" | "fixedIn"> & { fix?: unknown; notAffected?: boolean },
): number {
  if (!!a.notAffected !== !!b.notAffected) return a.notAffected ? 1 : -1;
  return compareRisk({ ...a, fixedIn: a.fixedIn ?? (a.fix ? "chart" : null) }, { ...b, fixedIn: b.fixedIn ?? (b.fix ? "chart" : null) });
}

export const rankFindings = <T extends EnrichedFinding>(findings: readonly T[]): T[] => [...findings].sort(compareRisk);

/** Exploited (KEV) or likely to be (EPSS at or above the threshold). */
export const exploitedOrLikely = (f: Pick<EnrichedFinding, "kev" | "epss">, epssAtLeast = 0.1) => f.kev || (f.epss ?? 0) >= epssAtLeast;

// ---------------------------------------------------------------------------
// Version against version

export type FindingDiff<T extends Pick<Finding, "cve" | "pkg">> = { fixed: T[]; new: T[]; unchanged: T[] };

/** By (CVE, package): a package upgraded inside the same image still counts as the same vulnerability until it's gone. */
export function diffFindings<T extends Pick<Finding, "cve" | "pkg">>(from: readonly T[], to: readonly T[]): FindingDiff<T> {
  const key = (f: T) => `${f.cve}\u0000${f.pkg}`;
  const before = new Map(from.map((f) => [key(f), f]));
  const after = new Map(to.map((f) => [key(f), f]));
  return {
    fixed: [...before].filter(([k]) => !after.has(k)).map(([, f]) => f),
    new: [...after].filter(([k]) => !before.has(k)).map(([, f]) => f),
    unchanged: [...after].filter(([k]) => before.has(k)).map(([, f]) => f),
  };
}

// ---------------------------------------------------------------------------
// Policy

export const SCAN_RULES = ["block-kev", "block-critical-without-fix", "block-critical", "block-epss", "block-misconfig-high"] as const;
export type ScanRule = (typeof SCAN_RULES)[number];

export type ScanPolicy = {
  environment: string;
  /** warn: findings are reported on plans, nothing is blocked. block: the rules below hold a rollout. */
  mode: "warn" | "block";
  rules: ScanRule[];
  /** block-epss: EPSS at or above this (0..1). */
  epssThreshold: number | null;
  /** A version that was never scanned (or whose scan failed) is held too. */
  blockUnscanned: boolean;
};

export type ScanException = { cve: string; scope: "chart" | "image"; chart?: string | null; image?: string | null };
export type FindingContext = { chart: string; images: string[] };

/** A "not affected" decision covers the finding: same CVE and either the chart or one of the images it was found in. */
export function isExcepted(f: Pick<Finding, "cve">, ctx: FindingContext, exceptions: readonly ScanException[]): boolean {
  return exceptions.some((e) => e.cve === f.cve && (e.scope === "chart" ? e.chart === ctx.chart : !!e.image && ctx.images.includes(e.image)));
}

export type PolicyFinding = EnrichedFinding & { images: string[] };
export type PolicyVerdict = {
  environment: string;
  decision: "pass" | "warn" | "block";
  /** One line per blocking finding (or "not scanned"). */
  blocking: { cve: string | null; pkg: string | null; rule: ScanRule | "unscanned"; message: string }[];
  warnings: string[];
  excepted: number;
  summary: string;
};

const pct = (n: number) => `${Math.round(n * 1000) / 10}%`;

/**
 * Judge a chart version's findings for one environment. `scanned` false: no completed scan.
 * No policy for the environment: pass, with a note when exploited CVEs are present.
 */
export function evaluatePolicy(
  policy: ScanPolicy | null,
  input: { chart: string; scanned: boolean; findings: readonly PolicyFinding[]; exceptions: readonly ScanException[] },
  environment: string = policy?.environment ?? "",
): PolicyVerdict {
  const active = input.findings.filter((f) => !isExcepted(f, { chart: input.chart, images: f.images }, input.exceptions));
  const excepted = input.findings.length - active.length;
  const blocking: PolicyVerdict["blocking"] = [];
  const warnings: string[] = [];
  const kev = active.filter((f) => f.kev);
  if (!policy) {
    if (kev.length) warnings.push(`${environment || "this environment"}: ${kev.length} known-exploited CVE${kev.length === 1 ? "" : "s"} (no scan policy here)`);
    return { environment, decision: kev.length ? "warn" : "pass", blocking, warnings, excepted, summary: "no scan policy" };
  }
  if (!input.scanned) {
    if (policy.blockUnscanned) blocking.push({ cve: null, pkg: null, rule: "unscanned", message: `${environment}: this version hasn't been scanned, and the policy holds unscanned versions` });
    else warnings.push(`${environment}: this version hasn't been scanned yet`);
  }
  const reasons = (f: PolicyFinding): { rule: ScanRule; message: string } | null => {
    const where = `${f.cve} in ${f.pkg} ${f.installed}`.trim();
    if (policy.rules.includes("block-kev") && f.kev) return { rule: "block-kev", message: `${where} is known to be exploited (CISA KEV)` };
    if (policy.rules.includes("block-critical") && f.severity === "critical") return { rule: "block-critical", message: `${where} is critical` };
    if (policy.rules.includes("block-critical-without-fix") && f.severity === "critical" && !f.fixedIn) return { rule: "block-critical-without-fix", message: `${where} is critical with no fix available` };
    if (policy.rules.includes("block-epss") && policy.epssThreshold !== null && (f.epss ?? 0) >= policy.epssThreshold) return { rule: "block-epss", message: `${where} has EPSS ${pct(f.epss ?? 0)} (threshold ${pct(policy.epssThreshold)})` };
    return null;
  };
  const hits = rankFindings(active)
    .map((f) => ({ f, r: reasons(f) }))
    .filter((x): x is { f: PolicyFinding; r: { rule: ScanRule; message: string } } => !!x.r);
  if (policy.mode === "block") for (const { f, r } of hits) blocking.push({ cve: f.cve, pkg: f.pkg, rule: r.rule, message: `${environment}: ${r.message}` });
  else for (const { r } of hits.slice(0, 10)) warnings.push(`${environment}: ${r.message} (policy warns only)`);
  if (policy.mode === "warn" && hits.length > 10) warnings.push(`${environment}: ${hits.length - 10} more findings match the policy`);
  const decision = blocking.length ? "block" : warnings.length || hits.length ? "warn" : "pass";
  const summary = policy.mode === "warn" ? "warn only" : policy.rules.length ? policy.rules.join(", ") : "no blocking rules";
  return { environment, decision, blocking, warnings, excepted, summary };
}

// ---------------------------------------------------------------------------
// Feeds

export type KevEntry = { cve: string; vendor: string | null; product: string | null; name: string | null; dateAdded: string | null; dueDate: string | null; ransomware: boolean };
export const MAX_KEV_ENTRIES = 100_000;

const isoDate = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

/** CISA's known_exploited_vulnerabilities.json → entries (invalid rows skipped). Throws when it isn't the catalog. */
export function parseKevCatalog(input: string | unknown): { version: string | null; released: string | null; entries: KevEntry[] } {
  const doc = (typeof input === "string" ? JSON.parse(input) : input) as { catalogVersion?: unknown; dateReleased?: unknown; vulnerabilities?: unknown };
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.vulnerabilities)) throw new Error("not the CISA KEV catalog (no vulnerabilities array)");
  const entries = new Map<string, KevEntry>();
  for (const v of doc.vulnerabilities as Record<string, unknown>[]) {
    const cve = str(v?.cveID, 40);
    if (!cve || !KEV_CVE.test(cve)) continue;
    entries.set(cve, {
      cve,
      vendor: str(v.vendorProject, 200),
      product: str(v.product, 200),
      name: str(v.vulnerabilityName, 300),
      dateAdded: isoDate(v.dateAdded),
      dueDate: isoDate(v.dueDate),
      ransomware: typeof v.knownRansomwareCampaignUse === "string" && v.knownRansomwareCampaignUse.toLowerCase() === "known",
    });
    if (entries.size >= MAX_KEV_ENTRIES) break;
  }
  return { version: str(doc.catalogVersion, 64), released: str(doc.dateReleased, 64), entries: [...entries.values()] };
}

export type EpssScore = { cve: string; epss: number; percentile: number };
export const MAX_EPSS_ROWS = 1_000_000;

/** FIRST's epss_scores-*.csv (after gunzip) → scores. The first line may be `#model_version:…,score_date:…`. */
export function parseEpssCsv(text: string): { model: string | null; date: string | null; scores: EpssScore[] } {
  let model: string | null = null;
  let date: string | null = null;
  const scores: EpssScore[] = [];
  let header = false;
  let start = 0;
  while (start < text.length && scores.length < MAX_EPSS_ROWS) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end).trim();
    start = end + 1;
    if (!line) continue;
    if (line.startsWith("#")) {
      model = line.match(/model_version:([^,]+)/)?.[1]?.trim() ?? model;
      date = line.match(/score_date:(\d{4}-\d{2}-\d{2})/)?.[1] ?? date;
      continue;
    }
    if (!header) {
      if (!/^cve,epss,percentile/i.test(line)) throw new Error("not an EPSS CSV (expected a cve,epss,percentile header)");
      header = true;
      continue;
    }
    const [cve, e, p] = line.split(",");
    const epss = Number(e);
    const percentile = Number(p);
    if (!cve || !KEV_CVE.test(cve) || !Number.isFinite(epss) || epss < 0 || epss > 1 || !Number.isFinite(percentile)) continue;
    scores.push({ cve, epss, percentile: Math.min(1, Math.max(0, percentile)) });
  }
  if (!header) throw new Error("not an EPSS CSV (no header)");
  return { model, date, scores };
}
