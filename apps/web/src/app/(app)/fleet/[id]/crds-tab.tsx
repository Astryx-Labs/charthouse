"use client";

import type { ClusterDetail, DriftStatus } from "@charthouse/contracts";
import Link from "next/link";
import { useId, useMemo, useState } from "react";

import { DRIFT_LABEL } from "@/components/fleet";
import { inputClass } from "@/components/ui";

import { isDrift, needsMigration } from "./cluster-util";

type Crd = ClusterDetail["crds"][number];
export type CrdFilter = "all" | "drift" | "behind" | "untracked" | "migration";
type GroupBy = "group" | "chart" | "flat";

const MATCH: Record<CrdFilter, (c: Crd) => boolean> = {
  all: () => true,
  drift: (c) => isDrift(c.drift),
  behind: (c) => c.drift === "behind",
  untracked: (c) => c.drift === "untracked",
  migration: needsMigration,
};
const FILTERS: { id: CrdFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "drift", label: "Drift" },
  { id: "behind", label: "Behind" },
  { id: "untracked", label: "Untracked" },
  { id: "migration", label: "Storage migration needed" },
];
const GROUP_BY: { id: GroupBy; label: string }[] = [
  { id: "group", label: "By API group" },
  { id: "chart", label: "By chart" },
  { id: "flat", label: "Flat" },
];
// Worst first, for a group's status.
const ORDER: DriftStatus[] = ["ahead", "modified", "behind", "in_sync", "untracked"];
const PAGE = 10;

function ShippedBy({ s }: { s: Crd["shippedBy"] }) {
  if (!s) return <span className="text-muted">no running release ships these</span>;
  if (s.kind === "source") return <span className="text-fg-2">{s.name}</span>;
  const name = s.chartId ? (
    <Link href={`/charts/${s.chartId}`} className="hover:text-brass">
      {s.name}
    </Link>
  ) : (
    s.name
  );
  return (
    <span>
      {name}
      {(s.version || s.kind === "running") && (
        <span className="ml-1.5 text-xs text-muted">
          {[s.version, s.kind === "running" ? "not imported" : null].filter(Boolean).join(" · ")}
        </span>
      )}
    </span>
  );
}

