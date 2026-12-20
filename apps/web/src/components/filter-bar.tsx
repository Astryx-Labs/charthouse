"use client";

/**
 * The filter bar every list page shares (core/list-filter, core/list-pages): search, the page's quick
 * filters in the bar (segments and toggles with counts), "+ Filter" with every facet (value counts that
 * follow the other filters, "is any of" / "is none of", ranges), removable chips with "Clear all", group by
 * and sort. The URL is the state: discrete changes push (Back undoes them), typing replaces; the server
 * page filters from its search params, so links, reloads and plain GETs work. Without JavaScript the search
 * still submits as a GET form, and the quick filters, chips and grouping are plain links.
 *
 * Keys: `/` focuses search, `F` opens "+ Filter", Esc closes it, Backspace in an empty search removes the
 * last chip. Below 768px the bar is search plus "Filters (n)", which opens the same facets in a sheet.
 */

import type { FacetCounts, ListPageId } from "@charthouse/contracts";
import { activeCount, parseListQuery, toggleValue, withFacet, withRange, withoutLast, type FacetDef, type ListFilter, type ListPageDef } from "@charthouse/core/list-filter";
import { LIST_PAGES } from "@charthouse/core/list-pages";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";

import { clearedHref, listHref } from "@/lib/list-url";

import { Tooltip } from "./tooltip";

/** How long typing pauses before the search applies. */
export const TEXT_DEBOUNCE_MS = 350;

type Counts = FacetCounts[string] | undefined;

const SEG = "inline-flex min-h-8 items-center gap-1.5 px-2.5 text-xs whitespace-nowrap";
const BTN = "inline-flex min-h-8 items-center gap-1.5 rounded-md border border-line-strong bg-panel px-2.5 text-xs font-medium whitespace-nowrap hover:bg-hover";
const ON = "bg-info/15 text-fg";

const isTyping = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

/** A value's display label: the facet's option label, the server's label (ids → names), or the value. */
function valueLabel(def: FacetDef, counts: Counts, value: string): string {
  return def.options?.find((o) => o.value === value)?.label ?? counts?.values.find((v) => v.value === value)?.label ?? (value === "unassigned" ? "Unassigned" : value);
}

function rangeText(def: FacetDef, r: { min?: string; max?: string }): string {
  const u = def.unit === "%" ? "%" : def.unit ? ` ${def.unit}` : "";
  if (r.min && r.max) return `${r.min}–${r.max}${u}`;
  if (r.min) return def.kind === "date" ? `from ${r.min}` : `≥ ${r.min}${u}`;
  return def.kind === "date" ? `until ${r.max}` : `≤ ${r.max}${u}`;
}

/** Active filters as chips, in page order. */
export function chipsFor(def: ListPageDef, filter: ListFilter, facets: FacetCounts) {
  const out: { key: string; label: string; text: string; remove: ListFilter }[] = [];
  if (filter.q) out.push({ key: "q", label: "Search", text: filter.q, remove: { ...filter, q: undefined } });
  for (const d of def.facets) {
    const sel = filter.facets[d.key];
    if (sel?.values.length) {
      const names = sel.values.map((v) => valueLabel(d, facets[d.key], v));
      const text = d.kind === "toggle" ? "" : `${sel.op === "none" ? "is not " : ""}${names.slice(0, 3).join(", ")}${names.length > 3 ? ` +${names.length - 3}` : ""}`;
      out.push({ key: d.key, label: d.label, text, remove: withFacet(filter, d.key, d.default?.length ? { op: "any", values: [] } : null) });
    }
    const r = filter.ranges[d.key];
    if (r && (r.min || r.max)) out.push({ key: `${d.key}:range`, label: d.label, text: rangeText(d, r), remove: withRange(filter, d.key, null) });
  }
  return out;
}

