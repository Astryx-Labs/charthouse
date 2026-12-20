import type { FleetOverview, FleetTable as FleetTableData } from "@charthouse/contracts";
import type { Metadata } from "next";

import { FilterBar } from "@/components/filter-bar";
import { LiveRefresh } from "@/components/realtime";
import { ViewsMenu } from "@/components/views-menu";
import { Button, ErrorNotice, PageHeader, Panel, SeverityBadge } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { getHubVersion } from "@/lib/hub-version";
import { loadViews } from "@/lib/list-views";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { FleetTable } from "./fleet-table";
import { filteredChart, parseFleetQuery } from "./query";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Clusters" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const PAGE_SIZE = 50;
const SPREAD = ["bg-warn", "bg-safe", "bg-info", "bg-break", "bg-brass"];

export default async function FleetPage({ searchParams }: Props) {
  const sp = await searchParams;
  const [viewer, views] = await Promise.all([getViewer(), loadViews("fleet", sp)]);
  const query = parseFleetQuery(sp);
  const { filter } = query;
  const chart = filteredChart(filter);
  const env = filter.facets.env?.op === "any" && filter.facets.env.values.length === 1 ? filter.facets.env.values[0] : undefined;
  const driver = filter.facets.driver?.op === "any" && filter.facets.driver.values.length === 1 ? (filter.facets.driver.values[0] as "flux" | "argocd" | "helm" | "managed") : undefined;
  let t: FleetTableData | null = null;
  let spread: FleetOverview | null = null;
  let error: string | null = null;
  const hubVersion = await getHubVersion();
  try {
    [t, spread] = await Promise.all([
      api().fleet.table({ listFilter: filter, sort: query.sort, dir: query.dir, page: query.page, pageSize: PAGE_SIZE }),
      chart ? api().fleet.overview({ chart, environment: env, driver }) : Promise.resolve(null),
    ]);
  } catch (err) {
    error = errorMessage(err);
  }

  return (
    <div className="space-y-5">
      <LiveRefresh match={{ clusters: true }} />
      <PageHeader
        crumbs={navCrumbs("/fleet")}
        title="Clusters"
        subtitle={
          t
            ? `${t.clusters} cluster${t.clusters === 1 ? "" : "s"} · ${t.facets.environments.length} environment${t.facets.environments.length === 1 ? "" : "s"} · ${t.facets.regions.length} region${t.facets.regions.length === 1 ? "" : "s"}. Every spoke agent reports its releases and live CRDs; start from what drifted.`
            : "Every cluster's spoke agent reports its releases and live CRDs."
        }
        actions={
          <>
            <ViewsMenu page="fleet" views={views} canShare={viewer.canManage} />
            <Button href="/fleet/new" variant="primary">
              Register cluster
            </Button>
          </>
        }
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}

      {t && t.clusters === 0 ? (
        <Panel>
          <div className="space-y-2">
            <p className="font-medium">No clusters yet.</p>
            <p className="text-muted">Register one, install the agent with the token you get, and its releases and CRDs show up here within a minute.</p>
            <Button href="/fleet/new" variant="primary">
              Register cluster
            </Button>
          </div>
        </Panel>
      ) : (
        t && (
          <>
            <FilterBar page="fleet" facets={t.counts} matching={t.total} total={t.clusters} sort={false} hasDefaultView={views.some((v) => v.isDefault)} />

            {spread?.chart && <ChartSpread f={spread} />}

            <FleetTable rows={t.rows} total={t.total} page={t.page} pageSize={t.pageSize} query={query} hubVersion={hubVersion} />
          </>
        )
      )}
    </div>
  );
}

/** Which versions of the filtered chart run where, and how risky upgrading each to the newest is. */
function ChartSpread({ f }: { f: FleetOverview }) {
  const total = f.spread.reduce((n, s) => n + s.clusters, 0);
  return (
    <Panel
      title={
        <span>
          {f.chart} across {total} cluster{total === 1 ? "" : "s"}
          {f.latest && (
            <span className="ml-2 font-normal text-muted">
              newest in Charthouse <span className="font-mono">{f.latest}</span>
            </span>
          )}
        </span>
      }
    >
      {f.spread.length === 0 ? (
        <p className="text-muted">No matching cluster runs {f.chart}.</p>
      ) : (
        <div className="space-y-4">
          <div role="img" aria-label={f.spread.map((s) => `${s.version}: ${s.clusters}`).join(", ")} className="flex h-3 overflow-hidden rounded">
            {f.spread.map((s, i) => (
              <span key={s.version} className={SPREAD[i % SPREAD.length]} style={{ width: `${(s.clusters / total) * 100}%` }} />
            ))}
          </div>
          <ul className="divide-y divide-line/70">
            {f.spread.map((s, i) => (
              <li key={s.version} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
                <span className="w-32 font-mono">
                  <span aria-hidden="true" className={`mr-2 inline-block size-2.5 rounded-sm ${SPREAD[i % SPREAD.length]}`} />
                  {s.version}
                </span>
                <span className="w-24 tabular-nums">
                  {s.clusters} cluster{s.clusters === 1 ? "" : "s"}
                </span>
                <span className="text-muted">
                  {s.version === f.latest ? (
                    "on the newest version"
                  ) : s.severity ? (
                    <>
                      upgrade to {f.latest}: <SeverityBadge severity={s.severity} />
                    </>
                  ) : s.inCatalog ? (
                    "—"
                  ) : (
                    "not in Charthouse's catalog: import it to grade the upgrade"
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}
