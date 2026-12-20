"use client";

import { plural } from "@charthouse/core/format";
import type { Topology } from "@charthouse/contracts";
import { clusterPanel } from "@charthouse/core/panel-stack";
import { LANE_COLLAPSE_AT } from "@charthouse/core/topology";
import { versionSkew } from "@charthouse/core/version";
import Link from "next/link";
import { useState, type ReactNode } from "react";

import { DRIVER_LABEL } from "@/components/fleet";
import { PanelLink } from "@/components/slide-panel";
import { AgentSkewBadge } from "@/components/agent-version";
import { Badge } from "@/components/ui";

export type MapCluster = Topology["clusters"][number];
export type Match = { kind: "chart" | "crd"; name: string };

const AGENT_DOT = { reporting: "bg-safe", silent: "bg-warn", never: "bg-muted" } as const;
const AGENT_LABEL = { reporting: "agent reporting", silent: "agent silent (no report for over an hour)", never: "agent never reported" } as const;
const HEALTH_TEXT = { healthy: "text-safe", progressing: "text-warn", degraded: "text-break", unknown: "text-muted" } as const;

/** One cluster on the map; opens its slide-in panel. */
function Node({ c, matches, dimmed, hub }: { c: MapCluster; matches?: Match[]; dimmed: boolean; hub: string | null }) {
  const hit = !!matches?.length;
  return (
    <PanelLink
      entry={clusterPanel(c.id)}
      label={`${c.name}: ${DRIVER_LABEL[c.driver]}, ${AGENT_LABEL[c.agent]}`}
      className={`grid gap-1.5 rounded-lg border bg-panel px-3 py-2.5 text-xs transition hover:border-brass/60 ${hit ? "border-brand ring-2 ring-brand/25" : "border-line-strong"} ${dimmed ? "opacity-45" : ""}`}
    >
      <span className="flex items-center gap-2">
        <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${AGENT_DOT[c.agent]}`} />
        <span className="min-w-0 truncate text-[13px] font-semibold">{c.name}</span>
        <Badge className="ml-auto">{DRIVER_LABEL[c.driver]}</Badge>
      </span>
      <span className="text-muted">
        {c.kubeVersion ? `Kubernetes ${c.kubeVersion}` : "Kubernetes version not reported"} · {AGENT_LABEL[c.agent].replace(/ \(.*\)/, "")}
      </span>
      <span className="flex flex-wrap gap-1.5">
        <Badge>
          {c.releaseCount} release{c.releaseCount === 1 ? "" : "s"}
        </Badge>
        <Badge>{plural(c.crdCount, "CRD")}</Badge>
        <AgentSkewBadge version={c.agentVersion} hub={hub} prefix="agent" />
        {c.releaseCount > 0 && <span className={`self-center ${HEALTH_TEXT[c.health]}`}>{c.health}</span>}
      </span>
      {c.gitops && (
        <span className="grid gap-0.5 border-t border-line pt-1.5">
          <span>
            {c.gitops.repo} · {c.gitops.branch}
          </span>
          <span className="truncate font-mono text-[11px] text-muted">{c.gitops.path}</span>
        </span>
      )}
      {hit && (
        <span className="flex flex-wrap gap-1 border-t border-line pt-1.5">
          {matches!.map((m) => (
            <Badge key={`${m.kind}:${m.name}`} tone="info">
              {m.kind === "crd" ? "CRD " : ""}
              {m.name}
            </Badge>
          ))}
        </span>
      )}
    </PanelLink>
  );
}

export type LaneView = { key: string; title: string; kind: "stage" | "unstaged" | "none" | "value"; rules: ReactNode; clusters: MapCluster[]; empty?: ReactNode };

/**
 * A lane of the map. Lanes with many clusters show counts (agent state,
 * drivers, highlighted) until opened, so hundreds of clusters stay readable.
 */
export function Lane({ lane, matches, highlighting, hub = null }: { lane: LaneView; matches: Record<string, Match[]>; highlighting: boolean; hub?: string | null }) {
  const big = lane.clusters.length > LANE_COLLAPSE_AT;
  const [open, setOpen] = useState(!big);
  const hits = lane.clusters.filter((c) => matches[c.id]);
  const count = (f: (c: MapCluster) => boolean) => lane.clusters.filter(f).length;
  const drivers = (Object.keys(DRIVER_LABEL) as (keyof typeof DRIVER_LABEL)[]).map((d) => [d, count((c) => c.driver === d)] as const).filter(([, n]) => n > 0);
  const shown = open ? lane.clusters : hits;

  return (
    <section aria-label={`${lane.title}: ${lane.clusters.length} cluster${lane.clusters.length === 1 ? "" : "s"}`} className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-line bg-panel-2 p-3">
      <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold">
        <span className={lane.kind === "stage" ? "font-mono" : ""}>{lane.title}</span>
        <Badge tone={lane.clusters.length ? "info" : "muted"}>
          {lane.clusters.length} cluster{lane.clusters.length === 1 ? "" : "s"}
        </Badge>
        {lane.kind === "unstaged" && <Badge tone="warning">not in the pipeline</Badge>}
        {highlighting && hits.length > 0 && <Badge tone="info">{hits.length} match</Badge>}
      </h3>
      <div className="text-xs text-muted">{lane.rules}</div>
      {lane.clusters.length === 0 ? (
        lane.empty
      ) : (
        <>
          {big && (
            <div className="grid gap-1 rounded-lg border border-dashed border-line-strong p-2.5 text-xs">
              <span>
                {count((c) => c.agent === "reporting")} reporting · {count((c) => c.agent === "silent")} silent · {count((c) => c.agent === "never")} never reported
                {count((c) => versionSkew(c.agentVersion, hub).flagged) > 0 && <span className="text-warn"> · {count((c) => versionSkew(c.agentVersion, hub).flagged)} agent version skew</span>}
              </span>
              <span className="text-muted">{drivers.map(([d, n]) => `${n} ${DRIVER_LABEL[d]}`).join(" · ")}</span>
              <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="justify-self-start text-brass hover:underline">
                {open ? "Show counts only" : `Show all ${plural(lane.clusters.length, "cluster")}`}
              </button>
            </div>
          )}
          {shown.length > 0 && (
            <div className="grid gap-2">
              {shown.map((c) => (
                <Node key={c.id} c={c} matches={matches[c.id]} dimmed={highlighting && !matches[c.id]} hub={hub} />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function AddClusterEmpty({ children }: { children: ReactNode }) {
  return (
    <div className="grid justify-items-center gap-2 rounded-lg border border-dashed border-line-strong p-3.5 text-center text-xs text-muted">
      {children}
      <Link href="/fleet/new" className="inline-flex min-h-9 items-center rounded-md border border-line-strong px-3 font-medium text-fg hover:bg-hover">
        Add a cluster
      </Link>
    </div>
  );
}