function CrdRows({ crds }: { crds: Crd[] }) {
  return (
    <table className="w-full border-collapse text-left">
      <thead className="text-muted">
        <tr className="border-b border-line">
          <th scope="col" className="py-2 pr-3 pl-10 font-medium">
            CRD
          </th>
          <th scope="col" className="px-3 py-2 font-medium">
            Served
          </th>
          <th scope="col" className="px-3 py-2 font-medium">
            Stored in etcd
          </th>
          <th scope="col" className="px-3 py-2 font-medium">
            Objects
          </th>
          <th scope="col" className="px-3 py-2 pr-4 font-medium">
            Drift
          </th>
        </tr>
      </thead>
      <tbody className="[&>tr:not(:last-child)]:border-b [&>tr]:border-line/60">
        {crds.map((x) => {
          const unserved = x.storedVersions.filter((v) => !x.servedVersions.includes(v));
          return (
            <tr key={x.name}>
              <td className="py-2 pr-3 pl-10 font-mono text-sm">
                <Link href={`/crds/${x.name}${x.expectedRevisionId ? `?to=${x.expectedRevisionId}` : ""}`} className="hover:text-brass">
                  {x.name}
                </Link>
              </td>
              <td className="px-3 py-2 font-mono text-sm text-muted">{x.servedVersions.join(", ")}</td>
              <td className="px-3 py-2 font-mono text-sm">
                {x.storedVersions.join(", ")}
                {unserved.length > 0 && (
                  <span className="ml-2 font-sans text-xs text-break" title="etcd may hold objects in a version the CRD no longer serves">
                    {unserved.join(", ")} not served
                  </span>
                )}
                {unserved.length === 0 && needsMigration(x) && <span className="ml-2 font-sans text-xs text-warn">migration needed</span>}
              </td>
              <td className="px-3 py-2 font-mono text-sm text-fg-2" title={x.objects === null ? "Not counted: the agent is older or can't list this CRD's group" : "Custom resources of this CRD on the cluster"}>
                {x.objects === null ? <span className="font-sans text-muted">—</span> : x.objects.toLocaleString("en-US")}
              </td>
              <td className="px-3 py-2 pr-4 text-sm">
                <span className={DRIFT_LABEL[x.drift].cls} title={DRIFT_LABEL[x.drift].hint}>
                  {DRIFT_LABEL[x.drift].label}
                </span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Group({ id, title, crds }: { id: string; title: string; crds: Crd[] }) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const panel = `${id}-panel`;
  // The most common source in the group.
  const sources = new Map<string, { s: Crd["shippedBy"]; n: number }>();
  for (const c of crds) {
    const k = c.shippedBy ? `${c.shippedBy.kind}:${c.shippedBy.name}` : "";
    sources.set(k, { s: c.shippedBy, n: (sources.get(k)?.n ?? 0) + 1 });
  }
  const top = [...sources.values()].sort((a, b) => b.n - a.n)[0]!;
  const worst = ORDER.find((d) => crds.some((c) => c.drift === d))!;
  const migration = crds.filter(needsMigration).length;
  const shown = all ? crds : crds.slice(0, PAGE);
  return (
    <div className="border-b border-line last:border-b-0">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,2fr)_11rem]">
        <button type="button" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)} className="flex min-h-9 min-w-0 items-center gap-2 text-left font-mono text-sm hover:text-brass">
          <span aria-hidden="true" className={`inline-block w-3 text-muted transition-transform ${open ? "rotate-90" : ""}`}>
            ▸
          </span>
          <span className="truncate">{title}</span>
          <span className="rounded bg-panel-2 px-1.5 font-sans text-xs tabular-nums text-muted">{crds.length}</span>
        </button>
        <span className="hidden min-w-0 truncate text-sm sm:block">
          <ShippedBy s={top.s} />
          {sources.size > 1 && <span className="ml-1.5 text-xs text-muted">+{sources.size - 1} more</span>}
        </span>
        <span className="flex items-center justify-end gap-2 text-sm">
          {migration > 0 && <span className="text-xs text-warn">{migration} to migrate</span>}
          <span className={DRIFT_LABEL[worst].cls}>{DRIFT_LABEL[worst].label}</span>
        </span>
      </div>
      {open && (
        <div id={panel} className="overflow-x-auto border-t border-line/60 bg-panel-2/40">
          <div className="min-w-[760px]">
            <CrdRows crds={shown} />
          </div>
          {crds.length > PAGE && (
            <p className="px-10 py-2 text-xs text-muted">
              Showing {shown.length} of {crds.length} ·{" "}
              <button type="button" onClick={() => setAll(!all)} className="text-brass hover:underline">
                {all ? "Show fewer" : "Show all"}
              </button>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

const groupOf = (c: Crd) => c.group || c.name.slice(c.name.indexOf(".") + 1);

/** The cluster's live CRDs: search, drift filters, grouped by API group or chart (collapsed), or flat. */
export function CrdsTab({ crds, initialFilter = "all" }: { crds: Crd[]; initialFilter?: CrdFilter }) {
  const id = useId();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<CrdFilter>(initialFilter);
  const [by, setBy] = useState<GroupBy>("group");
  const searched = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return needle ? crds.filter((c) => c.name.toLowerCase().includes(needle) || groupOf(c).toLowerCase().includes(needle) || c.kind.toLowerCase().includes(needle)) : crds;
  }, [crds, q]);
  const shown = searched.filter(MATCH[filter]);
  const groups = useMemo(() => {
    if (by === "flat") return [];
    const m = new Map<string, Crd[]>();
    for (const c of shown) {
      const k = by === "group" ? groupOf(c) : (c.shippedBy?.name ?? "Unknown source");
      m.set(k, [...(m.get(k) ?? []), c]);
    }
    return [...m].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  }, [shown, by]);
  const chip = "inline-flex min-h-8 items-center gap-1.5 rounded-full border px-3 text-sm";
  const seg = "inline-flex min-h-8 items-center rounded px-2.5 text-sm";

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="w-full sm:w-72">
          <label htmlFor={`${id}-q`} className="sr-only">
            Search CRDs
          </label>
          <input id={`${id}-q`} type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${crds.length} CRDs or API groups`} className={`${inputClass} py-1.5`} />
        </div>
        <div role="group" aria-label="Filter CRDs" className="flex flex-wrap gap-1.5">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={`${chip} ${filter === f.id ? "border-accent bg-accent/10 text-fg" : "border-line text-muted hover:text-fg"}`}
            >
              {f.label} <span className="tabular-nums text-xs">{searched.filter(MATCH[f.id]).length}</span>
            </button>
          ))}
        </div>
        <div role="group" aria-label="Group CRDs" className="inline-flex rounded-md border border-line bg-panel-2 p-0.5 sm:ml-auto">
          {GROUP_BY.map((g) => (
            <button key={g.id} type="button" aria-pressed={by === g.id} onClick={() => setBy(g.id)} className={`${seg} ${by === g.id ? "bg-panel font-medium text-fg shadow-sm" : "text-muted hover:text-fg"}`}>
              {g.label}
            </button>
          ))}
        </div>
      </div>

      <section aria-label={by === "flat" ? "CRDs" : by === "group" ? "CRDs by API group" : "CRDs by chart"} className="rounded-lg border border-line bg-panel">
        {shown.length === 0 ? (
          <p className="p-4 text-muted">{crds.length ? "No CRDs match." : "The agent reported no CRDs."}</p>
        ) : by === "flat" ? (
          <div className="overflow-x-auto">
            <div className="min-w-[760px]">
              <CrdRows crds={shown} />
            </div>
          </div>
        ) : (
          <>
            <div className="hidden grid-cols-[minmax(0,2fr)_minmax(0,2fr)_11rem] gap-3 border-b border-line px-4 py-2 text-xs text-muted sm:grid">
              <span>{by === "group" ? "API group" : "Chart"} · CRDs</span>
              <span>Shipped by</span>
              <span className="text-right">Status</span>
            </div>
            {groups.map(([k, list]) => (
              <Group key={`${by}:${k}`} id={`${id}-${by}-${k.replace(/[^a-z0-9-]/gi, "_")}`} title={k} crds={list} />
            ))}
          </>
        )}
      </section>
    </div>
  );
}
