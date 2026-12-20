"use client";

import type { FleetTableRow } from "@charthouse/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";

import { AgentSkewBadge, AgentVersion } from "@/components/agent-version";
import { useConfirm } from "@/components/confirm-dialog";
import { ColumnPicker, DataTable, Pagination, downloadText, toCsv, toolbarButton, useColumnVisibility, type Column } from "@/components/data-table";
import { DRIVER_LABEL, DriftChips, DriverBadge, HealthDot, LastSeen } from "@/components/fleet";
import { Tooltip } from "@/components/tooltip";

import { addFleetLabel, fleetRowsForExport, matchingClusterIds, rotateFleetTokens } from "./actions";
import { filteredChart, fleetHref, type FleetQuery } from "./query";

/** The rollout planner takes specific clusters as ?cluster=…; past this many, plan by environment/driver/label instead. */
const MAX_PLAN_CLUSTERS = 150;
const MAX_ROTATE = 25;

function columns(chart: string | undefined, hub: string | null): Column<FleetTableRow>[] {
  return [
    {
      id: "name",
      header: "Cluster",
      sortKey: "name",
      hideable: false,
      csv: (r) => r.name,
      cell: (r) => (
        <span className="inline-flex items-center gap-2">
          <Link href={`/fleet/${r.id}`} className="font-medium hover:text-brass">
            {r.name}
          </Link>
          {Object.entries(r.labels)
            .slice(0, 2)
            .map(([k, v]) => (
              <span key={k} className="rounded-full border border-line px-1.5 text-[11px] text-fg-2">
                {k}={v}
              </span>
            ))}
          {Object.keys(r.labels).length > 2 && <span className="text-[11px] text-muted">+{Object.keys(r.labels).length - 2}</span>}
        </span>
      ),
    },
    { id: "environment", header: "Environment", sortKey: "environment", csv: (r) => r.environment, cell: (r) => r.environment ?? <span className="text-muted">—</span> },
    { id: "region", header: "Region", sortKey: "region", csv: (r) => r.region, cell: (r) => <span className="text-muted">{r.region ?? "—"}</span> },
    { id: "driver", header: "Driver", sortKey: "driver", csv: (r) => DRIVER_LABEL[r.driver], cell: (r) => <DriverBadge driver={r.driver} /> },
    { id: "kubeVersion", header: "Kubernetes", sortKey: "kubeVersion", csv: (r) => r.kubeVersion, cell: (r) => <span className="font-mono text-xs text-fg-2">{r.kubeVersion ?? "—"}</span> },
    ...(chart
      ? [{ id: "chartVersion", header: chart, sortKey: "chartVersion", csv: (r: FleetTableRow) => r.chartVersion, cell: (r: FleetTableRow) => <span className="font-mono text-xs">{r.chartVersion ?? "—"}</span> }]
      : []),
    {
      id: "drift",
      header: "CRD drift",
      sortKey: "drift",
      csv: (r) => `${r.drift.behind} behind, ${r.drift.ahead} ahead, ${r.drift.modified} modified, ${r.drift.in_sync} in sync`,
      cell: (r) => <DriftChips drift={r.drift} />,
    },
    { id: "health", header: "Health", sortKey: "health", csv: (r) => r.health, cell: (r) => <HealthDot state={r.health} /> },
    {
      id: "releases",
      header: "Releases",
      sortKey: "releases",
      defaultHidden: true,
      csv: (r) => r.releaseCount,
      cell: (r) => (
        <span>
          {r.releaseCount}
          {r.releasesBehind > 0 && <span className="text-warn"> · {r.releasesBehind} behind</span>}
        </span>
      ),
    },
    { id: "labels", header: "Labels", defaultHidden: true, csv: (r) => Object.entries(r.labels).map(([k, v]) => `${k}=${v}`).join(" "), cell: (r) => <span className="text-xs text-fg-2">{Object.entries(r.labels).map(([k, v]) => `${k}=${v}`).join(", ") || "—"}</span> },
    { id: "agentVersion", header: "Agent", defaultHidden: true, csv: (r) => r.agentVersion, cell: (r) => (r.agentVersion ? <AgentVersion version={r.agentVersion} hub={hub} /> : <span className="text-muted">—</span>) },
    {
      id: "lastSeen",
      header: "Last report",
      sortKey: "lastSeen",
      csv: (r) => r.lastSeenAt,
      cell: (r) => (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <LastSeen at={r.lastSeenAt} />
          <AgentSkewBadge version={r.agentVersion} hub={hub} prefix="agent" />
        </span>
      ),
    },
  ];
}

