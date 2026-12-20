import type { ClusterSummary, DriftList, DriftRow } from "@charthouse/contracts";
import { parseListQuery } from "@charthouse/core/list-filter";
import { DRIFT } from "@charthouse/core/list-pages";
import { driftPanel, driftSettingsPanel } from "@charthouse/core/panel-stack";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

import { DriftSeverityBadge } from "@/components/drift-panel";
import { DRIFT_KIND_LABEL, DRIVER_LABEL } from "@/lib/drift-labels";
import { FilterBar } from "@/components/filter-bar";
import { LiveRefresh } from "@/components/realtime";
import { PanelLink } from "@/components/slide-panel";
import { RelativeTime } from "@/components/time";
import { ErrorNotice, PageHeader, Panel, Table } from "@/components/ui";
import { ViewsMenu } from "@/components/views-menu";
import { errorMessage } from "@/lib/errors";
import { loadViews } from "@/lib/list-views";
import { navCrumbs } from "@/lib/nav";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { DriftPanels } from "./drift-panels";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Drift" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const TILES: { kind: keyof DriftList["tiles"]; label: string; hint: string }[] = [
  { kind: "version", label: "Version moved", hint: "live chart version isn't the delivered one" },
  { kind: "values", label: "Values changed", hint: "fingerprint differs, no rollout behind it" },
  { kind: "outside", label: "Changed outside", hint: "new Helm revision, no rollout behind it" },
  { kind: "git", label: "Edited in Git", hint: "Charthouse's file edited by hand" },
  { kind: "objects", label: "Objects edited", hint: "live objects differ from the manifest" },
  { kind: "paused", label: "Paused or out of sync", hint: "suspended, not Ready, OutOfSync, stuck" },
  { kind: "crd", label: "CRDs", hint: "live CRD behind, ahead or modified" },
];

function Tile({ label, value, hint, href, tone }: { label: string; value: number; hint: string; href: string; tone?: "breaking" }) {
  return (
    <Link href={href} className={`block rounded-lg border p-3.5 hover:bg-hover ${tone ? "border-break/40 bg-break/5" : "border-line bg-panel"}`}>
      <div className="text-[11px] uppercase tracking-wide text-muted">{label}</div>
      <div className={`mt-0.5 text-2xl font-semibold tabular-nums ${tone ? "text-break" : ""}`}>{value}</div>
      <div className="text-xs text-muted">{hint}</div>
    </Link>
  );
}

function DeliveredLive({ r }: { r: DriftRow }) {
  if (r.subject === "crd") return <span className="text-sm text-muted">{r.delivered?.version ? `ships with ${r.delivered.version}` : "—"}</span>;
  const d = r.delivered;
  const l = r.live;
  const moved = d?.version !== l?.version;
  return (
    <span className="font-mono text-[13px] whitespace-nowrap">
      {d?.version ?? "—"}
      {d?.revision != null && <span className="text-muted"> r{d.revision}</span>}
      <span className="text-muted"> → </span>
      <span className={moved ? "text-break" : ""}>{l?.version ?? "—"}</span>
      {l?.revision != null && <span className={l.revision !== d?.revision ? "text-warn" : "text-muted"}> r{l.revision}</span>}
    </span>
  );
}

