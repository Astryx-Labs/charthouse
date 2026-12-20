"use client";

import type { ClusterDetail, DeliveredBy } from "@charthouse/contracts";
import { releasePanel } from "@charthouse/core/panel-stack";
import Link from "next/link";
import { useState, type MouseEvent } from "react";

import { driftKindsText } from "@/lib/drift-labels";
import { HealthBadge } from "@/components/fleet";
import { CurrencyNote, ImagesVersion, showsCurrency, upgradeAction, ValuesNote } from "@/components/running-version";
import { PanelLink, usePanels } from "@/components/slide-panel";
import { Tooltip } from "@/components/tooltip";
import { Badge, Table } from "@/components/ui";

import { releaseKey } from "./cluster-util";
import { rollbackHref } from "../../rollouts/rollback-link";
import { importHref } from "@charthouse/core/import-prefill";

type Release = ClusterDetail["releases"][number];
type Show = "all" | DeliveredBy["kind"];

const SHOW: { id: Show; label: string }[] = [
  { id: "all", label: "All" },
  { id: "charthouse", label: "Charthouse" },
  { id: "gitops", label: "Repo" },
  { id: "outside", label: "Outside Git" },
];


function DeliveredByCell({ r }: { r: Release }) {
  const d = r.deliveredBy;
  if (d.kind === "charthouse") {
    return (
      <Badge tone="brass">
        Charthouse ·{" "}
        {d.rolloutRef ? (
          <Link href={`/rollouts/${d.rolloutRef}`} className="ml-1 font-mono hover:underline">
            {d.rolloutRef}
          </Link>
        ) : (
          "rollout"
        )}
      </Badge>
    );
  }
  if (d.kind === "gitops") {
    return (
      <Tooltip label="The cluster's GitOps controller runs it from a repo Charthouse doesn't write to" side="top" wrap>
        <span className="text-fg-2">
          GitOps repo <span className="text-xs text-muted">({r.managedBy === "argocd" ? "Application" : "HelmRelease"})</span>
        </span>
      </Tooltip>
    );
  }
  return (
    <Tooltip label="A Helm release no Charthouse rollout or GitOps controller manages" side="top" wrap>
      <span className="text-muted">Outside Git</span>
    </Tooltip>
  );
}

function CatalogCell({ r, clusterId, canManage }: { r: Release; clusterId: string; canManage: boolean }) {
  if (!r.catalog) return <span className="text-xs text-muted">not imported</span>;
  if (showsCurrency(r.catalog.behind, r.catalog.currency) && r.catalog.latestVersion)
    return (
      <CurrencyNote
        className="max-w-[16rem]"
        version={r.version}
        latest={r.catalog.latestVersion}
        currency={r.catalog.currency}
        action={upgradeAction({ canManage, deliveredBy: r.deliveredBy.kind, chartId: r.catalog.chartId, latestVersionId: r.catalog.latestVersionId, release: { clusterId, namespace: r.namespace, name: r.name, managedBy: r.managedBy } })}
      />
    );
  return <span className="text-safe">in sync</span>;
}

/**
 * The cluster's releases with a Delivered-by filter. Row actions follow who delivers the release:
 * Upgrade / Remove only for Charthouse-delivered ones, Import chart for charts not in the catalog.
 */
