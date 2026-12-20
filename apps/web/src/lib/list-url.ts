/**
 * URLs for the shared filter bar: the page's filter params (core/list-filter) replace the old ones, other
 * params (an open panel, the misconfiguration view) stay, and paging restarts.
 */
import { isFilterParam, listQueryParams, type ListFilter, type ListPageDef } from "@charthouse/core/list-filter";

/** Paging restarts whenever the filter changes. */
const RESET = new Set(["page", "cursor"]);

export function listHref(def: ListPageDef, current: URLSearchParams | string, filter: ListFilter): string {
  const cur = typeof current === "string" ? new URLSearchParams(current) : current;
  const out = new URLSearchParams();
  for (const [k, v] of cur) if (!isFilterParam(def, k) && !RESET.has(k) && !(def.legacy && legacyKey(def, k))) out.append(k, v);
  for (const [k, v] of listQueryParams(def, filter)) out.append(k, v);
  const s = out.toString();
  return s ? `${def.path}?${s}` : def.path;
}

/** Params a page's legacy mapping consumes (they'd otherwise linger next to the new ones). */
function legacyKey(def: ListPageDef, key: string): boolean {
  const probe = new URLSearchParams([[key, "x"]]);
  def.legacy!(probe);
  return !probe.has(key);
}

/** The URL with no filters at all ("Clear all"); `noview=1` keeps a default view from re-applying. */
export function clearedHref(def: ListPageDef, current: URLSearchParams | string, filter: ListFilter, hasDefaultView: boolean): string {
  const empty: ListFilter = { facets: {}, ranges: {}, sort: filter.sort, group: filter.group };
  // A facet with a visible default (Issues status) clears to "all".
  for (const f of def.facets) if (f.default?.length) empty.facets[f.key] = { op: "any", values: [] };
  const href = listHref(def, current, empty);
  if (!hasDefaultView) return href;
  return `${href}${href.includes("?") ? "&" : "?"}noview=1`;
}

/** No search params at all: where a default view applies. */
export const isBareUrl = (sp: Record<string, string | string[] | undefined>) => Object.values(sp).every((v) => v === undefined);
