import type { ClusterSummary, FleetVulnerabilities } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import { parseListQuery } from "@charthouse/core/list-filter";
import { VULNERABILITIES } from "@charthouse/core/list-pages";
import type { Metadata } from "next";

import { FilterBar } from "@/components/filter-bar";
import { FeedLine, FleetVulnerabilityTable } from "@/components/security";
import { LiveRefresh } from "@/components/realtime";
import { ViewsMenu } from "@/components/views-menu";
import { Button, ErrorNotice, PageHeader, Panel } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { loadViews } from "@/lib/list-views";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { VulnPanels } from "./vuln-panels";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Vulnerabilities" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function Tile({ label, value, hint, tone }: { label: string; value: number; hint: string; tone?: "breaking" }) {
  return (
    <div className={`rounded-lg border p-3.5 ${tone ? "border-break/40 bg-break/5" : "border-line bg-panel"}`}>
      <div className="text-[11px] uppercase tracking-wide text-muted">{label}</div>
      <div className={`mt-0.5 text-2xl font-semibold tabular-nums ${tone && value > 0 ? "text-break" : ""}`}>{value}</div>
      <div className="text-xs text-muted">{hint}</div>
    </div>
  );
}

export default async function VulnerabilitiesPage({ searchParams }: Props) {
  const sp = await searchParams;
  const [viewer, views] = await Promise.all([getViewer(), loadViews("vulnerabilities", sp)]);
  // Nothing is filtered by default: every CVE, sorted by risk (KEV, EPSS, severity, fix). Old links' params map onto facets.
  const filter = parseListQuery(VULNERABILITIES, sp);
  const clusterIds = filter.facets.cluster?.op === "any" ? filter.facets.cluster.values : [];
  let data: FleetVulnerabilities | null = null;
  let clusters: ClusterSummary[] = [];
  let error: string | null = null;
  try {
    [data, clusters] = await Promise.all([api().security.fleet({ filter, limit: 200 }), api().clusters.list().catch((): ClusterSummary[] => [])]);
  } catch (err) {
    error = errorMessage(err);
  }
  const t = data?.totals;
  const cluster = clusterIds.length === 1 ? clusters.find((c) => c.id === clusterIds[0]) : undefined;
  const rows = data?.rows ?? [];

  return (
    <VulnPanels rows={rows}>
    <div className="space-y-6">
      <LiveRefresh match={{ clusters: true }} />
      <PageHeader
        crumbs={navCrumbs("/vulnerabilities")}
        title="Vulnerabilities"
        subtitle={
          t
            ? cluster
              ? `What's running on ${cluster.name}, riskiest first.`
              : `What's running across ${t.clusters} cluster${t.clusters === 1 ? "" : "s"}, riskiest first: known exploited (KEV), then likely (EPSS), then severity.`
            : "What's running across the fleet, riskiest first."
        }
        actions={
          <>
            <ViewsMenu page="vulnerabilities" views={views} canShare={viewer.canManage} />
            {viewer.canManage && <Button href="/settings/security">Scan policies</Button>}
          </>
        }
      />
      {data && <FeedLine feeds={data.feeds} />}
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {t && (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-5">
          <Tile label={t.topEnvironment ? `Exploited, in ${t.topEnvironment}` : "Exploited, last stage"} value={t.exploitedInTop} hint={`on ${t.exploitedInTopClusters} cluster${t.exploitedInTopClusters === 1 ? "" : "s"}`} tone="breaking" />
          <Tile label="Exploited, anywhere" value={t.exploited} hint="unique CVEs on the KEV list" />
          <Tile label="Critical with a fix" value={t.criticalWithFix} hint={`unique CVEs, across ${plural(t.criticalWithFixCharts, "chart")}`} />
          <Tile label="Unsigned images" value={t.unsignedImages} hint={`of ${t.distinctImages} distinct images`} />
          <Tile label="Clusters not reporting" value={t.clustersNotReporting} hint="agent silent for 30 min+" />
        </div>
      )}

      {data && <FilterBar page="vulnerabilities" facets={data.facets} matching={data.rowsMatching} hasDefaultView={views.some((v) => v.isDefault)} />}

      {data &&
        (data.groups ? (
          data.groups.map((g) => (
            <Panel key={g.key || "none"} title={<span className="font-mono text-sm">{g.label}</span>} action={<span className="text-xs text-muted">{plural(g.count, "CVE")}</span>} flush>
              <FleetVulnerabilityTable data={{ ...data, rows: g.items.map((i) => rows[i]!) }} canManage={viewer.canManage} path="/vulnerabilities" />
            </Panel>
          ))
        ) : (
          <Panel flush>
            <FleetVulnerabilityTable data={data} canManage={viewer.canManage} path="/vulnerabilities" />
          </Panel>
        ))}
      {data && data.rowsMatching > rows.length && <p className="text-xs text-muted">Showing the {rows.length} riskiest of {data.rowsMatching}; narrow the filters to see the rest.</p>}

      <div className="grid gap-4 md:grid-cols-2">
        <Panel title="Three sources, merged">
          <div className="space-y-1.5 text-sm">
            <p>
              <span className="font-medium">Running:</span> the images releases actually run, as their agents report them (values overrides and image automation included), scanned by digest.
              {t?.releases !== undefined && (
                <span className="text-muted">
                  {" "}
                  {t.releasesOnRunningImages ?? 0} of {t.releases} release{t.releases === 1 ? "" : "s"} judged this way.
                </span>
              )}
            </p>
            <p>
              <span className="font-medium">Pre-deploy:</span> the hub scans every image a chart version deploys with its defaults, before any rollout. Used for releases whose running images aren't known yet.
            </p>
            <p>
              <span className="font-medium">In-cluster:</span> clusters that already run Trivy Operator report what's actually running, including workloads Charthouse doesn't manage. Optional, read-only.
            </p>
          </div>
        </Panel>
        <Panel title="Feeds into the rest of Charthouse">
          <ul className="space-y-1.5 text-sm">
            <li>Scan policies can gate a rollout per environment, the same for every driver.</li>
            <li>"Not affected" decisions need a reason and keep who decided and when.</li>
            <li>KEV and EPSS refresh daily; a Trivy DB update re-matches stored SBOMs without pulling images again.</li>
          </ul>
        </Panel>
      </div>
    </div>
    </VulnPanels>
  );
}
