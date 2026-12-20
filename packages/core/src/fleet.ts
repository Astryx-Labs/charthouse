/**
 * The fleet table: filters, sorting and the cluster-level health roll-up.
 * Pure, so the API (server-side filtering and paging), saved views and the
 * web app all agree on what "With drift" or "Agents silent" means.
 */
import type { HealthState } from "./health";

export type FleetDriver = "flux" | "argocd" | "helm" | "managed";
export type FleetHealth = HealthState;

export type FleetFilter = {
  /** Free text over name, environment, region, driver and labels (`key=value`). */
  q?: string;
  environment?: string;
  driver?: FleetDriver;
  region?: string;
  /** `key=value`, or just `key` for "has this label". */
  label?: string;
  /** Any live CRD behind, ahead or modified. */
  drift?: boolean;
  health?: FleetHealth;
  /** Runs a release of this chart. */
  chart?: string;
  /** The agent hasn't reported within the last hour (or never). */
  silent?: boolean;
};

export const FLEET_SORT_KEYS = ["name", "environment", "region", "driver", "kubeVersion", "drift", "health", "releases", "lastSeen", "chartVersion"] as const;
export type FleetSortKey = (typeof FLEET_SORT_KEYS)[number];

export type FleetRow = {
  id: string;
  name: string;
  environment: string | null;
  region: string | null;
  labels: Record<string, string>;
  driver: FleetDriver;
  kubeVersion: string | null;
  lastSeenAt: string | null;
  releaseCount: number;
  drift: { in_sync: number; behind: number; ahead: number; modified: number; untracked: number };
  health: FleetHealth;
  /** Releases by chart name → version (first release of that chart). */
  charts: Record<string, string>;
};

export const SILENT_AFTER_MS = 60 * 60 * 1000;

/** Live CRDs that don't match what the running chart ships. */
export const driftCount = (d: FleetRow["drift"]) => d.behind + d.ahead + d.modified;

export const isSilent = (lastSeenAt: string | null, now: number) => !lastSeenAt || now - new Date(lastSeenAt).getTime() > SILENT_AFTER_MS;

const HEALTH_RANK: Record<FleetHealth, number> = { degraded: 3, progressing: 2, unknown: 1, healthy: 0 };

/** A cluster is as healthy as its worst release; no releases is unknown. */
export function clusterHealth(releases: FleetHealth[]): FleetHealth {
  if (!releases.length) return "unknown";
  return releases.reduce((worst, s) => (HEALTH_RANK[s] > HEALTH_RANK[worst] ? s : worst), "healthy" as FleetHealth);
}

export function matchesFleetFilter(row: FleetRow, f: FleetFilter, now: number): boolean {
  if (f.environment && row.environment !== f.environment) return false;
  if (f.driver && row.driver !== f.driver) return false;
  if (f.region && row.region !== f.region) return false;
  if (f.label) {
    const [k, ...rest] = f.label.split("=");
    const v = rest.join("=");
    if (!(k! in row.labels)) return false;
    if (rest.length && row.labels[k!] !== v) return false;
  }
  if (f.drift && driftCount(row.drift) === 0) return false;
  if (f.health && row.health !== f.health) return false;
  if (f.chart && !(f.chart in row.charts)) return false;
  if (f.silent && !isSilent(row.lastSeenAt, now)) return false;
  if (f.q) {
    const hay = [row.name, row.environment ?? "", row.region ?? "", row.driver, ...Object.entries(row.labels).map(([k, v]) => `${k}=${v}`)].join(" ").toLowerCase();
    if (!f.q.toLowerCase().split(/\s+/).filter(Boolean).every((t) => hay.includes(t))) return false;
  }
  return true;
}

function sortValue(row: FleetRow, key: FleetSortKey, chart?: string): string | number {
  switch (key) {
    case "name":
      return row.name;
    case "environment":
      return row.environment ?? "";
    case "region":
      return row.region ?? "";
    case "driver":
      return row.driver;
    case "kubeVersion":
      return row.kubeVersion ?? "";
    case "drift":
      return driftCount(row.drift);
    case "health":
      return HEALTH_RANK[row.health];
    case "releases":
      return row.releaseCount;
    case "lastSeen":
      return row.lastSeenAt ? new Date(row.lastSeenAt).getTime() : 0;
    case "chartVersion":
      return chart ? (row.charts[chart] ?? "") : "";
  }
}

/** Stable sort by one key, name as the tie-breaker. */
export function sortFleetRows<T extends FleetRow>(rows: T[], key: FleetSortKey, dir: "asc" | "desc", chart?: string): T[] {
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = sortValue(a, key, chart);
    const y = sortValue(b, key, chart);
    const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
    return c !== 0 ? c * sign : a.name.localeCompare(b.name);
  });
}

/** The built-in tabs of the fleet table. */
export const BUILTIN_FLEET_VIEWS: { id: string; name: string; filter: FleetFilter }[] = [
  { id: "all", name: "All", filter: {} },
  { id: "drift", name: "With drift", filter: { drift: true } },
  { id: "silent", name: "Agents silent", filter: { silent: true } },
];

const KEYS: (keyof FleetFilter)[] = ["q", "environment", "driver", "region", "label", "drift", "health", "chart", "silent"];

/** The filter without empty fields, keys in a fixed order (for comparing a URL with a saved view). */
export function canonicalFleetFilter(f: FleetFilter): FleetFilter {
  const out: FleetFilter = {};
  for (const k of KEYS) {
    const raw = f[k];
    const v = typeof raw === "string" ? raw.trim() : raw;
    if (v === undefined || v === "" || v === false || v === null) continue;
    (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

export const sameFleetFilter = (a: FleetFilter, b: FleetFilter) => JSON.stringify(canonicalFleetFilter(a)) === JSON.stringify(canonicalFleetFilter(b));
