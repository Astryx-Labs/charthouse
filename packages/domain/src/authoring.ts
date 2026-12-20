/**
 * Charts authored in Charthouse (Phase 2): one draft per chart, edited file
 * by file, linted, then published as an immutable SemVer version.
 *
 * A draft is a chart_versions row with status "draft" and version "draft".
 * values.yaml lives on the version row (as for imports); every other file,
 * Chart.yaml included, is a chart_files row. Publishing packages the draft
 * into a .tgz, reads it back through the same archive reader imports use
 * (limits, CRD extraction), stores the archive, records CRD revisions, and
 * freezes the version.
 */
import { parseChartYaml } from "@charthouse/core/chart";
import { diffCrd, extractCrds, toCrd, type Crd, type CrdChangeSeverity } from "@charthouse/core/crd";
import { scaffoldChart, type ScaffoldInput } from "@charthouse/core/scaffold";
import { pointerToPath, valuesLine } from "@charthouse/core/draft-checks";
import { bumpSemVer, compareSemVer, parseSemVer, type Bump } from "@charthouse/core/semver";
import { extractTemplatedCrds } from "@charthouse/core/template";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, isNull, ne } from "drizzle-orm";
import { parse, parseDocument } from "yaml";

import type { BlobStore } from "./blobs";
import { recordCrdRevisions } from "./charts";
import { publishGate } from "./draft-checks";
import { draftFiles, latestPublished, loadDraft, packageDraft } from "./draft-package";
import { DomainError } from "./errors";
import type { RendererDeps } from "./render";
import type { OrgId } from "./scope";
import { compileValuesSchema } from "./values-schema";

const { charts, chartVersions, chartFiles, crdRevisions, crds } = schema;

export const DRAFT_VERSION = "draft";
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 500;
const PATH = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;

function fileRole(path: string): string {
  if (path === "Chart.yaml") return "chart";
  if (path === "values.schema.json") return "schema";
  if (path.startsWith("crds/")) return "crd";
  if (path.startsWith("templates/tests/")) return "test";
  if (path.endsWith("NOTES.txt")) return "notes";
  if (path.startsWith("templates/") && path.endsWith(".tpl")) return "helper";
  if (path.startsWith("templates/")) return "template";
  return "other";
}

// ---------------------------------------------------------------------------
// Create, edit, discard

export async function createAuthoredChart(db: Db, orgId: OrgId, input: ScaffoldInput): Promise<{ chartId: string; draftId: string }> {
  let scaffold;
  try {
    scaffold = scaffoldChart(input);
  } catch (err) {
    throw new DomainError("INVALID_CHART", (err as Error).message, { problems: [{ field: "name", message: (err as Error).message }] });
  }
  const meta = parseChartYaml(scaffold.chartYaml).chart!;
  return db.transaction(async (tx) => {
    const [exists] = await tx
      .select({ id: charts.id })
      .from(charts)
      .where(and(eq(charts.organizationId, orgId), eq(charts.name, input.name), isNull(charts.sourceId)));
    if (exists) throw new DomainError("CONFLICT", `An authored chart named ${input.name} already exists`);
    const [chart] = await tx.insert(charts).values({ organizationId: orgId, name: input.name, sourceId: null, description: meta.description ?? null, type: meta.type ?? "application" }).returning({ id: charts.id });
    const [draft] = await tx
      .insert(chartVersions)
      .values({ chartId: chart!.id, version: DRAFT_VERSION, appVersion: meta.appVersion ?? null, status: "draft", metadata: meta as Record<string, unknown>, valuesYaml: scaffold.valuesYaml })
      .returning({ id: chartVersions.id });
    await tx.insert(chartFiles).values(
      [{ path: "Chart.yaml", content: scaffold.chartYaml }, ...scaffold.files].map((f) => ({ chartVersionId: draft!.id, path: f.path, role: fileRole(f.path), content: f.content })),
    );
    return { chartId: chart!.id, draftId: draft!.id };
  });
}

