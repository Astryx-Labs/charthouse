"use client";

/**
 * Generic table primitives for long lists: typed columns, click-to-sort
 * headers (as links, so sorting can live in the URL and run on the server),
 * row checkboxes with a select-all header, a column picker whose choice is
 * remembered per browser, pagination links and CSV export. The fleet list
 * uses it first; other lists can adopt it as they grow.
 */
import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

export type Column<T> = {
  id: string;
  header: ReactNode;
  cell: (row: T) => ReactNode;
  /** Sort key sent to the server when the header is clicked; omit for unsortable columns. */
  sortKey?: string;
  /** false: always shown, not in the column picker. */
  hideable?: boolean;
  defaultHidden?: boolean;
  /** Plain-text value for CSV export; omit to leave the column out of exports. */
  csv?: (row: T) => string | number | null | undefined;
  className?: string;
};

export type SortState = { key: string; dir: "asc" | "desc" };

// ---------------------------------------------------------------------------
// Column visibility (remembered per browser; storage may be unavailable)

function readStored(key: string): string[] | null {
  try {
    const raw = window.localStorage.getItem(key);
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : null;
  } catch {
    return null;
  }
}

/** Hidden column ids, persisted under `persistKey`. Starts from the defaults so server and client render the same. */
export function useColumnVisibility<T>(columns: Column<T>[], persistKey?: string) {
  const defaults = useMemo(() => columns.filter((c) => c.defaultHidden).map((c) => c.id), [columns]);
  const [hidden, setHidden] = useState<string[]>(defaults);
  useEffect(() => {
    if (!persistKey) return;
    const stored = readStored(persistKey);
    if (stored) setHidden(stored);
  }, [persistKey]);
  const update = (next: string[]) => {
    setHidden(next);
    if (!persistKey) return;
    try {
      window.localStorage.setItem(persistKey, JSON.stringify(next));
    } catch {
      // Private window or blocked storage: the choice lasts for this page only.
    }
  };
  const toggle = (id: string) => update(hidden.includes(id) ? hidden.filter((h) => h !== id) : [...hidden, id]);
  const visible = columns.filter((c) => c.hideable === false || !hidden.includes(c.id));
  return { hidden, visible, toggle, reset: () => update(defaults) };
}

export function ColumnPicker<T>({ columns, hidden, toggle, reset }: { columns: Column<T>[]; hidden: string[]; toggle: (id: string) => void; reset: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const menuId = useId();
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <button type="button" aria-expanded={open} aria-controls={menuId} onClick={() => setOpen(!open)} className={toolbarButton}>
        Columns
      </button>
      {open && (
        <div id={menuId} className="absolute right-0 z-20 mt-1 w-56 rounded-md border border-line bg-panel p-2 shadow-lg">
          <fieldset className="space-y-1">
            <legend className="px-1 pb-1 text-xs text-muted">Show columns</legend>
            {columns
              .filter((c) => c.hideable !== false)
              .map((c) => (
                <label key={c.id} className="flex items-center gap-2 rounded px-1 py-1 hover:bg-hover">
                  <input type="checkbox" checked={!hidden.includes(c.id)} onChange={() => toggle(c.id)} />
                  <span>{c.header}</span>
                </label>
              ))}
          </fieldset>
          <button type="button" onClick={reset} className="mt-1 w-full rounded px-1 py-1 text-left text-xs text-muted hover:bg-hover hover:text-fg">
            Reset to default
          </button>
        </div>
      )}
    </div>
  );
}

export const toolbarButton = "inline-flex min-h-9 items-center gap-1.5 rounded-md border border-line-strong bg-panel px-3 text-sm font-medium hover:bg-hover disabled:opacity-50";

// ---------------------------------------------------------------------------
// The table

