/**
 * The topology map (apps/web /topology): clusters grouped into lanes by
 * environment (pipeline order), delivery driver, GitOps repo or a label;
 * what they share; and which run a chart or CRD someone is looking for.
 * Pure: the domain layer (packages/domain/src/topology.ts) loads the facts.
 */
import { SILENT_AFTER_MS } from "./fleet";
import { environmentRank } from "./rollout";

export type TopologyDriver = "flux" | "argocd" | "helm" | "managed";
export const TOPOLOGY_DRIVERS: readonly TopologyDriver[] = ["flux", "argocd", "helm", "managed"];

export const TOPOLOGY_GROUPS = ["environment", "driver", "repo", "label"] as const;
export type TopologyGroupBy = (typeof TOPOLOGY_GROUPS)[number];

/** A lane with more clusters than this shows counts until someone opens it. */
export const LANE_COLLAPSE_AT = 12;

export type TopologyCluster = {
  id: string;
  name: string;
  environment: string | null;
  driver: TopologyDriver;
  /** The GitOps repo's name, for Flux and Argo CD clusters that have one. */
  repo: string | null;
  labels: Record<string, string>;
};

export type LaneKind = "stage" | "unstaged" | "none" | "value";

export type Lane<T> = {
  key: string;
  title: string;
  /** stage: a pipeline stage; unstaged: an environment clusters use that isn't in the pipeline; none: clusters without the grouping value; value: a driver, repo or label value. */
  kind: LaneKind;
  clusters: T[];
};

const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name);

/** Label keys in the fleet, the most used first (then alphabetically). */
export function labelKeys(clusters: Pick<TopologyCluster, "labels">[]): string[] {
  const count = new Map<string, number>();
  for (const c of clusters) for (const k of Object.keys(c.labels)) count.set(k, (count.get(k) ?? 0) + 1);
  return [...count].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).map(([k]) => k);
}

function lanesBy<T extends TopologyCluster>(clusters: T[], value: (c: T) => string | null, order: (a: string, b: string) => number, noneTitle: string, title: (v: string) => string = (v) => v): Lane<T>[] {
  const groups = new Map<string, T[]>();
  const none: T[] = [];
  for (const c of clusters) {
    const v = value(c);
    if (v === null || v === "") none.push(c);
    else groups.set(v, [...(groups.get(v) ?? []), c]);
  }
  const lanes: Lane<T>[] = [...groups].sort(([a], [b]) => order(a, b)).map(([v, cs]) => ({ key: v, title: title(v), kind: "value" as const, clusters: cs.sort(byName) }));
  if (none.length) lanes.push({ key: "", title: noneTitle, kind: "none", clusters: none.sort(byName) });
  return lanes;
}

const DRIVER_TITLE: Record<TopologyDriver, string> = { flux: "Flux", argocd: "Argo CD", helm: "Helm", managed: "Managed" };

/**
 * Clusters in lanes. By environment: every pipeline stage in order (empty ones
 * too: they say what's missing), then environments outside the pipeline, then
 * clusters with none. By driver: the four drivers in the same order
 * everywhere, only those in use. By repo or label: alphabetically, the
 * clusters without one last. Clusters sort by name inside a lane.
 */
export function groupClusters<T extends TopologyCluster>(clusters: T[], by: TopologyGroupBy, opts: { stages: string[]; labelKey?: string | null }): Lane<T>[] {
  if (by === "driver") {
    return TOPOLOGY_DRIVERS.map((d) => ({ key: d, title: DRIVER_TITLE[d], kind: "value" as const, clusters: clusters.filter((c) => c.driver === d).sort(byName) })).filter((l) => l.clusters.length > 0);
  }
  if (by === "repo") return lanesBy(clusters, (c) => c.repo, (a, b) => a.localeCompare(b), "No GitOps repo");
  if (by === "label") {
    const key = opts.labelKey ?? null;
    if (!key) return [{ key: "", title: "No labels", kind: "none", clusters: [...clusters].sort(byName) }];
    return lanesBy(clusters, (c) => c.labels[key] ?? null, (a, b) => a.localeCompare(b), `No ${key} label`, (v) => `${key}=${v}`);
  }
  const stages = new Set(opts.stages);
  const lanes: Lane<T>[] = opts.stages.map((s) => ({ key: s, title: s, kind: "stage" as const, clusters: clusters.filter((c) => c.environment === s).sort(byName) }));
  const outside = lanesBy(
    clusters.filter((c) => !c.environment || !stages.has(c.environment)),
    (c) => c.environment,
    (a, b) => environmentRank(a) - environmentRank(b) || a.localeCompare(b),
    "No environment",
  );
  return [...lanes, ...outside.map((l) => (l.kind === "value" ? { ...l, kind: "unstaged" as const } : l))];
}