export async function saveDraftFile(db: Db, orgId: OrgId, draftId: string, path: string, content: string): Promise<void> {
  const draft = await loadDraft(db, orgId, draftId);
  if (!PATH.test(path) || path.split("/").includes("..") || path.length > 255) throw new DomainError("INVALID_CHART", `Not a valid file path: ${path}`, { problems: [] });
  if (path.startsWith("charts/")) throw new DomainError("INVALID_CHART", "Subcharts under charts/ can't be edited here yet", { problems: [] });
  if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new DomainError("INVALID_CHART", `${path} is larger than 1 MiB`, { problems: [] });

  if (path === "values.yaml") {
    await db.update(chartVersions).set({ valuesYaml: content }).where(eq(chartVersions.id, draftId));
    return;
  }
  await db.transaction(async (tx) => {
    const [existing] = await tx.select({ id: chartFiles.id }).from(chartFiles).where(and(eq(chartFiles.chartVersionId, draftId), eq(chartFiles.path, path)));
    if (existing) {
      await tx.update(chartFiles).set({ content }).where(eq(chartFiles.id, existing.id));
    } else {
      const count = (await tx.select({ id: chartFiles.id }).from(chartFiles).where(eq(chartFiles.chartVersionId, draftId))).length;
      if (count >= MAX_FILES) throw new DomainError("INVALID_CHART", `A chart can have at most ${MAX_FILES} files`, { problems: [] });
      await tx.insert(chartFiles).values({ chartVersionId: draftId, path, role: fileRole(path), content });
    }
    if (path === "Chart.yaml") {
      // Keep the version's metadata in step when Chart.yaml is valid; lint reports it when it isn't.
      const parsed = parseChartYaml(content);
      if (parsed.chart) {
        await tx.update(chartVersions).set({ metadata: parsed.chart as Record<string, unknown>, appVersion: parsed.chart.appVersion ?? null }).where(eq(chartVersions.id, draftId));
        await tx.update(charts).set({ description: parsed.chart.description ?? null }).where(eq(charts.id, draft.chartId));
      }
    }
  });
}

export async function deleteDraftFile(db: Db, orgId: OrgId, draftId: string, path: string): Promise<void> {
  await loadDraft(db, orgId, draftId);
  if (path === "Chart.yaml" || path === "values.yaml") throw new DomainError("INVALID_CHART", `${path} can't be deleted`, { problems: [] });
  await db.delete(chartFiles).where(and(eq(chartFiles.chartVersionId, draftId), eq(chartFiles.path, path)));
}

export const DISCARD_DELETES_CHART = "This chart was never published, so discarding its only draft deletes the chart: that needs the owner or admin role";

/**
 * Throw a draft away. A chart that was never published goes away with its only draft, unless
 * `mayDeleteChart` is false (a member: then nothing changes and CONFLICT says why).
 */
export async function discardDraft(db: Db, orgId: OrgId, draftId: string, opts: { mayDeleteChart?: boolean } = {}): Promise<{ chartDeleted: boolean }> {
  const draft = await loadDraft(db, orgId, draftId);
  return db.transaction(async (tx) => {
    const [other] = await tx
      .select({ id: chartVersions.id })
      .from(chartVersions)
      .where(and(eq(chartVersions.chartId, draft.chartId), ne(chartVersions.id, draftId)))
      .limit(1);
    if (!other && opts.mayDeleteChart === false) throw new DomainError("CONFLICT", DISCARD_DELETES_CHART);
    await tx.delete(chartVersions).where(eq(chartVersions.id, draftId));
    if (!other) await tx.delete(charts).where(eq(charts.id, draft.chartId));
    return { chartDeleted: !other };
  });
}

/** Start a draft from a published version (default: the newest). One draft per chart. */
export async function newDraft(db: Db, orgId: OrgId, chartId: string, fromVersionId?: string): Promise<{ draftId: string }> {
  const [chart] = await db
    .select({ id: charts.id, sourceId: charts.sourceId })
    .from(charts)
    .where(and(eq(charts.id, chartId), eq(charts.organizationId, orgId)));
  if (!chart) throw new DomainError("NOT_FOUND", "Chart not found");
  if (chart.sourceId) throw new DomainError("CONFLICT", "Imported charts are read-only; copy it into a new authored chart instead");
  const [existing] = await db.select({ id: chartVersions.id }).from(chartVersions).where(and(eq(chartVersions.chartId, chartId), eq(chartVersions.status, "draft")));
  if (existing) return { draftId: existing.id };

  const fromId = fromVersionId ?? (await latestPublished(db, chartId))?.id;
  if (!fromId) throw new DomainError("NOT_FOUND", "No published version to start from");
  const [from] = await db.select().from(chartVersions).where(and(eq(chartVersions.id, fromId), eq(chartVersions.chartId, chartId)));
  if (!from) throw new DomainError("NOT_FOUND", "Version not found");
  return db.transaction(async (tx) => {
    const [draft] = await tx
      .insert(chartVersions)
      .values({ chartId, version: DRAFT_VERSION, appVersion: from.appVersion, status: "draft", metadata: from.metadata, valuesYaml: from.valuesYaml })
      .returning({ id: chartVersions.id });
    const files = await tx.select({ path: chartFiles.path, role: chartFiles.role, content: chartFiles.content }).from(chartFiles).where(eq(chartFiles.chartVersionId, from.id));
    if (files.length) await tx.insert(chartFiles).values(files.map((f) => ({ ...f, chartVersionId: draft!.id })));
    return { draftId: draft!.id };
  });
}

