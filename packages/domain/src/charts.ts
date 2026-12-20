import { createHash } from "node:crypto";

import { diffCrd, storageVersion, toCrd, type Crd, type CrdChangeSeverity } from "@charthouse/core/crd";
import { compareSemVer, parseSemVer, sortVersionsDesc, type SemVer } from "@charthouse/core/semver";
import type { ChartProblem } from "@charthouse/core/chart";
import type { ChartVersionProvenance, Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, count, countDistinct, desc, eq, inArray, isNull } from "drizzle-orm";
import { parse, stringify } from "yaml";

import { createTarGzip } from "nanotar";

import { readChartArchive, type ArchiveCrd, type ChartArchive, type SubchartInfo } from "./archive";
import type { BlobStore } from "./blobs";
import { manifestSpecDigest } from "./crd-spec-digests";
import { versionCrdSummaries } from "./versions";
import { DomainError } from "./errors";
import { downloadChart, type FetchLike } from "./helm-repo";
import { helmRepoAuth, type SourceDeps } from "./source-credentials";
import { recordAudit, type AuditActor } from "./audit";
import { chartInOrg, chartVersionInOrg, inOrgFleet, requireManager, type OrgId } from "./scope";

const { charts, chartVersions, chartFiles, chartSources, crds, crdRevisions } = schema;

export type ImportOutcome = {
  chartId: string;
  chartVersionId: string;
  name: string;
  version: string;
  created: boolean;
  crds: { name: string; severity: CrdChangeSeverity; subchart: string | null; templated: boolean }[];
  /** CRDs the previous version shipped and this one doesn't (Helm leaves them on clusters). */
  removedCrds: string[];
  /** The version the CRDs were compared against; null for a chart's first version. */
  comparedTo: string | null;
  problems: ChartProblem[];
};

/** Stable YAML for a CRD so cosmetic differences (key order, comments) don't make a new digest. */
export function normalizeCrdManifest(crd: Crd): { yaml: string; digest: string } {
  const sortKeys = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sortKeys)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v as object)
              .sort()
              .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
          )
        : v;
  const { metadata, ...rest } = crd.manifest;
  const clean = sortKeys({ ...rest, metadata: { name: metadata.name, labels: metadata.labels, annotations: metadata.annotations } });
  const yaml = stringify(clean);
  return { yaml, digest: createHash("sha256").update(yaml).digest("hex") };
}

/**
 * Where an import came from. An OCI source is the registry path a chart sits under (oci://ghcr.io/acme/charts), like a Helm repo.
 * A Helm repo's `credentialsRef` (a source secret's name, never the credential) is saved on the source when given.
 * A Git source is one chart directory at one ref (git-source.ts); its name and options come from there.
 */
export type SourceRef =
  | { kind: "upload" }
  | { kind: "helm_repo"; url: string; credentialsRef?: string | null }
  | { kind: "oci"; url: string }
  | { kind: "git"; name: string; url: string; options: Record<string, string>; credentialsRef: string | null };

async function ensureSource(tx: Db, orgId: OrgId, ref: SourceRef): Promise<string> {
  if (ref.kind === "oci") return ensureOciSource(tx, orgId, ref.url);
  const name = ref.kind === "upload" ? "uploads" : ref.kind === "git" ? ref.name : new URL(ref.url).host + new URL(ref.url).pathname.replace(/\/$/, "");
  const [existing] = await tx
    .select({ id: chartSources.id, kind: chartSources.kind })
    .from(chartSources)
    .where(and(eq(chartSources.organizationId, orgId), eq(chartSources.name, name)));
  if (existing) {
    if (existing.kind !== ref.kind) throw new DomainError("CONFLICT", `A ${existing.kind} source named ${name} already exists`);
    // A re-import may name (or change) the source's secret; leaving it out keeps the one saved.
    if (ref.kind === "helm_repo" && ref.credentialsRef) await tx.update(chartSources).set({ credentialsRef: ref.credentialsRef }).where(eq(chartSources.id, existing.id));
    // A Git source's options are rewritten whole on each import (auth, forge, last commit).
    if (ref.kind === "git") await tx.update(chartSources).set({ credentialsRef: ref.credentialsRef, options: ref.options }).where(eq(chartSources.id, existing.id));
    return existing.id;
  }
  const [row] = await tx
    .insert(chartSources)
    .values({
      organizationId: orgId,
      name,
      kind: ref.kind,
      url: ref.kind === "upload" ? null : ref.url,
      options: ref.kind === "git" ? ref.options : {},
      credentialsRef: ref.kind === "upload" ? null : ref.credentialsRef || null,
    })
    .returning({ id: chartSources.id });
  return row!.id;
}

