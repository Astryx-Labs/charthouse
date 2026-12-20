/**
 * Rendered checks on a rollout plan (rules in core/rendered and core/object-diff). For every target
 * cluster, the release is rendered by the sandboxed renderer as it runs now and as it will run after,
 * each with that version's defaults plus the cluster's values layers, against the cluster's Capabilities
 * (kube version, served API group/versions). Then:
 *
 *   - removed APIs: an apiVersion the cluster's Kubernetes version no longer serves holds the cluster;
 *     still-served deprecated ones are listed;
 *   - not served: an apiVersion the cluster's agent says it doesn't serve holds it (agents that report
 *     API resources only);
 *   - ownership conflicts: another release on the cluster whose last render has the same
 *     kind/namespace/name holds it;
 *   - dependencies: a kind whose CRD another catalog chart ships, missing on the cluster, holds it;
 *   - the object diff (now vs. after) is attached to the target.
 *
 * Rendering problems never block a plan by themselves: not configured, renderer unavailable, or the
 * running version not in the catalog become notes. A target version that fails to render (Helm would
 * fail too) holds the cluster.
 */
import { diffObjects, describeObjectDiff, type ObjectDiff } from "@charthouse/core/object-diff";
import { chartDependencies, groupVersion, ownershipConflicts, removedApis, unservedApis, type CatalogCrd, type RenderedObject } from "@charthouse/core/rendered";
import { applicableLayers, mergeValues, type Values } from "@charthouse/core/values";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray } from "drizzle-orm";
import { parse } from "yaml";

import { renderChartVersion, rendererConfigured, NOT_CONFIGURED, type Capabilities, type CachedRender, type RendererDeps } from "./render";
import type { OrgId } from "./scope";
import { listLayers, parseLayer } from "./values";
import { releaseKey } from "./release-key";

const { clusters, observedCrds, observedReleases, clusterApiResources, renderedReleases, renderCache, chartVersions, charts, crds, crdRevisions } = schema;

/** Object diffs kept in full for this many targets per plan; later targets keep counts only. */
const MAX_FULL_DIFFS = 20;

export type TargetObjectDiff = (ObjectDiff & { status: "ok" }) | { status: "not_configured" | "failed" | "unavailable"; message: string };

export type RenderedClusterCheck = {
  clusterId: string;
  name: string;
  status: "ok" | "held" | "not_rendered";
  rendered: number;
  removedApis: { apiVersion: string; kind: string; name: string; removedIn: string; replacement: string | null; removed: boolean }[];
  unservedApis: { apiVersion: string; kind: string; name: string }[];
  conflicts: { kind: string; namespace: string | null; name: string; release: string }[];
  dependencies: { chart: string; crd: string; apiVersion: string; kind: string; installed: boolean }[];
  errors: string[];
  holds: string[];
};
export type RenderedChecks = { configured: boolean; message: string | null; clusters: RenderedClusterCheck[] };

/** What applyRenderedChecks needs of a plan (rollouts.ts Plan satisfies it). */
export type PlanLike = {
  chart: { id: string; name: string };
  toVersion: { id: string; version: string };
  targets: { clusterId: string; name: string; fromVersion: string | null; release: { name: string; namespace: string }; wave: number; objectDiff?: TargetObjectDiff }[];
  excluded: { clusterId: string; name: string; fromVersion: string | null; reason: string; blocked: boolean }[];
  waves: { n: number; clusterIds: string[] }[];
  notes: string[];
  renderedChecks?: RenderedChecks;
};

// ---------------------------------------------------------------------------
// Facts

/** Per cluster: kube version, and the API group/versions it serves (agent report), else its CRDs' served versions. */
export async function clusterCapabilities(db: Db, clusterIds: string[]): Promise<Map<string, Capabilities & { served: string[] | null; name: string }>> {
  const out = new Map<string, Capabilities & { served: string[] | null; name: string }>();
  if (!clusterIds.length) return out;
  const rows = await db.select({ id: clusters.id, name: clusters.name, kubeVersion: clusters.kubeVersion }).from(clusters).where(inArray(clusters.id, clusterIds));
  const api = await db.select().from(clusterApiResources).where(inArray(clusterApiResources.clusterId, clusterIds));
  const live = await db.select({ clusterId: observedCrds.clusterId, group: observedCrds.group, kind: observedCrds.kind, served: observedCrds.servedVersions }).from(observedCrds).where(inArray(observedCrds.clusterId, clusterIds));
  for (const c of rows) {
    const served = api.find((a) => a.clusterId === c.id)?.groupVersions ?? null;
    const fromCrds = live.filter((l) => l.clusterId === c.id).flatMap((l) => l.served.flatMap((v) => [`${l.group}/${v}`, `${l.group}/${v}/${l.kind}`]));
    out.set(c.id, { name: c.name, kubeVersion: c.kubeVersion, served, apiVersions: [...new Set([...(served ?? []), ...fromCrds])].sort() });
  }
  return out;
}