export function FleetTable({ rows, total, page, pageSize, query, hubVersion = null }: { rows: FleetTableRow[]; total: number; page: number; pageSize: number; query: FleetQuery; hubVersion?: string | null }) {
  const router = useRouter();
  const chart = filteredChart(query.filter);
  const cols = useMemo(() => columns(chart, hubVersion), [chart, hubVersion]);
  const { hidden, visible, toggle, reset } = useColumnVisibility(cols, "charthouse.fleet.columns");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [allMatching, setAllMatching] = useState(false);
  const [labelOpen, setLabelOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [tokens, setTokens] = useState<{ id: string; name: string; agentToken: string }[] | null>(null);
  const [pending, start] = useTransition();
  const { ask, dialog } = useConfirm();

  const count = allMatching ? total : selected.size;
  const names = new Map(rows.map((r) => [r.id, r.name]));
  const changeSelection = (next: Set<string>) => {
    setAllMatching(false);
    setSelected(next);
  };
  const ids = async () => (allMatching ? matchingClusterIds(query.filter) : [...selected]);

  const plan = () =>
    start(async () => {
      const list = await ids();
      if (list.length > MAX_PLAN_CLUSTERS) {
        setMessage({ ok: false, text: `That's ${list.length} clusters. Plan up to ${MAX_PLAN_CLUSTERS} by name, or narrow the slice by environment, driver or label on the planner.` });
        return;
      }
      const p = new URLSearchParams();
      for (const id of list) p.append("cluster", id);
      router.push(`/rollouts/new?${p}`);
    });

  const applyLabel = () =>
    start(async () => {
      const res = await addFleetLabel(allMatching ? { filter: query.filter } : { ids: [...selected] }, label);
      setMessage({ ok: res.ok, text: res.message });
      if (res.ok) {
        setLabelOpen(false);
        setLabel("");
        router.refresh();
      }
    });

  const rotate = () =>
    start(async () => {
      const list = await ids();
      if (list.length > MAX_ROTATE) {
        setMessage({ ok: false, text: `Rotate at most ${MAX_ROTATE} agent tokens at a time (${list.length} selected).` });
        return;
      }
      const go = await ask({
        body: `Issue new agent tokens for ${list.length} cluster${list.length === 1 ? "" : "s"}? Their current tokens stop working right away, so each agent needs its Secret updated.`,
        confirmLabel: "Rotate tokens",
        danger: true,
      });
      if (!go) return;
      const res = await rotateFleetTokens(list);
      if (!res.ok) return setMessage({ ok: false, text: res.message });
      setTokens(res.tokens.map((t) => ({ ...t, name: names.get(t.id) ?? t.id })));
      setMessage(res.message ? { ok: false, text: res.message } : null);
    });

  const exportCsv = () =>
    start(async () => {
      const all = await fleetRowsForExport(query.filter, query.sort, query.dir);
      const picked = allMatching || selected.size === 0 ? all : all.filter((r) => selected.has(r.id));
      downloadText(`charthouse-clusters-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(picked, visible));
      setMessage({ ok: true, text: `Exported ${picked.length} cluster${picked.length === 1 ? "" : "s"}${all.length >= 5000 ? " (first 5000)" : ""}` });
    });

  return (
    <div className="space-y-3">
      {dialog}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <ColumnPicker columns={cols} hidden={hidden} toggle={toggle} reset={reset} />
        <Tooltip label={selected.size && !allMatching ? "Export the selected clusters" : "Export every cluster matching the filters"} side="bottom">
          <button type="button" onClick={exportCsv} disabled={pending || total === 0} className={toolbarButton}>
            Export CSV{selected.size && !allMatching ? ` (${selected.size})` : ""}
          </button>
        </Tooltip>
      </div>

      {count > 0 && (
        <div role="region" aria-label="Bulk actions" className="flex flex-wrap items-center gap-2 rounded-lg border border-info/40 bg-info/5 px-3.5 py-2">
          <strong className="mr-1">{count} selected</strong>
          <button type="button" className={toolbarButton} disabled={pending} onClick={plan}>
            Plan a rollout…
          </button>
          <button type="button" className={toolbarButton} disabled={pending} onClick={() => setLabelOpen(!labelOpen)} aria-expanded={labelOpen}>
            Add label…
          </button>
          <button type="button" className={toolbarButton} disabled={pending} onClick={rotate}>
            Rotate agent tokens
          </button>
          <span className="ml-auto flex items-center gap-3 text-sm">
            {!allMatching && total > selected.size && (
              <button type="button" className="text-info hover:underline" onClick={() => setAllMatching(true)}>
                Select all {total} matching
              </button>
            )}
            <button type="button" className="text-muted hover:text-fg" onClick={() => changeSelection(new Set())}>
              Clear
            </button>
          </span>
          {labelOpen && (
            <form
              className="flex w-full flex-wrap items-center gap-2 pt-1"
              onSubmit={(e) => {
                e.preventDefault();
                applyLabel();
              }}
            >
              <label htmlFor="bulk-label" className="text-sm text-fg-2">
                Label for {count} cluster{count === 1 ? "" : "s"}
              </label>
              <input
                id="bulk-label"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="tier=edge"
                className="w-56 rounded-md border border-line bg-ink px-2.5 py-1.5 font-mono text-sm focus:border-brass focus:outline-none"
                autoFocus
              />
              <button type="submit" className={toolbarButton} disabled={pending || !label.includes("=")}>
                {pending ? "Saving…" : "Set label"}
              </button>
              <span className="text-xs text-muted">Replaces the value if the key is already set.</span>
            </form>
          )}
        </div>
      )}

      {message && (
        <p role="status" className={`text-sm ${message.ok ? "text-safe" : "text-break"}`}>
          {message.text}
        </p>
      )}

      {tokens && (
        <div className="space-y-2 rounded-lg border border-warn/40 bg-warn/5 p-3.5">
          <p className="text-sm">
            <span className="font-semibold text-warn">Copy these now.</span> Charthouse keeps only their hashes. Update each agent&apos;s <span className="font-mono">CHARTHOUSE_AGENT_TOKEN</span>; the old tokens already stopped working.
          </p>
          <ul className="space-y-1 font-mono text-xs">
            {tokens.map((t) => (
              <li key={t.id} className="flex flex-wrap gap-2">
                <span className="w-48 truncate text-fg-2">{t.name}</span>
                <span className="break-all select-all">{t.agentToken}</span>
              </li>
            ))}
          </ul>
          <button type="button" className="text-xs text-muted hover:text-fg" onClick={() => setTokens(null)}>
            I&apos;ve copied them
          </button>
        </div>
      )}

      <DataTable
        caption="Clusters"
        rows={rows}
        columns={visible}
        rowId={(r) => r.id}
        rowLabel={(r) => r.name}
        sort={{ key: query.sort, dir: query.dir }}
        sortHref={(key, dir) => fleetHref(query.filter, { sort: key as FleetQuery["sort"], dir })}
        selected={allMatching ? new Set(rows.map((r) => r.id)) : selected}
        onSelectedChange={changeSelection}
        maxHeight="70vh"
        empty="No cluster matches these filters."
      />
      <Pagination page={page} pageSize={pageSize} total={total} hrefFor={(p) => fleetHref(query.filter, { sort: query.sort, dir: query.dir, page: p })} />
    </div>
  );
}