// ---------------------------------------------------------------------------
// Agent state and shared things

export type AgentState = "reporting" | "silent" | "never";

/** The spoke agent's state from its last report: silent after an hour, as on the fleet table. */
export function agentState(lastSeenAt: string | Date | null, now: number): AgentState {
  if (!lastSeenAt) return "never";
  const t = typeof lastSeenAt === "string" ? new Date(lastSeenAt).getTime() : lastSeenAt.getTime();
  return now - t > SILENT_AFTER_MS ? "silent" : "reporting";
}

export type SharedItem = { name: string; clusters: number };
export type SharedAcross = {
  /** Repos two or more clusters deliver from. */
  repos: SharedItem[];
  /** Repos in use at all. */
  reposInUse: number;
  charts: SharedItem[];
  crdGroups: SharedItem[];
};

function counted(lists: string[][]): SharedItem[] {
  const n = new Map<string, number>();
  for (const l of lists) for (const x of new Set(l)) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n]
    .filter(([, c]) => c > 1)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([name, clusters]) => ({ name, clusters }));
}

/** What more than one cluster has in common: the same GitOps repo, chart or CRD group, so one change's reach shows before it's planned. */
export function sharedAcross(clusters: { repo: string | null; charts: string[]; crdGroups: string[] }[]): SharedAcross {
  return {
    repos: counted(clusters.map((c) => (c.repo ? [c.repo] : []))),
    reposInUse: new Set(clusters.map((c) => c.repo).filter((r): r is string => !!r)).size,
    charts: counted(clusters.map((c) => c.charts)),
    crdGroups: counted(clusters.map((c) => c.crdGroups)),
  };
}

// ---------------------------------------------------------------------------
// Highlight

export type HighlightMatch = { kind: "chart" | "crd"; name: string };

/** At most this many matches are listed per cluster. */
const MAX_MATCHES = 5;

/**
 * Which clusters run a chart or CRD matching `query` (case-insensitive; a CRD
 * matches by its full name `<plural>.<group>` or its kind). Exact matches come
 * first. Clusters with no match are left out; a blank query matches nothing.
 */
export function highlightClusters(query: string, clusters: { id: string; charts: string[]; crds: { name: string; kind: string }[] }[]): Map<string, HighlightMatch[]> {
  const q = query.trim().toLowerCase();
  const out = new Map<string, HighlightMatch[]>();
  if (!q) return out;
  const rank = (s: string) => (s.toLowerCase() === q ? 0 : 1);
  for (const c of clusters) {
    const charts = [...new Set(c.charts)].filter((n) => n.toLowerCase().includes(q)).map((name) => ({ kind: "chart" as const, name }));
    const crds = c.crds.filter((d) => d.name.toLowerCase().includes(q) || d.kind.toLowerCase().includes(q)).map((d) => ({ kind: "crd" as const, name: d.name, exact: d.name.toLowerCase() === q || d.kind.toLowerCase() === q }));
    const all = [...charts.map((m) => ({ ...m, r: rank(m.name) })), ...crds.map(({ exact, ...m }) => ({ ...m, r: exact ? 0 : 1 }))];
    if (!all.length) continue;
    all.sort((a, b) => a.r - b.r || a.name.localeCompare(b.name));
    out.set(
      c.id,
      all.slice(0, MAX_MATCHES).map(({ kind, name }) => ({ kind, name })),
    );
  }
  return out;
}
