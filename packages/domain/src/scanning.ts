/**
 * Security scanning of chart versions (docs: apps/scanner/README.md).
 *
 *   1. The images a version deploys come from its rendered manifests (the sandboxed renderer, rendered with
 *      the version's defaults like the Rendered tab); without a renderer, from image references in values.yaml.
 *   2. Each image is pinned to a digest through the registry API (pull credentials from the organization's
 *      registry whose credentialsRef matches the host; anonymous otherwise) and scanned once per digest by
 *      apps/scanner. Scans are a global cache keyed by digest: same bytes, same findings, any organization.
 *   3. Findings are enriched with CISA KEV and FIRST EPSS when read (security-feeds.ts), ranked (KEV, EPSS,
 *      severity), diffed against another version, rolled up across the fleet, and judged by per-environment
 *      scan policies, minus the organization's "not affected" decisions.
 *
 * What runs can differ from a version's defaults (values override images): agents report each release's
 * running images (running-images.ts), the scan job scans their digests into the same cache, and the security
 * views judge a release by those when known (runningReleaseImages), by its version's defaults otherwise.
 *
 * When scans run: a version that was never scanned is picked up by the security-scan job (so importing
 * never waits on a scan), "Rescan" queues it again, and a Trivy DB update re-matches stored SBOMs without
 * pulling images again (rematch). `vulnerabilityGate` is what rollout planning and wave delivery call: the
 * same check for every delivery driver, before anything is delivered.
 */
import { createHash } from "node:crypto";

import { countUniqueCves, type CveFinding } from "@charthouse/core/cve-counts";
import { haystack, runListFilter, type ListFilter } from "@charthouse/core/list-filter";
import { VULNERABILITIES } from "@charthouse/core/list-pages";
import { misconfigurations, type Misconfiguration } from "@charthouse/core/misconfig";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Values } from "@charthouse/core/values";
import {
  compareFleetRisk,
  compareRisk,
  diffFindings,
  displayImage,
  evaluatePolicy,
  formatImageRef,
  parseImageRef,
  pinnedImageRef,
  podImages,
  registryApiHost,
  SCAN_RULES,
  SEVERITY_RANK,
  type EnrichedFinding,
  type Finding,
  type ImageRef,
  type PolicyVerdict,
  type ScanException,
  type ScanPolicy,
  type ScanRule,
  type VulnSeverity,
} from "@charthouse/core/vulnerabilities";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { parse } from "yaml";

import { previousChartVersion } from "./charts";
import { DomainError } from "./errors";
import { connectionOf } from "./images";
import { pausedOrgs } from "./org-jobs";
import { loadPipeline } from "./policies";
import { renderChartVersion, rendererConfigured, type RendererDeps } from "./render";
import { LOCAL_HOSTS, resolveDigest, type RegistryClientDeps, type RegistryConnection } from "./registry-client";
import { scanImage, scannerConfigured, scanSbom, type ScannerDeps } from "./scanner-client";
import { signaturesOf, signedOf, type CheckView } from "./signatures";
import { enrichment, listFeeds, type FeedOptions } from "./security-feeds";
import { chartInOrg, chartVersionInOrg, inOrgFleet, inVisibleFleet, type OrgId, type Visible } from "./scope";

const { imageScans, imageScanFindings, chartVersionScans, chartVersionImages, vulnerabilityExceptions, scanPolicies, clusterVulnerabilities, securityFeeds, chartVersions, charts, clusters, observedReleases, observedReleaseImages, ociRegistries } = schema;

export type SecurityDeps = {
  scanner: ScannerDeps | null;
  renderer: RendererDeps | null;
  /** Registry credentials (registry-auth.ts) for digest resolution and private pulls. */
  registry: RegistryClientDeps;
  feeds?: FeedOptions;
  /** Key signers' PUBLIC keys from the API's mounted secrets (SIGNATURE_KEYS_DIR; signatures.ts), never stored. */
  signatureKeys?: (keyRef: string) => Promise<string | null>;
};

export type Actor = { id: string; name: string };

export const SCAN_JOB = "security-scan";
export const FEEDS_JOB = "security-feeds";
const MAX_IMAGES = 50;
const MAX_SBOM_BYTES = 8 * 1024 * 1024;
/** A scan "running" longer than this is assumed dead (the job's process went away) and is queued again. */
const STALE_RUNNING_MS = 30 * 60_000;
const AGENT_SILENT_MS = 30 * 60_000;

const problem = (field: string, message: string) => new DomainError("INVALID_CHART", message, { problems: [{ field, message }] });

// ---------------------------------------------------------------------------
// Images of a chart version

/** The version's values.yaml as a map (same as the Rendered tab renders with). */
async function defaultValues(db: Db, chartVersionId: string): Promise<{ values: Values; appVersion: string | null }> {
  const [row] = await db.select({ valuesYaml: chartVersions.valuesYaml, appVersion: chartVersions.appVersion }).from(chartVersions).where(eq(chartVersions.id, chartVersionId));
  try {
    const v = parse(row?.valuesYaml ?? "") as unknown;
    return { values: v && typeof v === "object" && !Array.isArray(v) ? (v as Values) : {}, appVersion: row?.appVersion ?? null };
  } catch {
    return { values: {}, appVersion: row?.appVersion ?? null };
  }
}

const previewRelease = (chart: string) => ({ name: chart.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 53) || "release", namespace: "default" });

/**
 * Without a renderer: image references written in values.yaml (`image: repo:tag`, or a map with
 * `repository` and `tag` / `registry`; an empty tag falls back to the appVersion, Helm's usual default).
 */
export function valuesImages(values: unknown, appVersion: string | null): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, key: string, depth: number) => {
    if (depth > 12 || out.size >= MAX_IMAGES) return;
    if (typeof v === "string" && /^image$/i.test(key)) {
      if (parseImageRef(v)) out.add(v);
      return;
    }
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, key, depth + 1));
    const o = v as Record<string, unknown>;
    if (typeof o.repository === "string" && o.repository && !Array.isArray(o.repository)) {
      const tag = typeof o.tag === "string" || typeof o.tag === "number" ? String(o.tag) : "";
      const reg = typeof o.registry === "string" && o.registry ? `${o.registry.replace(/\/$/, "")}/` : "";
      const digest = typeof o.digest === "string" && o.digest.startsWith("sha256:") ? `@${o.digest}` : "";
      const ref = `${reg}${o.repository}${tag || appVersion ? `:${tag || appVersion}` : ""}${digest}`;
      if (parseImageRef(ref)) out.add(ref);
    }
    for (const [k, x] of Object.entries(o)) walk(x, k, depth + 1);
  };
  walk(values, "", 0);
  return [...out];
}

type ImageUse = { kind: string; name: string; container: string; init: boolean; hook: boolean };