/** OCI sources are found by URL; named host/path like Helm repos, or oci://host/path if a Helm repo already has that name. */
async function ensureOciSource(tx: Db, orgId: OrgId, url: string): Promise<string> {
  const [existing] = await tx
    .select({ id: chartSources.id })
    .from(chartSources)
    .where(and(eq(chartSources.organizationId, orgId), eq(chartSources.kind, "oci"), eq(chartSources.url, url)));
  if (existing) return existing.id;
  const plain = url.replace(/^oci:\/\//, "");
  const [taken] = await tx
    .select({ id: chartSources.id })
    .from(chartSources)
    .where(and(eq(chartSources.organizationId, orgId), eq(chartSources.name, plain)));
  const [row] = await tx
    .insert(chartSources)
    .values({ organizationId: orgId, name: taken ? url : plain, kind: "oci", url })
    .returning({ id: chartSources.id });
  return row!.id;
}

/**
 * Store a read archive as a chart version, plus a CRD revision for every CRD
 * it ships. Idempotent per (organization, source, chart name, version).
 */
export async function importArchive(db: Db, orgId: OrgId, archive: ChartArchive, ref: SourceRef, provenance: ChartVersionProvenance | null = null): Promise<ImportOutcome> {
  return db.transaction(async (tx) => {
    const sourceId = await ensureSource(tx as unknown as Db, orgId, ref);
    const meta = archive.chart;

    let [chart] = await tx
      .select()
      .from(charts)
      .where(and(eq(charts.organizationId, orgId), eq(charts.sourceId, sourceId), eq(charts.name, meta.name)));
    if (!chart) {
      [chart] = await tx
        .insert(charts)
        .values({ organizationId: orgId, name: meta.name, sourceId, description: meta.description ?? null, type: meta.type ?? "application", icon: meta.icon ?? null })
        .returning();
    } else {
      await tx.update(charts).set({ description: meta.description ?? chart.description, icon: meta.icon ?? chart.icon }).where(eq(charts.id, chart.id));
    }

    const [existing] = await tx
      .select({ id: chartVersions.id, digest: chartVersions.digest, provenance: chartVersions.provenance })
      .from(chartVersions)
      .where(and(eq(chartVersions.chartId, chart!.id), eq(chartVersions.version, meta.version)));
    if (existing && provenance) {
      // Published versions are immutable: the same version from a later commit must have the same files.
      const before = existing.provenance?.contentDigest ?? existing.digest;
      if (before !== provenance.contentDigest && existing.digest !== archive.digest) {
        const at = existing.provenance ? ` (imported from commit ${existing.provenance.commit.slice(0, 12)})` : "";
        throw new DomainError(
          "CONFLICT",
          `${meta.name} ${meta.version} is already imported${at} with different content, and published versions are immutable. Bump version in ${provenance.path ? `${provenance.path}/` : ""}Chart.yaml to import commit ${provenance.commit.slice(0, 12)}.`,
        );
      }
    }
    if (existing) {
      return {
        chartId: chart!.id,
        chartVersionId: existing.id,
        name: meta.name,
        version: meta.version,
        created: false,
        crds: [],
        removedCrds: [],
        comparedTo: null,
        problems: archive.problems,
      };
    }

    const [version] = await tx
      .insert(chartVersions)
      .values({
        chartId: chart!.id,
        version: meta.version,
        appVersion: meta.appVersion ?? null,
        status: meta.deprecated ? "deprecated" : "published",
        metadata: { ...meta, subcharts: archive.subcharts } as Record<string, unknown>,
        valuesYaml: archive.valuesYaml,
        digest: archive.digest,
        provenance,
      })
      .returning({ id: chartVersions.id });

    // Chart.yaml as written is kept as a file too (comments, key order), so it can be viewed and exported.
    const files = [{ path: "Chart.yaml", role: "chart", content: archive.chartYaml }, ...archive.files];
    await tx.insert(chartFiles).values(files.map((f) => ({ chartVersionId: version!.id, path: f.path, role: f.role, content: f.content })));

    const recorded = await recordCrdRevisions(tx as unknown as Db, orgId, chart!.id, version!.id, meta.version, archive.crds);
    return {
      chartId: chart!.id,
      chartVersionId: version!.id,
      name: meta.name,
      version: meta.version,
      created: true,
      ...recorded,
      problems: archive.problems,
    };
  });
}

/**
 * Store a CRD revision for each CRD a chart version ships, graded against the
 * chart's previous version by SemVer (not import order, so importing an older
 * version later still diffs in the upgrade direction). Shared by import and
 * by publishing an authored draft. CRD identity is per organization.
 */
export async function recordCrdRevisions(
  tx: Db,
  orgId: OrgId,
  chartId: string,
  chartVersionId: string,
  version: string,
  shippedCrds: ArchiveCrd[],
): Promise<Pick<ImportOutcome, "crds" | "removedCrds" | "comparedTo">> {
  const previousVersion = await previousChartVersion(tx, chartId, version);
  const previousCrds = new Map<string, string>();
  if (previousVersion) {
    const rows = await tx
      .select({ name: crds.name, manifest: crdRevisions.manifest })
      .from(crdRevisions)
      .innerJoin(crds, eq(crds.id, crdRevisions.crdId))
      .where(eq(crdRevisions.chartVersionId, previousVersion.id));
    for (const r of rows) previousCrds.set(r.name, r.manifest);
  }

  const outcomes: ImportOutcome["crds"] = [];
  for (const crd of shippedCrds) {
    const { yaml, digest } = normalizeCrdManifest(crd);
    let [row] = await tx
      .select()
      .from(crds)
      .where(and(eq(crds.organizationId, orgId), eq(crds.name, crd.name)));
    if (!row) {
      [row] = await tx.insert(crds).values({ organizationId: orgId, name: crd.name, group: crd.group, kind: crd.kind, plural: crd.plural, scope: crd.scope }).returning();
    }
    // The same CRD in the previous chart version; else its newest revision from anywhere in the
    // organization (another chart may already ship it); else it's new.
    let beforeManifest = previousCrds.get(crd.name) ?? null;
    if (!beforeManifest) {
      const [latest] = await tx
        .select({ manifest: crdRevisions.manifest })
        .from(crdRevisions)
        .where(eq(crdRevisions.crdId, row!.id))
        .orderBy(desc(crdRevisions.createdAt))
        .limit(1);
      beforeManifest = latest?.manifest ?? null;
    }
    const before = beforeManifest ? toCrd(parse(beforeManifest)) : null;
    outcomes.push({ name: crd.name, severity: diffCrd(before, crd).severity, subchart: crd.subchart, templated: crd.templated });

    await tx.insert(crdRevisions).values({
      crdId: row!.id,
      chartVersionId,
      subchart: crd.subchart,
      templated: crd.templated,
      servedVersions: crd.versions.filter((v) => v.served).map((v) => v.name),
      storageVersion: storageVersion(crd),
      manifest: yaml,
      digest,
      specDigest: manifestSpecDigest(yaml),
    });
  }

  // Helm never deletes CRDs: ones the previous version shipped and this one doesn't stay on clusters.
  const shipped = new Set(shippedCrds.map((c) => c.name));
  const removedCrds = [...previousCrds.keys()].filter((n) => !shipped.has(n)).sort();
  return { crds: outcomes, removedCrds, comparedTo: previousVersion?.version ?? null };
}

/** The highest version of a chart below `version` (SemVer order), if any. */
export async function previousChartVersion(db: Db, chartId: string, version: string): Promise<{ id: string; version: string } | null> {
  const target = parseSemVer(version);
  if (!target) return null;
  const rows = await db.select({ id: chartVersions.id, version: chartVersions.version }).from(chartVersions).where(eq(chartVersions.chartId, chartId));
  let best: { id: string; version: string; semver: SemVer } | null = null;
  for (const r of rows) {
    const v = parseSemVer(r.version);
    if (!v || compareSemVer(v, target) >= 0) continue;
    if (!best || compareSemVer(v, best.semver) > 0) best = { ...r, semver: v };
  }
  return best ? { id: best.id, version: best.version } : null;
}

/**
 * Read, store the original archive (so export returns it byte for byte), then import. `check` sees the
 * read archive first and may refuse it (OCI import: the chart must be the one the reference names).
 */
export async function readStoreImport(db: Db, orgId: OrgId, blobs: BlobStore, bytes: Uint8Array, ref: SourceRef, check?: (archive: ChartArchive) => void): Promise<ImportOutcome> {
  const archive = await readChartArchive(bytes);
  check?.(archive);
  await blobs.put(archive.digest, bytes, "application/gzip");
  return importArchive(db, orgId, archive, ref);
}

export async function importArchiveBytes(db: Db, orgId: OrgId, blobs: BlobStore, bytes: Uint8Array): Promise<ImportOutcome> {
  return readStoreImport(db, orgId, blobs, bytes, { kind: "upload" });
}

/**
 * Import from a classic Helm repo. With `credentialsRef`, the source secret's credentials (Basic or bearer,
 * optional CA) are used for the repo's own host after the secret's org/host binding (source-credentials.ts),
 * and the name is saved on the source for sync. Without it, a source that already has a secret keeps using it.
 */
export async function importFromHelmRepo(
  db: Db,
  orgId: OrgId,
  blobs: BlobStore,
  input: { repoUrl: string; chart: string; version?: string; credentialsRef?: string | null },
  fetcher?: FetchLike,
  sources: SourceDeps = {},
): Promise<ImportOutcome> {
  const ref = input.credentialsRef?.trim() || (await savedHelmRepoSecret(db, orgId, input.repoUrl));
  const auth = ref ? await helmRepoAuth(sources, orgId, ref, input.repoUrl) : null;
  const bytes = await downloadChart(input.repoUrl, input.chart, input.version, fetcher ?? sources.fetch, auth);
  return readStoreImport(db, orgId, blobs, bytes, { kind: "helm_repo", url: input.repoUrl, credentialsRef: input.credentialsRef?.trim() || null });
}

/** The secret a Helm repo source of this organization already uses (same URL), if any. */
async function savedHelmRepoSecret(db: Db, orgId: OrgId, url: string): Promise<string | null> {
  const [row] = await db
    .select({ ref: chartSources.credentialsRef })
    .from(chartSources)
    .where(and(eq(chartSources.organizationId, orgId), eq(chartSources.kind, "helm_repo"), eq(chartSources.url, url)));
  return row?.ref ?? null;
}

// ---------------------------------------------------------------------------
// Export

export type ExportedArchive = {
  filename: string;
  bytes: Uint8Array;
  /** original: the archive as imported, byte for byte. rebuilt: packaged from the stored files. */
  source: "original" | "rebuilt";
};

/**
 * A chart version as a .tgz Helm can install. The original archive when it
 * was kept (packaged subcharts stay packaged); otherwise rebuilt from the
 * stored files, with subcharts as unpacked charts/<name>/ directories, which
 * Helm reads the same way.
 */
export async function exportChartVersion(db: Db, orgId: OrgId, blobs: BlobStore, chartVersionId: string): Promise<ExportedArchive> {
  const [row] = await db
    .select({ id: chartVersions.id, version: chartVersions.version, digest: chartVersions.digest, metadata: chartVersions.metadata, valuesYaml: chartVersions.valuesYaml, name: charts.name })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(chartVersions.id, chartVersionId), eq(charts.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", "Chart version not found");
  const filename = `${row.name}-${row.version}.tgz`;

  if (row.digest) {
    const original = await blobs.get(row.digest);
    if (original) return { filename, bytes: original, source: "original" };
  }

  const files = await db.select({ path: chartFiles.path, content: chartFiles.content }).from(chartFiles).where(eq(chartFiles.chartVersionId, row.id));
  const hasChartYaml = files.some((f) => f.path === "Chart.yaml");
  const { subcharts: _subcharts, ...meta } = row.metadata as Record<string, unknown>;
  const entries = [
    ...(hasChartYaml ? [] : [{ name: `${row.name}/Chart.yaml`, data: stringify(meta) }]),
    { name: `${row.name}/values.yaml`, data: row.valuesYaml },
    ...files.map((f) => ({ name: `${row.name}/${f.path}`, data: f.content })),
  ];
  return { filename, bytes: await createTarGzip(entries), source: "rebuilt" };
}

// ---------------------------------------------------------------------------
// Reads

export async function listCharts(db: Db, orgId: OrgId, opts: { includeArchived?: boolean } = {}) {
  const rows = await db.query.charts.findMany({
    where: opts.includeArchived ? eq(charts.organizationId, orgId) : and(eq(charts.organizationId, orgId), eq(charts.archived, false)),
    with: { source: true, versions: { columns: { id: true, version: true, appVersion: true, status: true } } },
    orderBy: asc(charts.name),
  });
  const versionIds = rows.flatMap((r) => r.versions.map((v) => v.id));
  const crdCounts = versionIds.length
    ? await db
        .select({ chartId: chartVersions.chartId, n: countDistinct(crdRevisions.crdId) })
        .from(crdRevisions)
        .innerJoin(chartVersions, eq(chartVersions.id, crdRevisions.chartVersionId))
        .where(inArray(crdRevisions.chartVersionId, versionIds))
        .groupBy(chartVersions.chartId)
    : [];
  const crdBy = new Map(crdCounts.map((c) => [c.chartId, Number(c.n)]));

  return rows.map((r) => {
    const published = r.versions.filter((v) => v.status !== "draft");
    const latest = sortVersionsDesc(published.map((v) => v.version))[0] ?? null;
    const latestRow = published.find((v) => v.version === latest);
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      type: r.type,
      source: r.source ? { id: r.source.id, name: r.source.name, kind: r.source.kind } : null,
      latestVersion: latest,
      latestAppVersion: latestRow?.appVersion ?? null,
      versionCount: published.length,
      hasDraft: r.versions.some((v) => v.status === "draft"),
      crdCount: crdBy.get(r.id) ?? 0,
      archived: r.archived,
      updatedAt: r.updatedAt.toISOString(),
    };
  });
}

export async function getChart(db: Db, orgId: OrgId, id: string) {
  const [summary] = (await listCharts(db, orgId, { includeArchived: true })).filter((c) => c.id === id);
  if (!summary) throw new DomainError("NOT_FOUND", "Chart not found");
  const all = await db.select().from(chartVersions).where(eq(chartVersions.chartId, id));
  const draft = all.find((v) => v.status === "draft") ?? null;
  const versions = all.filter((v) => v.status !== "draft");
  const ordered = sortVersionsDesc(versions.map((v) => v.version)).map((ver) => versions.find((v) => v.version === ver)!);
  const latest = ordered[0];
  const summaries = await versionCrdSummaries(db, versions);
  const files = latest
    ? await db.select({ path: chartFiles.path, role: chartFiles.role }).from(chartFiles).where(eq(chartFiles.chartVersionId, latest.id)).orderBy(asc(chartFiles.path))
    : [];
  return {
    ...summary,
    versions: ordered.map((v) => ({
      id: v.id,
      version: v.version,
      appVersion: v.appVersion,
      status: v.status,
      createdAt: v.createdAt.toISOString(),
      crdChanges: summaries.get(v.id) ?? null,
    })),
    files,
    valuesYaml: latest?.valuesYaml ?? "",
    subcharts: flattenSubcharts((latest?.metadata as { subcharts?: unknown } | undefined)?.subcharts),
    draft: draft ? { id: draft.id, createdAt: draft.createdAt.toISOString() } : null,
    deleteBlocker: await chartDeleteBlocker(db, orgId, id),
  };
}

/** Nested subcharts → one list with full paths and depth. Versions imported before subcharts were read stored names only; those are skipped. */
function flattenSubcharts(raw: unknown, parentPath = "", depth = 0) {
  if (!Array.isArray(raw)) return [];
  const out: { name: string; version: string; appVersion: string | null; path: string; packaged: boolean; condition: string | null; crdCount: number; depth: number }[] = [];
  for (const s of raw as (SubchartInfo | string)[]) {
    if (typeof s !== "object" || !s) continue;
    const dir = `${parentPath}charts/${s.name}`;
    out.push({ name: s.name, version: s.version, appVersion: s.appVersion, path: parentPath + s.path, packaged: s.packaged, condition: s.condition, crdCount: s.crdCount, depth });
    out.push(...flattenSubcharts(s.subcharts, `${dir}/`, depth + 1));
  }
  return out;
}

export async function getChartFile(db: Db, orgId: OrgId, chartVersionId: string, path: string) {
  await chartVersionInOrg(db, orgId, chartVersionId);
  if (path === "values.yaml") {
    const [v] = await db.select({ valuesYaml: chartVersions.valuesYaml }).from(chartVersions).where(eq(chartVersions.id, chartVersionId));
    if (!v) throw new DomainError("NOT_FOUND", "Chart version not found");
    return { path, role: "values", content: v.valuesYaml };
  }
  const [f] = await db
    .select({ path: chartFiles.path, role: chartFiles.role, content: chartFiles.content })
    .from(chartFiles)
    .where(and(eq(chartFiles.chartVersionId, chartVersionId), eq(chartFiles.path, path)));
  if (!f) throw new DomainError("NOT_FOUND", "File not found");
  return f;
}

/** Charts authored here have no source; kept for the editor (next phase). */
export async function countAuthoredCharts(db: Db, orgId: OrgId): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(charts)
    .where(and(eq(charts.organizationId, orgId), isNull(charts.sourceId)));
  return Number(row?.n ?? 0);
}

