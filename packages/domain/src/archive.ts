/**
 * Read a packaged Helm chart (`helm package` output: a gzipped tar whose
 * entries all sit under `<chart-name>/`) into memory, with no database.
 *
 * Subcharts are read too, recursively: packaged ones (`charts/<dep>.tgz`) and
 * unpacked ones (`charts/<dep>/...`). Helm installs a subchart's `crds/` along
 * with the parent's (when the subchart is enabled) and never upgrades them
 * either, so their CRDs are tracked like the parent's, tagged with the
 * subchart they came from.
 *
 * Archives are untrusted: every gunzip stops at a byte limit (no gzip bombs),
 * and all nested archives share one file/byte budget and a depth cap.
 */
import { createHash } from "node:crypto";

import { chartFileRole, parseChartYaml, type ChartMetadata, type ChartProblem } from "@charthouse/core/chart";
import { extractCrds, type Crd } from "@charthouse/core/crd";
import { extractTemplatedCrds } from "@charthouse/core/template";
import { parseTar, type ParsedTarFileItem } from "nanotar";

import { DomainError } from "./errors";

export type ArchiveFile = { path: string; role: string; content: string };

/**
 * A CRD plus where it came from: `subchart` null for the chart itself, else
 * the subchart path ("redis", "a/b"); `templated` when it was extracted from a
 * Helm template rather than crds/ (best effort: values-dependent parts are
 * placeholders).
 */
export type ArchiveCrd = Crd & { subchart: string | null; templated: boolean };

export type SubchartInfo = {
  name: string;
  version: string;
  appVersion: string | null;
  /** Where it sits in the parent: `charts/redis-18.0.0.tgz` or `charts/redis`. */
  path: string;
  packaged: boolean;
  /** sha256 of the packaged subchart; null for an unpacked directory. */
  digest: string | null;
  /** The parent's `dependencies[].condition` for it (e.g. `redis.enabled`): Helm skips its CRDs when that's false. */
  condition: string | null;
  crdCount: number;
  subcharts: SubchartInfo[];
};

export type ChartArchive = {
  chart: ChartMetadata;
  /** Chart.yaml as written (comments and key order kept), for export. */
  chartYaml: string;
  valuesYaml: string;
  /** Every file but the chart's own Chart.yaml and values.yaml; subchart files sit under `charts/<name>/`. */
  files: ArchiveFile[];
  subcharts: SubchartInfo[];
  crds: ArchiveCrd[];
  /** sha256 of the archive bytes. */
  digest: string;
  problems: ChartProblem[];
};

/** The largest packaged chart (.tgz) accepted from any source: upload, Helm repo or OCI registry. */
export const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;

/** Hard limits: a chart is text; anything past these is not one. Shared across nested subcharts. */
export const LIMITS = {
  maxFiles: 2000,
  maxFileBytes: 4 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
  /** Archives in one import: the chart plus its packaged subcharts at every level. */
  maxArchives: 64,
  /** Subchart nesting depth below the chart itself. */
  maxDepth: 4,
} as const;

type Entry = { path: string; data: Uint8Array };
type Budget = { files: number; bytes: number; archives: number };
type Tree = {
  chart: ChartMetadata;
  chartYaml: string;
  valuesYaml: string;
  files: ArchiveFile[];
  crds: ArchiveCrd[];
  subcharts: SubchartInfo[];
  problems: ChartProblem[];
};

const decoder = new TextDecoder("utf-8", { fatal: false });
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const invalid = (message: string, problems: ChartProblem[] = []) => new DomainError("INVALID_CHART", message, { problems });

export async function readChartArchive(bytes: Uint8Array): Promise<ChartArchive> {
  const budget: Budget = { files: 0, bytes: 0, archives: 0 };
  const { root, entries } = await untar(bytes, budget);
  const tree = await readTree(entries, root, null, "", 0, budget);
  return {
    chart: tree.chart,
    chartYaml: tree.chartYaml,
    valuesYaml: tree.valuesYaml,
    files: tree.files.sort((a, b) => a.path.localeCompare(b.path)),
    subcharts: tree.subcharts,
    crds: tree.crds,
    digest: sha256(bytes),
    problems: tree.problems,
  };
}

