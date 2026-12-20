import { plural } from "@charthouse/core/format";
import { parseListQuery } from "@charthouse/core/list-filter";
import { ROLLOUTS } from "@charthouse/core/list-pages";
import { rolloutPanel } from "@charthouse/core/panel-stack";
import type { Metadata } from "next";
import Link from "next/link";

import { FilterBar } from "@/components/filter-bar";
import { RolloutPanels } from "@/components/list-panels";
import { ViewsMenu } from "@/components/views-menu";
import { LiveRefresh } from "@/components/realtime";
import { PanelLink } from "@/components/slide-panel";
import { Badge, Button, ErrorNotice, PageHeader, Panel, SeverityBadge, Table, fmtDate } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { loadViews } from "@/lib/list-views";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { KindBadge, STATUS_TONE } from "./plan-view";

export const metadata: Metadata = { title: "Rollouts" };
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function RolloutsPage({ searchParams }: Props) {
  const sp = await searchParams;
  const [viewer, views] = await Promise.all([getViewer(), loadViews("rollouts", sp)]);
  const filter = parseListQuery(ROLLOUTS, sp);
  let data: Awaited<ReturnType<ReturnType<typeof api>["rollouts"]["browse"]>> | null = null;
  let error: string | null = null;
  try {
    data = await api().rollouts.browse({ filter });
  } catch (err) {
    error = errorMessage(err);
  }
  const list = data?.rows ?? [];
  return (
    <RolloutPanels>
    <div className="space-y-6">
      <LiveRefresh match={{ rollouts: true }} poll={list.some((r) => r.status === "running" || r.status === "paused")} />
      <PageHeader
        crumbs={navCrumbs("/rollouts")}
        title="Rollouts"
        subtitle="One plan per fleet slice, delivered wave by wave through each cluster's driver."
        actions={
          <>
            <ViewsMenu page="rollouts" views={views} canShare={viewer.canManage} />
            <Button href="/rollouts/metrics">Delivery metrics</Button>
            {viewer.can.plan.allowed && (
              <Button href="/rollouts/new" variant="primary">
                Plan a rollout
              </Button>
            )}
          </>
        }
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {data && data.total > 0 && <FilterBar page="rollouts" facets={data.facets} matching={data.matching} total={data.total} hasDefaultView={views.some((v) => v.isDefault)} />}
      <Panel flush>
        {data && data.total > 0 && list.length === 0 ? (
          <p className="p-4 text-muted">No rollout matches these filters.</p>
        ) : list.length === 0 ? (
          <p className="p-4 text-muted">
            No rollouts yet.{" "}
            {viewer.can.plan.allowed ? (
              <>
                <Link href="/rollouts/new" className="text-brass hover:underline">
                  Plan one
                </Link>{" "}
                to move a slice of the fleet to a chart version.
              </>
            ) : (
              "Operators, admins and owners plan them."
            )}
          </p>
        ) : (
          <Table head={["Rollout", "Chart", "Slice", "Progress", "CRD plan", "Status", "Planned"]} minWidth={900}>
            {list.map((r) => (
              <tr key={r.id}>
                <td>
                  <PanelLink entry={rolloutPanel(r.ref)} className="font-mono font-medium hover:text-brass">
                    {r.ref}
                  </PanelLink>
                </td>
                <td>
                  {r.kind === "remove" || r.kind === "adopt" ? (
                    <span className="inline-flex items-center gap-1.5">
                      <KindBadge kind={r.kind} /> {r.chart}
                    </span>
                  ) : (
                    <>
                      {r.kind === "rollback" && <KindBadge kind={r.kind} />} {r.chart} → <span className="font-mono">{r.toVersion}</span>
                    </>
                  )}
                </td>
                <td className="text-xs text-muted">{r.slice}</td>
                <td className="tabular-nums">
                  {r.healthy} / {r.targets} {r.kind === "remove" ? "removed" : r.kind === "adopt" ? "adopted" : "healthy"}
                  {r.currentWave > 0 && <span className="text-muted"> · wave {r.currentWave} of {r.waves}</span>}
                  {r.failed > 0 && <span className="text-break"> · {r.failed} failed</span>}
                </td>
                <td>
                  {r.kind === "remove" ? (
                    // A removal's severity is the removal's (it deletes workloads), not a CRD change: Helm never deletes CRDs.
                    r.crdsLeft ? <Badge tone="warning">{plural(r.crdsLeft, "CRD")} stay</Badge> : <span className="text-sm text-muted">none</span>
                  ) : (
                    <SeverityBadge severity={r.severity} />
                  )}
                </td>
                <td>
                  <Badge tone={STATUS_TONE[r.status]}>{r.status === "planned" ? "awaiting approval" : r.status}</Badge>
                </td>
                <td className="text-muted">
                  {fmtDate(r.createdAt)} · {r.createdByName}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>
    </div>
    </RolloutPanels>
  );
}