// ---------------------------------------------------------------------------
// Archive and delete (owners/admins; each is an audit entry)

export const CHART_MANAGERS_ONLY = "Only owners and admins can archive or delete a chart";

/**
 * Archive or unarchive a chart. Archived charts leave the catalog list (unless asked for), promotions and
 * automation; search ranks them last and marks them. Nothing is removed and releases keep running: archiving
 * only hides. Returns how many releases on the fleet run the chart, so callers can warn.
 */
export async function setChartArchived(db: Db, orgId: OrgId, chartId: string, archived: boolean, actor: AuditActor, context?: Record<string, unknown>): Promise<{ changed: boolean; runningReleases: number }> {
  const c = await chartInOrg(db, orgId, chartId);
  await requireManager(db, orgId, actor.id, CHART_MANAGERS_ONLY);
  const running = await runningReleases(db, orgId, c.name);
  const [row] = await db
    .update(charts)
    .set({ archived, updatedAt: new Date() })
    .where(and(eq(charts.id, c.id), eq(charts.organizationId, orgId), eq(charts.archived, !archived)))
    .returning({ id: charts.id });
  if (!row) return { changed: false, runningReleases: running };
  await recordAudit(db, orgId, {
    actor,
    action: archived ? "chart.archive" : "chart.unarchive",
    resourceType: "chart",
    resourceId: c.id,
    resourceLabel: c.name,
    summary: archived ? `Archived chart ${c.name}${running ? ` (${running} release${running === 1 ? "" : "s"} still run it)` : ""}` : `Unarchived chart ${c.name}`,
    before: { archived: !archived },
    after: { archived },
    context,
  });
  return { changed: true, runningReleases: running };
}

