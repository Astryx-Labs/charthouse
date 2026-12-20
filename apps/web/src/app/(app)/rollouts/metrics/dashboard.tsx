import type { OverviewMetrics } from "@charthouse/contracts";
import { formatHours, plural } from "@charthouse/core/format";
import Link from "next/link";
import type { ReactNode } from "react";

import { SegmentedBar, StackedColumns, StackedRows, type Series } from "@/components/charts";

const S = {
  good: "var(--color-status-good)",
  warning: "var(--color-status-warning)",
  serious: "var(--color-status-serious)",
  critical: "var(--color-status-critical)",
  neutral: "var(--color-status-neutral)",
};

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "—");
const hours = (h: number | null) => (h === null ? "—" : formatHours(h));

type Tone = "good" | "warning" | "critical" | "neutral";
const TONE_TEXT: Record<Tone, string> = { good: "text-safe", warning: "text-warn", critical: "text-break", neutral: "text-muted" };
const TONE_ICON: Record<Tone, string> = { good: "●", warning: "▲", critical: "■", neutral: "○" };

function Kpi({ label, value, detail, tone = "neutral", href }: { label: string; value: ReactNode; detail: ReactNode; tone?: Tone; href?: string }) {
  const body = (
    <>
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-1 text-[1.75rem] leading-tight font-semibold tabular-nums">{value}</div>
      <div className={`mt-1 flex items-center gap-1.5 text-xs ${TONE_TEXT[tone]}`}>
        <span aria-hidden="true" className="text-[0.6rem]">
          {TONE_ICON[tone]}
        </span>
        <span>{detail}</span>
      </div>
    </>
  );
  const cls = "block rounded-lg border border-line bg-panel px-4 py-3.5";
  return href ? (
    <Link href={href} className={`${cls} hover:border-line-strong`}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/** A chart with its title, a one-line takeaway, and the same numbers as a table. */
function ChartPanel({ title, takeaway, children, table, className = "" }: { title: string; takeaway: ReactNode; children: ReactNode; table: { head: string[]; rows: (string | number)[][] }; className?: string }) {
  return (
    <section className={`flex min-w-0 flex-col rounded-lg border border-line bg-panel ${className}`}>
      <header className="px-4 pt-3.5">
        <h2 className="font-semibold">{title}</h2>
        <p className="mt-0.5 text-sm text-muted">{takeaway}</p>
      </header>
      <div className="flex-1 px-4 py-3">{children}</div>
      <details className="border-t border-line px-4 py-2 text-xs">
        <summary className="cursor-pointer text-muted hover:text-fg">Table</summary>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-left tabular-nums">
            <thead className="text-muted">
              <tr>
                {table.head.map((h) => (
                  <th key={h} className="py-1 pr-3 font-normal">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((r, i) => (
                <tr key={i} className="border-t border-line/60">
                  {r.map((c, j) => (
                    <td key={j} className="py-1 pr-3">
                      {typeof c === "number" ? c.toLocaleString("en-US") : c}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}

export function Dashboard({ m }: { m: OverviewMetrics }) {
  const crdTotal = Object.values(m.drift).reduce((a, b) => a + b, 0);
  const tracked = crdTotal - m.drift.untracked;
  const drifted = m.drift.behind + m.drift.ahead + m.drift.modified;
  const notReporting = m.clusters.total - m.clusters.reporting;

  const activitySeries: Series[] = [
    { key: "healthy", label: "Clusters reported healthy", color: "var(--color-series-1)" },
    { key: "failed", label: "Failed", color: S.critical },
  ];
  const activityTotals = m.activity.reduce((a, d) => ({ healthy: a.healthy + d.healthy, failed: a.failed + d.failed, delivered: a.delivered + d.delivered }), { healthy: 0, failed: 0, delivered: 0 });

  const driftSeries: Series[] = [
    { key: "in_sync", label: "In sync", color: S.good },
    { key: "behind", label: "Behind chart", color: S.warning },
    { key: "ahead", label: "Ahead of chart", color: S.serious },
    { key: "modified", label: "Modified live", color: S.critical },
    { key: "untracked", label: "Untracked", color: S.neutral },
  ];
  const currencySeries: Series[] = [
    { key: "onLatest", label: "On latest", color: S.good },
    { key: "minorBehind", label: "Minor behind", color: S.warning },
    { key: "majorBehind", label: "Major behind", color: S.serious },
    { key: "unknown", label: "Not in catalog", color: S.neutral },
  ];
  const driverSeries: Series[] = [
    { key: "flux", label: "Flux", color: "var(--color-series-1)" },
    { key: "argocd", label: "Argo CD", color: "var(--color-series-2)" },
    { key: "helm", label: "Helm", color: "var(--color-series-3)" },
    { key: "managed", label: "Managed", color: "var(--color-series-4)" },
  ];
  const statusSeries: Series[] = [{ key: "count", label: "Rollouts", color: "var(--color-series-1)" }];
  const statusRows = [
    { status: "Awaiting approval", count: m.rollouts.byStatus.planned },
    { status: "Ready to start", count: m.rollouts.byStatus.approved },
    { status: "Running", count: m.rollouts.byStatus.running },
    { status: "Paused", count: m.rollouts.byStatus.paused },
    { status: "Done", count: m.rollouts.byStatus.done },
    { status: "Aborted", count: m.rollouts.byStatus.aborted },
  ];
  const worstEnv = [...m.environments].sort((a, b) => b.drift.behind + b.drift.modified - (a.drift.behind + a.drift.modified))[0];
  const stalest = [...m.currency].sort((a, b) => b.majorBehind + b.minorBehind - (a.majorBehind + a.minorBehind))[0];
  const { breaking, warning, safe, none } = m.catalog.bySeverity;

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
        <Kpi
          label="Clusters reporting"
          value={
            <>
              {m.clusters.reporting.toLocaleString("en-US")}
              <span className="text-base font-normal text-muted"> / {m.clusters.total.toLocaleString("en-US")}</span>
            </>
          }
          detail={notReporting ? `${notReporting} silent over 1 h` : "every agent in the last hour"}
          tone={notReporting ? "warning" : m.clusters.total ? "good" : "neutral"}
          href="/fleet"
        />
        <Kpi label="CRDs in sync" value={pct(m.drift.in_sync, tracked)} detail={drifted ? `${drifted.toLocaleString("en-US")} drifted across the fleet` : "no drift"} tone={m.drift.modified ? "critical" : drifted ? "warning" : "good"} href="/fleet" />
        <Kpi label="Releases on latest" value={pct(m.releases.onLatest, m.releases.tracked)} detail={`${(m.releases.tracked - m.releases.onLatest).toLocaleString("en-US")} behind the catalog`} tone={m.releases.tracked - m.releases.onLatest ? "warning" : "good"} href="/fleet" />
        <Kpi
          label="Rollout success"
          value={m.rollouts.successRate === null ? "—" : `${(m.rollouts.successRate * 100).toFixed(1)}%`}
          detail={`${m.rollouts.targetsHealthy.toLocaleString("en-US")} healthy · ${m.rollouts.targetsFailed} failed`}
          tone={m.rollouts.successRate === null ? "neutral" : m.rollouts.targetsFailed ? "warning" : "good"}
          href="/rollouts"
        />
        <Kpi label="Rollouts in flight" value={m.rollouts.active} detail={m.rollouts.awaiting ? `${m.rollouts.awaiting} awaiting approval or start` : "none waiting"} tone={m.rollouts.awaiting ? "warning" : "neutral"} href="/rollouts" />
        <Kpi label="Median time to done" value={hours(m.rollouts.medianHoursToDone)} detail={`over ${m.rollouts.byStatus.done} finished rollouts`} />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <ChartPanel
          className="lg:col-span-2"
          title="Rollout activity, last 30 days"
          takeaway={`${plural(activityTotals.healthy, "cluster")} upgraded healthy, ${activityTotals.failed} failed, across ${plural(activityTotals.delivered, "wave delivery", "wave deliveries")}.`}
          table={{ head: ["Day", "Healthy", "Failed", "Waves delivered"], rows: m.activity.map((d) => [d.day, d.healthy, d.failed, d.delivered]) }}
        >
          <StackedColumns data={m.activity} xKey="day" series={activitySeries} />
        </ChartPanel>
        <ChartPanel
          title="Rollouts by status"
          takeaway={`${plural(m.rollouts.total, "rollout")}; ${m.rollouts.byStatus.done} done, ${m.rollouts.byStatus.aborted} aborted.`}
          table={{ head: ["Status", "Rollouts"], rows: statusRows.map((r) => [r.status, r.count]) }}
        >
          <StackedRows data={statusRows} yKey="status" series={statusSeries} rowHeight={30} />
        </ChartPanel>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <ChartPanel
          title="CRD drift by environment"
          takeaway={worstEnv && worstEnv.drift.behind + worstEnv.drift.modified > 0 ? `${worstEnv.name} has the most CRDs behind or modified (${(worstEnv.drift.behind + worstEnv.drift.modified).toLocaleString("en-US")}).` : "Live CRDs match their charts everywhere."}
          table={{ head: ["Environment", ...driftSeries.map((s) => s.label)], rows: m.environments.map((e) => [e.name, e.drift.in_sync, e.drift.behind, e.drift.ahead, e.drift.modified, e.drift.untracked]) }}
        >
          <StackedRows data={m.environments.map((e) => ({ env: e.name, ...e.drift }))} yKey="env" series={driftSeries} percent />
        </ChartPanel>
        <ChartPanel
          title="Version currency by chart"
          takeaway={stalest && stalest.majorBehind + stalest.minorBehind > 0 ? `${stalest.chart} is furthest behind: ${plural(stalest.majorBehind + stalest.minorBehind, "release")} not on ${stalest.latest}.` : "Every tracked release runs its chart's latest version."}
          table={{ head: ["Chart", "Latest", ...currencySeries.map((s) => s.label)], rows: m.currency.map((c) => [c.chart, c.latest ?? "—", c.onLatest, c.minorBehind, c.majorBehind, c.unknown]) }}
        >
          <StackedRows data={m.currency} yKey="chart" series={currencySeries} />
        </ChartPanel>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <ChartPanel
          className="lg:col-span-2"
          title="Fleet by environment and driver"
          takeaway={`${plural(m.clusters.total, "cluster")} in ${plural(m.environments.length, "environment")}; ${m.environments.reduce((n, e) => n + e.drivers.helm + e.drivers.managed, 0)} apply directly (Helm, Managed).`}
          table={{ head: ["Environment", ...driverSeries.map((s) => s.label)], rows: m.environments.map((e) => [e.name, e.drivers.flux, e.drivers.argocd, e.drivers.helm, e.drivers.managed]) }}
        >
          <StackedRows data={m.environments.map((e) => ({ env: e.name, ...e.drivers }))} yKey="env" series={driverSeries} rowHeight={52} />
        </ChartPanel>
        <div className="space-y-4">
          <ChartPanel
            title="Agent freshness"
            takeaway={m.clusters.freshness.silent ? `${m.clusters.freshness.silent} agents silent for over a day.` : "No agent silent for over a day."}
            table={{ head: ["Last report", "Clusters"], rows: [["< 15 min", m.clusters.freshness.live], ["< 1 h", m.clusters.freshness.recent], ["< 24 h", m.clusters.freshness.stale], ["older or never", m.clusters.freshness.silent]] }}
          >
            <SegmentedBar
              unit="clusters"
              parts={[
                { label: "< 15 min", value: m.clusters.freshness.live, color: S.good },
                { label: "< 1 h", value: m.clusters.freshness.recent, color: S.warning },
                { label: "< 24 h", value: m.clusters.freshness.stale, color: S.serious },
                { label: "Older or never", value: m.clusters.freshness.silent, color: S.critical },
              ]}
            />
          </ChartPanel>
          <ChartPanel
            title="Upgrade risk in the catalog"
            takeaway={`${breaking} of ${m.catalog.upgrades} version upgrades carry breaking CRD changes.`}
            table={{ head: ["CRD change", "Upgrades"], rows: [["Breaking", breaking], ["Warning", warning], ["Safe", safe], ["No CRD change", none]] }}
          >
            <SegmentedBar
              unit="upgrades"
              parts={[
                { label: "Breaking", value: breaking, color: S.critical },
                { label: "Warning", value: warning, color: S.warning },
                { label: "Safe", value: safe, color: S.good },
                { label: "No CRD change", value: none, color: S.neutral },
              ]}
            />
          </ChartPanel>
        </div>
      </div>
    </div>
  );
}