/** gunzip with a hard output cap, so a tiny archive can't expand to gigabytes in memory. */
export async function gunzipLimited(bytes: Uint8Array, limit: number): Promise<Uint8Array> {
  const reader = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        throw invalid(`Archive expands past ${limit} bytes`);
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof DomainError) throw err;
    throw invalid(`Not a gzipped tar archive: ${(err as Error).message}`);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Files an OS adds when packing on a Mac (AppleDouble `._*`, `.DS_Store`,
 * `__MACOSX/`). They aren't part of the chart; a top-level `._<chart>` would
 * otherwise look like a second chart directory.
 */
function isOsMetadata(name: string): boolean {
  const parts = name.split("/");
  const base = parts.at(-1) ?? "";
  return base.startsWith("._") || base === ".DS_Store" || parts[0] === "__MACOSX";
}

/** One gzipped tar → its regular files, relative to the single top-level directory every chart archive has. */
async function untar(bytes: Uint8Array, budget: Budget): Promise<{ root: string; entries: Entry[] }> {
  if (++budget.archives > LIMITS.maxArchives) throw invalid(`More than ${LIMITS.maxArchives} archives (chart plus packaged subcharts)`);
  const tar = await gunzipLimited(bytes, LIMITS.maxTotalBytes);
  let items: ParsedTarFileItem[];
  try {
    items = parseTar(tar);
  } catch (err) {
    throw invalid(`Not a tar archive: ${(err as Error).message}`);
  }
  const regular = items.filter((e) => e.type === "file" && e.data && !isOsMetadata(e.name));
  const roots = new Set(regular.map((e) => e.name.split("/")[0]));
  if (roots.size !== 1) throw invalid("Archive must contain exactly one chart directory");
  const root = [...roots][0]!;
  return { root, entries: regular.map((e) => ({ path: e.name.slice(root.length + 1), data: e.data! })) };
}

/**
 * One chart's files (paths relative to its root) → its metadata, files, CRDs
 * and subcharts. `label` names it for CRD origins (null at the top),
 * `prefix` is where its files sit in the top chart's file list.
 */