/** Releases on the organization's registered clusters that run a chart of this name. */
async function runningReleases(db: Db, orgId: OrgId, name: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(schema.observedReleases)
    .innerJoin(schema.clusters, eq(schema.clusters.id, schema.observedReleases.clusterId))
    .where(and(inOrgFleet(orgId), eq(schema.observedReleases.chart, name)));
  return Number(row?.n ?? 0);
}

/**
 * Why a chart can't be deleted (null: it can). Only charts that were never deployed: no rollout of any status
 * references it (rollout history keeps its chart), and no release on the fleet runs it.
 */
export async function chartDeleteBlocker(db: Db, orgId: OrgId, chartId: string): Promise<string | null> {
  const c = await chartInOrg(db, orgId, chartId);
  const [r] = await db
    .select({ n: count() })
    .from(schema.rollouts)
    .where(and(eq(schema.rollouts.organizationId, orgId), eq(schema.rollouts.chartId, c.id)));
  const rollouts = Number(r?.n ?? 0);
  if (rollouts) return `${c.name} has been rolled out (${rollouts} rollout${rollouts === 1 ? "" : "s"}) and its history stays: archive it instead`;
  const running = await runningReleases(db, orgId, c.name);
  if (running) return `${running} release${running === 1 ? "" : "s"} on the fleet run ${c.name}: archive it instead`;
  return null;
}