export function DataTable<T>({
  rows,
  columns,
  rowId,
  rowLabel,
  sort,
  sortHref,
  selected,
  onSelectedChange,
  empty = "Nothing matches.",
  maxHeight,
  caption,
}: {
  rows: T[];
  /** The visible columns (see useColumnVisibility). */
  columns: Column<T>[];
  rowId: (row: T) => string;
  /** For the row checkbox's accessible name ("Select prod-use1-b"). */
  rowLabel?: (row: T) => string;
  sort?: SortState;
  /** Where clicking a sortable header goes (server-side sort through the URL). */
  sortHref?: (key: string, dir: "asc" | "desc") => string;
  /** With a selection, rows get checkboxes. */
  selected?: Set<string>;
  onSelectedChange?: (next: Set<string>) => void;
  empty?: ReactNode;
  /** CSS max-height for the scroll area; the header stays put. */
  maxHeight?: string;
  caption?: string;
}) {
  const selectable = !!selected && !!onSelectedChange;
  const ids = rows.map(rowId);
  const allOnPage = selectable && ids.length > 0 && ids.every((id) => selected!.has(id));
  const someOnPage = selectable && ids.some((id) => selected!.has(id));
  const headRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (headRef.current) headRef.current.indeterminate = someOnPage && !allOnPage;
  }, [someOnPage, allOnPage]);

  const togglePage = () => {
    const next = new Set(selected);
    for (const id of ids) {
      if (allOnPage) next.delete(id);
      else next.add(id);
    }
    onSelectedChange!(next);
  };
  const toggleRow = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onSelectedChange!(next);
  };

  return (
    <div className="overflow-auto rounded-lg border border-line bg-panel" style={maxHeight ? { maxHeight } : undefined}>
      <table className="w-full border-collapse text-left text-sm">
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead>
          <tr>
            {selectable && (
              <th scope="col" className={`${thClass} w-8`}>
                <input ref={headRef} type="checkbox" aria-label="Select every row on this page" checked={allOnPage} onChange={togglePage} />
              </th>
            )}
            {columns.map((c) => {
              const active = sort && c.sortKey && sort.key === c.sortKey;
              const nextDir = active && sort!.dir === "asc" ? "desc" : active ? "asc" : "asc";
              return (
                <th key={c.id} scope="col" aria-sort={active ? (sort!.dir === "asc" ? "ascending" : "descending") : undefined} className={`${thClass} ${c.className ?? ""}`}>
                  {c.sortKey && sortHref ? (
                    <Link href={sortHref(c.sortKey, nextDir)} scroll={false} className={`inline-flex items-center gap-1 hover:text-fg ${active ? "text-fg" : ""}`}>
                      {c.header}
                      <span aria-hidden="true" className="text-[10px]">
                        {active ? (sort!.dir === "asc" ? "▲" : "▼") : ""}
                      </span>
                    </Link>
                  ) : (
                    c.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={columns.length + (selectable ? 1 : 0)} className="px-4 py-8 text-center text-muted">
                {empty}
              </td>
            </tr>
          ) : (
            rows.map((row) => {
              const id = rowId(row);
              const on = selectable && selected!.has(id);
              return (
                <tr key={id} className={`border-b border-line/70 last:border-b-0 ${on ? "bg-info/5" : "hover:bg-hover/50"}`}>
                  {selectable && (
                    <td className="py-2 pl-4 pr-1">
                      <input type="checkbox" aria-label={`Select ${rowLabel ? rowLabel(row) : id}`} checked={on} onChange={() => toggleRow(id)} />
                    </td>
                  )}
                  {columns.map((c) => (
                    <td key={c.id} className={`whitespace-nowrap px-3 py-2 first:pl-4 last:pr-4 ${c.className ?? ""}`}>
                      {c.cell(row)}
                    </td>
                  ))}
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}

const thClass = "sticky top-0 z-10 border-b border-line bg-panel-2 px-3 py-2 font-medium text-muted first:pl-4 last:pr-4";

// ---------------------------------------------------------------------------
// Pagination and export

export function Pagination({ page, pageSize, total, hrefFor }: { page: number; pageSize: number; total: number; hrefFor: (page: number) => string }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);
  const link = (p: number, label: string) =>
    p < 1 || p > pages || p === page ? (
      <span className="rounded px-2 py-1 text-muted/60">{label}</span>
    ) : (
      <Link href={hrefFor(p)} scroll={false} className="rounded px-2 py-1 hover:bg-hover hover:text-fg">
        {label}
      </Link>
    );
  return (
    <nav aria-label="Pages" className="flex flex-wrap items-center gap-2 text-xs text-muted">
      <span>
        Showing {from}–{to} of {total}
      </span>
      {pages > 1 && (
        <span className="ml-auto flex items-center gap-1">
          {link(1, "« First")}
          {link(page - 1, "‹ Prev")}
          <span className="px-2">
            Page {page} of {pages}
          </span>
          {link(page + 1, "Next ›")}
          {link(pages, "Last »")}
        </span>
      )}
    </nav>
  );
}

/** A spreadsheet must not run a cell as a formula. */
function csvCell(v: string | number | null | undefined): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv<T>(rows: T[], columns: Column<T>[]): string {
  const cols = columns.filter((c) => c.csv);
  const head = cols.map((c) => csvCell(typeof c.header === "string" ? c.header : c.id)).join(",");
  return [head, ...rows.map((r) => cols.map((c) => csvCell(c.csv!(r))).join(","))].join("\n") + "\n";
}

/** Save text as a file in the browser. */
export function downloadText(filename: string, text: string, type = "text/csv;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