export default async function DriftPage({ searchParams }: Props) {
  const sp = await searchParams;
  const views = await loadViews("drift", sp);
  const filter = parseListQuery(DRIFT, sp);
  let data: DriftList | null = null;
  let fleet: ClusterSummary[] = [];
  let error: string | null = null;
  const viewer = await getViewer();
  try {
    [data, fleet] = await Promise.all([api().drift.list({ filter }), api().clusters.list().catch(() => [] as ClusterSummary[])]);
  } catch (err) {
    error = errorMessage(err);
  }
  const kindHref = (k: string) => `/drift?kind=${encodeURIComponent(k)}`;
  const environments = [...new Set(fleet.map((c) => c.environment).filter((e): e is string => !!e))].sort();
  const items = data?.items ?? [];

  const what = (r: DriftRow): ReactNode => (
    <div className="flex flex-wrap gap-1">
      {r.kinds.map((k) => (
        <span key={k} className="rounded border border-line bg-panel-2 px-1.5 py-0.5 text-xs text-fg-2">
          {DRIFT_KIND_LABEL[k]}
        </span>
      ))}
      {r.needsNewerAgent.length > 0 && <span className="text-xs text-muted">· {r.needsNewerAgent.length === 3 ? "values, objects and Flux status" : r.needsNewerAgent.join(", ")} need a newer agent</span>}
    </div>
  );

  return (
    <DriftPanels>
      <div className="space-y-6">
        <LiveRefresh match={{ clusters: true, issues: true }} />
        <PageHeader
          crumbs={navCrumbs("/drift")}
          title="Drift"
          subtitle="Releases Charthouse delivered or adopted that no longer match what it delivered, on every driver, and CRDs that drifted from their charts. Releases Charthouse never delivered are under Adopt, not here."
          actions={<ViewsMenu page="drift" views={views} canShare={viewer.canManage} />}
        />
        {error && <ErrorNotice>{error}</ErrorNotice>}

        {data && (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-7">
            {TILES.map((t) => (
              <Tile key={t.kind} label={t.label} value={data!.tiles[t.kind]} hint={t.hint} href={kindHref(t.kind)} tone={t.kind === "version" && data!.tiles.version > 0 ? "breaking" : undefined} />
            ))}
          </div>
        )}

        {data && <FilterBar page="drift" facets={data.facets} matching={data.matching} hasDefaultView={views.some((v) => v.isDefault)} />}

        {data && (
          <Panel flush>
            {items.length === 0 ? (
              <p className="p-4 text-muted">
                {data.total === 0
                  ? "Nothing drifted: every release Charthouse delivered matches what it delivered."
                  : data.tiles.snoozed > 0 && !filter.facets.snoozed?.values.length
                    ? `Nothing matches these filters. ${data.tiles.snoozed} snoozed (turn on Include snoozed to see them).`
                    : "Nothing matches these filters."}
              </p>
            ) : (
              <Table head={["Release", "Cluster", "Delivered by", "What drifted", "Delivered → Live", "Severity", "Since", <span key="a" className="sr-only">Actions</span>]} minWidth={980}>
                {items.map((r) => (
                  <tr key={r.key} className="align-top">
                    <td>
                      {r.subject === "release" ? (
                        <PanelLink entry={driftPanel(r.key)} className="font-medium hover:text-brass">
                          {r.name}
                        </PanelLink>
                      ) : (
                        <Link href={`/crds/${encodeURIComponent(r.name)}`} className="font-medium hover:text-brass">
                          {r.name}
                        </Link>
                      )}
                      <div className="text-xs text-muted">{r.subject === "crd" ? "CRD" : r.namespace}</div>
                      {r.snoozed && <div className="text-xs text-muted">snoozed until {r.snoozed.until.slice(0, 10)}</div>}
                    </td>
                    <td>
                      <Link href={`/fleet/${r.clusterId}`} className="hover:text-brass">
                        {r.cluster}
                      </Link>
                      <div className="text-xs text-muted">{r.environment ?? "no environment"}</div>
                    </td>
                    <td className="text-sm">{DRIVER_LABEL[r.driver]}</td>
                    <td>{what(r)}</td>
                    <td>
                      <DeliveredLive r={r} />
                    </td>
                    <td>
                      <DriftSeverityBadge severity={r.severity} />
                      {r.tracked && <div className="text-xs text-muted">track only</div>}
                    </td>
                    <td className="text-sm whitespace-nowrap">
                      <RelativeTime iso={r.since} />
                    </td>
                    <td className="text-right">
                      {r.subject === "release" ? (
                        <PanelLink entry={driftPanel(r.key)} label={`Review ${r.name} on ${r.cluster}`} className="inline-flex min-h-9 items-center rounded-md border border-line-strong bg-panel px-3 text-sm hover:bg-hover">
                          Review
                        </PanelLink>
                      ) : (
                        <Link href={`/crds/${encodeURIComponent(r.name)}`} className="inline-flex min-h-9 items-center rounded-md border border-line-strong bg-panel px-3 text-sm hover:bg-hover">
                          Open CRD
                        </Link>
                      )}
                    </td>
                  </tr>
                ))}
              </Table>
            )}
            <div className="border-t border-line px-4 py-2.5 text-xs text-muted">
              Compared with what Charthouse last delivered (or the state accepted as the baseline). Charthouse never sees release values: agents send a keyed fingerprint it can only compare, and object differences as field paths.
            </div>
          </Panel>
        )}

        {(environments.length > 0 || fleet.length > 0) && (
          <Panel title="Drift settings">
            <p className="mb-3 text-sm text-fg-2">Defaults per environment; a cluster can override them. Changing them needs Admin (cluster changes).</p>
            <div className="flex flex-wrap gap-2 text-sm">
              {environments.map((e) => (
                <PanelLink key={`env-${e}`} entry={driftSettingsPanel({ kind: "environment", environment: e })} className="inline-flex min-h-9 items-center rounded-md border border-line-strong bg-panel px-3 hover:bg-hover">
                  {e} (environment)
                </PanelLink>
              ))}
              {fleet.map((c) => (
                <PanelLink key={c.id} entry={driftSettingsPanel({ kind: "cluster", clusterId: c.id })} className="inline-flex min-h-9 items-center rounded-md border border-line px-3 text-fg-2 hover:bg-hover">
                  {c.name}
                </PanelLink>
              ))}
            </div>
          </Panel>
        )}
      </div>
    </DriftPanels>
  );
}
