/**
 * The fleet table's URL: the shared list filter (core/list-pages CLUSTERS) plus the table's own column
 * sort, direction and page, so a view is shareable. Used by the server page and the client table alike.
 */
import type { FleetSortKey, ListFilter } from "@charthouse/contracts";
import { listQueryParams, parseListQuery } from "@charthouse/core/list-filter";
import { CLUSTERS } from "@charthouse/core/list-pages";

type SP = Record<string, string | string[] | undefined>;

const SORTS: FleetSortKey[] = ["name", "environment", "region", "driver", "kubeVersion", "drift", "health", "releases", "lastSeen", "chartVersion"];

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || undefined;

export type FleetQuery = { filter: ListFilter; sort: FleetSortKey; dir: "asc" | "desc"; page: number };

export function parseFleetQuery(sp: SP): FleetQuery {
  const sort = one(sp.sort) as FleetSortKey | undefined;
  const filter = parseListQuery(CLUSTERS, sp);
  delete filter.sort;
  return {
    filter,
    sort: sort && SORTS.includes(sort) ? sort : "name",
    dir: one(sp.dir) === "desc" ? "desc" : "asc",
    page: Math.max(1, Number.parseInt(one(sp.page) ?? "1", 10) || 1),
  };
}

/** The one running chart the filter names (the table's "chart version" column), if exactly one. */
export const filteredChart = (f: ListFilter) => (f.facets.chart?.op === "any" && f.facets.chart.values.length === 1 ? f.facets.chart.values[0] : undefined);

/** `?env=prod&drift=1&sort=drift&dir=desc` (empty and default values left out). */
export function fleetHref(filter: ListFilter, opts: { sort?: FleetSortKey; dir?: "asc" | "desc"; page?: number } = {}): string {
  const p = listQueryParams(CLUSTERS, { ...filter, sort: undefined });
  if (opts.sort && opts.sort !== "name") p.set("sort", opts.sort);
  if (opts.dir === "desc") p.set("dir", "desc");
  if (opts.page && opts.page > 1) p.set("page", String(opts.page));
  const s = p.toString();
  return s ? `/fleet?${s}` : "/fleet";
}

/** A link into the fleet table from elsewhere (Overview): the simple filters by name. */
export function fleetLink(f: { environment?: string; driver?: string; chart?: string; drift?: boolean; silent?: boolean }): string {
  const facets: ListFilter["facets"] = {};
  if (f.environment) facets.env = { op: "any", values: [f.environment] };
  if (f.driver) facets.driver = { op: "any", values: [f.driver] };
  if (f.chart) facets.chart = { op: "any", values: [f.chart] };
  if (f.drift) facets.drift = { op: "any", values: ["1"] };
  if (f.silent) facets.silent = { op: "any", values: ["1"] };
  return fleetHref({ facets, ranges: {} });
}