/**
 * Delete a chart that was never deployed (chartDeleteBlocker) with all its versions, files, CRD revisions and
 * settings. `confirmName` must be the chart's name. Archives stay in the blob store (shared by digest), and
 * anything already pushed to a registry stays there.
 */
export async function deleteChart(db: Db, orgId: OrgId, chartId: string, confirmName: string, actor: AuditActor, context?: Record<string, unknown>): Promise<{ name: string }> {
  const c = await chartInOrg(db, orgId, chartId);
  await requireManager(db, orgId, actor.id, CHART_MANAGERS_ONLY);
  if (confirmName.trim() !== c.name) throw new DomainError("CONFLICT", `Type the chart's name (${c.name}) to confirm`);
  const blocker = await chartDeleteBlocker(db, orgId, c.id);
  if (blocker) throw new DomainError("CONFLICT", blocker);
  const versions = await db.select({ id: chartVersions.id, version: chartVersions.version }).from(chartVersions).where(eq(chartVersions.chartId, c.id));
  await db.transaction(async (tx) => {
    const touched = versions.length
      ? await tx
          .selectDistinct({ id: crdRevisions.crdId })
          .from(crdRevisions)
          .where(
            inArray(
              crdRevisions.chartVersionId,
              versions.map((v) => v.id),
            ),
          )
      : [];
    await tx.delete(charts).where(and(eq(charts.id, c.id), eq(charts.organizationId, orgId)));
    // CRDs only this chart shipped have no revisions left.
    for (const { id } of touched) {
      const [left] = await tx.select({ n: count() }).from(crdRevisions).where(eq(crdRevisions.crdId, id));
      if (!Number(left?.n ?? 0)) await tx.delete(crds).where(and(eq(crds.id, id), eq(crds.organizationId, orgId)));
    }
    await recordAudit(tx as unknown as Db, orgId, {
      actor,
      action: "chart.delete",
      resourceType: "chart",
      resourceId: c.id,
      resourceLabel: c.name,
      summary: `Deleted chart ${c.name} (never deployed; ${versions.length} version${versions.length === 1 ? "" : "s"})`,
      before: { name: c.name, versions: sortVersionsDesc(versions.map((v) => v.version)) },
      context,
    });
  });
  return { name: c.name };
}
