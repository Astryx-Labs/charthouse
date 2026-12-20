import { parseListQuery } from "@charthouse/core/list-filter";
import { CHARTS } from "@charthouse/core/list-pages";
import type { Metadata } from "next";

import { FilterBar } from "@/components/filter-bar";
import { ChartPanels } from "@/components/list-panels";
import { ViewsMenu } from "@/components/views-menu";
import { Button, ErrorNotice, PageHeader, Panel } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { loadViews } from "@/lib/list-views";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { ChartsTable } from "./charts-table";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Charts" };

export default async function ChartsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const [viewer, views] = await Promise.all([getViewer(), loadViews("charts", sp)]);
  // Every chart, archived ones too (marked, listed last); "Archived" is a facet, not a hidden default.
  const filter = parseListQuery(CHARTS, sp);
  let data: Awaited<ReturnType<ReturnType<typeof api>["charts"]["browse"]>> | null = null;
  let error: string | null = null;
  try {
    data = await api().charts.browse({ filter });
  } catch (err) {
    error = errorMessage(err);
  }
  const charts = data?.rows ?? [];

  return (
    <ChartPanels names={Object.fromEntries(charts.map((c) => [c.id, c.name]))}>
      <div className="space-y-6">
        <PageHeader
          crumbs={navCrumbs("/charts")}
          title="Charts"
          subtitle="Imported charts are read-only and get new versions by re-import. Authored charts are edited here and published as immutable SemVer versions."
          actions={
            <>
              <ViewsMenu page="charts" views={views} canShare={viewer.canManage} />
              <Button href="/charts/new">New chart</Button>
              <Button href="/charts/import" variant="primary">
                Import a chart
              </Button>
            </>
          }
        />
        {error && <ErrorNotice>{error}</ErrorNotice>}
        {data && data.total > 0 && <FilterBar page="charts" facets={data.facets} matching={data.matching} total={data.total} hasDefaultView={views.some((v) => v.isDefault)} />}
        <Panel flush>
          {data && data.total === 0 ? (
            <p className="p-4 text-muted">No charts yet.</p>
          ) : charts.length === 0 && !error ? (
            <p className="p-4 text-muted">No chart matches these filters.</p>
          ) : (
            <ChartsTable charts={charts} />
          )}
        </Panel>
      </div>
    </ChartPanels>
  );
}
