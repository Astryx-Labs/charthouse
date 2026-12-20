/**
 * The shared list filter: one model for every list page (search, facets, ranges, sort, group), how it
 * reads from and writes to the URL, and an in-memory engine that filters rows and counts each facet's
 * values with the *other* filters applied. Pure: the API runs the engine over org-scoped rows, the web
 * reads and writes the URL with the same rules, so a link means the same thing on both sides.
 *
 * URL shape (every key optional, empty values left out):
 *
 *   q=libssl                 search
 *   severity=critical,high   list facet, "is any of" (repeated keys work too: a plain GET form)
 *   chart.not=cilium         list facet, "is none of"
 *   fix=1                    toggle
 *   epss.min=10&epss.max=50  range (numbers in the facet's display unit; dates as YYYY-MM-DD)
 *   sort=epss  group=image   only when they differ from the page's defaults
 *
 * Values never contain commas (they're names, ids, enum values); anything longer than MAX_VALUE is dropped.
 */

export type FacetOp = "any" | "none";
export type FacetSelection = { op: FacetOp; values: string[] };
export type RangeSelection = { min?: string; max?: string };

export type ListFilter = {
  q?: string;
  facets: Record<string, FacetSelection>;
  ranges: Record<string, RangeSelection>;
  sort?: string;
  group?: string;
};

export type FacetKind = "list" | "toggle" | "range" | "date";

export type FacetDef = {
  /** URL parameter name. */
  key: string;
  label: string;
  kind: FacetKind;
  /** Shown in the bar itself (a segmented multi-select for list facets, a toggle button for toggles); otherwise under "+ Filter". */
  bar?: boolean;
  /** Fixed values in display order (severity, status…). Values outside the list are dropped when parsing. */
  options?: readonly { value: string; label: string }[];
  /** Ranges: what the numbers mean, for labels ("%", "days"). */
  unit?: string;
  /** Other URL names this facet answers to (old links). */
  aliases?: readonly string[];
  /** One line under the facet's value list. */
  hint?: string;
  /**
   * List facets only: the selection when the URL doesn't name the facet (Issues: open and acknowledged).
   * Always shown (segment and chip), never silent; `key=all` in the URL selects nothing.
   */
  default?: readonly string[];
};

export type ListPageDef = {
  /** Saved views are stored per page id. */
  id: string;
  path: string;
  /** What a row is, plural ("vulnerabilities"). */
  noun: string;
  searchLabel: string;
  facets: readonly FacetDef[];
  sorts: readonly { key: string; label: string }[];
  defaultSort: string;
  groups?: readonly { key: string; label: string }[];
  defaultGroup?: string;
  /** Rewrites old URL parameters into this model before parsing (old links keep working). */
  legacy?: (p: URLSearchParams) => void;
};

export const MAX_VALUES = 50;
export const MAX_VALUE = 253;
export const MAX_QUERY = 200;
/** Parameters the filter model owns besides facet keys. */
const OWN = new Set(["q", "sort", "group"]);

type SearchParamsLike = URLSearchParams | Record<string, string | string[] | undefined>;

export function toSearchParams(sp: SearchParamsLike): URLSearchParams {
  if (sp instanceof URLSearchParams) return new URLSearchParams(sp);
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) p.append(k, x);
  return p;
}

const splitValues = (raw: string[]) =>
  [...new Set(raw.flatMap((r) => r.split(",")).map((v) => v.trim()).filter((v) => v && v.length <= MAX_VALUE))].slice(0, MAX_VALUES);

const TRUE = new Set(["1", "true", "yes", "on"]);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function parseBound(def: FacetDef, raw: string | null): string | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  if (def.kind === "date") return DATE.test(v) && !Number.isNaN(Date.parse(v)) ? v : undefined;
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : undefined;
}

export const emptyFilter = (): ListFilter => ({ facets: {}, ranges: {} });