/** CRDs in the organization's catalog and the charts that ship them (any version). */
export async function catalogCrds(db: Db, orgId: OrgId): Promise<CatalogCrd[]> {
  const rows = await db
    .selectDistinct({ name: crds.name, group: crds.group, kind: crds.kind, chart: charts.name, served: crdRevisions.servedVersions })
    .from(crds)
    .innerJoin(crdRevisions, eq(crdRevisions.crdId, crds.id))
    .innerJoin(chartVersions, eq(chartVersions.id, crdRevisions.chartVersionId))
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(eq(crds.organizationId, orgId));
  const byName = new Map<string, { name: string; group: string; kind: string; versions: Set<string>; charts: Set<string> }>();
  for (const r of rows) {
    let e = byName.get(r.name);
    if (!e) byName.set(r.name, (e = { name: r.name, group: r.group, kind: r.kind, versions: new Set(), charts: new Set() }));
    for (const v of r.served) e.versions.add(v);
    e.charts.add(r.chart);
  }
  return [...byName.values()].map((e) => ({ name: e.name, group: e.group, kind: e.kind, versions: [...e.versions], charts: [...e.charts].sort() }));
}

/** Other releases on the cluster and their last render: the one of the version they run, else the newest. */
async function otherReleaseRenders(db: Db, clusterId: string, except: { namespace: string; name: string }) {
  const rows = await db
    .select({ namespace: renderedReleases.namespace, name: renderedReleases.name, version: chartVersions.version, running: observedReleases.version, at: renderedReleases.renderedAt, manifests: renderCache.manifests })
    .from(renderedReleases)
    .innerJoin(chartVersions, eq(chartVersions.id, renderedReleases.chartVersionId))
    .innerJoin(renderCache, eq(renderCache.id, renderedReleases.renderId))
    .innerJoin(observedReleases, and(eq(observedReleases.clusterId, renderedReleases.clusterId), eq(releaseKey.namespace, renderedReleases.namespace), eq(releaseKey.name, renderedReleases.name)))
    .where(eq(renderedReleases.clusterId, clusterId));
  const best = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    if (r.namespace === except.namespace && r.name === except.name) continue;
    const k = `${r.namespace}/${r.name}`;
    const cur = best.get(k);
    const score = (x: (typeof rows)[number]) => (x.version === x.running ? 1 : 0);
    if (!cur || score(r) > score(cur) || (score(r) === score(cur) && r.at > cur.at)) best.set(k, r);
  }
  return [...best.values()].map((r) => ({ release: { namespace: r.namespace, name: r.name }, objects: r.manifests }));
}

const defaultsOf = (yaml: string | undefined): Values => {
  try {
    return (yaml ? (parse(yaml) as Values) : null) ?? {};
  } catch {
    return {};
  }
};

// ---------------------------------------------------------------------------
// The checks

function holdTargets(plan: PlanLike, held: Map<string, string>) {
  if (!held.size) return;
  for (const t of plan.targets.filter((x) => held.has(x.clusterId))) plan.excluded.push({ clusterId: t.clusterId, name: t.name, fromVersion: t.fromVersion, reason: held.get(t.clusterId)!, blocked: true });
  plan.targets = plan.targets.filter((t) => !held.has(t.clusterId));
  const kept = plan.waves.map((w) => ({ ...w, clusterIds: w.clusterIds.filter((id) => !held.has(id)) })).filter((w) => w.clusterIds.length);
  const renumber = new Map(kept.map((w, i) => [w.n, i + 1]));
  plan.waves = kept.map((w, i) => ({ ...w, n: i + 1 }));
  plan.targets = plan.targets.map((t) => ({ ...t, wave: renumber.get(t.wave)! }));
}

const objectName = (o: RenderedObject) => (o.namespace ? `${o.namespace}/${o.name}` : o.name);

/**
 * Render every target now and after, run the rendered checks, attach object diffs, and hold the clusters
 * the checks fail (in place, waves renumbered). Sets `plan.renderedChecks`.
 */