export function FilterBar({
  page,
  facets,
  matching,
  total,
  hasDefaultView = false,
  sort = true,
  trailing,
}: {
  page: ListPageId;
  facets: FacetCounts;
  /** Rows matching the filters, and in all (for "· 12 of 549"). */
  matching: number;
  total?: number;
  /** The viewer has a default view: "Clear all" mustn't bring it back. */
  hasDefaultView?: boolean;
  /** Show the sort control (the clusters table sorts by its column headers instead). */
  sort?: boolean;
  trailing?: ReactNode;
}) {
  const def = LIST_PAGES[page] as ListPageDef;
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const filter = useMemo(() => parseListQuery(def, new URLSearchParams(sp.toString())), [def, sp]);
  const [pending, startTransition] = useTransition();
  const [text, setText] = useState(filter.q ?? "");
  const [popover, setPopover] = useState<string | null>(null);
  const [sheet, setSheet] = useState(false);
  const wideSearch = useRef<HTMLInputElement>(null);
  const narrowSearch = useRef<HTMLInputElement>(null);
  /** The search box on screen (the bar renders one per layout). */
  const search = { get current() { return wideSearch.current?.offsetParent ? wideSearch.current : narrowSearch.current; } };
  const addBtn = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchId = useId();

  const href = useCallback((next: ListFilter) => listHref(def, new URLSearchParams(sp.toString()), next), [def, sp]);
  const go = useCallback(
    (next: ListFilter, mode: "push" | "replace" = "push") => {
      const url = href(next);
      if (url === `${pathname}${sp.toString() ? `?${sp}` : ""}`) return;
      startTransition(() => (mode === "push" ? router.push(url, { scroll: false }) : router.replace(url, { scroll: false })));
    },
    [href, pathname, router, sp],
  );

  // The URL changed elsewhere (a chip, Back): the box follows unless you're typing in it.
  useEffect(() => {
    if (document.activeElement !== wideSearch.current && document.activeElement !== narrowSearch.current) setText(filter.q ?? "");
  }, [filter.q]);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  const applyText = (value: string, mode: "push" | "replace") => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    go({ ...filter, q: value.trim() || undefined }, mode);
  };

  // `/` focuses search, `F` opens "+ Filter" (not while typing, not with modifiers).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || document.querySelector("dialog[open]")) return;
      if (e.key === "/") {
        e.preventDefault();
        search.current?.focus();
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        if (window.matchMedia("(min-width: 768px)").matches) setPopover((p) => p ?? "");
        else setSheet(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const chips = chipsFor(def, filter, facets);
  const n = activeCount(filter);
  const barFacets = def.facets.filter((d) => d.bar);
  const cleared = clearedHref(def, new URLSearchParams(sp.toString()), filter, hasDefaultView);
  const hidden = [...new URLSearchParams(sp.toString())].filter(([k]) => k !== "q");

  const searchBox = (variant: "wide" | "narrow") => (
    <form
      method="get"
      action={def.path}
      role="search"
      aria-label={`Filter ${def.noun}`}
      className="relative min-w-0 flex-1 sm:max-w-xs"
      onSubmit={(e) => {
        e.preventDefault();
        applyText(text, "push");
      }}
    >
      {hidden.map(([k, v], i) => (
        <input key={`${k}-${i}`} type="hidden" name={k} value={v} />
      ))}
      <label htmlFor={`${searchId}-${variant}`} className="sr-only">
        {def.searchLabel}
      </label>
      <input
        ref={variant === "wide" ? wideSearch : narrowSearch}
        id={`${searchId}-${variant}`}
        name="q"
        type="search"
        value={text}
        placeholder={def.searchLabel}
        autoComplete="off"
        onChange={(e) => {
          const v = e.target.value;
          setText(v);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => applyText(v, "replace"), TEXT_DEBOUNCE_MS);
        }}
        onKeyDown={(e) => {
          if (e.key === "Backspace" && !text && n > 0) {
            e.preventDefault();
            go(withoutLast(def, filter));
          }
          if (e.key === "Escape" && text) {
            setText("");
            applyText("", "push");
          }
        }}
        className="min-h-9 w-full rounded-md border border-line bg-ink py-1.5 pr-8 pl-3 text-sm text-fg placeholder:text-muted/80 focus:border-brass focus:ring-2 focus:ring-brass/20 focus:outline-none"
      />
      <kbd aria-hidden="true" className="pointer-events-none absolute hidden md:block top-1/2 right-2 -translate-y-1/2 rounded border border-line px-1.5 font-mono text-[11px] text-muted">
        /
      </kbd>
      <noscript>
        <button type="submit" className="sr-only">
          Search
        </button>
      </noscript>
    </form>
  );

  const quick = barFacets.map((d) =>
    d.kind === "toggle" ? (
      <BarToggle key={d.key} def={d} filter={filter} counts={facets[d.key]} href={href} />
    ) : d.options ? (
      <BarSegments key={d.key} def={d} filter={filter} counts={facets[d.key]} href={href} />
    ) : (
      <button key={d.key} type="button" aria-haspopup="dialog" aria-expanded={popover === d.key} onClick={() => setPopover(d.key)} className={`${BTN} ${filter.facets[d.key]?.values.length ? "border-info/60" : ""}`}>
        {d.label}
        {filter.facets[d.key]?.values.length ? <span className="tabular-nums text-info">{filter.facets[d.key]!.values.length}</span> : null}
        <span aria-hidden="true" className="text-muted">
          ▾
        </span>
      </button>
    ),
  );

  const groupSort = (
    <>
      {def.groups && (
        <div role="group" aria-label="Group by" className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-muted">Group by</span>
          <span className="inline-flex overflow-hidden rounded-md border border-line-strong">
            {def.groups.map((g) => {
              const on = (filter.group ?? def.defaultGroup ?? "none") === g.key;
              return (
                <Link key={g.key} href={href({ ...filter, group: g.key })} scroll={false} aria-current={on ? "true" : undefined} className={`${SEG} border-r border-line-strong last:border-r-0 ${on ? ON : "text-fg-2 hover:bg-hover"}`}>
                  {g.label}
                </Link>
              );
            })}
          </span>
        </div>
      )}
      {sort && def.sorts.length > 1 && (
        <label className="flex items-center gap-1.5 text-xs">
          <span className="text-muted">Sort</span>
          <select value={filter.sort ?? def.defaultSort} onChange={(e) => go({ ...filter, sort: e.target.value })} className="min-h-8 rounded-md border border-line-strong bg-panel px-2 text-xs">
            {def.sorts.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  );

  return (
    <div className="space-y-2.5" aria-busy={pending || undefined}>
      {/* Wide screens: the bar. */}
      <div className="hidden flex-wrap items-center gap-2 md:flex">
        {searchBox("wide")}
        {quick}
        <div className="relative">
          <Tooltip label="Add a filter" shortcut="F" side="bottom">
            <button ref={addBtn} type="button" aria-haspopup="dialog" aria-expanded={popover !== null} onClick={() => setPopover((p) => (p === null ? "" : null))} className={BTN}>
              <span aria-hidden="true">+</span> Filter
            </button>
          </Tooltip>
          {popover !== null && (
            <Popover onClose={() => setPopover(null)} returnFocus={addBtn}>
              <FacetPanel def={def} filter={filter} facets={facets} initial={popover} keys={def.facets.filter((d) => !d.bar || (d.kind === "list" && !d.options)).map((d) => d.key)} onApply={(f) => (go(f), setPopover(null))} onCancel={() => setPopover(null)} />
            </Popover>
          )}
        </div>
      </div>

      {/* Narrow screens: search and "Filters (n)"; the facets open in a sheet. */}
      <div className="flex items-center gap-2 md:hidden">
        {searchBox("narrow")}
        <button type="button" aria-haspopup="dialog" onClick={() => setSheet(true)} className={`${BTN} min-h-9`}>
          Filters{n ? ` (${n})` : ""}
        </button>
      </div>
      {sheet && (
        <Sheet title={`Filter ${def.noun}`} onClose={() => setSheet(false)}>
          <div className="space-y-4">
            {barFacets.some((d) => d.kind === "toggle" || d.options) && (
              <div className="flex flex-wrap gap-2">{barFacets.filter((d) => d.kind === "toggle" || d.options).map((d) => (d.kind === "toggle" ? <BarToggle key={d.key} def={d} filter={filter} counts={facets[d.key]} href={href} /> : <BarSegments key={d.key} def={d} filter={filter} counts={facets[d.key]} href={href} />))}</div>
            )}
            <FacetPanel def={def} filter={filter} facets={facets} initial="" stacked keys={def.facets.filter((d) => !(d.bar && (d.kind === "toggle" || d.options))).map((d) => d.key)} onApply={(f) => go(f)} onCancel={() => setSheet(false)} />
            <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3">{groupSort}</div>
          </div>
        </Sheet>
      )}

      {chips.length > 0 && (
        <ul aria-label="Active filters" className="flex flex-wrap items-center gap-1.5">
          {chips.map((c) => (
            <li key={c.key} className="inline-flex items-center rounded-full border border-info/50 bg-info/10 text-xs text-fg">
              <button type="button" onClick={() => (c.key === "q" ? search.current?.focus() : setPopover(c.key.replace(/:range$/, "")))} className="py-1 pl-2.5 pr-1 text-left">
                <span className="text-fg-2">{c.label}</span>
                {c.text && <span className="ml-1 font-medium">{c.text}</span>}
              </button>
              <Tooltip label="Remove filter" side="bottom">
                <Link href={href(c.remove)} scroll={false} aria-label={`Remove ${c.label}${c.text ? ` ${c.text}` : ""} filter`} className="mr-1 inline-flex size-5 items-center justify-center rounded-full text-muted hover:bg-hover hover:text-fg">
                  <span aria-hidden="true">✕</span>
                </Link>
              </Tooltip>
            </li>
          ))}
          <li>
            <Link href={cleared} scroll={false} className="px-1.5 text-xs text-muted hover:text-fg">
              Clear all
            </Link>
          </li>
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="hidden flex-wrap items-center gap-4 md:flex">{groupSort}</div>
        <span role="status" aria-live="polite" className="text-xs text-muted">
          {pending ? "Updating…" : `${matching.toLocaleString()}${total !== undefined && total !== matching ? ` of ${total.toLocaleString()}` : ""} ${total === undefined && matching === 1 ? def.noun.replace(/ies$/, "y").replace(/s$/, "") : def.noun}`}
        </span>
        {trailing && <span className="ml-auto flex items-center gap-2">{trailing}</span>}
      </div>
    </div>
  );
}

function BarSegments({ def, filter, counts, href }: { def: FacetDef; filter: ListFilter; counts: Counts; href: (f: ListFilter) => string }) {
  const sel = filter.facets[def.key];
  const values = sel?.op === "any" ? sel.values : [];
  return (
    <div role="group" aria-label={def.label} className="inline-flex max-w-full overflow-x-auto rounded-md border border-line-strong">
      {def.default?.length ? (
        <Link href={href(withFacet(filter, def.key, { op: "any", values: [] }))} scroll={false} aria-pressed={!sel?.values.length} className={`${SEG} border-r border-line-strong ${!sel?.values.length ? ON : "text-fg-2 hover:bg-hover"}`}>
          All
        </Link>
      ) : null}
      {(def.options ?? []).map((o) => {
        const on = values.includes(o.value);
        const count = counts?.values.find((v) => v.value === o.value)?.count;
        const next = sel?.op === "none" ? withFacet(filter, def.key, { op: "any", values: [o.value] }) : toggleValue(filter, def.key, o.value);
        return (
          <Link key={o.value} href={href(next)} scroll={false} aria-pressed={on} className={`${SEG} border-r border-line-strong last:border-r-0 ${on ? ON : "text-fg-2 hover:bg-hover"}`}>
            {o.label}
            {count !== undefined && <span className={`tabular-nums ${count ? "text-muted" : "text-muted/60"}`}>{count}</span>}
          </Link>
        );
      })}
    </div>
  );
}

function BarToggle({ def, filter, counts, href }: { def: FacetDef; filter: ListFilter; counts: Counts; href: (f: ListFilter) => string }) {
  const on = !!filter.facets[def.key]?.values.length;
  const count = counts?.values.find((v) => v.value === "1")?.count;
  return (
    <Link href={href(withFacet(filter, def.key, on ? null : { op: "any", values: ["1"] }))} scroll={false} aria-pressed={on} className={`${BTN} ${on ? `border-info/60 ${ON}` : "text-fg-2"}`}>
      {def.label}
      {count !== undefined && <span className="tabular-nums text-muted">{count}</span>}
    </Link>
  );
}

/** The "+ Filter" popover: a labelled dialog; Esc or a click outside closes it and focus goes back to the button. */
function Popover({ children, onClose, returnFocus }: { children: ReactNode; onClose: () => void; returnFocus: React.RefObject<HTMLElement | null> }) {
  const box = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);
  // Keep it on screen: the button often sits at the bar's right end.
  useLayoutEffect(() => {
    const r = box.current?.getBoundingClientRect();
    if (r && r.right > window.innerWidth - 16) setShift(Math.min(r.left - 16, r.right - (window.innerWidth - 16)));
  }, []);
  useEffect(() => {
    const ret = returnFocus.current;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    const onDown = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node) && !ret?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
      ret?.focus();
    };
  }, [onClose, returnFocus]);
  return (
    <div ref={box} role="dialog" aria-label="Add a filter" style={shift ? { transform: `translateX(-${shift}px)` } : undefined} className="absolute top-full left-0 z-40 mt-1.5 w-[min(36rem,calc(100vw-2rem))] rounded-xl border border-line-strong bg-panel shadow-2xl">
      {children}
    </div>
  );
}

/** A full-height sheet (narrow screens), on the native modal dialog: focus trapped, Esc closes. */
function Sheet({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-y-auto bg-panel p-0 text-sm text-fg backdrop:bg-black/50"
    >
      <div className="sticky top-0 flex items-center justify-between border-b border-line bg-panel px-4 py-3">
        <h2 id={id} className="text-base font-semibold">
          {title}
        </h2>
        <button type="button" onClick={onClose} className={BTN}>
          Done
        </button>
      </div>
      <div className="p-4">{children}</div>
    </dialog>
  );
}

/** Facet list on the left, the chosen facet's values (or range) on the right; Apply commits. */
function FacetPanel({
  def,
  filter,
  facets,
  keys,
  initial,
  stacked = false,
  onApply,
  onCancel,
}: {
  def: ListPageDef;
  filter: ListFilter;
  facets: FacetCounts;
  keys: string[];
  initial: string;
  stacked?: boolean;
  onApply: (f: ListFilter) => void;
  onCancel: () => void;
}) {
  const list = def.facets.filter((d) => keys.includes(d.key));
  const [key, setKey] = useState(list.some((d) => d.key === initial) ? initial : (list[0]?.key ?? ""));
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!stacked) first.current?.focus();
  }, [stacked]);
  const current = list.find((d) => d.key === key);
  return (
    <div className={stacked ? "space-y-3" : "grid grid-cols-[11rem_1fr]"}>
      <ul aria-label="Facets" className={stacked ? "flex flex-wrap gap-1.5" : "max-h-[22rem] overflow-y-auto border-r border-line p-1.5"}>
        {list.map((d, i) => {
          const active = !!filter.facets[d.key]?.values.length || !!filter.ranges[d.key];
          const c = facets[d.key];
          const distinct = c && d.kind === "list" ? c.values.filter((v) => v.count > 0).length + c.more : null;
          return (
            <li key={d.key}>
              <button
                ref={i === 0 || d.key === key ? first : undefined}
                type="button"
                aria-current={d.key === key ? "true" : undefined}
                onClick={() => setKey(d.key)}
                className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-sm ${stacked ? "border border-line-strong" : ""} ${d.key === key ? "bg-hover text-fg" : "text-fg-2 hover:bg-hover"}`}
              >
                <span className={active ? "font-medium text-info" : ""}>{d.label}</span>
                {distinct !== null && <span className="text-xs tabular-nums text-muted">{distinct}</span>}
                {d.kind === "range" || d.kind === "date" ? <span className="text-xs text-muted">{d.kind === "date" ? "dates" : "range"}</span> : null}
              </button>
            </li>
          );
        })}
      </ul>
      {current && <FacetEditor key={current.key} def={current} filter={filter} counts={facets[current.key]} onApply={onApply} onCancel={onCancel} stacked={stacked} />}
    </div>
  );
}

function FacetEditor({ def, filter, counts, onApply, onCancel, stacked }: { def: FacetDef; filter: ListFilter; counts: Counts; onApply: (f: ListFilter) => void; onCancel: () => void; stacked: boolean }) {
  const sel = filter.facets[def.key];
  const [values, setValues] = useState<string[]>(sel?.values ?? []);
  const [op, setOp] = useState<"any" | "none">(sel?.op ?? "any");
  const [find, setFind] = useState("");
  const [min, setMin] = useState(filter.ranges[def.key]?.min ?? "");
  const [max, setMax] = useState(filter.ranges[def.key]?.max ?? "");
  const findId = useId();

  const apply = () => {
    if (def.kind === "range" || def.kind === "date") onApply(withRange(filter, def.key, { min: min || undefined, max: max || undefined }));
    else onApply(withFacet(filter, def.key, values.length ? { op: def.kind === "toggle" ? "any" : op, values } : def.default?.length ? { op: "any", values: [] } : null));
  };
  const all = counts?.values ?? [];
  const shown = all.filter((v) => !find || (v.label ?? v.value).toLowerCase().includes(find.toLowerCase()));
  const noun = def.label.toLowerCase();

  return (
    <form
      className={`space-y-3 ${stacked ? "" : "p-3"}`}
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
    >
      {def.kind === "list" && (
        <>
          {all.length > 8 && (
            <div>
              <label htmlFor={findId} className="sr-only">
                Find a {noun}
              </label>
              <input id={findId} type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder={`Find a ${noun}`} className="min-h-8 w-full rounded-md border border-line bg-ink px-2.5 text-sm focus:border-brass focus:outline-none" />
            </div>
          )}
          <fieldset className="max-h-56 space-y-0.5 overflow-y-auto">
            <legend className="sr-only">{def.label}</legend>
            {shown.length === 0 && <p className="py-2 text-sm text-muted">{all.length ? "Nothing matches." : "No values with the other filters applied."}</p>}
            {shown.map((v) => (
              <label key={v.value} className={`flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-sm hover:bg-hover ${v.count === 0 && !values.includes(v.value) ? "text-muted" : ""}`}>
                <input type="checkbox" checked={values.includes(v.value)} onChange={() => setValues((xs) => (xs.includes(v.value) ? xs.filter((x) => x !== v.value) : [...xs, v.value]))} />
                <span className="min-w-0 flex-1 truncate">{v.label ?? valueLabel(def, counts, v.value)}</span>
                <span className="text-xs tabular-nums text-muted">{v.count}</span>
              </label>
            ))}
          </fieldset>
          {counts && counts.more > 0 && <p className="text-xs text-muted">{counts.more} more not listed: narrow with search or the other filters.</p>}
          <div role="radiogroup" aria-label="Match" className="inline-flex overflow-hidden rounded-md border border-line-strong text-xs">
            {(["any", "none"] as const).map((o) => (
              <button key={o} type="button" role="radio" aria-checked={op === o} onClick={() => setOp(o)} className={`${SEG} border-r border-line-strong last:border-r-0 ${op === o ? ON : "text-fg-2 hover:bg-hover"}`}>
                {o === "any" ? "is any of" : "is none of"}
              </button>
            ))}
          </div>
        </>
      )}
      {def.kind === "toggle" && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={values.includes("1")} onChange={(e) => setValues(e.target.checked ? ["1"] : [])} />
          {def.label}
          {counts?.values[0] && <span className="text-xs tabular-nums text-muted">{counts.values[0].count}</span>}
        </label>
      )}
      {(def.kind === "range" || def.kind === "date") && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="space-y-1 text-xs">
            <span className="block text-muted">{def.kind === "date" ? "From" : `At least${def.unit ? ` (${def.unit})` : ""}`}</span>
            <input type={def.kind === "date" ? "date" : "number"} value={min} onChange={(e) => setMin(e.target.value)} className="min-h-8 w-36 rounded-md border border-line bg-ink px-2 text-sm" />
          </label>
          <label className="space-y-1 text-xs">
            <span className="block text-muted">{def.kind === "date" ? "Until" : `At most${def.unit ? ` (${def.unit})` : ""}`}</span>
            <input type={def.kind === "date" ? "date" : "number"} value={max} onChange={(e) => setMax(e.target.value)} className="min-h-8 w-36 rounded-md border border-line bg-ink px-2 text-sm" />
          </label>
        </div>
      )}
      <p className="text-xs text-muted">{def.hint ?? (def.kind === "list" ? "Counts reflect the other filters already applied." : null)}</p>
      <div className="flex justify-end gap-2">
        {!stacked && (
          <button type="button" onClick={onCancel} className={BTN}>
            Cancel
          </button>
        )}
        <button type="submit" className="inline-flex min-h-8 items-center rounded-md bg-accent px-3 text-xs font-medium text-on-accent hover:bg-accent/90">
          Apply
        </button>
      </div>
    </form>
  );
}
