"use client";

import type { SearchResults } from "@charthouse/contracts";
import { findingPanel, imagePanel, issuePanel, releasePanel, withPanelStack, type PanelEntry } from "@charthouse/core/panel-stack";
import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import { searchEverything } from "@/app/(app)/search-actions";
import { ICONS, NAV_FOOTER, NAV_GROUPS } from "@/components/nav-links";

export type PaletteDoc = { slug: string; title: string };

type Item = { id: string; group: string; label: string; sub?: string; href: string; icon: ReactNode; tag?: string; mono?: boolean };

const DRIVER: Record<string, string> = { flux: "Flux", argocd: "Argo CD", helm: "Helm", managed: "Managed" };
const STATUS: Record<string, string> = { planned: "Planned", approved: "Approved", running: "Running", paused: "Paused", done: "Done", aborted: "Aborted" };
const MANAGER: Record<string, string> = { helm: "Helm", flux: "Flux", argocd: "Argo CD" };
const SEVERITY: Record<string, string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low", unknown: "Unknown severity" };

/** A list page with one panel open: the palette opens CVEs, images, releases and issues as slide-in panels. */
const panelHref = (path: string, entry: PanelEntry, search = "") => `${path}${withPanelStack(search, [entry])}`;
const DEBOUNCE_MS = 150;
/** Server search starts at two characters; actions, pages and docs filter from the first. */
const MIN_SEARCH = 2;

const ACTIONS: { label: string; sub: string; href: string; keywords: string }[] = [
  { label: "Plan a rollout", sub: "Pick a chart, a version and a slice of the fleet", href: "/rollouts/new", keywords: "deploy upgrade release" },
  { label: "Import a chart", sub: "From a Helm repository, an OCI registry or a packaged archive", href: "/charts/import", keywords: "helm repo oci registry ghcr tgz upload add" },
  { label: "New chart", sub: "Author a chart from a template", href: "/charts/new", keywords: "create author template" },
  { label: "Register a cluster", sub: "Add a cluster and install its agent", href: "/fleet/new", keywords: "add cluster agent fleet" },
  { label: "Schedule a change freeze", sub: "Hold rollouts in an environment for a window", href: "/settings/freezes", keywords: "freeze block window" },
  { label: "Invite a member", sub: "Settings → Members", href: "/settings/members", keywords: "user team invite people" },
];

const PAGES = [...NAV_GROUPS.flatMap((g) => g.items), ...NAV_FOOTER];

const GLYPH = {
  chart: <span aria-hidden="true">⎈</span>,
  rollout: ICONS.rollouts,
  crd: <span aria-hidden="true" className="font-mono text-[11px]">{"{ }"}</span>,
  cluster: ICONS.clusters,
  doc: ICONS.docs,
  cve: <span aria-hidden="true" className="font-mono text-[10px] font-semibold">CVE</span>,
  image: <span aria-hidden="true">▣</span>,
  release: <span aria-hidden="true">⎈</span>,
  issue: <span aria-hidden="true">!</span>,
};

const matches = (q: string, ...fields: (string | null | undefined)[]) => {
  const n = q.toLowerCase();
  return fields.some((f) => f?.toLowerCase().includes(n));
};