export async function applyRenderedChecks(db: Db, orgId: OrgId, plan: PlanLike, deps: RendererDeps | null | undefined): Promise<void> {
  if (!rendererConfigured(deps)) {
    plan.renderedChecks = { configured: false, message: NOT_CONFIGURED, clusters: [] };
    return;
  }
  if (!plan.targets.length) {
    plan.renderedChecks = { configured: true, message: null, clusters: [] };
    return;
  }
  const versions = await db.select({ id: chartVersions.id, version: chartVersions.version, valuesYaml: chartVersions.valuesYaml }).from(chartVersions).where(eq(chartVersions.chartId, plan.chart.id));
  const to = versions.find((v) => v.id === plan.toVersion.id)!;
  const byVersion = new Map(versions.map((v) => [v.version, v]));
  const layers = await listLayers(db, orgId, plan.chart.id);
  const clusterRows = await db.select({ id: clusters.id, name: clusters.name, environment: clusters.environment, labels: clusters.labels }).from(clusters).where(inArray(clusters.id, plan.targets.map((t) => t.clusterId)));
  const caps = await clusterCapabilities(db, plan.targets.map((t) => t.clusterId));
  const catalog = await catalogCrds(db, orgId);
  const own = new Set(catalog.filter((c) => c.charts.includes(plan.chart.name)).map((c) => `${c.group}\u0000${c.kind}`));
  const live = await db.select({ clusterId: observedCrds.clusterId, name: observedCrds.name, served: observedCrds.servedVersions }).from(observedCrds).where(inArray(observedCrds.clusterId, plan.targets.map((t) => t.clusterId)));
  const memo = new Map<string, Promise<CachedRender>>();

  const checks: RenderedClusterCheck[] = [];
  const held = new Map<string, string>();
  let unavailable = 0;
  let fullDiffs = 0;
  for (const t of plan.targets) {
    const c = clusterRows.find((x) => x.id === t.clusterId)!;
    const cap = caps.get(t.clusterId)!;
    const capabilities = { kubeVersion: cap.kubeVersion, apiVersions: cap.apiVersions };
    const overrides = applicableLayers(layers, { id: c.id, name: c.name, environment: c.environment, labels: c.labels }).reduce<Values>((acc, l) => mergeValues(acc, parseLayer(l.valuesYaml)), {});
    const check: RenderedClusterCheck = { clusterId: t.clusterId, name: t.name, status: "ok", rendered: 0, removedApis: [], unservedApis: [], conflicts: [], dependencies: [], errors: [], holds: [] };
    checks.push(check);

    const after = await renderChartVersion(db, orgId, deps, { chartVersionId: to.id, release: t.release, values: mergeValues(defaultsOf(to.valuesYaml), overrides), capabilities }, memo);
    // A new install (fromVersion null) has nothing rendered before: every object is added.
    const fromRow = t.fromVersion === null ? undefined : byVersion.get(t.fromVersion);
    const before = fromRow ? await renderChartVersion(db, orgId, deps, { chartVersionId: fromRow.id, release: t.release, values: mergeValues(defaultsOf(fromRow.valuesYaml), overrides), capabilities, record: { clusterId: t.clusterId } }, memo) : null;

    // Object diff: never blocks.
    if (after.status !== "ok") t.objectDiff = { status: after.status === "not_configured" ? "not_configured" : after.reason === "chart" ? "failed" : "unavailable", message: after.status === "not_configured" ? after.message : after.errors.join("; ") };
    else if (t.fromVersion === null) {
      if (!after.objects) t.objectDiff = { status: "unavailable", message: "rendered output too large to diff" };
      else {
        const d = diffObjects([], after.objects, t.release.namespace);
        t.objectDiff = { status: "ok", ...d, objects: fullDiffs++ < MAX_FULL_DIFFS ? d.objects : [] };
      }
    } else if (!before) t.objectDiff = { status: "unavailable", message: `${t.fromVersion} isn't in the catalog, so it can't be rendered` };
    else if (before.status !== "ok") t.objectDiff = { status: before.status === "not_configured" ? "not_configured" : before.reason === "chart" ? "failed" : "unavailable", message: before.status === "not_configured" ? before.message : `${t.fromVersion}: ${before.errors.join("; ")}` };
    else if (!after.objects || !before.objects) t.objectDiff = { status: "unavailable", message: "rendered output too large to diff" };
    else {
      const d = diffObjects(before.objects, after.objects, t.release.namespace);
      t.objectDiff = { status: "ok", ...d, objects: fullDiffs++ < MAX_FULL_DIFFS ? d.objects : [] };
    }

    if (after.status !== "ok") {
      check.status = "not_rendered";
      if (after.status === "failed") check.errors = after.errors;
      if (after.status === "failed" && after.reason === "chart") {
        const why = `${plan.chart.name} ${plan.toVersion.version} doesn't render with this cluster's values (${after.errors[0]?.split("\n")[0] ?? "helm template failed"})`;
        check.holds.push(why);
        check.status = "held";
        held.set(t.clusterId, why);
      } else unavailable++;
      continue;
    }
    check.rendered = after.manifests.length;
    const objects = after.manifests;

    for (const f of removedApis(objects, cap.kubeVersion)) {
      check.removedApis.push({ apiVersion: f.object.apiVersion, kind: f.object.kind, name: objectName(f.object), removedIn: f.removedIn, replacement: f.replacement, removed: f.removed });
    }
    const removedHere = check.removedApis.filter((r) => r.removed);
    if (removedHere.length) {
      const r = removedHere[0]!;
      check.holds.push(`renders ${r.kind} ${r.name} as ${r.apiVersion}, removed in Kubernetes ${r.removedIn}; ${t.name} runs ${cap.kubeVersion}${r.replacement ? ` (use ${r.replacement})` : ""}${removedHere.length > 1 ? `, and ${removedHere.length - 1} more removed APIs` : ""}`);
    }

    const flagged = new Set(check.removedApis.filter((r) => r.removed).map((r) => r.apiVersion));
    const unserved = unservedApis(objects, cap.served).filter((o) => !flagged.has(o.apiVersion) && !own.has(`${groupVersion(o.apiVersion).group}\u0000${o.kind}`));
    check.unservedApis = unserved.map((o) => ({ apiVersion: o.apiVersion, kind: o.kind, name: objectName(o) }));
    if (unserved.length) check.holds.push(`renders ${[...new Set(unserved.map((o) => `${o.kind} (${o.apiVersion})`))].join(", ")}, which ${t.name} doesn't serve`);

    const others = await otherReleaseRenders(db, t.clusterId, t.release);
    const self = `${t.release.namespace}/${t.release.name}`;
    for (const x of ownershipConflicts([{ release: t.release, objects }, ...others])) {
      const other = x.releases.find((r) => `${r.namespace}/${r.name}` !== self);
      if (!other || !x.releases.some((r) => `${r.namespace}/${r.name}` === self)) continue;
      check.conflicts.push({ kind: x.kind, namespace: x.namespace, name: x.name, release: `${other.namespace}/${other.name}` });
    }
    if (check.conflicts.length) {
      const x = check.conflicts[0]!;
      check.holds.push(`${x.kind} ${x.namespace ? `${x.namespace}/` : ""}${x.name} is already rendered by release ${x.release}${check.conflicts.length > 1 ? ` (and ${check.conflicts.length - 1} more objects)` : ""}: Helm refuses to install over another release's objects`);
    }

    for (const dep of chartDependencies(plan.chart.name, objects, catalog)) {
      const { version } = groupVersion(dep.apiVersion);
      const installed = live.some((l) => l.clusterId === t.clusterId && l.name === dep.crd && l.served.includes(version));
      check.dependencies.push({ chart: dep.chart, crd: dep.crd, apiVersion: dep.apiVersion, kind: dep.kind, installed });
    }
    // One CRD can be shipped by several charts: missing means none of them installed it.
    const missing = [...new Map(check.dependencies.filter((d) => !d.installed).map((d) => [`${d.apiVersion}/${d.kind}`, d])).values()];
    for (const d of missing) {
      const shippers = [...new Set(check.dependencies.filter((x) => x.apiVersion === d.apiVersion && x.kind === d.kind).map((x) => x.chart))].join(" or ");
      check.holds.push(`${plan.chart.name} renders ${d.kind} (${d.apiVersion}): ${shippers} must be installed first; ${t.name} doesn't run it`);
    }

    if (check.holds.length) {
      check.status = "held";
      held.set(t.clusterId, `rendered check: ${check.holds.join("; ")}`);
    }
  }

  holdTargets(plan, held);
  const deprecated = checks.flatMap((c) => c.removedApis.filter((r) => !r.removed).map((r) => `${r.kind} ${r.apiVersion} (removed in ${r.removedIn})`));
  if (deprecated.length) plan.notes.push(`Renders deprecated APIs that later Kubernetes versions remove: ${[...new Set(deprecated)].slice(0, 5).join(", ")}.`);
  if (unavailable) plan.notes.push(`Rendered checks couldn't run for ${unavailable} cluster${unavailable === 1 ? "" : "s"} (renderer unavailable or over its limits); they aren't held for it.`);
  const diffs = plan.targets.map((t) => t.objectDiff).filter((d): d is ObjectDiff & { status: "ok" } => d?.status === "ok");
  if (diffs.length) {
    const sum = diffs.reduce((a, d) => ({ added: a.added + d.added, removed: a.removed + d.removed, changed: a.changed + d.changed, metadataOnly: a.metadataOnly + d.metadataOnly }), { added: 0, removed: 0, changed: 0, metadataOnly: 0 });
    if (sum.removed) plan.notes.push(`The upgrade removes ${sum.removed} rendered object${sum.removed === 1 ? "" : "s"} across clusters (${describeObjectDiff(sum)}); Helm deletes removed objects on upgrade.`);
  }
  plan.renderedChecks = { configured: true, message: null, clusters: checks };
}