/** The page's filter from search params (unknown keys ignored, invalid values dropped). */
export function parseListQuery(def: ListPageDef, sp: SearchParamsLike): ListFilter {
  const p = toSearchParams(sp);
  def.legacy?.(p);
  const out = emptyFilter();
  const q = p.get("q")?.trim().slice(0, MAX_QUERY);
  if (q) out.q = q;
  for (const f of def.facets) {
    const names = [f.key, ...(f.aliases ?? [])];
    if (f.kind === "range" || f.kind === "date") {
      const min = parseBound(f, p.get(`${f.key}.min`));
      const max = parseBound(f, p.get(`${f.key}.max`));
      if (min !== undefined || max !== undefined) out.ranges[f.key] = { ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
      continue;
    }
    if (f.kind === "toggle") {
      if (names.some((n) => p.getAll(n).some((v) => TRUE.has(v.trim().toLowerCase())))) out.facets[f.key] = { op: "any", values: ["1"] };
      continue;
    }
    const valid = (vs: string[]) => {
      if (!f.options) return vs;
      const byLower = new Map(f.options.map((o) => [o.value.toLowerCase(), o.value]));
      return [...new Set(vs.map((v) => byLower.get(v.toLowerCase())).filter((v): v is string => !!v))];
    };
    const present = names.some((n) => p.has(n) || p.has(`${n}.not`));
    if (!present && f.default?.length) {
      out.facets[f.key] = { op: "any", values: [...f.default] };
      continue;
    }
    const any = valid(splitValues(names.flatMap((n) => p.getAll(n))));
    const none = valid(splitValues(names.flatMap((n) => p.getAll(`${n}.not`))));
    if (any.length) out.facets[f.key] = { op: "any", values: any };
    else if (none.length) out.facets[f.key] = { op: "none", values: none };
  }
  const sort = p.get("sort");
  if (sort && sort !== def.defaultSort && def.sorts.some((s) => s.key === sort)) out.sort = sort;
  const group = p.get("group");
  if (group && group !== (def.defaultGroup ?? "none") && def.groups?.some((g) => g.key === group)) out.group = group;
  return out;
}

/** Canonical search params for a filter: page-definition order, defaults left out. */
export function listQueryParams(def: ListPageDef, f: ListFilter): URLSearchParams {
  const p = new URLSearchParams();
  if (f.q?.trim()) p.set("q", f.q.trim().slice(0, MAX_QUERY));
  for (const d of def.facets) {
    const sel = f.facets[d.key];
    if (d.default?.length) {
      const isDefault = sel?.op === "any" && sel.values.length === d.default.length && d.default.every((v) => sel.values.includes(v));
      if (!sel?.values.length) p.set(d.key, "all");
      else if (!isDefault) p.set(sel.op === "none" ? `${d.key}.not` : d.key, sel.values.join(","));
    } else if (sel?.values.length) {
      if (d.kind === "toggle") p.set(d.key, "1");
      else p.set(sel.op === "none" ? `${d.key}.not` : d.key, sel.values.join(","));
    }
    const r = f.ranges[d.key];
    if (r?.min !== undefined && r.min !== "") p.set(`${d.key}.min`, r.min);
    if (r?.max !== undefined && r.max !== "") p.set(`${d.key}.max`, r.max);
  }
  if (f.sort && f.sort !== def.defaultSort) p.set("sort", f.sort);
  if (f.group && f.group !== (def.defaultGroup ?? "none")) p.set("group", f.group);
  return p;
}

export const listQueryString = (def: ListPageDef, f: ListFilter) => listQueryParams(def, f).toString();

/** True when a search parameter belongs to the filter model (the bar replaces these and keeps the rest). */
export function isFilterParam(def: ListPageDef, key: string): boolean {
  if (OWN.has(key)) return true;
  const base = key.replace(/\.(not|min|max)$/, "");
  return def.facets.some((f) => f.key === base || f.aliases?.includes(base));
}

/** Active filters, for the chip row and "Filters (n)". Sort and group aren't filters. */
export function activeCount(f: ListFilter): number {
  return (f.q ? 1 : 0) + Object.values(f.facets).filter((s) => s.values.length).length + Object.values(f.ranges).filter((r) => r.min !== undefined || r.max !== undefined).length;
}

export const sameFilter = (def: ListPageDef, a: ListFilter, b: ListFilter) => listQueryString(def, a) === listQueryString(def, b);

/** Normalise a saved query string through the page's rules (drops anything that isn't a filter). */
export const canonicalQuery = (def: ListPageDef, query: string) => listQueryString(def, parseListQuery(def, new URLSearchParams(query.replace(/^\?/, ""))));

// ---------------------------------------------------------------------------
// Editing helpers (pure, so the bar and tests share them)

export function withFacet(f: ListFilter, key: string, sel: FacetSelection | null): ListFilter {
  const facets = { ...f.facets };
  if (sel && sel.values.length) facets[key] = { op: sel.op, values: [...new Set(sel.values)] };
  else delete facets[key];
  return { ...f, facets };
}

export function toggleValue(f: ListFilter, key: string, value: string): ListFilter {
  const cur = f.facets[key];
  const values = cur?.values.includes(value) ? cur.values.filter((v) => v !== value) : [...(cur?.values ?? []), value];
  return withFacet(f, key, { op: cur?.op ?? "any", values });
}

export function withRange(f: ListFilter, key: string, r: RangeSelection | null): ListFilter {
  const ranges = { ...f.ranges };
  if (r && (r.min || r.max)) ranges[key] = { ...(r.min ? { min: r.min } : {}), ...(r.max ? { max: r.max } : {}) };
  else delete ranges[key];
  return { ...f, ranges };
}

/** The filter without its last-added chip (Backspace in an empty search): ranges, then facets, newest last. */
export function withoutLast(def: ListPageDef, f: ListFilter): ListFilter {
  const order = def.facets.map((d) => d.key);
  const rangeKeys = Object.keys(f.ranges).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  if (rangeKeys.length) return withRange(f, rangeKeys[rangeKeys.length - 1]!, null);
  const facetKeys = Object.keys(f.facets).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  if (facetKeys.length) return withFacet(f, facetKeys[facetKeys.length - 1]!, null);
  if (f.q) return { ...f, q: undefined };
  return f;
}

// ---------------------------------------------------------------------------
// The engine

export type FacetValueCount = { value: string; label?: string; count: number };
export type FacetCounts = Record<string, { values: FacetValueCount[]; more: number }>;
export type ListGroup = { key: string; label: string; count: number; items: number[] };

type FacetValue = string | readonly string[] | boolean | null | undefined;

export type RowAccessors<R> = {
  /** Lower-case text the search matches (every word must appear). */
  text?: (r: R) => string;
  facets?: Record<string, (r: R) => FacetValue>;
  /** Numbers in the facet's display unit, or ISO date-times for date facets. */
  ranges?: Record<string, (r: R) => number | string | null | undefined>;
  /** Comparators by sort key; the page's default sort must be here. */
  sorts?: Record<string, (a: R, b: R) => number>;
  /** Group keys by group id (a row may sit in several groups). */
  groups?: Record<string, (r: R) => readonly string[]>;
  /** Display labels for facet values (ids → names). */
  labels?: Record<string, (value: string) => string | undefined>;
};

export type ListResult<R> = { rows: R[]; matching: number; total: number; facets: FacetCounts; groups: ListGroup[] | null };

const asValues = (v: FacetValue): string[] => (v === true ? ["1"] : v === false || v === null || v === undefined ? [] : typeof v === "string" ? [v] : [...v]);

function inRange(def: FacetDef, v: number | string | null | undefined, r: RangeSelection): boolean {
  if (v === null || v === undefined) return false;
  if (def.kind === "date") {
    const day = String(v).slice(0, 10);
    return (!r.min || day >= r.min) && (!r.max || day <= r.max);
  }
  const n = Number(v);
  return (r.min === undefined || n >= Number(r.min)) && (r.max === undefined || n <= Number(r.max));
}

/**
 * Filter, count, sort and group. Facet counts follow every *other* active filter (search and ranges
 * included), so a value's count is what selecting it would show. Each facet keeps its `topN` values by
 * count (options-defined facets keep every option, in order), selected values always, and says how many
 * more there are. `limit` caps the rows returned (counts and `matching` are over everything).
 */
export function runListFilter<R>(rows: readonly R[], def: ListPageDef, acc: RowAccessors<R>, filter: ListFilter, opts: { topN?: number; limit?: number } = {}): ListResult<R> {
  const topN = opts.topN ?? 30;
  const words = (filter.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const facetDefs = def.facets.filter((d) => d.kind === "list" || d.kind === "toggle");
  const activeFacets = facetDefs.filter((d) => filter.facets[d.key]?.values.length && acc.facets?.[d.key]);
  const activeRanges = def.facets.filter((d) => (d.kind === "range" || d.kind === "date") && filter.ranges[d.key] && acc.ranges?.[d.key]);

  // Per row: the values of every facet, and whether each active filter passes.
  const values = rows.map((r) => Object.fromEntries(facetDefs.filter((d) => acc.facets?.[d.key]).map((d) => [d.key, asValues(acc.facets![d.key]!(r))])) as Record<string, string[]>);
  const passQ = rows.map((r) => !words.length || (acc.text ? words.every((w) => acc.text!(r).includes(w)) : true));
  const pass = rows.map((r, i) => {
    const m: Record<string, boolean> = {};
    for (const d of activeFacets) {
      const sel = filter.facets[d.key]!;
      const hit = values[i]![d.key]!.some((v) => sel.values.includes(v));
      m[d.key] = sel.op === "none" ? !hit : hit;
    }
    for (const d of activeRanges) m[`range:${d.key}`] = inRange(d, acc.ranges![d.key]!(r), filter.ranges[d.key]!);
    return m;
  });
  const passesExcept = (i: number, except: string | null) => passQ[i] && Object.entries(pass[i]!).every(([k, ok]) => ok || k === except);

  const facets: FacetCounts = {};
  for (const d of facetDefs) {
    if (!acc.facets?.[d.key]) continue;
    const counts = new Map<string, number>();
    for (const o of d.options ?? []) counts.set(o.value, 0);
    if (d.kind === "toggle") counts.set("1", 0);
    for (let i = 0; i < rows.length; i++) {
      if (!passesExcept(i, d.key)) continue;
      for (const v of new Set(values[i]![d.key]!)) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    for (const v of filter.facets[d.key]?.values ?? []) if (!counts.has(v)) counts.set(v, 0);
    const label = acc.labels?.[d.key];
    const optionLabel = new Map((d.options ?? []).map((o) => [o.value, o.label]));
    let list = [...counts].map(([value, count]) => ({ value, count, label: optionLabel.get(value) ?? label?.(value) }));
    if (d.kind === "toggle") list = list.filter((x) => x.value === "1");
    let more = 0;
    if (!d.options && d.kind !== "toggle") {
      list.sort((a, b) => b.count - a.count || (a.label ?? a.value).localeCompare(b.label ?? b.value));
      const selected = new Set(filter.facets[d.key]?.values ?? []);
      const kept = list.filter((x, idx) => idx < topN || selected.has(x.value));
      more = list.length - kept.length;
      list = kept;
    }
    facets[d.key] = { values: list.map((x) => (x.label && x.label !== x.value ? x : { value: x.value, count: x.count })), more };
  }

  const matchingIdx = rows.map((_, i) => i).filter((i) => passesExcept(i, null));
  const sortKey = filter.sort ?? def.defaultSort;
  const cmp = acc.sorts?.[sortKey] ?? acc.sorts?.[def.defaultSort];
  const sorted = matchingIdx.map((i) => rows[i]!);
  if (cmp) sorted.sort(cmp);
  const shown = opts.limit ? sorted.slice(0, opts.limit) : sorted;

  let groups: ListGroup[] | null = null;
  const groupKey = filter.group ?? def.defaultGroup;
  const groupFn = groupKey && groupKey !== "none" ? acc.groups?.[groupKey] : undefined;
  if (groupFn) {
    const byKey = new Map<string, ListGroup>();
    const label = acc.labels?.[groupKey!];
    sorted.forEach((r) => {
      for (const k of new Set(groupFn(r).length ? groupFn(r) : [""])) {
        const g = byKey.get(k) ?? { key: k, label: k ? (label?.(k) ?? k) : "(none)", count: 0, items: [] };
        g.count++;
        byKey.set(k, g);
      }
    });
    shown.forEach((r, idx) => {
      for (const k of new Set(groupFn(r).length ? groupFn(r) : [""])) byKey.get(k)!.items.push(idx);
    });
    // Groups in the order their first (highest-ranked) row appears; "(none)" last.
    groups = [...byKey.values()].filter((g) => g.items.length).sort((a, b) => (a.key === "" ? 1 : b.key === "" ? -1 : a.items[0]! - b.items[0]!));
  }

  return { rows: shown, matching: sorted.length, total: rows.length, facets, groups };
}

// ---------------------------------------------------------------------------
// Small accessors shared by pages

/** Lower-cased, space-joined text for search. */
export const haystack = (...parts: (string | null | undefined | readonly (string | null | undefined)[])[]) =>
  parts
    .flat()
    .filter((x): x is string => !!x)
    .join(" ")
    .toLowerCase();

export const byText = <R>(get: (r: R) => string | null | undefined) => (a: R, b: R) => (get(a) ?? "").localeCompare(get(b) ?? "");
export const byNumberDesc = <R>(get: (r: R) => number | null | undefined) => (a: R, b: R) => (get(b) ?? -Infinity) - (get(a) ?? -Infinity);
export const byDateDesc = <R>(get: (r: R) => string | null | undefined) => (a: R, b: R) => (get(b) ?? "").localeCompare(get(a) ?? "");
/** Days since an ISO date-time (for "age" ranges). */
export const ageDays = (iso: string | null | undefined, now = Date.now()) => (iso ? Math.max(0, Math.floor((now - Date.parse(iso)) / 86_400_000)) : null);