/** Everything the editor needs in one call: the draft's files with contents (values.yaml included) and the version history. */
export async function getDraft(db: Db, orgId: OrgId, draftId: string) {
  const draft = await loadDraft(db, orgId, draftId);
  const files = await draftFiles(db, draftId);
  const history = await db
    .select({ id: chartVersions.id, version: chartVersions.version, createdAt: chartVersions.createdAt })
    .from(chartVersions)
    .where(and(eq(chartVersions.chartId, draft.chartId), ne(chartVersions.status, "draft")));
  return {
    draftId,
    chartId: draft.chartId,
    chartName: draft.name,
    files: [{ path: "values.yaml", role: "values", content: draft.valuesYaml }, ...files].sort((a, b) => a.path.localeCompare(b.path)),
    history: history
      .sort((a, b) => {
        const x = parseSemVer(a.version);
        const y = parseSemVer(b.version);
        return x && y ? compareSemVer(y, x) : 0;
      })
      .map((h) => ({ id: h.id, version: h.version, createdAt: h.createdAt.toISOString() })),
  };
}

// ---------------------------------------------------------------------------
// Lint

/** source: what found it — Charthouse's own checks (default), the values schema, or helm lint (draft renders). */
export type LintProblem = { path: string; severity: "error" | "warning"; message: string; line?: number; source?: "schema" | "helm" };

/**
 * values.yaml against values.schema.json, as Helm validates it on install (an error fails the install, so
 * it blocks publish). Problems name the value by path and point at its line.
 */
export function valuesSchemaProblems(valuesYaml: string, schemaJson: string | undefined): LintProblem[] {
  if (schemaJson === undefined) return [];
  const compiled = compileValuesSchema(schemaJson);
  if ("error" in compiled) return [{ path: "values.schema.json", severity: "error", message: compiled.error, source: "schema" }];
  const out: LintProblem[] = compiled.warning ? [{ path: "values.schema.json", severity: "warning", message: compiled.warning, source: "schema" }] : [];
  let values: unknown;
  try {
    values = parse(valuesYaml) ?? {};
  } catch {
    return out; // the YAML error is reported on its own
  }
  for (const e of compiled.validate(values as Record<string, unknown>)) {
    const line = valuesLine(valuesYaml, e.pointer);
    out.push({ path: "values.yaml", severity: "error", message: `${pointerToPath(e.pointer)}: ${e.message}`, ...(line ? { line } : {}), source: "schema" });
  }
  return out;
}

export async function lintDraft(db: Db, orgId: OrgId, draftId: string): Promise<LintProblem[]> {
  const draft = await loadDraft(db, orgId, draftId);
  const files = await draftFiles(db, draftId);
  const problems: LintProblem[] = [];

  const chartYaml = files.find((f) => f.path === "Chart.yaml");
  if (!chartYaml) problems.push({ path: "Chart.yaml", severity: "error", message: "Chart.yaml is missing" });
  else {
    const parsed = parseChartYaml(chartYaml.content);
    for (const p of parsed.problems) problems.push({ path: "Chart.yaml", severity: "error", message: `${p.field ? `${p.field}: ` : ""}${p.message}` });
    if (parsed.chart && parsed.chart.name !== draft.name) problems.push({ path: "Chart.yaml", severity: "error", message: `name must stay "${draft.name}"` });
  }

  const yamlError = (path: string, source: string) => {
    const doc = parseDocument(source);
    for (const e of doc.errors) problems.push({ path, severity: "error", message: e.message.split("\n")[0]!, line: e.linePos?.[0]?.line });
  };
  yamlError("values.yaml", draft.valuesYaml);

  problems.push(...valuesSchemaProblems(draft.valuesYaml, files.find((f) => f.path === "values.schema.json")?.content));

  for (const f of files) {
    if (f.path === "values.schema.json") {
      // checked above
    } else if (f.role === "crd") {
      for (const e of extractCrds(f.content).errors) problems.push({ path: f.path, severity: "error", message: e });
    } else if (f.role === "template" || f.role === "helper" || f.role === "notes") {
      const opens = (f.content.match(/\{\{/g) ?? []).length;
      const closes = (f.content.match(/\}\}/g) ?? []).length;
      if (opens !== closes) problems.push({ path: f.path, severity: "error", message: `Unbalanced template braces: ${opens} "{{" vs ${closes} "}}"` });
      for (const e of extractTemplatedCrds(f.content).errors) problems.push({ path: f.path, severity: "warning", message: e });
    } else if (/\.ya?ml$/.test(f.path) && f.role !== "chart") {
      yamlError(f.path, f.content);
    }
  }
  if (!files.some((f) => f.role === "template" || f.role === "helper")) problems.push({ path: "templates/", severity: "warning", message: "The chart has no templates" });
  return problems;
}