function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <mark className="bg-transparent font-semibold text-brand">{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

function buildItems(raw: string, results: SearchResults | null, docs: PaletteDoc[]): Item[] {
  const commandsOnly = raw.startsWith(">");
  const q = (commandsOnly ? raw.slice(1) : raw).trim();
  const items: Item[] = [];

  // Actions: contextual ones for the top chart hits first, then the static ones.
  if (!commandsOnly && results) {
    for (const c of results.charts.filter((c) => !c.archived).slice(0, 2)) {
      items.push({ id: `act-plan-${c.id}`, group: "Actions", label: `Plan a rollout of ${c.name}`, sub: "Pick a version and a slice of the fleet", href: `/rollouts/new?chart=${c.id}`, icon: ICONS.arrow });
      if (!c.source) {
        items.push({ id: `act-watch-${c.id}`, group: "Actions", label: `Watch an image for ${c.name}`, sub: "Build new chart versions from new image tags", href: `/charts/${c.id}?tab=images`, icon: ICONS.plus });
      }
    }
  }
  for (const a of ACTIONS) {
    if (!q || matches(q, a.label, a.keywords)) items.push({ id: `act-${a.href}`, group: "Actions", label: a.label, sub: a.sub, href: a.href, icon: ICONS.plus });
  }
  for (const p of PAGES) {
    if (!q || matches(q, p.label)) items.push({ id: `page-${p.href}`, group: "Go to", label: p.label, href: p.href, icon: p.icon });
  }
  if (commandsOnly || !q) return items;

  if (results) {
    for (const c of results.charts) {
      items.push({
        id: `chart-${c.id}`,
        group: "Charts",
        label: c.name,
        sub: [c.latestVersion ?? "no published version", c.source ? `from ${c.source}` : "authored", c.archived ? "archived" : null].filter(Boolean).join(" · "),
        href: `/charts/${c.id}`,
        icon: GLYPH.chart,
        tag: "Chart",
      });
    }
    for (const r of results.rollouts) {
      items.push({ id: `rollout-${r.ref}`, group: "Rollouts", label: `${r.ref} · ${r.chart} → ${r.toVersion}`, sub: STATUS[r.status] ?? r.status, href: `/rollouts/${encodeURIComponent(r.ref)}`, icon: GLYPH.rollout, tag: "Rollout" });
    }
    for (const c of results.crds) {
      items.push({ id: `crd-${c.name}`, group: "CRDs", label: c.name, sub: `${c.kind} · ${c.group}`, href: `/crds/${encodeURIComponent(c.name)}`, icon: GLYPH.crd, tag: "CRD", mono: true });
    }
    for (const c of results.clusters) {
      items.push({
        id: `cluster-${c.id}`,
        group: "Clusters",
        label: c.name,
        sub: [c.environment, c.region, DRIVER[c.driver] ?? c.driver].filter(Boolean).join(" · "),
        href: `/fleet/${c.id}`,
        icon: GLYPH.cluster,
        tag: "Cluster",
      });
    }
    for (const r of results.releases ?? []) {
      items.push({
        id: `release-${r.clusterId}/${r.managedBy}/${r.namespace}/${r.name}`,
        group: "Releases",
        label: `${r.name} on ${r.cluster}`,
        sub: [`${r.chart} ${r.version}`, r.namespace, MANAGER[r.managedBy] ?? r.managedBy, r.inCatalog ? null : "not in the catalog"].filter(Boolean).join(" · "),
        href: panelHref(`/fleet/${r.clusterId}`, releasePanel(r)),
        icon: GLYPH.release,
        tag: "Release",
      });
    }
    for (const c of results.cves ?? []) {
      items.push({ id: `cve-${c.id}`, group: "Vulnerabilities", label: c.id, sub: [SEVERITY[c.severity], c.title].filter(Boolean).join(" · "), href: panelHref("/vulnerabilities", findingPanel(c.id)), icon: GLYPH.cve, tag: "CVE", mono: true });
    }
    for (const i of results.images ?? []) {
      items.push({
        id: `image-${i.key}`,
        group: "Images",
        label: i.display,
        sub: [i.digest ? i.digest.slice(0, 19) : "no digest reported", `${i.releases} ${i.releases === 1 ? "release" : "releases"}`].join(" · "),
        href: panelHref("/images", imagePanel(i.key)),
        icon: GLYPH.image,
        tag: "Image",
        mono: true,
      });
    }
    for (const i of results.issues ?? []) {
      items.push({ id: `issue-${i.key}`, group: "Issues", label: i.title, sub: SEVERITY[i.severity], href: panelHref("/issues", issuePanel(i.key), "status=all"), icon: GLYPH.issue, tag: "Issue" });
    }
  }
  for (const d of docs.filter((d) => matches(q, d.title, d.slug)).slice(0, 5)) {
    items.push({ id: `doc-${d.slug}`, group: "Docs", label: d.title, sub: "Handbook", href: `/docs/${d.slug}`, icon: GLYPH.doc, tag: "Docs" });
  }
  return items;
}

/**
 * ⌘K / Ctrl+K: navigate, run common actions and search the organization's
 * charts, rollouts, CRDs, clusters, releases, CVEs, running images and issues
 * (the API's search.query), plus the handbook. CVEs, images, releases and
 * issues open as slide-in panels over their list page. An ARIA combobox: the input owns a listbox of options and points
 * at the active one with aria-activedescendant.
 */
export function CommandPalette({ open, onClose, docs }: { open: boolean; onClose: () => void; docs: PaletteDoc[] }) {
  const router = useRouter();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResults | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const seq = useRef(0);

  // Open: remember focus, start fresh. Close: give focus back.
  useEffect(() => {
    if (open) {
      returnFocus.current = document.activeElement as HTMLElement | null;
      setQuery("");
      setResults(null);
      setError(null);
      setActive(0);
      requestAnimationFrame(() => input.current?.focus());
    } else {
      returnFocus.current?.focus?.();
    }
  }, [open]);

  // Debounced server search; stale responses are dropped.
  const term = query.startsWith(">") ? "" : query.trim();
  useEffect(() => {
    if (!open) return;
    const id = ++seq.current;
    if (term.length < MIN_SEARCH) {
      setResults(null);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    const t = setTimeout(async () => {
      const out = await searchEverything(term).catch(() => ({ results: null, error: "Search failed" }) as const);
      if (id !== seq.current) return;
      setLoading(false);
      setResults(out.results);
      setError(out.error);
    }, DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [term, open]);

  const items = useMemo(() => buildItems(query, results, docs), [query, results, docs]);
  const groups = useMemo(() => {
    const out: { name: string; items: { item: Item; index: number }[] }[] = [];
    items.forEach((item, index) => {
      const g = out.at(-1)?.name === item.group ? out.at(-1)! : (out.push({ name: item.group, items: [] }), out.at(-1)!);
      g.items.push({ item, index });
    });
    return out;
  }, [items]);

  useEffect(() => setActive(0), [query, results]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!open) return null;

  const optionId = (i: number) => `${listId}-opt-${i}`;
  const highlightQuery = (query.startsWith(">") ? query.slice(1) : query).trim();

  function go(item: Item | undefined, newTab = false) {
    if (!item) return;
    if (newTab) window.open(item.href, "_blank", "noopener");
    else router.push(item.href);
    onClose();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    const n = items.length;
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        if (n) setActive((a) => (a + 1) % n);
        break;
      case "ArrowUp":
        e.preventDefault();
        if (n) setActive((a) => (a - 1 + n) % n);
        break;
      case "Home":
        if (n && e.ctrlKey) {
          e.preventDefault();
          setActive(0);
        }
        break;
      case "End":
        if (n && e.ctrlKey) {
          e.preventDefault();
          setActive(n - 1);
        }
        break;
      case "Enter":
        e.preventDefault();
        go(items[active], e.metaKey || e.ctrlKey);
        break;
      case "Escape":
        e.preventDefault();
        onClose();
        break;
      case "Tab":
        // Focus stays in the dialog: the input is its only stop.
        e.preventDefault();
        break;
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[12vh]">
      <div className="absolute inset-0 bg-black/50" onMouseDown={onClose} aria-hidden="true" />
      <div role="dialog" aria-modal="true" aria-label="Command palette" className="relative w-full max-w-2xl overflow-hidden rounded-xl border border-line-strong bg-panel shadow-2xl">
        <div className="flex items-center gap-3 border-b border-line px-4 py-3">
          <span className="text-muted">{ICONS.search}</span>
          <input
            ref={input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={items.length ? optionId(active) : undefined}
            aria-label="Search or type a command"
            placeholder="Search charts, releases, CVEs, images, issues… or type > for commands"
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-base text-fg outline-none placeholder:text-muted"
            // The dialog frames the field; the global focus ring (unlayered CSS) would double it.
            style={{ outline: "none" }}
          />
          {loading && <span className="text-xs text-muted">Searching…</span>}
          <kbd className="rounded border border-line px-1.5 font-mono text-[11px] text-muted">esc</kbd>
        </div>
        <div ref={list} id={listId} role="listbox" aria-label="Results" className="max-h-[60vh] overflow-y-auto py-1.5">
          {groups.map((g) => {
            const headingId = `${listId}-${g.name.replace(/\W+/g, "-")}`;
            return (
              <div key={g.name} role="group" aria-labelledby={headingId}>
                <div id={headingId} role="presentation" className="px-4 pt-2.5 pb-1 text-[11px] font-medium tracking-wider text-muted uppercase">
                  {g.name}
                </div>
                {g.items.map(({ item, index }) => (
                  <div
                    key={item.id}
                    id={optionId(index)}
                    role="option"
                    aria-selected={index === active}
                    data-index={index}
                    onMouseMove={() => index !== active && setActive(index)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => go(item, e.metaKey || e.ctrlKey)}
                    className={`mx-1.5 flex cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 ${index === active ? "bg-hover ring-1 ring-line-strong" : ""}`}
                  >
                    <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-panel-2 text-fg-2 ring-1 ring-line">{item.icon}</span>
                    <span className="min-w-0 flex-1">
                      <span className={`block truncate ${item.mono ? "font-mono text-[13px]" : ""}`}>
                        <Highlight text={item.label} query={highlightQuery} />
                      </span>
                      {item.sub && <span className="block truncate text-xs text-muted">{item.sub}</span>}
                    </span>
                    {index === active ? <span className="text-xs text-muted">↵</span> : item.tag && <span className="text-xs text-muted">{item.tag}</span>}
                  </div>
                ))}
              </div>
            );
          })}
          {items.length === 0 && !loading && <p className="px-4 py-6 text-center text-muted">{error ?? `Nothing matches “${highlightQuery}”.`}</p>}
          {items.length > 0 && error && <p className="px-4 py-2 text-xs text-break">{error}</p>}
        </div>
        <div className="hidden items-center gap-4 border-t border-line px-4 py-2 text-xs text-muted sm:flex">
          <span>
            <kbd className="rounded border border-line px-1 font-mono">↑</kbd> <kbd className="rounded border border-line px-1 font-mono">↓</kbd> move
          </span>
          <span>
            <kbd className="rounded border border-line px-1 font-mono">↵</kbd> open
          </span>
          <span>
            <kbd className="rounded border border-line px-1 font-mono">⌘</kbd> <kbd className="rounded border border-line px-1 font-mono">↵</kbd> new tab
          </span>
          <span className="ml-auto">
            Type <kbd className="rounded border border-line px-1 font-mono">&gt;</kbd> for commands only
          </span>
        </div>
      </div>
    </div>
  );
}
