import type { ExceptionList, MisconfigRollup, MisconfigRule } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import { parseListQuery } from "@charthouse/core/list-filter";
import { MISCONFIGURATIONS } from "@charthouse/core/list-pages";
import { misconfigPanel } from "@charthouse/core/panel-stack";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

import { ExceptionsTable } from "@/components/exceptions";
import { FilterBar } from "@/components/filter-bar";
import { ViewsMenu } from "@/components/views-menu";
import { LiveRefresh } from "@/components/realtime";
import { SeverityTag } from "@/components/security";
import { PanelLink } from "@/components/slide-panel";
import { Button, ErrorNotice, PageHeader, Panel, Table } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { loadViews } from "@/lib/list-views";
import { api } from "@/lib/rpc";
import { getSession, getViewer } from "@/lib/session";

import { MisconfigPanels } from "./misconfig-panels";
import { importBatchHref } from "@charthouse/core/import-prefill";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Misconfigurations" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };


function Tile({ label, value, hint, tone }: { label: string; value: ReactNode; hint: ReactNode; tone?: "breaking" }) {
  return (
    <div className={`rounded-lg border p-3.5 ${tone ? "border-break/40 bg-break/5" : "border-line bg-panel"}`}>
      <div className="text-[11px] uppercase tracking-wide text-muted">{label}</div>
      <div className={`mt-0.5 text-2xl font-semibold tabular-nums ${tone ? "text-break" : ""}`}>{value}</div>
      <div className="text-xs text-muted">{hint}</div>
    </div>
  );
}

function FixCell({ r, view }: { r: MisconfigRule; view: MisconfigRollup["view"] }) {
  if (view === "defaults") return <span className="text-xs text-muted">chart defaults ask for it</span>;
  if (r.fixIn === "values") return <span className="text-xs text-info">your values</span>;
  if (r.fixIn === "chart") return <span className="text-xs">chart · <span className="text-muted">defaults fail it too</span></span>;
  if (r.fixIn === "both") return <span className="text-xs">chart and your values</span>;
  return <span className="text-xs text-muted">can&apos;t tell (defaults not checked)</span>;
}