// ---------------------------------------------------------------------------
// What changed since the last published version, and the bump it suggests

function leafPaths(v: unknown, prefix = ""): string[] {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const entries = Object.entries(v as Record<string, unknown>);
    return entries.length ? entries.flatMap(([k, x]) => leafPaths(x, prefix ? `${prefix}.${k}` : k)) : [prefix];
  }
  return prefix ? [prefix] : [];
}

function draftCrds(files: { role: string; content: string }[]): Crd[] {
  const out = new Map<string, Crd>();
  for (const f of files) {
    const found = f.role === "crd" ? extractCrds(f.content).crds : f.role === "template" ? extractTemplatedCrds(f.content).crds : [];
    for (const c of found) if (!out.has(c.name)) out.set(c.name, c);
  }
  return [...out.values()];
}

const RANK: Record<CrdChangeSeverity, number> = { safe: 0, warning: 1, breaking: 2 };

export async function draftChanges(db: Db, orgId: OrgId, draftId: string) {
  const draft = await loadDraft(db, orgId, draftId);
  const files = await draftFiles(db, draftId);
  const base = await latestPublished(db, draft.chartId);
  if (!base) return { comparedTo: null, nextVersion: "0.1.0", suggestedBump: null as Bump | null, reasons: ["First version of this chart: it publishes as 0.1.0"], files: { added: [], removed: [], changed: [] }, crdSeverity: null as CrdChangeSeverity | null };

  const baseFiles = await db.select({ path: chartFiles.path, content: chartFiles.content }).from(chartFiles).where(eq(chartFiles.chartVersionId, base.id));
  const baseMap = new Map(baseFiles.map((f) => [f.path, f.content]));
  const draftMap = new Map(files.map((f) => [f.path, f.content]));
  const added = [...draftMap.keys()].filter((p) => !baseMap.has(p));
  const removed = [...baseMap.keys()].filter((p) => !draftMap.has(p));
  const changed = [...draftMap.keys()].filter((p) => baseMap.has(p) && baseMap.get(p) !== draftMap.get(p) && p !== "Chart.yaml");
  if (base.valuesYaml !== draft.valuesYaml) changed.push("values.yaml");

  const reasons: string[] = [];
  let bump: Bump | null = null;
  const raise = (b: Bump, why: string) => {
    reasons.push(why);
    if (!bump || (b === "major" ? 3 : b === "minor" ? 2 : 1) > (bump === "major" ? 3 : bump === "minor" ? 2 : 1)) bump = b;
  };

  // Values: removed keys break consumers' overrides; new keys are features.
  let baseKeys: string[] = [];
  let draftKeys: string[] = [];
  try {
    baseKeys = leafPaths(parse(base.valuesYaml));
    draftKeys = leafPaths(parse(draft.valuesYaml));
  } catch {
    // lint reports broken YAML
  }
  const removedKeys = baseKeys.filter((k) => !draftKeys.includes(k));
  const addedKeys = draftKeys.filter((k) => !baseKeys.includes(k));
  if (removedKeys.length) raise("major", `values removed: ${removedKeys.slice(0, 3).join(", ")}${removedKeys.length > 3 ? "…" : ""}`);
  if (addedKeys.length) raise("minor", `values added: ${addedKeys.slice(0, 3).join(", ")}${addedKeys.length > 3 ? "…" : ""}`);

  // CRDs: graded the same way as imports.
  const baseRevs = await db
    .select({ name: crds.name, manifest: crdRevisions.manifest })
    .from(crdRevisions)
    .innerJoin(crds, eq(crds.id, crdRevisions.crdId))
    .where(eq(crdRevisions.chartVersionId, base.id));
  const baseCrds = new Map(baseRevs.map((r) => [r.name, toCrd(parse(r.manifest))]));
  let crdSeverity: CrdChangeSeverity | null = null;
  for (const c of draftCrds(files)) {
    const before = baseCrds.get(c.name) ?? null;
    const s = before ? diffCrd(before, c).severity : "safe";
    const changedCrd = !before || diffCrd(before, c).changes.length > 0;
    if (changedCrd && (!crdSeverity || RANK[s] > RANK[crdSeverity])) crdSeverity = s;
  }
  if (crdSeverity === "breaking") raise("major", "a CRD has breaking changes");
  else if (crdSeverity) raise("minor", "CRDs changed");

  if (added.length || removed.length) raise("minor", `files ${[added.length && `added: ${added.length}`, removed.length && `removed: ${removed.length}`].filter(Boolean).join(", ")}`);
  if (changed.length && !bump) raise("patch", `${changed.length} file${changed.length === 1 ? "" : "s"} changed`);

  return {
    comparedTo: base.version,
    nextVersion: bump ? bumpSemVer(base.version, bump) : base.version,
    suggestedBump: bump as Bump | null,
    reasons: reasons.length ? reasons : ["No changes since the last published version"],
    files: { added, removed, changed },
    crdSeverity,
  };
}

