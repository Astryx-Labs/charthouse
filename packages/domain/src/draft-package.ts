/**
 * Loading and packaging an authored chart's draft: shared by authoring.ts (edit, lint, publish) and
 * draft-checks.ts (render and helm lint before publishing). Packaging is the same for a preview and for
 * publish: a .tgz built in memory, read back through the archive reader imports use (limits, Chart.yaml
 * checks), never written to disk.
 */
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, ne } from "drizzle-orm";
import { createTarGzip } from "nanotar";
import { parseDocument } from "yaml";

import { readChartArchive, type ChartArchive } from "./archive";
import { DomainError } from "./errors";
import type { OrgId } from "./scope";

const { charts, chartVersions, chartFiles } = schema;

export type LoadedDraft = Awaited<ReturnType<typeof loadDraft>>;
export type DraftFileRow = { path: string; role: string; content: string };

export async function loadDraft(db: Db, orgId: OrgId, draftId: string) {
  const [row] = await db
    .select({ id: chartVersions.id, chartId: chartVersions.chartId, status: chartVersions.status, valuesYaml: chartVersions.valuesYaml, name: charts.name, sourceId: charts.sourceId })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(chartVersions.id, draftId), eq(charts.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", "Draft not found");
  if (row.status !== "draft") throw new DomainError("CONFLICT", "Only drafts can be edited; published versions are immutable");
  if (row.sourceId) throw new DomainError("CONFLICT", "Imported charts are read-only");
  return row;
}

export async function draftFiles(db: Db, draftId: string): Promise<DraftFileRow[]> {
  return db.select({ path: chartFiles.path, role: chartFiles.role, content: chartFiles.content }).from(chartFiles).where(eq(chartFiles.chartVersionId, draftId)).orderBy(asc(chartFiles.path));
}

/** The newest published (or deprecated) version of a chart, by SemVer. */
export async function latestPublished(db: Db, chartId: string) {
  const rows = await db
    .select({ id: chartVersions.id, version: chartVersions.version, valuesYaml: chartVersions.valuesYaml })
    .from(chartVersions)
    .where(and(eq(chartVersions.chartId, chartId), ne(chartVersions.status, "draft")));
  let best: (typeof rows)[number] | null = null;
  for (const r of rows) {
    const v = parseSemVer(r.version);
    if (v && (!best || compareSemVer(v, parseSemVer(best.version)!) > 0)) best = r;
  }
  return best;
}

/**
 * The draft as a chart archive with `version` written into Chart.yaml (comments and key order kept).
 * Throws INVALID_CHART when the archive reader refuses it (limits, Chart.yaml problems).
 */
export async function packageDraft(draft: { name: string; valuesYaml: string }, files: DraftFileRow[], version: string): Promise<{ bytes: Uint8Array; chartYaml: string; archive: ChartArchive }> {
  const chartFile = files.find((f) => f.path === "Chart.yaml");
  if (!chartFile) throw new DomainError("INVALID_CHART", "Chart.yaml is missing", { problems: [{ field: "Chart.yaml", message: "missing" }] });
  const doc = parseDocument(chartFile.content);
  doc.set("version", version);
  const chartYaml = doc.toString();
  const bytes = await createTarGzip([
    { name: `${draft.name}/Chart.yaml`, data: chartYaml },
    { name: `${draft.name}/values.yaml`, data: draft.valuesYaml },
    ...files.filter((f) => f.path !== "Chart.yaml").map((f) => ({ name: `${draft.name}/${f.path}`, data: f.content })),
  ]);
  const archive = await readChartArchive(bytes);
  return { bytes, chartYaml, archive };
}