export default async function MisconfigurationsPage({ searchParams }: Props) {
  const sp = await searchParams;
  const asked = sp.view === "deployed" ? "deployed" : "defaults";
  const views = await loadViews("misconfigurations", sp);
  const filter = parseListQuery(MISCONFIGURATIONS, sp);
  let data: MisconfigRollup | null = null;
  let accepted: ExceptionList | null = null;
  let error: string | null = null;
  const [viewer, session] = await Promise.all([getViewer(), getSession()]);
  try {
    [data, accepted] = await Promise.all([api().security.misconfigurations({ view: asked, filter }), api().exceptions.list({ kind: "misconfiguration", status: "current" })]);
    // Nothing rendered with your values yet: show what can be shown, and say why.
    if (asked === "deployed" && !data.deployedAvailable) data = await api().security.misconfigurations({ view: "defaults", filter });
  } catch (err) {
    error = errorMessage(err);
  }
  // "Has accepted findings" also lists the acceptances in force under the rules.
  const showAccepted = !!filter.facets.accepted?.values.length;
  const acceptCtx = accepted ? { policy: accepted.policy, canChartScope: accepted.policy.chartScope === "members" || viewer.canManage } : null;
  const view = data?.view ?? "defaults";
  // The render view is a data source, not a filter: it stays in the URL next to the filters.
  const href = (patch: Record<string, string | null>) => {
    const p = new URLSearchParams(Object.entries(sp).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x] as [string, string]) : v ? [[k, v] as [string, string]] : [])));
    for (const [k, v] of Object.entries(patch)) {
      p.delete(k);
      if (v) p.set(k, v);
    }
    if (patch.view === null) p.delete("fixin");
    const s = p.toString();
    return s ? `/misconfigurations?${s}` : "/misconfigurations";
  };
  const t = data?.totals;
  const rules = data?.rules ?? [];
  const seg = "min-h-9 px-3 py-1.5 text-sm";
  const deployedOff = data && !data.deployedAvailable;

  return (
    <MisconfigPanels data={{ rules: data?.rules ?? [], view }} accept={acceptCtx}>
      <div className="space-y-6">
        <LiveRefresh match={{ clusters: true }} />
        <PageHeader
          crumbs={navCrumbs("/misconfigurations")}
          title="Misconfigurations"
          subtitle="What each release renders, checked by Charthouse's misconfiguration rules. Grouped by rule, so one fix clears many rows."
          actions={
            <>
            <ViewsMenu page="misconfigurations" views={views} canShare={viewer.canManage} />
            {data ? (
              <div role="group" aria-label="Which render to check" className="inline-flex overflow-hidden rounded-md border border-line-strong">
                {deployedOff ? (
                  <span aria-disabled="true" className={`${seg} cursor-not-allowed border-r border-line-strong text-muted`}>
                    As deployed (your values)
                  </span>
                ) : (
                  <Link href={href({ view: "deployed" })} aria-current={view === "deployed" ? "true" : undefined} className={`${seg} border-r border-line-strong ${view === "deployed" ? "bg-hover font-medium text-fg" : "text-fg-2 hover:bg-hover"}`}>
                    As deployed (your values)
                  </Link>
                )}
                <Link href={href({ view: null, fix: null })} aria-current={view === "defaults" ? "true" : undefined} className={`${seg} ${view === "defaults" ? "bg-hover font-medium text-fg" : "text-fg-2 hover:bg-hover"}`}>
                  Chart defaults
                </Link>
              </div>
            ) : null}
            </>
          }
        />
        {error && <ErrorNotice>{error}</ErrorNotice>}
        {deployedOff && (
          <p role="status" className="rounded-md border border-line bg-panel-2 px-4 py-2.5 text-sm text-fg-2">
            <span className="font-medium text-fg">As deployed isn&apos;t available yet.</span> No release has been rendered with your values: Charthouse renders a release with the values layers it delivers to that cluster when a rollout is planned for it. Agents never send release values, so until then only the chart defaults can be checked.
          </p>
        )}

        {t && (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
            <Tile
              label="Failing rules"
              value={t.failingRules}
              hint={t.accepted.findings > 0 ? `${plural(t.accepted.findings, "accepted finding")} not counted` : t.checked ? `across ${plural(t.releasesFailing, "release")} (${t.checked} checked)` : "no release checked yet"}
            />
            <Tile label="Critical or high" value={t.criticalOrHigh} hint="privilege and host access" tone={t.criticalOrHigh > 0 ? "breaking" : undefined} />
            <Tile label="Fixable in your values" value={t.fixableInValues ?? "—"} hint={t.fixableInValues === null ? "known in the As deployed view" : "rules; no new chart version needed"} />
            <Tile label="Accepted" value={t.accepted.exceptions} hint={t.accepted.expiresSoon > 0 ? `${t.accepted.expiresSoon} expire${t.accepted.expiresSoon === 1 ? "s" : ""} within 14 days` : "acceptances in force"} />
            <Tile label="Not checked" value={t.notImported.releases} hint="releases whose chart isn't imported" />
          </div>
        )}

        {t && t.notImported.releases > 0 && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-brass/40 bg-brass/5 px-4 py-3 text-sm">
            <span className="text-[11px] font-medium tracking-wider text-brass uppercase">Coverage</span>
            <span className="min-w-0 flex-1">
              {plural(t.notImported.releases, "release")} ({t.notImported.charts.join(", ")}) run{t.notImported.releases === 1 ? "s" : ""} {t.notImported.charts.length === 1 ? "a chart that isn't" : "charts that aren't"} in the catalog, so Charthouse can&apos;t render {t.notImported.releases === 1 ? "it" : "them"} and {t.notImported.releases === 1 ? "it isn't" : "they aren't"} checked.
            </span>
            <Button href={importBatchHref(t.notImported.charts)}>Import {plural(t.notImported.charts.length, "chart")}</Button>
          </div>
        )}
        {t && (t.versionNotImported > 0 || t.notScanned > 0 || (view === "deployed" && t.notRendered > 0)) && (
          <ul className="space-y-0.5 text-xs text-muted">
            {t.versionNotImported > 0 && <li>{plural(t.versionNotImported, "release")} {t.versionNotImported === 1 ? "runs" : "run"} a chart version that isn&apos;t imported (the chart is): not checked.</li>}
            {t.notScanned > 0 && <li>{plural(t.notScanned, "release")} {t.notScanned === 1 ? "runs" : "run"} a version that hasn&apos;t been rendered with its defaults yet (not scanned, no renderer, or output too large).</li>}
            {view === "deployed" && t.notRendered > 0 && <li>{plural(t.notRendered, "release")} of imported versions {t.notRendered === 1 ? "hasn't" : "haven't"} been rendered with your values yet (that happens when a rollout is planned); {t.notRendered === 1 ? "it's" : "they're"} in the Chart defaults view.</li>}
          </ul>
        )}

        {data && <FilterBar page="misconfigurations" facets={data.facets} matching={data.matching ?? rules.length} hasDefaultView={views.some((v) => v.isDefault)} />}

        {data && (
          <Panel flush>
            {rules.length === 0 && t && t.failingRules === 0 && t.accepted.findings === 0 ? (
              <p className="p-4 text-muted">
                {t && t.checked === 0
                  ? t.releases === 0
                    ? "No releases reported yet: clusters show here after their agent reports."
                    : "No release could be checked: their charts or versions aren't in the catalog, or haven't been rendered yet."
                  : `No rule fails in the ${plural(t?.checked ?? 0, "release")} checked.`}
              </p>
            ) : rules.length === 0 ? (
              <p className="p-4 text-muted">No rule matches these filters.</p>
            ) : (
              <Table head={["Severity", "Rule", "Affects", "Where the fix lives", "Objects", <span key="a" className="sr-only">Actions</span>]} minWidth={780}>
                {rules.map((r) => (
                  <tr key={r.rule} className="align-top">
                    <td>
                      <SeverityTag severity={r.severity} />
                    </td>
                    <td>
                      <PanelLink entry={misconfigPanel(r.rule)} className="font-medium hover:text-brass">
                        {r.title}
                      </PanelLink>
                      <div className="font-mono text-[11px] text-muted">{r.rule}</div>
                    </td>
                    <td className="whitespace-nowrap text-sm">
                      {plural(r.releases, "release")}
                      {r.accepted > 0 && (
                        <div className="text-xs text-muted">
                          {r.accepted} accepted · {r.objects} open
                        </div>
                      )}
                    </td>
                    <td>
                      <FixCell r={r} view={view} />
                    </td>
                    <td className="tabular-nums">{r.objects}</td>
                    <td className="text-right">
                      <PanelLink entry={misconfigPanel(r.rule)} label={`Open ${r.title}`} className="inline-flex min-h-9 items-center rounded-md border border-line-strong bg-panel px-3 text-sm hover:bg-hover">
                        Open
                      </PanelLink>
                    </td>
                  </tr>
                ))}
              </Table>
            )}
            <div className="border-t border-line px-4 py-2.5 text-xs text-muted">
              {view === "deployed"
                ? "Counts come from each release's render with your values (recorded when a rollout was last planned for it). A rule is \"your values\" when the chart's defaults pass it and your values break it."
                : "Counts come from each release's chart version rendered with its default values (the version's security scan); your values may already fix some of them."}
            </div>
          </Panel>
        )}
        {showAccepted && accepted && (
          <Panel flush title={`Accepted (${accepted.items.length})`}>
            {accepted.items.length === 0 ? (
              <p className="p-4 text-muted">Nothing accepted. Open a rule and use Accept… on an object, or Accept rule…, to accept a finding with a reason and an expiry.</p>
            ) : (
              <ExceptionsTable items={accepted.items} now={new Date()} viewerName={session?.user.name ?? null} />
            )}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line px-4 py-2.5 text-xs text-muted">
              <span className="min-w-0 flex-1">An acceptance whose scope no longer matches anything (the fix landed) closes itself after 7 days. Expired ones are failing again, with the old reason shown.</span>
              <Link href="/settings/security/exceptions" className="text-info hover:underline">
                All exceptions, CVEs included
              </Link>
            </div>
          </Panel>
        )}

      </div>
    </MisconfigPanels>
  );
}
