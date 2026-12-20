"use client";

import type { FleetVulnerability, HealthState, VulnSeverity } from "@charthouse/contracts";
import { releasePanel } from "@charthouse/core/panel-stack";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";

import { loadAffectedReleases, loadFindingPanel, type AffectedGroup } from "@/app/(app)/panel-actions";
import { CveFixActions } from "@/components/cve-actions";
import { useLiveVersion } from "@/components/realtime";
import { PanelLink, SlidePanel } from "@/components/slide-panel";
import { Badge, Button, ErrorNotice } from "@/components/ui";

const SEVERITY: Record<VulnSeverity, { label: string; tone: "breaking" | "warning" | "muted" }> = {
  critical: { label: "Critical", tone: "breaking" },
  high: { label: "High", tone: "warning" },
  medium: { label: "Medium", tone: "muted" },
  low: { label: "Low", tone: "muted" },
  unknown: { label: "Unknown", tone: "muted" },
};
const DOT: Record<HealthState, string> = { healthy: "bg-safe", progressing: "bg-warn", degraded: "bg-break", unknown: "bg-muted" };
const pct = (n: number) => `${n >= 0.1 ? Math.round(n * 100) : Math.round(n * 1000) / 10}%`;

function Kv({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Affected({ groups }: { groups: AffectedGroup[] | null }) {
  if (!groups) return <p className="text-sm text-muted" role="status">Finding the releases…</p>;
  if (!groups.length) return <p className="text-sm text-muted">Not traced to a chart in the catalog (found by an in-cluster scanner), so there are no releases to list.</p>;
  return (
    <div className="space-y-4">
      {groups.map((g) => (
        <section key={`${g.chart}@${g.version}`} className="space-y-2">
          <h3 className="text-sm">
            Releases running <span className="font-medium">{g.chart}</span> <span className="font-mono">{g.version}</span>{" "}
            <Badge tone={g.kind === "running" ? "brass" : "muted"}>{g.kind === "running" ? "running images" : "chart defaults"}</Badge>
          </h3>
          {g.error ? (
            <ErrorNotice>{g.error}</ErrorNotice>
          ) : g.releases.length === 0 ? (
            <p className="text-sm text-muted">No release reports this version right now.</p>
          ) : (
            <ul className="space-y-1.5">
              {g.releases.map((r) => (
                <li key={`${r.clusterId}/${r.namespace}/${r.name}`}>
                  <PanelLink
                    entry={releasePanel(r)}
                    label={`${r.name} on ${r.cluster}${r.environment ? `, ${r.environment}` : ""}, ${r.health}`}
                    className="flex min-h-11 items-center gap-2.5 rounded-lg border border-line px-3 py-2 text-sm hover:border-brand/60 hover:bg-hover"
                  >
                    <span aria-hidden="true" className={`inline-block size-2 shrink-0 rounded-full ${DOT[r.health]}`} />
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-medium">{r.name}</span> <span className="text-muted">· {r.cluster}</span>
                    </span>
                    {r.environment && <Badge>{r.environment}</Badge>}
                    <span aria-hidden="true" className="text-muted">
                      →
                    </span>
                  </PanelLink>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}

/**
 * A vulnerability finding as a slide-in panel: what it is, where it was found, the fix Charthouse knows of,
 * and the affected releases (each opens its release panel on top). Uses the fleet row when the page has it.
 */
export function FindingPanel({ id, row }: { id: string; row?: FleetVulnerability }) {
  const [finding, setFinding] = useState<FleetVulnerability | null>(row ?? null);
  const [groups, setGroups] = useState<AffectedGroup[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [canManage, setCanManage] = useState(false);
  // Live: what runs where changes with agent reports.
  const version = useLiveVersion({ clusters: true });

  useEffect(() => {
    let live = true;
    const done = (x: { ok: true; affected: AffectedGroup[]; canManage: boolean } | { ok: false; error: string }) => {
      if (!live) return;
      if (x.ok) {
        setGroups(x.affected);
        setCanManage(x.canManage);
      } else setError(x.error);
    };
    if (row) loadAffectedReleases(row.sources).then(done);
    else
      loadFindingPanel(id).then((x) => {
        if (!live) return;
        if (x.ok) {
          setFinding(x.finding);
          setGroups(x.affected);
          setCanManage(x.canManage);
        } else setError(x.error);
      });
    return () => {
      live = false;
    };
  }, [id, row, version]);

  const title = <span className="font-mono">{finding?.cve ?? id}</span>;
  const crumbs = <>Vulnerabilities</>;
  if (!finding) {
    return (
      <SlidePanel title={title} crumbs={crumbs}>
        {error ? <ErrorNotice>{error}</ErrorNotice> : <p className="text-sm text-muted" role="status">Loading…</p>}
      </SlidePanel>
    );
  }
  const f = finding;
  const sev = SEVERITY[f.severity];
  const chartSource = f.sources.find((s) => s.chartId && s.chartVersionId);
  return (
    <SlidePanel
      title={title}
      crumbs={crumbs}
      meta={
        <>
          <Badge tone={sev.tone}>
            {sev.label}
            {f.fix || f.fixedIn ? " · fix available" : ""}
          </Badge>
          {f.kev && <Badge tone="breaking">Known exploited (KEV)</Badge>}
          {f.notAffected && <Badge>marked not affected</Badge>}
        </>
      }
      fullPageHref={chartSource ? `/charts/${chartSource.chartId}/versions/${chartSource.chartVersionId}?view=security` : undefined}
      footer={
        f.fix ? (
          <Button href={`/rollouts/new?chart=${f.fix.chartId}&to=${f.fix.chartVersionId}`} variant="primary">
            Plan upgrade to {f.fix.chart} {f.fix.version}
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-5">
        {f.title && <p className="text-sm">{f.title}</p>}
        <Kv
          rows={[
            ["Package", <span key="p" className="font-mono text-[13px]">{f.pkg ? `${f.pkg} ${f.installed ?? ""}` : "unknown"}</span>],
            ["Fixed in", f.fix ? <span key="f">{f.fix.chart} {f.fix.version} (chart){f.fixedIn && <span className="text-muted"> · package {f.fixedIn}</span>}</span> : f.fixedIn ? `package ${f.fixedIn}` : "no fix yet"],
            ["EPSS", f.epss === null ? "—" : `${pct(f.epss)} chance of exploitation in 30 days`],
            ["Where", f.environments.length ? f.environments.map((e) => `${e.name} ${e.clusters}`).join(" · ") : `${f.clusters} cluster${f.clusters === 1 ? "" : "s"}`],
            [
              "Found in",
              <div key="s" className="space-y-1">
                {f.sources.map((s, n) => (
                  <div key={n}>
                    {s.chartId ? (
                      <Link href={s.chartVersionId ? `/charts/${s.chartId}/versions/${s.chartVersionId}?view=security` : `/charts/${s.chartId}`} className="hover:text-brass">
                        {s.chart} {s.version}
                      </Link>
                    ) : (
                      <span>{s.chart ?? "in-cluster scan"}</span>
                    )}{" "}
                    <span className="text-xs text-muted">{s.kind === "running" ? "running images" : s.kind === "pre-deploy" ? "chart defaults" : "in-cluster"}</span>
                    {s.images.length > 0 && <div className="break-all font-mono text-[11px] text-muted">{s.images.join(", ")}</div>}
                  </div>
                ))}
              </div>,
            ],
          ]}
        />
        <section className="space-y-2">
          <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">Fix it</h3>
          <CveFixActions row={f} canManage={canManage} />
        </section>
        <section className="space-y-2">
          <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">Affected releases</h3>
          {error ? <ErrorNotice>{error}</ErrorNotice> : <Affected groups={groups} />}
        </section>
      </div>
    </SlidePanel>
  );
}
