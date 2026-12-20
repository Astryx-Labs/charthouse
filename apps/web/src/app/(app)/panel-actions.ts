"use server";

import type { BlastRadius, ChartDetail, ClusterDetail, CrdDetail, CrdDiff, CrdOnCluster, Driver, EffectiveValues, FleetVulnerability, HealthState, ReleaseTree, RolloutDetail, VersionSecurity } from "@charthouse/contracts";
import { parseChartPanelId, parseCrdPanelId, parseReleasePanelId, parseRolloutPanelId } from "@charthouse/core/panel-stack";

import { errorMessage, isNotFound } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

/*
 * Data for the slide-in detail panels, fetched when a panel opens. Every call goes through the API with the
 * viewer's session (org-scoped there); nothing here is cached or shared between viewers.
 */

type Release = ClusterDetail["releases"][number];

export type ReleasePanelData =
  | {
      ok: true;
      cluster: { id: string; name: string; driver: Driver; environment: string | null; gitopsRepo: string | null };
      /** null: the cluster's latest report doesn't have this release (removed, or renamed). */
      release: Release | null;
      /** Charthouse rollouts that targeted this release, newest first. */
      rollouts: ClusterDetail["rollouts"];
      /** Rollout activity for those rollouts. */
      activity: ClusterDetail["activity"];
      tree: ReleaseTree | null;
      treeError: string | null;
      canManage: boolean;
    }
  | { ok: false; error: string };

/** A release panel: the release from its cluster's detail, its rollouts, and its live objects and images. */
export async function loadReleasePanel(id: string): Promise<ReleasePanelData> {
  const ref = typeof id === "string" ? parseReleasePanelId(id) : null;
  if (!ref) return { ok: false, error: "That release link isn't valid." };
  const client = api();
  try {
    const [c, viewer] = await Promise.all([client.clusters.get({ id: ref.clusterId }), getViewer()]);
    const release = c.releases.find((r) => r.namespace === ref.namespace && r.name === ref.name && r.managedBy === ref.managedBy) ?? null;
    const rollouts = c.rollouts.filter((r) => r.releaseNamespace === ref.namespace && r.releaseName === ref.name);
    const refs = new Set(rollouts.map((r) => r.ref));
    const activity = c.activity.filter((a) => a.rolloutRef && refs.has(a.rolloutRef));
    let tree: ReleaseTree | null = null;
    let treeError: string | null = null;
    if (release) {
      try {
        tree = await client.relations.releaseTree({ clusterId: c.id, namespace: ref.namespace, name: ref.name, managedBy: ref.managedBy });
      } catch (err) {
        // No snapshot from the agent is an empty state, not an error.
        if (!isNotFound(err)) treeError = errorMessage(err);
      }
    }
    return {
      ok: true,
      cluster: { id: c.id, name: c.name, driver: c.driver, environment: c.environment, gitopsRepo: c.gitopsRepo?.name ?? null },
      release,
      rollouts,
      activity,
      tree,
      treeError,
      canManage: viewer.canManage,
    };
  } catch (err) {
    return { ok: false, error: isNotFound(err) ? "That cluster doesn't exist (or isn't in your organization)." : errorMessage(err) };
  }
}

export type ReleaseValues = { ok: true; values: EffectiveValues } | { ok: false; error: string };