export function ReleasesTable({ clusterId, releases, canManage, selected }: { clusterId: string; releases: Release[]; canManage: boolean; selected?: string | null }) {
  const [show, setShow] = useState<Show>("all");
  const panels = usePanels();
  // A click anywhere on a row opens its panel; links and buttons in the row keep their own job.
  const onRowClick = (e: MouseEvent<HTMLTableRowElement>, r: Release) => {
    if (!panels || (e.target as HTMLElement).closest("a, button, input, select, label")) return;
    if (window.getSelection()?.toString()) return;
    panels.open(releasePanel({ clusterId, managedBy: r.managedBy, namespace: r.namespace, name: r.name }));
  };
  const count = (s: Show) => (s === "all" ? releases.length : releases.filter((r) => r.deliveredBy.kind === s).length);
  const shown = show === "all" ? releases : releases.filter((r) => r.deliveredBy.kind === show);
  const btn = "inline-flex min-h-8 items-center gap-1.5 rounded px-2.5 text-sm";
  return (
    <div>
      <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-2.5">
        <div role="group" aria-label="Filter releases by who delivers them" className="inline-flex rounded-md border border-line bg-panel-2 p-0.5">
          {SHOW.map((s) => (
            <button key={s.id} type="button" aria-pressed={show === s.id} onClick={() => setShow(s.id)} className={`${btn} ${show === s.id ? "bg-panel font-medium text-fg shadow-sm" : "text-muted hover:text-fg"}`}>
              {s.label} <span className="tabular-nums text-xs text-muted">{count(s.id)}</span>
            </button>
          ))}
        </div>
      </div>
      {shown.length === 0 ? (
        <p className="border-t border-line p-4 text-muted">{releases.length ? "No releases match." : "No Helm, Flux or Argo CD releases reported."}</p>
      ) : (
        <Table head={["Release", "Chart", "Running", "Catalog", "Health", "Delivered by", <span key="a" className="sr-only">Actions</span>]} minWidth={720} stickyFirst>
          {shown.map((r) => {
            const key = releaseKey(r);
            const chartLink = r.catalog ? `/charts/${r.catalog.chartId}` : null;
            return (
              <tr key={key} onClick={(e) => onRowClick(e, r)} className="cursor-pointer hover:bg-hover/60">
                <td>
                  <PanelLink entry={releasePanel({ clusterId, managedBy: r.managedBy, namespace: r.namespace, name: r.name })} className={`font-medium hover:text-brass ${selected === key ? "text-brass" : ""}`}>
                    {r.name}
                  </PanelLink>
                  <span className="block text-xs text-muted">{r.namespace}</span>
                </td>
                <td>
                  {chartLink ? (
                    <Link href={chartLink} className="hover:text-brass">
                      {r.chart}
                    </Link>
                  ) : (
                    <Tooltip label="Not in Charthouse's catalog" side="top">
                      <span>{r.chart}</span>
                    </Tooltip>
                  )}
                </td>
                <td>
                  <span className="text-xs text-muted">chart </span>
                  {r.catalog?.chartVersionId ? (
                    <Link href={`/charts/${r.catalog.chartId}/versions/${r.catalog.chartVersionId}`} className="font-mono hover:text-brass">
                      {r.version}
                    </Link>
                  ) : (
                    <span className="font-mono">{r.version}</span>
                  )}
                  {r.runningImages && (
                    <span className="flex flex-wrap items-baseline gap-x-1.5 text-xs">
                      <ImagesVersion images={r.runningImages} />
                      {r.runningImages.differsFromChartDefaults && <ValuesNote />}
                    </span>
                  )}
                  {r.artifact && (
                    <Tooltip label={`Artifact Flux deployed (OCI digest / Git revision): ${r.artifact}`} side="top" wrap>
                      <div className="w-fit font-mono text-xs text-muted">@{r.artifact.slice(0, 12)}</div>
                    </Tooltip>
                  )}
                </td>
                <td>
                  <CatalogCell r={r} clusterId={clusterId} canManage={canManage} />
                </td>
                <td>
                  <HealthBadge health={r.health} />
                  {r.drift && (
                    <Tooltip label={`Drifted from what Charthouse delivered: ${driftKindsText(r.drift.kinds)}. Opens the Drift page.`} side="top" wrap>
                      <Link href={`/drift?cluster=${clusterId}`} className="mt-1 block w-fit" aria-label={`${r.name} drifted: review on the Drift page`}>
                        <Badge tone={r.drift.severity === "breaking" ? "breaking" : r.drift.severity === "warning" ? "warning" : "info"}>Drift</Badge>
                      </Link>
                    </Tooltip>
                  )}
                </td>
                <td>
                  <DeliveredByCell r={r} />
                </td>
                <td className="text-right">
                  {canManage && (
                    <span className="inline-flex flex-col items-end gap-y-1 whitespace-nowrap text-sm">
                      {r.deliveredBy.kind === "charthouse" && r.catalog && (
                        <>
                          <Link href={`/rollouts/new?chart=${r.catalog.chartId}&cluster=${clusterId}`} className="text-brass hover:underline" aria-label={`Upgrade ${r.name}`}>
                            Upgrade
                          </Link>
                          {r.rollback?.available && r.rollback.rolloutRef && (
                            <Tooltip label={`${r.rollback.reason}. Opens the rollback plan: what it can't undo, then approval like any rollout.`} side="top" wrap>
                              <Link href={rollbackHref(r.rollback.rolloutRef, clusterId)} className="text-break hover:underline" aria-label={`Roll back ${r.name} to ${r.rollback.toVersion}`}>
                                Roll back to {r.rollback.toVersion}…
                              </Link>
                            </Tooltip>
                          )}
                          <Tooltip label="Plan a removal of this chart from this cluster (needs an approval; can't be undone)" side="top" wrap>
                            <Link href={`/rollouts/new?kind=remove&chart=${r.catalog.chartId}&cluster=${clusterId}`} className="text-break hover:underline" aria-label={`Remove ${r.name} from clusters`}>
                              Remove from clusters…
                            </Link>
                          </Tooltip>
                        </>
                      )}
                      {r.deliveredBy.kind !== "charthouse" && r.catalog && (
                        <Link href={`/rollouts/adopt?${new URLSearchParams({ cluster: clusterId, ns: r.namespace, name: r.name, managedBy: r.managedBy })}`} className="text-brass hover:underline" aria-label={`Adopt ${r.name} into Charthouse`}>
                          Adopt…
                        </Link>
                      )}
                      {!r.catalog && (
                        <Link href={importHref({ chart: r.chart, version: r.version, repo: r.origin?.chartUrl })} className="text-brass hover:underline" aria-label={`Import chart ${r.chart}`}>
                          Import chart
                        </Link>
                      )}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </Table>
      )}
      <p className="border-t border-line px-4 py-2.5 text-xs text-muted">
        Only releases Charthouse delivers can be upgraded or removed here. Releases your repo already runs, or that were installed outside Git, stay where they are until you adopt them: adopting moves who delivers them (through an approved plan) and keeps their name, namespace, chart and values.
      </p>
    </div>
  );
}
