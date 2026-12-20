import { plural } from "@charthouse/core/format";
import type { CrdSummary } from "@charthouse/contracts";
import { parseListQuery } from "@charthouse/core/list-filter";
import { CRDS } from "@charthouse/core/list-pages";
import { crdPanel } from "@charthouse/core/panel-stack";
import type { Metadata } from "next";
import Link from "next/link";

import { FilterBar } from "@/components/filter-bar";
import { CrdPanels } from "@/components/list-panels";
import { PanelLink } from "@/components/slide-panel";
import { ViewsMenu } from "@/components/views-menu";
import { Badge, ErrorNotice, PageHeader, Panel, Table } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { loadViews } from "@/lib/list-views";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "CRDs" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

type CrdRow = CrdSummary & { clusters: number; drifted: number; storedVersions: string[] };

function CrdTable({ crds, showCharts }: { crds: CrdRow[]; showCharts: boolean }) {
  return (
    <Table
      head={["Name", "Kind", "Scope", "Served", "Storage", "On clusters", ...(showCharts ? ["Charts"] : []), <span key="r" className="block text-right">Revisions</span>]}
      minWidth={showCharts ? 900 : 780}
    >
      {crds.map((c) => (
        <tr key={c.id}>
          <td className="font-mono">
            <PanelLink entry={crdPanel(c.name)} className="hover:text-brass">
              {c.name}
            </PanelLink>
          </td>
          <td>{c.kind}</td>
          <td className="text-muted">{c.scope}</td>
          <td className="font-mono text-muted">{c.servedVersions.join(", ")}</td>
          <td className="font-mono text-brass">{c.storageVersion ?? "—"}</td>
          <td className="text-sm whitespace-nowrap">
            {c.clusters ? plural(c.clusters, "cluster") : <span className="text-muted">none</span>}
            {c.drifted > 0 && (
              <Badge tone="warning" className="ml-1.5">
                {c.drifted} drifted
              </Badge>
            )}
          </td>
          {showCharts && <td className="text-muted">{c.charts.join(", ") || "—"}</td>}
          <td className="text-right tabular-nums">{c.revisionCount}</td>
        </tr>
      ))}
    </Table>
  );
}

export default async function CrdsPage({ searchParams }: Props) {
  const sp = await searchParams;
  const [viewer, views] = await Promise.all([getViewer(), loadViews("crds", sp)]);
  // Grouped by chart unless asked otherwise (group=none; old ?view=all links map onto it).
  const filter = parseListQuery(CRDS, sp);
  let data: Awaited<ReturnType<ReturnType<typeof api>["crds"]["browse"]>> | null = null;
  let chartIndex = new Map<string, { id: string; latestVersion: string | null }>();
  let error: string | null = null;
  try {
    const client = api();
    const [list, charts] = await Promise.all([client.crds.browse({ filter }), client.charts.list({ includeArchived: true })]);
    data = list;
    chartIndex = new Map(charts.map((c) => [c.name, { id: c.id, latestVersion: c.latestVersion }]));
  } catch (err) {
    error = errorMessage(err);
  }
  const crds = data?.rows ?? [];
  const ordered = (data?.groups ?? []).map((g) => [g.key, g.items.map((i) => crds[i]!)] as const);

  return (
    <CrdPanels>
    <div className="space-y-6">
      <PageHeader
        crumbs={navCrumbs("/crds")}
        title="Custom Resource Definitions"
        subtitle="Helm installs a chart's CRDs once and never upgrades them. Charthouse keeps every revision a chart ships, so you can see what an upgrade changes before it reaches a cluster."
        actions={<ViewsMenu page="crds" views={views} canShare={viewer.canManage} />}
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}

      {data && data.total > 0 && <FilterBar page="crds" facets={data.facets} matching={data.matching} total={data.total} hasDefaultView={views.some((v) => v.isDefault)} />}

      {data && data.total === 0 ? (
        <Panel>
          <p className="text-muted">No CRDs yet. They appear here when you import a chart that ships them.</p>
        </Panel>
      ) : crds.length === 0 && !error ? (
        <Panel>
          <p className="text-muted">No CRD matches these filters.</p>
        </Panel>
      ) : data?.groups ? (
        ordered.map(([chart, list]) => {
          const info = chartIndex.get(chart);
          return (
            <Panel
              key={chart || "standalone"}
              title={
                chart ? (
                  <span className="flex flex-wrap items-center gap-2">
                    {info ? (
                      <Link href={`/charts/${info.id}`} className="hover:text-brass">
                        {chart}
                      </Link>
                    ) : (
                      chart
                    )}
                    {info?.latestVersion && <span className="font-mono font-normal text-muted">{info.latestVersion}</span>}
                  </span>
                ) : (
                  "Not shipped by a chart"
                )
              }
              action={
                <span className="flex items-center gap-3">
                  <Badge>{plural(list.length, "CRD")}</Badge>
                  {info && (
                    <Link href={`/charts/${info.id}?tab=versions`} className="text-brass hover:underline">
                      Versions and changes
                    </Link>
                  )}
                </span>
              }
              flush
            >
              <CrdTable crds={list} showCharts={false} />
            </Panel>
          );
        })
      ) : (
        <Panel flush>
          <CrdTable crds={crds} showCharts />
        </Panel>
      )}
    </div>
    </CrdPanels>
  );
}