const NOTE_TOO_LARGE = "The rendered output was too large to keep, so images couldn't be listed";
const NOTE_VALUES_ONLY = "Images from values.yaml (rendering isn't configured, so misconfigurations weren't checked)";
const RENDER_FAILED = /^(The chart doesn't render|The renderer couldn't render|Couldn't list images)/;

/**
 * Whether a version's stored misconfigurations are a real check (it rendered with its defaults) rather than
 * an empty list: not when rendering isn't configured, the output was too large, or it didn't render. A
 * queued or running rescan keeps the last finished result.
 */
export function misconfigsChecked(scan: { status: string; message: string | null; finishedAt: Date | null }): boolean {
  if (scan.status === "queued" || scan.status === "running") return scan.finishedAt !== null;
  const m = scan.message ?? "";
  if (m.includes(NOTE_TOO_LARGE) || m.includes(NOTE_VALUES_ONLY)) return false;
  return !(scan.status === "failed" && RENDER_FAILED.test(m));
}

async function versionImages(db: Db, orgId: OrgId, deps: SecurityDeps, version: { id: string; chart: string }): Promise<{ images: Map<string, ImageUse[]>; misconfigs: Misconfiguration[]; note: string | null; failed: string | null }> {
  const images = new Map<string, ImageUse[]>();
  const { values, appVersion } = await defaultValues(db, version.id);
  if (rendererConfigured(deps.renderer)) {
    const release = previewRelease(version.chart);
    const out = await renderChartVersion(db, orgId, deps.renderer, { chartVersionId: version.id, release, values, capabilities: { kubeVersion: null, apiVersions: [] } });
    if (out.status === "failed") return { images, misconfigs: [], note: null, failed: out.reason === "chart" ? `The chart doesn't render with its default values: ${out.errors[0] ?? ""}`.trim() : `The renderer couldn't render it: ${out.errors[0] ?? ""}`.trim() };
    if (out.status === "ok" && out.objects) {
      for (const i of podImages(out.objects, release.namespace)) {
        const list = images.get(i.image) ?? [];
        list.push({ kind: i.object.kind, name: i.object.name, container: i.container, init: i.init, hook: i.hook });
        images.set(i.image, list);
      }
      return { images, misconfigs: misconfigurations(out.objects, release.namespace), note: null, failed: null };
    }
    if (out.status === "ok") return { images, misconfigs: [], note: NOTE_TOO_LARGE, failed: null };
  }
  for (const ref of valuesImages(values, appVersion)) images.set(ref, [{ kind: "values.yaml", name: "", container: "", init: false, hook: false }]);
  return { images, misconfigs: [], note: NOTE_VALUES_ONLY, failed: null };
}

// ---------------------------------------------------------------------------
// Registry access (digests, credentials, signatures)

/** The organization's registry rows by API host, for credentials. */
export async function registryConnections(db: Db, orgId: OrgId): Promise<Map<string, RegistryConnection>> {
  const rows = await db.select().from(ociRegistries).where(eq(ociRegistries.organizationId, orgId));
  const out = new Map<string, RegistryConnection>();
  for (const r of rows) {
    try {
      const conn = connectionOf(r);
      if (!out.has(conn.host) || conn.credentialsRef) out.set(conn.host, conn);
    } catch {
      // A malformed row: ignore it here.
    }
  }
  return out;
}

export function connectionFor(ref: ImageRef, known: Map<string, RegistryConnection>): RegistryConnection {
  const host = registryApiHost(ref.registry);
  const hit = known.get(host) ?? known.get(ref.registry);
  if (hit) return hit;
  return { host, plainHttp: LOCAL_HOSTS.has(host.replace(/:\d+$/, "")), provider: "generic", credentialsRef: null, options: {} };
}

// ---------------------------------------------------------------------------
// Scanning

async function storeScan(db: Db, digest: string, result: { status: "ok"; findings: Finding[]; truncated: boolean; os: string | null; sbom: string | null; dbUpdatedAt: string | null } | { status: "failed"; error: string }, signed: boolean | null | undefined): Promise<string> {
  return db.transaction(async (tx) => {
    const ok = result.status === "ok";
    const fields = {
      status: result.status,
      error: ok ? null : result.error.slice(0, 2000),
      os: ok ? result.os : null,
      dbUpdatedAt: ok && result.dbUpdatedAt ? new Date(result.dbUpdatedAt) : null,
      findingsTotal: ok ? result.findings.length : 0,
      truncated: ok ? result.truncated : false,
      scannedAt: new Date(),
      ...(signed !== undefined ? { signed } : {}),
    };
    // A failed rescan keeps the last good SBOM; a new SBOM replaces it.
    const sbom = ok && result.sbom && result.sbom.length <= MAX_SBOM_BYTES ? { sbom: result.sbom } : {};
    const [row] = await tx
      .insert(imageScans)
      .values({ digest, ...fields, ...sbom })
      .onConflictDoUpdate({ target: imageScans.digest, set: { ...fields, ...sbom } })
      .returning({ id: imageScans.id });
    const id = row!.id;
    if (ok) {
      await tx.delete(imageScanFindings).where(eq(imageScanFindings.scanId, id));
      for (let i = 0; i < result.findings.length; i += 1000) {
        await tx.insert(imageScanFindings).values(result.findings.slice(i, i + 1000).map((f) => ({ scanId: id, cve: f.cve, pkg: f.pkg, installed: f.installed, fixedIn: f.fixedIn, severity: f.severity, title: f.title, target: f.target })));
      }
    }
    return id;
  });
}

export type ScanOutcome = { status: "done" | "failed" | "not_configured"; images: number; scanned: number; failed: number; message: string | null };

/**
 * Scan one chart version now: list its images, pin them to digests, scan each digest the cache doesn't
 * have (all of them with `force`), check misconfigurations, and record the version's scan state.
 */
export async function scanChartVersion(db: Db, orgId: OrgId, deps: SecurityDeps, chartVersionId: string, opts: { force?: boolean; by?: string } = {}): Promise<ScanOutcome> {
  const version = await chartVersionInOrg(db, orgId, chartVersionId);
  const now = new Date();
  await db
    .insert(chartVersionScans)
    .values({ chartVersionId, status: "running", startedAt: now, requestedBy: opts.by ?? "charthouse" })
    .onConflictDoUpdate({ target: chartVersionScans.chartVersionId, set: { status: "running", startedAt: now, message: null } });
  const finish = async (status: ScanOutcome["status"], message: string | null, misconfigs: Misconfiguration[] | null, counts: { images: number; scanned: number; failed: number }) => {
    await db
      .update(chartVersionScans)
      .set({ status, message: message?.slice(0, 2000) ?? null, finishedAt: new Date(), ...(misconfigs ? { misconfigurations: misconfigs } : {}) })
      .where(eq(chartVersionScans.chartVersionId, chartVersionId));
    return { status, message, ...counts };
  };

  let listed;
  try {
    listed = await versionImages(db, orgId, deps, version);
  } catch (err) {
    return finish("failed", `Couldn't list images: ${(err as Error).message}`, null, { images: 0, scanned: 0, failed: 0 });
  }
  if (listed.failed) return finish("failed", listed.failed, [], { images: 0, scanned: 0, failed: 0 });

  const known = await registryConnections(db, orgId);
  const refs = [...listed.images.keys()].slice(0, MAX_IMAGES);
  const rows: (typeof chartVersionImages.$inferInsert)[] = [];
  let scanned = 0;
  let failed = 0;
  const configured = scannerConfigured(deps.scanner);
  for (const ref of refs) {
    const usedBy = listed.images.get(ref)!;
    const parsed = parseImageRef(ref);
    if (!parsed) {
      rows.push({ chartVersionId, ref: ref.slice(0, 512), registry: "", repository: "", usedBy, status: "unresolved", error: "Not a valid image reference" });
      continue;
    }
    const base = { chartVersionId, ref, registry: parsed.registry, repository: parsed.repository, tag: parsed.tag, usedBy };
    const conn = connectionFor(parsed, known);
    let digest = parsed.digest;
    try {
      digest ??= await resolveDigest(conn, deps.registry, parsed.repository, parsed.tag ?? "latest");
    } catch (err) {
      rows.push({ ...base, status: "unresolved", error: `Couldn't resolve a digest: ${(err as Error).message}`.slice(0, 1000) });
      failed++;
      continue;
    }
    if (!digest) {
      rows.push({ ...base, status: "unresolved", error: `${formatImageRef(parsed)} doesn't exist` });
      failed++;
      continue;
    }
    const [cached] = await db.select({ id: imageScans.id, status: imageScans.status, signed: imageScans.signed }).from(imageScans).where(eq(imageScans.digest, digest));
    if (cached && cached.status === "ok" && !opts.force) {
      rows.push({ ...base, digest, status: "scanned", scanId: cached.id });
      scanned++;
      continue;
    }
    if (!configured) {
      rows.push({ ...base, digest, status: cached ? (cached.status === "ok" ? "scanned" : "failed") : "pending", scanId: cached?.id ?? null });
      continue;
    }
    let auth: { username: string; password: string } | null = null;
    try {
      auth = await deps.registry.credentials(conn);
    } catch {
      // No usable credentials: try anonymously (public images).
    }
    const result = await scanImage(deps.scanner, { image: pinnedImageRef(parsed, digest), auth });
    // Signatures are verified by signatures.ts (scanner /verify against the trust policy), per organization.
    const signed = undefined;
    if (result.status === "ok") {
      const id = await storeScan(db, digest, result, signed);
      rows.push({ ...base, digest, status: "scanned", scanId: id });
      scanned++;
    } else {
      const error = result.status === "failed" ? result.error : result.message;
      // Keep a good cached scan when only the rescan failed.
      const id = cached?.status === "ok" ? cached.id : await storeScan(db, digest, { status: "failed", error }, signed);
      rows.push({ ...base, digest, status: cached?.status === "ok" ? "scanned" : "failed", error: error.slice(0, 1000), scanId: id });
      failed++;
    }
  }
  await db.transaction(async (tx) => {
    await tx.delete(chartVersionImages).where(eq(chartVersionImages.chartVersionId, chartVersionId));
    if (rows.length) await tx.insert(chartVersionImages).values(rows);
  });
  const counts = { images: refs.length, scanned, failed };
  const notes = [listed.note, listed.images.size > MAX_IMAGES ? `Only the first ${MAX_IMAGES} of ${listed.images.size} images were scanned` : null].filter(Boolean).join(". ");
  if (!configured) return finish("not_configured", [notes, "Image scanning is not configured (SCANNER_URL); images and misconfigurations are listed"].filter(Boolean).join(". "), listed.misconfigs, counts);
  if (refs.length && failed === refs.length) return finish("failed", [notes, `None of the ${refs.length} images could be scanned`].filter(Boolean).join(". "), listed.misconfigs, counts);
  return finish("done", notes || (failed ? `${failed} of ${refs.length} images couldn't be scanned` : null), listed.misconfigs, counts);
}

/** "Rescan": queue the version again (the security-scan job runs it, re-resolving digests and scanning anew). */
export async function requestScan(db: Db, orgId: OrgId, chartVersionId: string, actor: Actor): Promise<void> {
  await chartVersionInOrg(db, orgId, chartVersionId);
  await db
    .insert(chartVersionScans)
    .values({ chartVersionId, status: "queued", requestedBy: actor.name, message: "force" })
    .onConflictDoUpdate({ target: chartVersionScans.chartVersionId, set: { status: "queued", requestedBy: actor.name, requestedAt: new Date(), message: "force" } });
}

/**
 * The security-scan job: queued versions first (rescans force a fresh scan), then published versions never
 * scanned (newest first), then versions listed while no scanner was configured, a few per tick; then stored
 * SBOMs older than the scanner's DB are re-matched. Running images (scanRunningImages) get their own few per tick.
 */
export async function scanTick(db: Db, deps: SecurityDeps, opts: { perTick?: number; rematch?: number; running?: number } = {}): Promise<{ scanned: number; rematched: number; running: { scanned: number; failed: number } }> {
  const perTick = opts.perTick ?? 3;
  const paused = await pausedOrgs(db, SCAN_JOB);
  const stale = new Date(Date.now() - STALE_RUNNING_MS);
  const queued = await db
    .select({ id: chartVersionScans.chartVersionId, orgId: charts.organizationId, message: chartVersionScans.message, by: chartVersionScans.requestedBy })
    .from(chartVersionScans)
    .innerJoin(chartVersions, eq(chartVersions.id, chartVersionScans.chartVersionId))
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(or(eq(chartVersionScans.status, "queued"), and(eq(chartVersionScans.status, "running"), lt(chartVersionScans.startedAt, stale))))
    .orderBy(asc(chartVersionScans.requestedAt))
    .limit(perTick * 4);
  const never = await db
    .select({ id: chartVersions.id, orgId: charts.organizationId })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .leftJoin(chartVersionScans, eq(chartVersionScans.chartVersionId, chartVersions.id))
    .where(and(isNull(chartVersionScans.chartVersionId), inArray(chartVersions.status, ["published", "deprecated"])))
    .orderBy(desc(chartVersions.createdAt))
    .limit(perTick * 4);
  // Scanned while no scanner was configured (images listed, no CVEs): scan for real once one is.
  const unscanned = deps.scanner
    ? await db
        .select({ id: chartVersionScans.chartVersionId, orgId: charts.organizationId })
        .from(chartVersionScans)
        .innerJoin(chartVersions, eq(chartVersions.id, chartVersionScans.chartVersionId))
        .innerJoin(charts, eq(charts.id, chartVersions.chartId))
        .where(and(eq(chartVersionScans.status, "not_configured"), inArray(chartVersions.status, ["published", "deprecated"])))
        .orderBy(desc(chartVersions.createdAt))
        .limit(perTick * 4)
    : [];
  const todo = [
    ...queued.map((q) => ({ id: q.id, orgId: q.orgId, force: q.message === "force", by: q.by ?? undefined })),
    ...never.map((n) => ({ id: n.id, orgId: n.orgId, force: false, by: undefined })),
    ...unscanned.map((n) => ({ id: n.id, orgId: n.orgId, force: false, by: undefined })),
  ].filter((t) => !paused.has(t.orgId)).slice(0, perTick);
  let scanned = 0;
  for (const t of todo) {
    try {
      await scanChartVersion(db, t.orgId, deps, t.id, { force: t.force, by: t.by });
      scanned++;
    } catch (err) {
      await db.update(chartVersionScans).set({ status: "failed", message: (err as Error).message.slice(0, 2000), finishedAt: new Date() }).where(eq(chartVersionScans.chartVersionId, t.id));
    }
  }
  const running = await scanRunningImages(db, deps, opts.running ?? perTick);
  // Running digests are in the same image_scans cache, so a feed update re-matches them here too.
  const rematched = await rematchTick(db, deps, opts.rematch ?? 10);
  return { scanned, rematched, running };
}

/** A failed scan of a running image is tried again after this long (chart images wait for "Rescan"). */
const RUNNING_RETRY_MS = 24 * 3600_000;

/**
 * The second half of the security-scan job: digests that releases actually run (agent reports,
 * observed_release_images) and the scan cache doesn't have yet, a few per tick. Each is pulled by digest
 * from the spec image's repository with the organization's registry credentials for that host (anonymous
 * otherwise), exactly like chart images. A digest whose image reference has no repository (not a valid
 * reference) is never picked: there's nothing to pull, and the views say so (runningReleaseImages).
 */
export async function scanRunningImages(db: Db, deps: SecurityDeps, limit = 3): Promise<{ scanned: number; failed: number }> {
  if (!scannerConfigured(deps.scanner) || limit <= 0) return { scanned: 0, failed: 0 };
  const paused = await pausedOrgs(db, SCAN_JOB);
  const retryBefore = new Date(Date.now() - RUNNING_RETRY_MS);
  const candidates = await db
    .select({ digest: observedReleaseImages.digest, registry: observedReleaseImages.registry, repository: observedReleaseImages.repository, orgId: clusters.organizationId, cached: imageScans.id, signed: imageScans.signed })
    .from(observedReleaseImages)
    .innerJoin(clusters, eq(clusters.id, observedReleaseImages.clusterId))
    .leftJoin(imageScans, eq(imageScans.digest, observedReleaseImages.digest))
    .where(
      and(
        isNotNull(observedReleaseImages.digest),
        isNotNull(observedReleaseImages.repository),
        isNotNull(observedReleaseImages.registry),
        or(isNull(imageScans.id), and(eq(imageScans.status, "failed"), lt(imageScans.scannedAt, retryBefore))),
      ),
    )
    .orderBy(asc(observedReleaseImages.observedAt))
    .limit(limit * 20);
  const todo = new Map<string, (typeof candidates)[number]>();
  for (const c of candidates) if (!paused.has(c.orgId) && !todo.has(c.digest!) && todo.size < limit) todo.set(c.digest!, c);
  const connections = new Map<string, Map<string, RegistryConnection>>();
  let scanned = 0;
  let failed = 0;
  for (const c of todo.values()) {
    const ref: ImageRef = { registry: c.registry!, repository: c.repository!, tag: null, digest: c.digest! };
    let known = connections.get(c.orgId);
    if (!known) connections.set(c.orgId, (known = await registryConnections(db, c.orgId as OrgId)));
    const conn = connectionFor(ref, known);
    let auth: { username: string; password: string } | null = null;
    try {
      auth = await deps.registry.credentials(conn);
    } catch {
      // No usable credentials: try anonymously (public images).
    }
    const result = await scanImage(deps.scanner, { image: pinnedImageRef(ref, c.digest!), auth });
    const signed = undefined;
    if (result.status === "ok") {
      await storeScan(db, c.digest!, result, signed);
      scanned++;
    } else {
      await storeScan(db, c.digest!, { status: "failed", error: result.status === "failed" ? result.error : result.message }, signed);
      failed++;
    }
  }
  return { scanned, failed };
}

/** After a Trivy DB update: re-match stored SBOMs against it (no image pull), oldest first. */
export async function rematchTick(db: Db, deps: SecurityDeps, limit = 10): Promise<number> {
  if (!scannerConfigured(deps.scanner)) return 0;
  const [feed] = await db.select({ version: securityFeeds.version }).from(securityFeeds).where(and(eq(securityFeeds.name, "trivy-db"), eq(securityFeeds.status, "ok")));
  const current = feed?.version ? new Date(feed.version) : null;
  if (!current || Number.isNaN(current.getTime())) return 0;
  const due = await db
    .select({ id: imageScans.id, digest: imageScans.digest, sbom: imageScans.sbom })
    .from(imageScans)
    .where(and(eq(imageScans.status, "ok"), isNotNull(imageScans.sbom), or(isNull(imageScans.dbUpdatedAt), lt(imageScans.dbUpdatedAt, current))))
    .orderBy(asc(imageScans.scannedAt))
    .limit(limit);
  let n = 0;
  for (const s of due) {
    const out = await scanSbom(deps.scanner, s.sbom!);
    if (out.status !== "ok") continue;
    await storeScan(db, s.digest, { ...out, sbom: null }, undefined);
    n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Reading: findings of a version, enriched

type VersionFinding = EnrichedFinding & { images: string[]; repositories: string[]; digests: string[] };

/** The organization's "not affected" decisions in force (also read by image-inventory.ts). */
export async function activeExceptions(db: Db, orgId: OrgId) {
  return db
    .select({ id: vulnerabilityExceptions.id, cve: vulnerabilityExceptions.cve, scope: vulnerabilityExceptions.scope, chartId: vulnerabilityExceptions.chartId, image: vulnerabilityExceptions.image, reason: vulnerabilityExceptions.reason, decidedByName: vulnerabilityExceptions.decidedByName, decidedAt: vulnerabilityExceptions.decidedAt, chart: charts.name })
    .from(vulnerabilityExceptions)
    .leftJoin(charts, eq(charts.id, vulnerabilityExceptions.chartId))
    .where(and(eq(vulnerabilityExceptions.organizationId, orgId), isNull(vulnerabilityExceptions.revokedAt)));
}
export type ExceptionRow = Awaited<ReturnType<typeof activeExceptions>>[number];
const toCoreException = (e: ExceptionRow): ScanException => ({ cve: e.cve, scope: e.scope, chart: e.chart, image: e.image });

/** Findings of one chart version (merged across its images), with KEV/EPSS. */
async function versionFindings(db: Db, chartVersionIds: string[]): Promise<Map<string, VersionFinding[]>> {
  const out = new Map<string, VersionFinding[]>(chartVersionIds.map((id) => [id, []]));
  if (!chartVersionIds.length) return out;
  const rows = await db
    .select({ versionId: chartVersionImages.chartVersionId, registry: chartVersionImages.registry, repository: chartVersionImages.repository, tag: chartVersionImages.tag, digest: chartVersionImages.digest, f: imageScanFindings })
    .from(chartVersionImages)
    .innerJoin(imageScanFindings, eq(imageScanFindings.scanId, chartVersionImages.scanId))
    .where(inArray(chartVersionImages.chartVersionId, chartVersionIds));
  const { kev, epss } = await enrichment(db, rows.map((r) => r.f.cve));
  const merged = new Map<string, Map<string, VersionFinding>>();
  for (const r of rows) {
    const per = merged.get(r.versionId) ?? new Map<string, VersionFinding>();
    merged.set(r.versionId, per);
    const key = `${r.f.cve}\u0000${r.f.pkg}\u0000${r.f.installed}`;
    const img = displayImage({ registry: r.registry, repository: r.repository, tag: r.tag, digest: r.digest });
    const repo = `${r.registry}/${r.repository}`;
    const hit = per.get(key);
    if (hit) {
      if (!hit.images.includes(img)) hit.images.push(img);
      if (!hit.repositories.includes(repo)) hit.repositories.push(repo);
      if (r.digest && !hit.digests.includes(r.digest)) hit.digests.push(r.digest);
      continue;
    }
    per.set(key, { cve: r.f.cve, pkg: r.f.pkg, installed: r.f.installed, fixedIn: r.f.fixedIn, severity: r.f.severity, title: r.f.title, target: r.f.target, kev: kev.has(r.f.cve), epss: epss.get(r.f.cve) ?? null, images: [img], repositories: [repo], digests: r.digest ? [r.digest] : [] });
  }
  for (const [id, per] of merged) out.set(id, [...per.values()].sort(compareRisk));
  return out;
}

// ---------------------------------------------------------------------------
// Reading: what releases actually run (agent reports), enriched

export type RunningImageStatus = "scanned" | "failed" | "pending" | "no_digest" | "no_repository";
export type RunningImage = {
  image: string;
  display: string;
  /** registry/repository, when the reference is valid. */
  repository: string | null;
  digest: string | null;
  containers: string[];
  init: boolean;
  status: RunningImageStatus;
  /** Why it isn't scanned (or the scan's error). */
  reason: string | null;
  /** Signed by anyone (verified or untrusted signer); kept for older readers, `signature` has the result. */
  signed: boolean | null;
  signature: CheckView | null;
  counts: { kev: number; critical: number; high: number; medium: number; low: number };
};
export type RunningRelease = {
  clusterId: string;
  managedBy: string;
  namespace: string;
  name: string;
  images: RunningImage[];
  /** Merged across the release's images (one per CVE + package + installed version), ranked. */
  findings: VersionFinding[];
  /**
   * The release's running images are known: at least one was scanned and none is still waiting for its
   * first scan. Until then, security views fall back to the chart version's defaults (pre-deploy).
   */
  known: boolean;
};

export const runningKey = (clusterId: string, r: { managedBy: string; namespace: string; name: string }) => `${clusterId}\u0000${r.managedBy}/${r.namespace}/${r.name}`;

const RUNNING_REASONS: Record<Exclude<RunningImageStatus, "scanned" | "failed">, string> = {
  pending: "Waiting for the security-scan job",
  no_digest: "No pod reported a digest for it yet (not started, or still pulling)",
  no_repository: "Not a valid image reference, so there's no repository to pull the digest from",
};

/** The images releases on these clusters (of the organization) run, with their scans and findings, by runningKey. */
export async function runningReleaseImages(db: Db, orgId: OrgId, clusterIds: string[]): Promise<Map<string, RunningRelease>> {
  const out = new Map<string, RunningRelease>();
  if (!clusterIds.length) return out;
  const rows = await db
    .select({ i: observedReleaseImages, scanId: imageScans.id, scanStatus: imageScans.status, scanError: imageScans.error, signed: imageScans.signed })
    .from(observedReleaseImages)
    .innerJoin(clusters, eq(clusters.id, observedReleaseImages.clusterId))
    .leftJoin(imageScans, eq(imageScans.digest, observedReleaseImages.digest))
    .where(and(inOrgFleet(orgId), inArray(observedReleaseImages.clusterId, clusterIds)))
    .orderBy(asc(observedReleaseImages.image));
  const sigs = await signaturesOf(db, orgId, rows.map((r) => r.i.digest));
  const okScans = [...new Set(rows.filter((r) => r.scanStatus === "ok" && r.scanId).map((r) => r.scanId!))];
  const findings = okScans.length ? await db.select().from(imageScanFindings).where(inArray(imageScanFindings.scanId, okScans)) : [];
  const { kev, epss } = await enrichment(db, findings.map((f) => f.cve));
  const byScan = new Map<string, (typeof findings)[number][]>();
  for (const f of findings) byScan.set(f.scanId, [...(byScan.get(f.scanId) ?? []), f]);

  const merged = new Map<string, Map<string, VersionFinding>>();
  for (const { i, scanId, scanStatus, scanError, signed } of rows) {
    const key = runningKey(i.clusterId, i);
    let rel = out.get(key);
    if (!rel) out.set(key, (rel = { clusterId: i.clusterId, managedBy: i.managedBy, namespace: i.namespace, name: i.name, images: [], findings: [], known: false }));
    const repository = i.registry && i.repository ? `${i.registry}/${i.repository}` : null;
    const display = i.registry && i.repository ? displayImage({ registry: i.registry, repository: i.repository, tag: i.tag, digest: i.digest }) : i.image;
    const status: RunningImageStatus = !repository ? "no_repository" : !i.digest ? "no_digest" : scanStatus === "ok" ? "scanned" : scanStatus === "failed" ? "failed" : "pending";
    const counts = { kev: 0, critical: 0, high: 0, medium: 0, low: 0 };
    const per = merged.get(key) ?? new Map<string, VersionFinding>();
    merged.set(key, per);
    if (status === "scanned") {
      for (const f of byScan.get(scanId!) ?? []) {
        const isKev = kev.has(f.cve);
        if (isKev) counts.kev++;
        if (f.severity !== "unknown") counts[f.severity]++;
        const fk = `${f.cve}\u0000${f.pkg}\u0000${f.installed}`;
        const hit = per.get(fk);
        if (hit) {
          if (!hit.images.includes(display)) hit.images.push(display);
          if (!hit.repositories.includes(repository!)) hit.repositories.push(repository!);
          if (!hit.digests.includes(i.digest!)) hit.digests.push(i.digest!);
          continue;
        }
        per.set(fk, { cve: f.cve, pkg: f.pkg, installed: f.installed, fixedIn: f.fixedIn, severity: f.severity, title: f.title, target: f.target, kev: isKev, epss: epss.get(f.cve) ?? null, images: [display], repositories: [repository!], digests: [i.digest!] });
      }
    }
    rel.images.push({
      image: i.image,
      display,
      repository,
      digest: i.digest,
      containers: i.containers,
      init: i.init,
      status,
      reason: status === "scanned" ? null : status === "failed" ? (scanError ?? "The scan failed") : RUNNING_REASONS[status],
      signed: signedOf(i.digest ? sigs.get(i.digest) : null) ?? signed ?? null,
      signature: (i.digest ? sigs.get(i.digest) : null) ?? null,
      counts,
    });
  }
  for (const [key, rel] of out) {
    rel.findings = [...(merged.get(key)?.values() ?? [])].sort(compareRisk);
    rel.known = rel.images.some((x) => x.status === "scanned") && !rel.images.some((x) => x.status === "pending");
  }
  return out;
}

/**
 * Unique CVEs (core/cve-counts) by severity, plus the CVEs themselves so callers can count a wider scope
 * (a cluster, a chart's releases) as the union rather than the sum.
 */
export type ReleaseSecurity = { kev: number; critical: number; high: number; medium: number; low: number; cves: CveFinding[] };

function securityOf(findings: CveFinding[]): ReleaseSecurity {
  const { kev, critical, high, medium, low } = countUniqueCves(findings);
  return { kev, critical, high, medium, low, cves: findings.map((f) => ({ cve: f.cve, severity: f.severity, kev: !!f.kev })) };
}

/**
 * Security of releases from the images they run ("not affected" decisions applied), for those whose running
 * images are known (RunningRelease.known); the others are absent, and callers fall back to the chart version's
 * summary (versionSecuritySummaries). `chartId` (the catalog chart the release runs) makes chart-scoped
 * decisions apply. Counts are unique CVEs in the release (core/cve-counts).
 */
export async function runningReleaseSecurity(db: Db, orgId: OrgId, releases: { clusterId: string; managedBy: string; namespace: string; name: string; chartId: string | null }[]): Promise<Map<string, ReleaseSecurity>> {
  const out = new Map<string, ReleaseSecurity>();
  const running = await runningReleaseImages(db, orgId, [...new Set(releases.map((r) => r.clusterId))]);
  if (![...running.values()].some((r) => r.known)) return out;
  const exceptions = await activeExceptions(db, orgId);
  for (const r of releases) {
    const key = runningKey(r.clusterId, r);
    const rr = running.get(key);
    if (!rr?.known) continue;
    out.set(key, securityOf(rr.findings.filter((f) => !exceptionFor(f, r.chartId ?? "", exceptions))));
  }
  return out;
}

export function exceptionFor(f: { cve: string; repositories: string[] }, chartId: string, exceptions: ExceptionRow[]) {
  return exceptions.find((e) => e.cve === f.cve && (e.scope === "chart" ? e.chartId === chartId : !!e.image && f.repositories.includes(e.image))) ?? null;
}

async function scanState(db: Db, chartVersionId: string) {
  const [s] = await db.select().from(chartVersionScans).where(eq(chartVersionScans.chartVersionId, chartVersionId));
  return s ?? null;
}

export async function policyRows(db: Db, orgId: OrgId): Promise<(ScanPolicy & { updatedBy: string | null; updatedAt: Date })[]> {
  const rows = await db.select().from(scanPolicies).where(eq(scanPolicies.organizationId, orgId)).orderBy(asc(scanPolicies.environment));
  return rows.map((r) => ({ environment: r.environment, mode: r.mode, rules: r.rules.filter((x): x is ScanRule => (SCAN_RULES as readonly string[]).includes(x)), epssThreshold: r.epssThreshold, blockUnscanned: r.blockUnscanned, updatedBy: r.updatedBy, updatedAt: r.updatedAt }));
}

const verdictOut = (v: PolicyVerdict) => ({ environment: v.environment, decision: v.decision, summary: v.summary, blocking: v.blocking.map((b) => b.message), warnings: v.warnings, excepted: v.excepted });

export type FindingFilter = { exploited?: boolean; epssAtLeast?: number; hasFix?: boolean; newOnly?: boolean; minSeverity?: VulnSeverity; includeNotAffected?: boolean };

/** The version's Security tab. */
/** `visible`: the running overrides (what releases of this version run, per environment) count only clusters the caller sees; the rest is catalog. */
export async function versionSecurity(db: Db, orgId: OrgId, input: { chartVersionId: string; againstVersionId?: string; filter?: FindingFilter; limit?: number }, visible?: Visible) {
  const version = await chartVersionInOrg(db, orgId, input.chartVersionId);
  const against = input.againstVersionId ? await chartVersionInOrg(db, orgId, input.againstVersionId) : await previousChartVersion(db, version.chartId, version.version);
  const scan = await scanState(db, version.id);
  const imageRows = await db
    .select({ img: chartVersionImages, signed: imageScans.signed, scannedAt: imageScans.scannedAt, dbUpdatedAt: imageScans.dbUpdatedAt })
    .from(chartVersionImages)
    .leftJoin(imageScans, eq(imageScans.id, chartVersionImages.scanId))
    .where(eq(chartVersionImages.chartVersionId, version.id))
    .orderBy(asc(chartVersionImages.ref));
  const byVersion = await versionFindings(db, [version.id, ...(against ? [against.id] : [])]);
  const mine = byVersion.get(version.id)!;
  const theirs = against ? byVersion.get(against.id)! : null;
  const exceptions = await activeExceptions(db, orgId);
  const diff = theirs ? diffFindings(theirs, mine) : null;
  const newKeys = new Set(diff?.new.map((f) => `${f.cve}\u0000${f.pkg}`) ?? []);

  const toOut = (f: VersionFinding, change: "new" | "unchanged" | null) => {
    const e = exceptionFor(f, version.chartId, exceptions);
    return { cve: f.cve, pkg: f.pkg, installed: f.installed, fixedIn: f.fixedIn, severity: f.severity, title: f.title, kev: f.kev, epss: f.epss, images: f.images, change, notAffected: e ? { id: e.id, scope: e.scope, reason: e.reason, decidedBy: e.decidedByName, decidedAt: e.decidedAt.toISOString() } : null };
  };
  const all = mine.map((f) => toOut(f, diff ? (newKeys.has(`${f.cve}\u0000${f.pkg}`) ? "new" : "unchanged") : null));
  const filter = input.filter ?? {};
  const epssAtLeast = filter.epssAtLeast ?? 0.1;
  const matching = all.filter(
    (f) =>
      (filter.includeNotAffected || !f.notAffected) &&
      (!filter.exploited || f.kev || (f.epss ?? 0) >= epssAtLeast) &&
      (!filter.hasFix || !!f.fixedIn) &&
      (!filter.newOnly || f.change === "new") &&
      (!filter.minSeverity || SEVERITY_RANK[f.severity] >= SEVERITY_RANK[filter.minSeverity]),
  );
  const active = all.filter((f) => !f.notAffected);

  const sigs = await signaturesOf(db, orgId, imageRows.map((r) => r.img.digest));
  const images = imageRows.map(({ img, signed, scannedAt }) => {
    const signature = (img.digest ? sigs.get(img.digest) : null) ?? null;
    const counts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
    const display = img.registry ? displayImage({ registry: img.registry, repository: img.repository, tag: img.tag, digest: img.digest }) : img.ref;
    for (const f of mine) if (f.images.includes(display)) counts[f.severity]++;
    return { ref: img.ref, display, repository: img.registry ? `${img.registry}/${img.repository}` : img.ref, digest: img.digest, status: img.status, error: img.error, hook: img.usedBy.length > 0 && img.usedBy.every((u) => u.hook), usedBy: img.usedBy, signed: signedOf(signature) ?? signed ?? null, signature, counts, scannedAt: scannedAt?.toISOString() ?? null };
  });
  const misconfigs = ((scan?.misconfigurations ?? []) as Misconfiguration[]).slice(0, 200);

  // Policies: every environment with a policy or with clusters.
  const policies = await policyRows(db, orgId);
  const envRows = await db.selectDistinct({ environment: clusters.environment }).from(clusters).where(and(inOrgFleet(orgId), isNotNull(clusters.environment)));
  const envs = [...new Set([...policies.map((p) => p.environment), ...envRows.map((e) => e.environment!)])].sort();
  const scanned = scan?.status === "done";
  const coreExceptions = exceptions.map(toCoreException);
  const policyInput = mine.map((f) => ({ ...f, images: f.repositories }));
  const verdicts = envs.map((env) => verdictOut(evaluatePolicy(policies.find((p) => p.environment === env) ?? null, { chart: version.chart, scanned, findings: policyInput, exceptions: coreExceptions }, env)));

  const dbUpdated = imageRows.map((r) => r.dbUpdatedAt?.getTime() ?? 0).filter(Boolean);
  const runningOverrides = await versionRunningOverrides(db, orgId, version, imageRows.map((r) => r.img), visible);
  return {
    runningOverrides,
    chartVersion: { id: version.id, version: version.version, chartId: version.chartId, chart: version.chart },
    scan: scan
      ? { status: scan.status, message: scan.message === "force" ? null : scan.message, requestedAt: scan.requestedAt.toISOString(), finishedAt: scan.finishedAt?.toISOString() ?? null, dbUpdatedAt: dbUpdated.length ? new Date(Math.min(...dbUpdated)).toISOString() : null }
      : null,
    feeds: await listFeeds(db),
    summary: {
      images: images.length,
      findings: active.length,
      kev: new Set(active.filter((f) => f.kev).map((f) => f.cve)).size,
      kevFixable: new Set(active.filter((f) => f.kev && f.fixedIn).map((f) => f.cve)).size,
      // Unique CVEs in the defaults' images (core/cve-counts), the same unit as every other CVE count.
      ...(() => {
        const u = countUniqueCves(active);
        return { critical: u.critical, high: u.high, mediumLow: u.total - u.critical - u.high };
      })(),
      signed: images.filter((i) => i.signed === true).length,
      unsigned: images.filter((i) => i.signed === false).length,
      misconfigurations: misconfigs.length,
      notAffected: all.length - active.length,
    },
    comparedTo: against && diff ? { id: against.id, version: against.version, fixed: diff.fixed.length, new: diff.new.length } : null,
    images,
    findings: matching.slice(0, input.limit ?? 200),
    findingsMatching: matching.length,
    fixedByThisVersion: (diff?.fixed ?? []).slice(0, 100).map((f) => toOut(f, null)),
    misconfigurations: misconfigs,
    policies: verdicts,
  };
}

/**
 * Per environment: images that releases of this exact version run but its defaults don't have (values
 * overrides, image automation), so the Security tab can say its findings aren't the whole story. An image
 * counts as a default when its digest, or its registry/repository:tag, is one of the version's images.
 */
async function versionRunningOverrides(db: Db, orgId: OrgId, version: { chart: string; version: string }, defaults: (typeof chartVersionImages.$inferSelect)[], visible?: Visible) {
  const orgClusters = await db.select({ id: clusters.id, environment: clusters.environment }).from(clusters).where(inVisibleFleet(orgId, visible));
  if (!orgClusters.length) return [];
  const rels = await db
    .select({ clusterId: observedReleases.clusterId, managedBy: observedReleases.managedBy, namespace: observedReleases.namespace, name: observedReleases.name })
    .from(observedReleases)
    .where(and(inArray(observedReleases.clusterId, orgClusters.map((c) => c.id)), eq(observedReleases.chart, version.chart), inArray(observedReleases.version, [version.version, `v${version.version}`])));
  if (!rels.length) return [];
  const running = await runningReleaseImages(db, orgId, [...new Set(rels.map((r) => r.clusterId))]);
  const digests = new Set(defaults.map((d) => d.digest).filter(Boolean));
  const refs = new Set(defaults.filter((d) => d.registry).map((d) => `${d.registry}/${d.repository}:${d.tag ?? ""}`));
  const envOf = new Map(orgClusters.map((c) => [c.id, c.environment]));
  const byEnv = new Map<string, { environment: string | null; clusters: Set<string>; images: Set<string> }>();
  for (const r of rels) {
    for (const i of running.get(runningKey(r.clusterId, r))?.images ?? []) {
      const ref = parseImageRef(i.image);
      if ((i.digest && digests.has(i.digest)) || (ref && refs.has(`${ref.registry}/${ref.repository}:${ref.tag ?? ""}`))) continue;
      const env = envOf.get(r.clusterId) ?? null;
      const e = byEnv.get(env ?? "") ?? { environment: env, clusters: new Set(), images: new Set() };
      e.clusters.add(r.clusterId);
      e.images.add(i.display);
      byEnv.set(env ?? "", e);
    }
  }
  return [...byEnv.values()].map((e) => ({ environment: e.environment, clusters: e.clusters.size, images: [...e.images].sort().slice(0, 20) })).sort((a, b) => (a.environment ?? "").localeCompare(b.environment ?? ""));
}

/** Findings fixed and introduced going from `againstVersionId` to `chartVersionId`. */
export async function compareVersions(db: Db, orgId: OrgId, input: { chartVersionId: string; againstVersionId: string }) {
  const to = await chartVersionInOrg(db, orgId, input.chartVersionId);
  const from = await chartVersionInOrg(db, orgId, input.againstVersionId);
  const byVersion = await versionFindings(db, [to.id, from.id]);
  const exceptions = await activeExceptions(db, orgId);
  const diff = diffFindings(byVersion.get(from.id)!, byVersion.get(to.id)!);
  const out = (f: VersionFinding, change: "new" | "unchanged" | null, chartId: string) => {
    const e = exceptionFor(f, chartId, exceptions);
    return { cve: f.cve, pkg: f.pkg, installed: f.installed, fixedIn: f.fixedIn, severity: f.severity, title: f.title, kev: f.kev, epss: f.epss, images: f.images, change, notAffected: e ? { id: e.id, scope: e.scope, reason: e.reason, decidedBy: e.decidedByName, decidedAt: e.decidedAt.toISOString() } : null };
  };
  return {
    from: { id: from.id, version: from.version },
    to: { id: to.id, version: to.version },
    fixed: diff.fixed.sort(compareRisk).map((f) => out(f, null, from.chartId)),
    new: diff.new.sort(compareRisk).map((f) => out(f, "new", to.chartId)),
    unchanged: diff.unchanged.length,
  };
}

// ---------------------------------------------------------------------------
// The rollout gate

/**
 * What the environment's scan policy says about deploying this chart version there. Rollout planning
 * (createRollout / previewRollout via applyPolicies) and wave delivery (advance) call it for every target
 * environment, before the delivery driver is involved, so flux, argocd, helm and managed clusters are gated
 * the same: a blocked plan opens no PR and signs no command. `environment` is a cluster environment name
 * (clusters.environment, what the pipeline's stages are named); null (clusters with none) has no policy.
 */
export async function vulnerabilityGate(db: Db, orgId: OrgId, chartVersionId: string, environment: string | null): Promise<PolicyVerdict> {
  const version = await chartVersionInOrg(db, orgId, chartVersionId);
  const env = environment ?? "clusters with no environment";
  const [p] = environment ? (await policyRows(db, orgId)).filter((x) => x.environment === environment) : [];
  const scan = await scanState(db, chartVersionId);
  const findings = (await versionFindings(db, [chartVersionId])).get(chartVersionId)!;
  // Nothing found and no policy: nothing to say (and no exception lookups).
  if (!p && !findings.some((f) => f.kev)) return { environment: env, decision: "pass", blocking: [], warnings: [], excepted: 0, summary: "no scan policy" };
  const exceptions = (await activeExceptions(db, orgId)).map(toCoreException);
  return evaluatePolicy(p ?? null, { chart: version.chart, scanned: scan?.status === "done", findings: findings.map((f) => ({ ...f, images: f.repositories })), exceptions }, env);
}

/** The gate over several environments, as plan blocks and notes. */
export async function vulnerabilityChecks(db: Db, orgId: OrgId, chartVersionId: string, environments: (string | null)[]): Promise<{ blocked: string[]; warnings: string[] }> {
  const blocked: string[] = [];
  const warnings: string[] = [];
  for (const env of [...new Set(environments)]) {
    const v = await vulnerabilityGate(db, orgId, chartVersionId, env);
    blocked.push(...v.blocking.slice(0, 5).map((b) => `vulnerability policy: ${b.message}`));
    if (v.blocking.length > 5) blocked.push(`vulnerability policy: ${v.environment}: ${v.blocking.length - 5} more findings block it`);
    warnings.push(...v.warnings.map((w) => `vulnerabilities: ${w}`));
  }
  return { blocked, warnings };
}

// ---------------------------------------------------------------------------
// Fleet rollup

export type FleetFilter = { /** The shared list filter (core/list-pages VULNERABILITIES), applied on top of the fields here. */ list?: ListFilter; exploited?: boolean; epssAtLeast?: number; hasFix?: boolean; severity?: VulnSeverity; environment?: string; chart?: string; driver?: "flux" | "argocd" | "helm" | "managed"; /** One cluster of the organization; another organization's id is NOT_FOUND. */ clusterId?: string; includeNotAffected?: boolean; limit?: number };

const newerVersion = (a: string, b: string) => {
  const x = parseSemVer(a);
  const y = parseSemVer(b);
  return x && y ? compareSemVer(x, y) > 0 : a > b;
};

/**
 * What's running across the organization's fleet, grouped by CVE. Sources, in order of precedence (each CVE + image
 * is attributed once): "running", the images releases actually run (agent reports, scanned by digest), attributed
 * to the release's chart; "pre-deploy", the chart version's defaults, only for releases whose running images aren't
 * known yet; "in-cluster", Trivy Operator reports.
 */
const SOURCE_ORDER: Record<string, number> = { running: 0, "pre-deploy": 1, "in-cluster": 2 };
/** Oldest first; SemVer when both parse, otherwise text. Nulls last. */
function compareVersionsLoose(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const x = parseSemVer(a);
  const y = parseSemVer(b);
  return x && y ? compareSemVer(x, y) : a.localeCompare(b);
}

/**
 * `visible`: only the clusters the caller sees count (rows, cluster lists, totals, environments, facets are all
 * over them); `filter.clusterId` outside them is NOT_FOUND. The Issues inbox derives org-wide and trims at read.
 */
export async function fleetVulnerabilities(db: Db, orgId: OrgId, filter: FleetFilter = {}, visible?: Visible) {
  const allClusters = await db.select({ id: clusters.id, name: clusters.name, environment: clusters.environment, driver: clusters.driver, lastSeenAt: clusters.lastSeenAt }).from(clusters).where(inVisibleFleet(orgId, visible));
  const environments = [...new Set(allClusters.map((c) => c.environment).filter((e): e is string => !!e))].sort();
  if (filter.clusterId && !allClusters.some((c) => c.id === filter.clusterId)) throw new DomainError("NOT_FOUND", "Cluster not found");
  const inScope = allClusters.filter((c) => (!filter.environment || c.environment === filter.environment) && (!filter.driver || c.driver === filter.driver) && (!filter.clusterId || c.id === filter.clusterId));
  const clusterById = new Map(inScope.map((c) => [c.id, c]));
  const pipeline = await loadPipeline(db, orgId);
  const topEnvironment = pipeline.length ? pipeline[pipeline.length - 1]!.name : null;

  const releases = inScope.length
    ? await db
        .select({ clusterId: observedReleases.clusterId, chart: observedReleases.chart, version: observedReleases.version, managedBy: observedReleases.managedBy, namespace: observedReleases.namespace, name: observedReleases.name })
        .from(observedReleases)
        .where(inArray(observedReleases.clusterId, inScope.map((c) => c.id)))
    : [];
  const runningByRelease = await runningReleaseImages(db, orgId, inScope.map((c) => c.id));
  const catalog = await db
    .select({ id: chartVersions.id, version: chartVersions.version, chartId: charts.id, chart: charts.name, status: chartVersions.status })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(eq(charts.organizationId, orgId));
  const chartNames = [...new Set(releases.map((r) => r.chart))].sort();
  const byNameVersion = new Map<string, (typeof catalog)[number]>();
  for (const v of catalog) if (!byNameVersion.has(`${v.chart}\u0000${v.version}`)) byNameVersion.set(`${v.chart}\u0000${v.version}`, v);

  // Running chart versions in the catalog, and the clusters each runs on (coverage, fixes). Releases whose
  // running images are known are judged by those ("running"); the rest by their version's defaults
  // ("pre-deploy", `fallback`) until the agent reports and the scan job catches up.
  type CatalogVersion = (typeof catalog)[number];
  const running = new Map<string, { v: CatalogVersion; clusterIds: Set<string>; releases: (typeof releases)[number][] }>();
  const fallback = new Map<string, { v: CatalogVersion; clusterIds: Set<string>; releases: (typeof releases)[number][] }>();
  const onRunning: { r: (typeof releases)[number]; v: CatalogVersion | null; rr: RunningRelease }[] = [];
  let releasesInScope = 0;
  for (const r of releases) {
    if (filter.chart && r.chart !== filter.chart) continue;
    releasesInScope++;
    const v = byNameVersion.get(`${r.chart}\u0000${r.version}`) ?? byNameVersion.get(`${r.chart}\u0000${r.version.replace(/^v/, "")}`) ?? null;
    const rr = runningByRelease.get(runningKey(r.clusterId, r));
    if (rr?.known) onRunning.push({ r, v, rr });
    if (!v) continue;
    for (const m of rr?.known ? [running] : [running, fallback]) {
      const e = m.get(v.id) ?? { v, clusterIds: new Set<string>(), releases: [] };
      e.clusterIds.add(r.clusterId);
      e.releases.push(r);
      m.set(v.id, e);
    }
  }
  const findingsByVersion = await versionFindings(db, [...running.keys()]);
  // Each running version's default images (digest and display), to tell overrides from defaults.
  const defaultImages = running.size
    ? await db
        .select({ versionId: chartVersionImages.chartVersionId, digest: chartVersionImages.digest, ref: chartVersionImages.ref, registry: chartVersionImages.registry, repository: chartVersionImages.repository, tag: chartVersionImages.tag })
        .from(chartVersionImages)
        .where(inArray(chartVersionImages.chartVersionId, [...running.keys()]))
    : [];
  const defaultSigs = await signaturesOf(db, orgId, defaultImages.map((i) => i.digest));
  const defaultDigests = new Map<string, Set<string>>();
  for (const i of defaultImages) if (i.digest) defaultDigests.set(i.versionId, (defaultDigests.get(i.versionId) ?? new Set()).add(i.digest));
  const exceptions = await activeExceptions(db, orgId);

  // Newer scanned versions per chart, for "fix".
  const doneScans = new Set(
    (catalog.length ? await db.select({ id: chartVersionScans.chartVersionId }).from(chartVersionScans).where(and(eq(chartVersionScans.status, "done"), inArray(chartVersionScans.chartVersionId, catalog.map((c) => c.id)))) : []).map((r) => r.id),
  );
  const candidateIds = new Set<string>();
  for (const { v } of running.values()) for (const c of catalog) if (c.chartId === v.chartId && c.status !== "draft" && doneScans.has(c.id) && newerVersion(c.version, v.version)) candidateIds.add(c.id);
  const candidateFindings = await versionFindings(db, [...candidateIds].filter((id) => !running.has(id)));
  for (const id of candidateIds) if (running.has(id)) candidateFindings.set(id, findingsByVersion.get(id)!);
  const cveSets = new Map([...candidateFindings].map(([id, fs]) => [id, new Set(fs.map((f) => f.cve))]));
  const fixFor = (cve: string, v: (typeof catalog)[number]) => {
    const newer = catalog.filter((c) => candidateIds.has(c.id) && c.chartId === v.chartId && newerVersion(c.version, v.version) && !cveSets.get(c.id)?.has(cve));
    if (!newer.length) return null;
    // The smallest step that fixes it.
    newer.sort((a, b) => (newerVersion(a.version, b.version) ? 1 : -1));
    return { chartId: v.chartId, chart: v.chart, version: newer[0]!.version, chartVersionId: newer[0]!.id };
  };

  type Row = {
    cve: string;
    severity: VulnSeverity;
    kev: boolean;
    epss: number | null;
    pkg: string | null;
    installed: string | null;
    title: string | null;
    fixedIn: string | null;
    clusterIds: Set<string>;
    /** Where it runs, for facets and grouping: namespaces and releases (`clusterId/namespace/name`). */
    namespaces: Set<string>;
    releases: Set<string>;
    sources: Map<string, { kind: "running" | "pre-deploy" | "in-cluster"; chart: string | null; chartId: string | null; version: string | null; chartVersionId: string | null; images: Set<string> }>;
    /** Images (by digest, and by display name) already attributed to a source of this CVE: each CVE + image counts once, running first. */
    seenDigests: Set<string>;
    seenImages: Set<string>;
    fix: ReturnType<typeof fixFor>;
    excepted: boolean[];
  };
  const rows = new Map<string, Row>();
  const rowFor = (cve: string, seed: Omit<Row, "clusterIds" | "namespaces" | "releases" | "sources" | "seenDigests" | "seenImages" | "fix" | "excepted">) => {
    let r = rows.get(cve);
    if (!r) rows.set(cve, (r = { ...seed, clusterIds: new Set(), namespaces: new Set(), releases: new Set(), sources: new Map(), seenDigests: new Set(), seenImages: new Set(), fix: null, excepted: [] }));
    if (SEVERITY_RANK[seed.severity] > SEVERITY_RANK[r.severity]) r.severity = seed.severity;
    r.fixedIn ??= seed.fixedIn;
    return r;
  };
  const addSource = (r: Row, key: string, seed: Omit<Row["sources"] extends Map<string, infer S> ? S : never, "images">, images: string[], excepted: boolean) => {
    const s = r.sources.get(key) ?? { ...seed, images: new Set<string>() };
    for (const i of images) s.images.add(i);
    if (!r.sources.has(key)) {
      r.sources.set(key, s);
      r.excepted.push(excepted);
    }
  };

  // 1. What runs: releases whose running images are known, attributed to their chart (and catalog version).
  for (const { r: rel, v, rr } of onRunning) {
    for (const f of rr.findings) {
      const r = rowFor(f.cve, { cve: f.cve, severity: f.severity, kev: f.kev, epss: f.epss, pkg: f.pkg, installed: f.installed, title: f.title, fixedIn: f.fixedIn });
      r.clusterIds.add(rel.clusterId);
      r.namespaces.add(rel.namespace);
      r.releases.add(`${rel.clusterId}/${rel.namespace}/${rel.name}`);
      for (const d of f.digests) r.seenDigests.add(d);
      for (const i of f.images) r.seenImages.add(i);
      addSource(r, `run\u0000${v?.id ?? rel.chart}`, { kind: "running", chart: rel.chart, chartId: v?.chartId ?? null, version: rel.version, chartVersionId: v?.id ?? null }, f.images, !!exceptionFor(f, v?.chartId ?? "", exceptions));
      // A newer chart version only fixes it when the release runs the chart's own image (not an override).
      if (v && f.digests.some((d) => defaultDigests.get(v.id)?.has(d))) r.fix ??= fixFor(f.cve, v);
    }
  }

  // 2. Pre-deploy: the version's defaults, for releases whose running images aren't known yet.
  for (const [id, { v, clusterIds, releases: rels }] of fallback) {
    for (const f of findingsByVersion.get(id) ?? []) {
      const r = rowFor(f.cve, { cve: f.cve, severity: f.severity, kev: f.kev, epss: f.epss, pkg: f.pkg, installed: f.installed, title: f.title, fixedIn: f.fixedIn });
      for (const c of clusterIds) r.clusterIds.add(c);
      for (const rel of rels) {
        if (runningByRelease.get(runningKey(rel.clusterId, rel))?.known) continue;
        r.namespaces.add(rel.namespace);
        r.releases.add(`${rel.clusterId}/${rel.namespace}/${rel.name}`);
      }
      r.fix ??= fixFor(f.cve, v);
      // Same bytes already attributed to what runs: don't count this CVE + image twice.
      const fresh = f.digests.length ? (f.digests.every((d) => r.seenDigests.has(d)) ? [] : f.images) : f.images.filter((img) => !r.seenImages.has(img));
      if (f.images.length && !fresh.length) continue;
      addSource(r, `pre\u0000${id}`, { kind: "pre-deploy", chart: v.chart, chartId: v.chartId, version: v.version, chartVersionId: id }, fresh, !!exceptionFor(f, v.chartId, exceptions));
    }
  }

  // In-cluster (Trivy Operator via the agent).
  const reported = inScope.length
    ? await db.select().from(clusterVulnerabilities).where(and(eq(clusterVulnerabilities.organizationId, orgId), inArray(clusterVulnerabilities.clusterId, inScope.map((c) => c.id)))).limit(50_000)
    : [];
  if (!filter.chart) {
    const enrich = await enrichment(db, reported.map((r) => r.cve));
    for (const x of reported) {
      const r = rowFor(x.cve, { cve: x.cve, severity: x.severity, kev: enrich.kev.has(x.cve), epss: enrich.epss.get(x.cve) ?? null, pkg: x.pkg, installed: x.installed, title: null, fixedIn: x.fixedIn });
      r.clusterIds.add(x.clusterId);
      r.namespaces.add(x.namespace);
      const repo = x.image ? parseImageRef(x.image) : null;
      // Already counted from the running images (same digest, or the same image by name): not again.
      if ((x.digest && r.seenDigests.has(x.digest)) || (repo && r.seenImages.has(displayImage(repo)))) continue;
      const key = `in\u0000${x.namespace}/${x.workloadKind ?? ""}/${x.workloadName ?? ""}`;
      addSource(
        r,
        key,
        { kind: "in-cluster", chart: x.workloadName ? `${x.namespace}/${x.workloadName}` : x.namespace, chartId: null, version: null, chartVersionId: null },
        x.image ? [x.image] : [],
        !!repo && exceptions.some((e) => e.cve === x.cve && e.scope === "image" && e.image === `${repo.registry}/${repo.repository}`),
      );
    }
  }

  const epssAtLeast = filter.epssAtLeast ?? 0.1;
  const out = [...rows.values()]
    .map((r) => {
      const envCounts = new Map<string, number>();
      const driverCounts = new Map<string, number>();
      for (const id of r.clusterIds) {
        const c = clusterById.get(id);
        if (!c) continue;
        envCounts.set(c.environment ?? "(none)", (envCounts.get(c.environment ?? "(none)") ?? 0) + 1);
        driverCounts.set(c.driver, (driverCounts.get(c.driver) ?? 0) + 1);
      }
      const rank = new Map(pipeline.map((s, i) => [s.name, i]));
      return {
        cve: r.cve,
        severity: r.severity,
        kev: r.kev,
        epss: r.epss,
        pkg: r.pkg,
        installed: r.installed,
        title: r.title,
        environments: [...envCounts].map(([name, n]) => ({ name, clusters: n })).sort((a, b) => (rank.get(b.name) ?? -1) - (rank.get(a.name) ?? -1) || b.clusters - a.clusters),
        drivers: [...driverCounts].map(([driver, n]) => ({ driver: driver as "flux" | "argocd" | "helm" | "managed", clusters: n })).sort((a, b) => b.clusters - a.clusters),
        clusters: r.clusterIds.size,
        /** The clusters it runs on (in scope), for callers that need them (the Issues inbox); the API contract doesn't return it. */
        clusterIds: [...r.clusterIds],
        /** For facets and grouping (not in the API contract). */
        namespaces: [...r.namespaces],
        releaseKeys: [...r.releases],
        // A stable order (running, chart defaults, in-cluster; then chart and version), so the page doesn't reshuffle.
        sources: [...r.sources.values()]
          .map((s) => ({ ...s, images: [...s.images].sort().slice(0, 10) }))
          .sort((a, b) => (SOURCE_ORDER[a.kind] ?? 9) - (SOURCE_ORDER[b.kind] ?? 9) || (a.chart ?? "").localeCompare(b.chart ?? "") || compareVersionsLoose(a.version, b.version) || a.images.join().localeCompare(b.images.join())),
        fix: r.fix,
        fixedIn: r.fixedIn,
        notAffected: r.excepted.length > 0 && r.excepted.every(Boolean),
      };
    })
    .filter((r) => r.clusters > 0)
    .sort(filter.list ? compareFleetRisk : compareRisk);

  // With the shared list filter nothing is hidden by default ("not affected" included, sorted last); the old
  // fields still narrow first for callers that pass them (Overview links, the Issues inbox).
  const narrowed = out.filter((r) => (filter.list || filter.includeNotAffected || !r.notAffected) && (!filter.exploited || r.kev || (r.epss ?? 0) >= epssAtLeast) && (!filter.hasFix || !!r.fix || !!r.fixedIn) && (!filter.severity || r.severity === filter.severity));
  const listed = filter.list ? filterFleetRows(narrowed, filter.list, { clusterName: (id) => clusterById.get(id)?.name, clusterOf: (id) => clusterById.get(id) }, filter.limit ?? 200) : null;
  const shown = listed ? listed.rows : narrowed;
  const relevant = out.filter((r) => !r.notAffected);
  const exploitedTop = topEnvironment ? relevant.filter((r) => r.kev && r.environments.some((e) => e.name === topEnvironment)) : [];
  const topClusters = new Set<string>();
  for (const r of exploitedTop) for (const id of rows.get(r.cve)!.clusterIds) if (clusterById.get(id)?.environment === topEnvironment) topClusters.add(id);
  const critFix = relevant.filter((r) => r.severity === "critical" && (r.fix || r.fixedIn));

  // Distinct images and their signatures: what releases run, plus the defaults of versions judged pre-deploy.
  const distinct = new Map<string, boolean | null>();
  const runningImages = new Map<string, RunningImage>();
  for (const r of releases) {
    if (filter.chart && r.chart !== filter.chart) continue;
    for (const i of runningByRelease.get(runningKey(r.clusterId, r))?.images ?? []) runningImages.set(i.digest ?? i.image, i);
  }
  for (const [k, i] of runningImages) distinct.set(k, i.signed);
  for (const i of defaultImages) if (fallback.has(i.versionId)) distinct.set(i.digest ?? i.ref, signedOf(i.digest ? defaultSigs.get(i.digest) : null));
  const silentBefore = Date.now() - AGENT_SILENT_MS;

  return {
    totals: {
      topEnvironment,
      exploitedInTop: exploitedTop.length,
      exploitedInTopClusters: topClusters.size,
      exploited: relevant.filter((r) => r.kev).length,
      criticalWithFix: critFix.length,
      criticalWithFixCharts: new Set(critFix.flatMap((r) => r.sources.filter((s) => s.kind !== "in-cluster").map((s) => s.chart))).size,
      distinctImages: distinct.size,
      unsignedImages: [...distinct.values()].filter((s) => s === false).length,
      clustersNotReporting: inScope.filter((c) => !c.lastSeenAt || c.lastSeenAt.getTime() < silentBefore).length,
      /** Coverage: catalog versions running in scope, and how many have a finished scan. */
      runningVersions: running.size,
      runningVersionsScanned: [...running.keys()].filter((id) => doneScans.has(id)).length,
      /** Clusters whose agent reports in-cluster findings (Trivy Operator). */
      clustersWithInClusterReports: new Set(reported.map((r) => r.clusterId)).size,
      clusters: inScope.length,
      /** Releases in scope, and how many are judged by the images they run (the rest by chart defaults). */
      releases: releasesInScope,
      releasesOnRunningImages: onRunning.length,
      /** Distinct images releases run, and how many are scanned. */
      runningImages: runningImages.size,
      runningImagesScanned: [...runningImages.values()].filter((i) => i.status === "scanned").length,
    },
    environments,
    charts: chartNames,
    rows: shown.slice(0, filter.limit ?? 200),
    rowsMatching: listed ? listed.matching : shown.length,
    feeds: await listFeeds(db),
    facets: listed?.facets ?? {},
    groups: listed?.groups ?? null,
  };
}

type FleetRowForList = {
  cve: string;
  severity: VulnSeverity;
  kev: boolean;
  epss: number | null;
  pkg: string | null;
  title: string | null;
  installed: string | null;
  fix: unknown;
  fixedIn: string | null;
  notAffected: boolean;
  clusterIds: string[];
  namespaces: string[];
  releaseKeys: string[];
  sources: { kind: string; chart: string | null; version: string | null; images: string[] }[];
};

/**
 * The Vulnerabilities page's facets, search, sort and grouping over the fleet rows (core/list-pages
 * VULNERABILITIES). Cluster facet values are cluster ids (labelled with names), so old `cluster=<id>` links work.
 */
export function filterFleetRows<R extends FleetRowForList>(
  rows: R[],
  list: ListFilter,
  ctx: { clusterName: (id: string) => string | undefined; clusterOf: (id: string) => { environment: string | null; driver: string } | undefined },
  limit: number,
) {
  const images = (r: R) => [...new Set(r.sources.flatMap((s) => s.images))];
  const charts = (r: R) => [...new Set(r.sources.filter((s) => s.kind !== "in-cluster" && s.chart).map((s) => s.chart!))];
  const releaseLabel = (key: string) => {
    const [clusterId, ns, name] = key.split("/");
    return `${ns}/${name} on ${ctx.clusterName(clusterId!) ?? "a cluster"}`;
  };
  return runListFilter(
    rows,
    VULNERABILITIES,
    {
      text: (r) => haystack(r.cve, r.pkg, r.title, images(r), charts(r), r.releaseKeys.map((k) => k.split("/").slice(1).join("/"))),
      facets: {
        severity: (r) => r.severity,
        fix: (r) => !!r.fix || !!r.fixedIn,
        kev: (r) => r.kev,
        epss10: (r) => (r.epss ?? 0) >= 0.1,
        exploited: (r) => r.kev || (r.epss ?? 0) >= 0.1,
        chart: charts,
        image: images,
        pkg: (r) => r.pkg,
        cluster: (r) => r.clusterIds,
        environment: (r) => [...new Set(r.clusterIds.map((id) => ctx.clusterOf(id)?.environment ?? null).filter((e): e is string => !!e))],
        namespace: (r) => r.namespaces,
        driver: (r) => [...new Set(r.clusterIds.map((id) => ctx.clusterOf(id)?.driver).filter((d): d is string => !!d))],
        fixstatus: (r) => (r.fix ? "chart" : r.fixedIn ? "package" : "none"),
        source: (r) => [...new Set(r.sources.map((s) => s.kind))],
        decision: (r) => (r.notAffected ? "not-affected" : "open"),
      },
      ranges: { epss: (r) => (r.epss === null ? null : Math.round(r.epss * 1000) / 10) },
      sorts: {
        risk: compareFleetRisk,
        severity: (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || compareFleetRisk(a, b),
        epss: (a, b) => (b.epss ?? -1) - (a.epss ?? -1) || compareFleetRisk(a, b),
        cve: (a, b) => a.cve.localeCompare(b.cve),
      },
      groups: { pkg: (r) => (r.pkg ? [r.pkg] : []), image: images, release: (r) => r.releaseKeys, cluster: (r) => r.clusterIds },
      labels: { cluster: ctx.clusterName, release: releaseLabel },
    },
    list,
    { limit },
  );
}

// ---------------------------------------------------------------------------
// "Not affected" decisions

export async function markNotAffected(db: Db, orgId: OrgId, input: { cve: string; scope: "chart" | "image"; chartId?: string; image?: string; reason: string }, actor: Actor): Promise<{ id: string }> {
  const reason = input.reason.trim();
  if (reason.length < 10) throw problem("reason", "Say why it doesn't affect you (at least 10 characters): it's kept with the decision");
  let chartId: string | null = null;
  let image: string | null = null;
  if (input.scope === "chart") {
    if (!input.chartId) throw problem("chartId", "Pick the chart this decision covers");
    chartId = (await chartInOrg(db, orgId, input.chartId)).id;
  } else {
    const ref = input.image ? parseImageRef(input.image) : null;
    if (!ref) throw problem("image", "Name the image (registry/repository; any tag or digest of it is covered)");
    image = `${ref.registry}/${ref.repository}`;
  }
  const [row] = await db
    .insert(vulnerabilityExceptions)
    .values({ organizationId: orgId, cve: input.cve, scope: input.scope, chartId, image, reason, decidedBy: actor.id, decidedByName: actor.name })
    .returning({ id: vulnerabilityExceptions.id });
  return { id: row!.id };
}

export async function revokeNotAffected(db: Db, orgId: OrgId, id: string, actor: Actor): Promise<void> {
  const done = await db
    .update(vulnerabilityExceptions)
    .set({ revokedAt: new Date(), revokedByName: actor.name })
    .where(and(eq(vulnerabilityExceptions.id, id), eq(vulnerabilityExceptions.organizationId, orgId), isNull(vulnerabilityExceptions.revokedAt)))
    .returning({ id: vulnerabilityExceptions.id });
  if (!done.length) throw new DomainError("NOT_FOUND", "Decision not found");
}

export async function listExceptions(db: Db, orgId: OrgId, opts: { includeRevoked?: boolean } = {}) {
  const rows = await db
    .select({ e: vulnerabilityExceptions, chart: charts.name })
    .from(vulnerabilityExceptions)
    .leftJoin(charts, eq(charts.id, vulnerabilityExceptions.chartId))
    .where(and(eq(vulnerabilityExceptions.organizationId, orgId), opts.includeRevoked ? undefined : isNull(vulnerabilityExceptions.revokedAt)))
    .orderBy(desc(vulnerabilityExceptions.decidedAt));
  return rows.map(({ e, chart }) => ({
    id: e.id,
    cve: e.cve,
    scope: e.scope,
    chart: e.chartId && chart ? { id: e.chartId, name: chart } : null,
    image: e.image,
    reason: e.reason,
    decidedBy: e.decidedByName,
    decidedAt: e.decidedAt.toISOString(),
    revokedAt: e.revokedAt?.toISOString() ?? null,
    revokedBy: e.revokedByName,
  }));
}

// ---------------------------------------------------------------------------
// Scan policies

export async function listScanPolicies(db: Db, orgId: OrgId) {
  const policies = await policyRows(db, orgId);
  const pipeline = await loadPipeline(db, orgId);
  const envRows = await db.selectDistinct({ environment: clusters.environment }).from(clusters).where(and(inOrgFleet(orgId), isNotNull(clusters.environment)));
  const environments = [...new Set([...pipeline.map((s) => s.name), ...envRows.map((e) => e.environment!), ...policies.map((p) => p.environment)])];
  return { environments, policies: policies.map((p) => ({ ...p, updatedAt: p.updatedAt.toISOString() })) };
}

export async function saveScanPolicy(db: Db, orgId: OrgId, input: ScanPolicy, actor: Actor): Promise<void> {
  const environment = input.environment.trim();
  if (!environment) throw problem("environment", "Pick an environment");
  const rules = [...new Set(input.rules)].filter((r) => (SCAN_RULES as readonly string[]).includes(r));
  if (rules.includes("block-epss") && (input.epssThreshold === null || input.epssThreshold <= 0 || input.epssThreshold > 1)) throw problem("epssThreshold", "Blocking on EPSS needs a threshold between 0 and 1 (e.g. 0.1 for 10%)");
  const values = { mode: input.mode, rules, epssThreshold: rules.includes("block-epss") ? input.epssThreshold : null, blockUnscanned: input.blockUnscanned, updatedBy: actor.name, updatedAt: new Date() };
  await db
    .insert(scanPolicies)
    .values({ organizationId: orgId, environment, ...values })
    .onConflictDoUpdate({ target: [scanPolicies.organizationId, scanPolicies.environment], set: values });
}

export async function deleteScanPolicy(db: Db, orgId: OrgId, environment: string): Promise<void> {
  const done = await db.delete(scanPolicies).where(and(eq(scanPolicies.organizationId, orgId), eq(scanPolicies.environment, environment))).returning({ id: scanPolicies.id });
  if (!done.length) throw new DomainError("NOT_FOUND", "No scan policy for that environment");
}

// ---------------------------------------------------------------------------
// In-cluster reports (Trivy Operator, via the agent)

export type ReportedVulnerabilities = {
  reports: number;
  truncated: boolean;
  items: { namespace: string; workloadKind: string | null; workloadName: string | null; container: string | null; image: string | null; digest: string | null; vulnerabilities: { cve: string; severity: VulnSeverity; pkg: string | null; installed: string | null; fixedIn: string | null }[] }[];
};
const MAX_REPORTED_ROWS = 20_000;

/** The digest of a cluster's vulnerability reports (clusters.report_digests.vulnerabilities): equal means the same rows. */
export function vulnerabilityDigest(reports: ReportedVulnerabilities): string {
  return createHash("sha256").update(JSON.stringify(reports)).digest("hex");
}

/**
 * Replace a cluster's in-cluster vulnerability rows with these reports (inside the report's transaction,
 * clusters.ingestReport, which calls it only when their digest changed).
 */
export async function storeClusterVulnerabilities(db: Db, orgId: string, clusterId: string, reports: ReportedVulnerabilities, now = new Date()): Promise<void> {
  const rows = reports.items
    .flatMap((i) =>
      i.vulnerabilities.map((v) => ({ organizationId: orgId, clusterId, namespace: i.namespace, workloadKind: i.workloadKind, workloadName: i.workloadName, container: i.container, image: i.image, digest: i.digest, cve: v.cve, severity: v.severity, pkg: v.pkg, installed: v.installed, fixedIn: v.fixedIn, reportedAt: now })),
    )
    .slice(0, MAX_REPORTED_ROWS);
  await db.delete(clusterVulnerabilities).where(eq(clusterVulnerabilities.clusterId, clusterId));
  for (let i = 0; i < rows.length; i += 1000) await db.insert(clusterVulnerabilities).values(rows.slice(i, i + 1000));
}

/**
 * Replace what a cluster reported, unless it's what was last stored (optional field: older agents and clusters
 * without Trivy Operator send none, and nothing changes). Agent reports go through clusters.ingestReport, which
 * does the same with the rest of the report. True when rows were rewritten.
 */
export async function recordClusterVulnerabilities(db: Db, clusterId: string, reports: ReportedVulnerabilities | undefined): Promise<boolean> {
  if (!reports) return false;
  const digest = vulnerabilityDigest(reports);
  return db.transaction(async (tx) => {
    const [c] = await tx.select({ orgId: clusters.organizationId, digests: clusters.reportDigests }).from(clusters).where(eq(clusters.id, clusterId)).for("update");
    if (!c || c.digests?.vulnerabilities === digest) return false;
    await storeClusterVulnerabilities(tx as unknown as Db, c.orgId, clusterId, reports);
    await tx
      .update(clusters)
      .set({ reportDigests: { ...c.digests, vulnerabilities: digest } })
      .where(eq(clusters.id, clusterId));
    return true;
  });
}

export { listFeeds } from "./security-feeds";
export { feedsTick, refreshEpss, refreshKev, refreshTrivyDb } from "./security-feeds";
export type { ScannerDeps } from "./scanner-client";

export type VersionSecuritySummary = {
  scanned: boolean;
  kev: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  misconfig: { critical: number; high: number; medium: number; low: number; privileged: number };
  /** The CVEs counted (unique-CVE unions over wider scopes, core/cve-counts). */
  cves: CveFinding[];
};

/**
 * Per chart version (of this organization): unique CVE counts with "not affected" decisions applied, and its
 * misconfigurations by severity. For the Overview's posture and per-chart table. Versions of another
 * organization are left out (not an error: callers pass versions they found in their own fleet).
 */
export async function versionSecuritySummaries(db: Db, orgId: OrgId, chartVersionIds: string[]): Promise<Map<string, VersionSecuritySummary>> {
  const out = new Map<string, VersionSecuritySummary>();
  if (!chartVersionIds.length) return out;
  const own = await db
    .select({ id: chartVersions.id, chartId: charts.id, status: chartVersionScans.status, misconfigurations: chartVersionScans.misconfigurations })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .leftJoin(chartVersionScans, eq(chartVersionScans.chartVersionId, chartVersions.id))
    .where(and(eq(charts.organizationId, orgId), inArray(chartVersions.id, chartVersionIds)));
  const [findings, exceptions] = await Promise.all([versionFindings(db, own.map((v) => v.id)), activeExceptions(db, orgId)]);
  for (const v of own) {
    const counted = securityOf((findings.get(v.id) ?? []).filter((f) => !exceptionFor(f, v.chartId, exceptions)));
    const s: VersionSecuritySummary = { scanned: v.status === "done", ...counted, misconfig: { critical: 0, high: 0, medium: 0, low: 0, privileged: 0 } };
    for (const m of (v.misconfigurations ?? []) as Misconfiguration[]) {
      if (m.severity in s.misconfig) s.misconfig[m.severity]++;
      if (m.rule === "privileged") s.misconfig.privileged++;
    }
    out.set(v.id, s);
  }
  return out;
}