// ---------------------------------------------------------------------------
// Publish

export type PublishResult = { chartVersionId: string; version: string; notes: string[] };

/**
 * Freeze the draft as the next version. Gates, in order: Charthouse's lint (Chart.yaml, YAML, values
 * against values.schema.json), then, with the sandboxed renderer configured, `helm lint` and a render
 * with the chart's defaults (draft-checks.ts publishGate). Errors block with INVALID_CHART. Without a
 * renderer (or with it unavailable), publish proceeds and `notes` says what wasn't checked, as rollout
 * plans do.
 */
export async function publishDraft(db: Db, orgId: OrgId, blobs: BlobStore, draftId: string, bump: Bump, opts: { renderer?: RendererDeps | null } = {}): Promise<PublishResult> {
  const draft = await loadDraft(db, orgId, draftId);
  const errors = (await lintDraft(db, orgId, draftId)).filter((p) => p.severity === "error");
  if (errors.length) throw new DomainError("INVALID_CHART", "Fix the lint errors before publishing", { problems: errors.map((e) => ({ field: e.path, message: e.message })) });

  const base = await latestPublished(db, draft.chartId);
  const version = base ? bumpSemVer(base.version, bump) : "0.1.0";
  const files = await draftFiles(db, draftId);

  // Package and read it back like any upload: limits, CRD extraction, Chart.yaml checks.
  const { bytes, chartYaml, archive } = await packageDraft(draft, files, version);
  const notes = await publishGate(opts.renderer, { chart: draft.name, archive: bytes, valuesYaml: draft.valuesYaml });
  await blobs.put(archive.digest, bytes, "application/gzip");

  return db.transaction(async (tx) => {
    const [clash] = await tx.select({ id: chartVersions.id }).from(chartVersions).where(and(eq(chartVersions.chartId, draft.chartId), eq(chartVersions.version, version)));
    if (clash) throw new DomainError("CONFLICT", `${draft.name} ${version} already exists`);
    await tx
      .update(chartVersions)
      .set({ version, status: "published", metadata: { ...archive.chart, subcharts: archive.subcharts } as Record<string, unknown>, appVersion: archive.chart.appVersion ?? null, digest: archive.digest })
      .where(eq(chartVersions.id, draftId));
    await tx.update(chartFiles).set({ content: chartYaml }).where(and(eq(chartFiles.chartVersionId, draftId), eq(chartFiles.path, "Chart.yaml")));
    await tx.update(charts).set({ description: archive.chart.description ?? null }).where(eq(charts.id, draft.chartId));
    await recordCrdRevisions(tx as unknown as Db, orgId, draft.chartId, draftId, version, archive.crds);
    return { chartVersionId: draftId, version, notes };
  });
}