async function readTree(entries: Entry[], dirName: string, label: string | null, prefix: string, depth: number, budget: Budget): Promise<Tree> {
  let chartYaml: string | null = null;
  let valuesYaml = "";
  const files: ArchiveFile[] = [];
  const problems: ChartProblem[] = [];
  const packagedSubcharts: Entry[] = [];
  const unpackedSubcharts = new Map<string, Entry[]>();

  for (const entry of entries) {
    const path = entry.path;
    if (!path || path.startsWith("/") || path.split("/").includes("..")) continue;
    const size = entry.data.byteLength;
    if (size > LIMITS.maxFileBytes) throw invalid(`${prefix}${path} is larger than ${LIMITS.maxFileBytes} bytes`);
    if (++budget.files > LIMITS.maxFiles) throw invalid(`Archive has more than ${LIMITS.maxFiles} files`);
    budget.bytes += size;
    if (budget.bytes > LIMITS.maxTotalBytes) throw invalid("Archive is too large once unpacked");

    const role = chartFileRole(path);
    if (role === "subchart") {
      const parts = path.slice("charts/".length).split("/");
      if (parts.length === 1) {
        if (/\.(tgz|tar\.gz)$/.test(parts[0]!)) packagedSubcharts.push(entry);
      } else {
        const dir = parts[0]!;
        const list = unpackedSubcharts.get(dir) ?? [];
        list.push({ path: parts.slice(1).join("/"), data: entry.data });
        unpackedSubcharts.set(dir, list);
      }
      continue;
    }
    const content = decoder.decode(entry.data);
    if (role === "chart") chartYaml = content;
    else if (role === "values") valuesYaml = content;
    else files.push({ path: prefix + path, role, content });
  }

  const at = (field: string) => (prefix ? `${prefix}${field}` : field);
  if (chartYaml === null) throw invalid(`${at("Chart.yaml")} is missing`, [{ field: at("Chart.yaml"), message: "Chart.yaml is missing" }]);
  const parsed = parseChartYaml(chartYaml);
  problems.push(...parsed.problems.map((p) => ({ ...p, field: at(p.field) })));
  if (!parsed.chart) throw invalid(`${at("Chart.yaml")} is invalid`, problems);
  const chart = parsed.chart;
  if (chart.name !== dirName) problems.push({ field: at("name"), message: `Chart name "${chart.name}" differs from its directory "${dirName}"` });

  const crds: ArchiveCrd[] = [];
  for (const file of files.filter((f) => f.role === "crd")) {
    const found = extractCrds(file.content);
    crds.push(...found.crds.map((c) => ({ ...c, subchart: label, templated: false })));
    for (const e of found.errors) problems.push({ field: file.path, message: e });
  }
  // CRDs shipped as templates (cert-manager, Argo CD style), best effort and never rendered.
  // One also in crds/ is tracked from crds/, which Helm installs as written.
  const fromCrdsDir = new Set(crds.map((c) => c.name));
  for (const file of files.filter((f) => f.role === "template")) {
    const found = extractTemplatedCrds(file.content);
    crds.push(...found.crds.filter((c) => !fromCrdsDir.has(c.name)).map((c) => ({ ...c, subchart: label, templated: true })));
    for (const e of found.errors) problems.push({ field: file.path, message: e });
  }

  const subcharts: SubchartInfo[] = [];
  const children: { path: string; packaged: boolean; digest: string | null; load: () => Promise<{ root: string; entries: Entry[] }> }[] = [
    ...packagedSubcharts.map((e) => ({ path: `charts/${e.path.slice("charts/".length)}`, packaged: true, digest: sha256(e.data), load: () => untar(e.data, budget) })),
    ...[...unpackedSubcharts].map(([dir, list]) => ({ path: `charts/${dir}`, packaged: false, digest: null, load: async () => ({ root: dir, entries: list }) })),
  ];
  if (children.length && depth >= LIMITS.maxDepth) {
    problems.push({ field: at("charts/"), message: `Subcharts nested deeper than ${LIMITS.maxDepth} levels were skipped` });
  } else {
    for (const child of children) {
      try {
        const { root, entries: childEntries } = await child.load();
        const childLabel = label ? `${label}/${root}` : root;
        const childPrefix = `${prefix}charts/${root}/`;
        const sub = await readTree(childEntries, root, childLabel, childPrefix, depth + 1, budget);
        const dep = chart.dependencies?.find((d) => (d.alias ?? d.name) === sub.chart.name || d.name === sub.chart.name);
        files.push({ path: `${childPrefix}Chart.yaml`, role: "chart", content: sub.chartYaml });
        if (sub.valuesYaml) files.push({ path: `${childPrefix}values.yaml`, role: "values", content: sub.valuesYaml });
        files.push(...sub.files);
        crds.push(...sub.crds);
        problems.push(...sub.problems);
        subcharts.push({
          name: sub.chart.name,
          version: sub.chart.version,
          appVersion: sub.chart.appVersion ?? null,
          path: child.path,
          packaged: child.packaged,
          digest: child.digest,
          condition: dep?.condition ?? null,
          crdCount: sub.crds.length,
          subcharts: sub.subcharts,
        });
      } catch (err) {
        // A size/count limit hit inside a subchart fails the whole import; a broken subchart is a problem.
        if (err instanceof DomainError && /more than|larger than|too large|expands past/.test(err.message)) throw err;
        problems.push({ field: at(child.path), message: `Subchart could not be read: ${(err as Error).message}` });
      }
    }
  }

  // A CRD shipped twice (parent and subchart, or two subcharts): keep the shallowest, flag it.
  const seen = new Map<string, ArchiveCrd>();
  const unique: ArchiveCrd[] = [];
  for (const crd of crds) {
    const first = seen.get(crd.name);
    if (first) {
      problems.push({ field: crd.name, message: `CRD shipped by both ${first.subchart ?? "the chart"} and ${crd.subchart ?? "the chart"}; tracking the one from ${first.subchart ?? "the chart"}` });
      continue;
    }
    seen.set(crd.name, crd);
    unique.push(crd);
  }

  return { chart, chartYaml, valuesYaml, files, crds: unique, subcharts, problems };
}