/** What Charthouse delivers to this cluster for a catalog chart: its values layers, merged. */
export async function loadReleaseValues(chartId: string, clusterId: string, chartVersionId: string | null): Promise<ReleaseValues> {
  try {
    return { ok: true, values: await api().values.effective({ chartId, clusterId, chartVersionId: chartVersionId ?? undefined }) };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export type AffectedRelease = {
  clusterId: string;
  cluster: string;
  environment: string | null;
  namespace: string;
  name: string;
  managedBy: "helm" | "flux" | "argocd";
  version: string;
  health: HealthState;
};

export type AffectedGroup = { chart: string; version: string; kind: "running" | "pre-deploy"; releases: AffectedRelease[]; error: string | null };

export type FindingPanelData = { ok: true; finding: FleetVulnerability; affected: AffectedGroup[]; canManage: boolean } | { ok: false; error: string };

const VULN_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{2,79}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Source = FleetVulnerability["sources"][number];

/**
 * The releases running each chart version a finding was found in: the chart's blast radius (every release of the
 * chart, from agent reports) filtered to that version. One group per chart version.
 */
async function affectedBy(sources: Source[]): Promise<AffectedGroup[]> {
  const client = api();
  const seen = new Set<string>();
  const unique = sources.filter((s): s is Source & { chartId: string; version: string; kind: "running" | "pre-deploy" } => {
    if (!s.chartId || !UUID.test(s.chartId) || !s.version || s.kind === "in-cluster") return false;
    const k = `${s.chartId}@${s.version}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const charts = new Map<string, ReturnType<typeof client.relations.blastRadius>>();
  return Promise.all(
    unique.slice(0, 10).map(async (s) => {
      if (!charts.has(s.chartId)) charts.set(s.chartId, client.relations.blastRadius({ chartId: s.chartId }));
      try {
        const b = await charts.get(s.chartId)!;
        const releases = b.environments.flatMap((e) =>
          e.clusters
            .filter((r) => r.version === s.version)
            .map((r) => ({ clusterId: r.clusterId, cluster: r.cluster, environment: e.name, namespace: r.namespace, name: r.name, managedBy: r.managedBy, version: r.version, health: r.health })),
        );
        return { chart: s.chart ?? b.chart.name, version: s.version, kind: s.kind, releases, error: null };
      } catch (err) {
        return { chart: s.chart ?? "chart", version: s.version, kind: s.kind, releases: [], error: errorMessage(err) };
      }
    }),
  );
}

/** A finding the page already has (its fleet row): just the affected releases. */
export async function loadAffectedReleases(sources: Source[]): Promise<{ ok: true; affected: AffectedGroup[]; canManage: boolean } | { ok: false; error: string }> {
  if (!Array.isArray(sources)) return { ok: false, error: "Bad request" };
  try {
    const [affected, viewer] = await Promise.all([affectedBy(sources.slice(0, 20)), getViewer()]);
    return { ok: true, affected, canManage: viewer.canManage };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/** A finding opened from a link (not among the rows the page shows): its fleet row, then the affected releases. */
export async function loadFindingPanel(cve: string): Promise<FindingPanelData> {
  if (typeof cve !== "string" || !VULN_ID.test(cve)) return { ok: false, error: "That finding link isn't valid." };
  try {
    const fleet = await api().security.fleet({ includeNotAffected: true, limit: 1000 });
    const finding = fleet.rows.find((r) => r.cve.toLowerCase() === cve.toLowerCase());
    if (!finding) return { ok: false, error: `${cve} isn't in what the fleet runs right now (it may have been fixed).` };
    const [affected, viewer] = await Promise.all([affectedBy(finding.sources), getViewer()]);
    return { ok: true, finding, affected, canManage: viewer.canManage };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

// ---------------------------------------------------------------------------
// Chart, CRD and rollout panels

export type ChartPanelData =
  | {
      ok: true;
      chart: ChartDetail;
      /** Where it runs (agent reports): null with `whereError` when that couldn't be loaded. */
      where: BlastRadius | null;
      whereError: string | null;
      /** The newest published version's scan of its default images; null when there's no published version or it couldn't be read. */
      security: { version: string; chartVersionId: string; summary: VersionSecurity["summary"]; scanned: boolean } | null;
      canManage: boolean;
    }
  | { ok: false; error: string };

/** A chart panel: the chart, where it runs, and what its newest version's default images carry. */
export async function loadChartPanel(id: string): Promise<ChartPanelData> {
  const chartId = typeof id === "string" ? parseChartPanelId(id) : null;
  if (!chartId) return { ok: false, error: "That chart link isn't valid." };
  const client = api();
  try {
    const [chart, viewer] = await Promise.all([client.charts.get({ id: chartId }), getViewer()]);
    const published = chart.versions.find((v) => v.status !== "draft");
    const [where, sec] = await Promise.allSettled([
      client.relations.blastRadius({ chartId }),
      published ? client.security.version({ chartVersionId: published.id, limit: 1 }) : Promise.resolve(null),
    ]);
    const s = sec.status === "fulfilled" ? sec.value : null;
    return {
      ok: true,
      chart,
      where: where.status === "fulfilled" ? where.value : null,
      whereError: where.status === "rejected" ? errorMessage(where.reason) : null,
      security: s && published ? { version: published.version, chartVersionId: published.id, summary: s.summary, scanned: s.scan?.status === "done" } : null,
      canManage: viewer.canManage,
    };
  } catch (err) {
    return { ok: false, error: isNotFound(err) ? "That chart doesn't exist (or isn't in your organization)." : errorMessage(err) };
  }
}

export type CrdPanelData = { ok: true; crd: CrdDetail; clusters: CrdOnCluster[]; clustersError: string | null; diff: CrdDiff | null } | { ok: false; error: string };

/** A CRD panel: its revisions, where it runs (with drift), and what the newest revision changed. */
export async function loadCrdPanel(name: string): Promise<CrdPanelData> {
  const n = typeof name === "string" ? parseCrdPanelId(name) : null;
  if (!n) return { ok: false, error: "That CRD link isn't valid." };
  const client = api();
  try {
    const crd = await client.crds.get({ name: n });
    const [latest, previous] = crd.revisions;
    const [on, diff] = await Promise.allSettled([client.crds.clusters({ name: n }), latest && previous ? client.crds.diff({ toRevisionId: latest.id, fromRevisionId: previous.id }) : Promise.resolve(null)]);
    return {
      ok: true,
      crd,
      clusters: on.status === "fulfilled" ? on.value : [],
      clustersError: on.status === "rejected" ? errorMessage(on.reason) : null,
      diff: diff.status === "fulfilled" ? diff.value : null,
    };
  } catch (err) {
    return { ok: false, error: isNotFound(err) ? `${n} isn't in your organization's catalog.` : errorMessage(err) };
  }
}

export type RolloutPanelData = { ok: true; rollout: RolloutDetail; viewer: { id: string | null; canManage: boolean } } | { ok: false; error: string };

/** A rollout panel: the rollout, and who's looking (for the actions they may take). */
export async function loadRolloutPanel(ref: string): Promise<RolloutPanelData> {
  const r = typeof ref === "string" ? parseRolloutPanelId(ref) : null;
  if (!r) return { ok: false, error: "That rollout link isn't valid." };
  try {
    const [rollout, viewer] = await Promise.all([api().rollouts.get({ ref: r }), getViewer()]);
    return { ok: true, rollout, viewer: { id: viewer.id, canManage: viewer.canManage } };
  } catch (err) {
    return { ok: false, error: isNotFound(err) ? `Rollout ${r} doesn't exist (or isn't in your organization).` : errorMessage(err) };
  }
}
