/**
 * Rendering reads for the chart pages: a version's rendered manifests against a cluster's Capabilities,
 * and the derived chart dependency graph. Plus the agent's API resources, stored for rendered checks.
 */
import { chartDependencies, scanTemplateKinds, type CatalogCrd } from "@charthouse/core/rendered";
import type { Values } from "@charthouse/core/values";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, desc, eq, ne } from "drizzle-orm";
import { parse } from "yaml";

import { renderChartVersion, rendererConfigured, NOT_CONFIGURED, type RendererDeps } from "./render";
import { catalogCrds, clusterCapabilities } from "./rendered-checks";
import { chartVersionInOrg, clusterInOrg, type OrgId, type Visible } from "./scope";

export { applyRenderedChecks, type RenderedChecks, type TargetObjectDiff } from "./rendered-checks";
export { renderRelease, renderChartVersion, type RendererDeps } from "./render";

const { clusterApiResources, chartFiles, chartVersions, charts, renderedReleases, renderCache } = schema;

const MAX_API_RESOURCES = 1000;

/** Store the group/versions an agent reported (optional field; older agents send none, and then nothing changes). */
export async function recordApiResources(db: Db, clusterId: string, groupVersions: string[] | undefined): Promise<void> {
  if (!groupVersions) return;
  const list = [...new Set(groupVersions.filter((g) => /^[a-z0-9.-]*\/?[a-z0-9]+$/.test(g)))].sort().slice(0, MAX_API_RESOURCES);
  await db
    .insert(clusterApiResources)
    .values({ clusterId, groupVersions: list })
    .onConflictDoUpdate({ target: clusterApiResources.clusterId, set: { groupVersions: list, reportedAt: new Date() } });
}

/** The version's values.yaml as a map (helm reads it from the chart anyway; passing it keeps the cache key honest). */
async function defaultValues(db: Db, chartVersionId: string): Promise<Values> {
  const [row] = await db.select({ valuesYaml: chartVersions.valuesYaml }).from(chartVersions).where(eq(chartVersions.id, chartVersionId));
  try {
    const v = parse(row?.valuesYaml ?? "") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Values) : {};
  } catch {
    return {};
  }
}

/** A release name for previews: the chart name, made DNS-safe. */
const previewRelease = (chart: string) => ({ name: chart.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 53) || "release", namespace: "default" });

/** The version rendered with its defaults (helm reads values.yaml from the chart), against a cluster's Capabilities when given. */
export async function renderedManifests(db: Db, orgId: OrgId, deps: RendererDeps | null | undefined, input: { chartVersionId: string; clusterId?: string }, visible?: Visible) {
  const version = await chartVersionInOrg(db, orgId, input.chartVersionId);
  const cluster = input.clusterId ? await clusterInOrg(db, orgId, input.clusterId, visible) : null;
  const clusterOut = cluster ? { id: cluster.id, name: cluster.name, kubeVersion: cluster.kubeVersion } : null;
  if (!rendererConfigured(deps)) return { status: "not_configured" as const, message: NOT_CONFIGURED, cluster: clusterOut, manifests: [], errors: [], cached: false };
  const caps = cluster ? (await clusterCapabilities(db, [cluster.id])).get(cluster.id)! : { kubeVersion: null, apiVersions: [] };
  const out = await renderChartVersion(db, orgId, deps, { chartVersionId: version.id, release: previewRelease(version.chart), values: await defaultValues(db, version.id), capabilities: { kubeVersion: caps.kubeVersion, apiVersions: caps.apiVersions } });
  if (out.status === "ok") return { status: "ok" as const, message: null, cluster: clusterOut, manifests: out.manifests, errors: [], cached: out.cached };
  if (out.status === "not_configured") return { status: "not_configured" as const, message: out.message, cluster: clusterOut, manifests: [], errors: [], cached: false };
  return { status: "failed" as const, message: out.reason === "chart" ? "The chart doesn't render with its default values" : "The renderer couldn't render it", cluster: clusterOut, manifests: [], errors: out.errors, cached: false };
}

/** Kinds a chart version uses: from its newest cached render, else literal apiVersion/kind in its templates. */
async function kindsOf(db: Db, chartVersionId: string): Promise<{ source: "rendered" | "templates"; kinds: { apiVersion: string; kind: string }[] }> {
  const [r] = await db
    .select({ manifests: renderCache.manifests })
    .from(renderedReleases)
    .innerJoin(renderCache, eq(renderCache.id, renderedReleases.renderId))
    .where(eq(renderedReleases.chartVersionId, chartVersionId))
    .orderBy(desc(renderedReleases.renderedAt))
    .limit(1);
  if (r) return { source: "rendered", kinds: r.manifests };
  const files = await db.select({ path: chartFiles.path, content: chartFiles.content }).from(chartFiles).where(eq(chartFiles.chartVersionId, chartVersionId));
  return { source: "templates", kinds: files.filter((f) => f.path.startsWith("templates/") && /\.ya?ml$/.test(f.path)).flatMap((f) => scanTemplateKinds(f.content)) };
}

/**
 * The derived dependency graph around one chart version: charts it depends on (it renders kinds whose
 * CRDs they ship) and charts that depend on it (the latest version of each other chart, by its templates
 * or cached renders, uses a CRD this version ships).
 */
export async function chartVersionDependencies(db: Db, orgId: OrgId, chartVersionId: string) {
  const version = await chartVersionInOrg(db, orgId, chartVersionId);
  const catalog: CatalogCrd[] = await catalogCrds(db, orgId);
  const chartIds = new Map((await db.select({ id: charts.id, name: charts.name }).from(charts).where(eq(charts.organizationId, orgId))).map((c) => [c.name, c.id]));
  const mine = await kindsOf(db, chartVersionId);
  const dependsOn = chartDependencies(version.chart, mine.kinds, catalog).map((d) => ({ chart: d.chart, chartId: chartIds.get(d.chart) ?? null, crd: d.crd, apiVersion: d.apiVersion, kind: d.kind }));

  // Reverse edges: other charts' newest published versions.
  const others = await db
    .select({ id: chartVersions.id, chart: charts.name, chartId: charts.id, createdAt: chartVersions.createdAt })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(charts.organizationId, orgId), ne(charts.id, version.chartId), ne(chartVersions.status, "draft")))
    .orderBy(desc(chartVersions.createdAt));
  const newest = new Map<string, (typeof others)[number]>();
  for (const o of others) if (!newest.has(o.chartId)) newest.set(o.chartId, o);
  const usedBy: typeof dependsOn = [];
  const shipped = catalog.filter((c) => c.charts.includes(version.chart));
  if (shipped.length) {
    for (const o of [...newest.values()].slice(0, 200)) {
      const { kinds } = await kindsOf(db, o.id);
      for (const d of chartDependencies(o.chart, kinds, shipped)) if (d.chart === version.chart) usedBy.push({ chart: o.chart, chartId: o.chartId, crd: d.crd, apiVersion: d.apiVersion, kind: d.kind });
    }
  }
  return { source: mine.source, dependsOn, usedBy };
}
