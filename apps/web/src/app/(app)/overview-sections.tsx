/**
 * The Overview's sections (fleet posture across security and chart health),
 * rendered on the server from `overview.posture`. Status colors come from the
 * theme's chart tokens and always ship with a label or a count.
 */
import type { IssueSeverity, PostureOverview } from "@charthouse/contracts";
import { CVE_COUNT_HINT } from "@charthouse/core/cve-counts";
import { formatHours, plural } from "@charthouse/core/format";
import { KIND_FACTOR, POSTURE_WEIGHTS } from "@charthouse/core/overview";
import { chartPanel } from "@charthouse/core/panel-stack";
import Link from "next/link";
import type { ReactNode } from "react";

import { DRIVER_LABEL } from "@/components/fleet";
import { HelpPopover, InfoHint } from "@/components/hint";
import { age, IssueSeverityBadge } from "@/components/issues";
import { PanelLink } from "@/components/slide-panel";
import { Tooltip } from "@/components/tooltip";
import { Badge } from "@/components/ui";

import { fleetLink } from "./fleet/query";
import { IssueTrend, TrendLegend } from "./issue-trend";

type O = PostureOverview;
type Area = keyof typeof POSTURE_WEIGHTS;

const S = {
  good: "var(--color-status-good)",
  warning: "var(--color-status-warning)",
  serious: "var(--color-status-serious)",
  critical: "var(--color-status-critical)",
  neutral: "var(--color-status-neutral)",
};
const SEV_COLOR: Record<IssueSeverity, string> = { critical: S.critical, high: S.serious, medium: S.warning, low: S.neutral };
const AREA_LABEL: Record<Area, string> = { security: "Security", drift: "CRD drift", currency: "Currency", configuration: "Configuration", delivery: "Delivery" };

const n = (v: number) => v.toLocaleString("en-US");
const pct = (v: number | null) => (v === null ? "—" : `${Math.round(v * 100)}%`);
const scoreColor = (s: number | null) => (s === null ? S.neutral : s >= 75 ? S.good : s >= 55 ? S.warning : s >= 35 ? S.serious : S.critical);

/** Card chrome shared by every section: a heading, an optional note and a link. */
export function Card({ title, note, action, children, className = "", flush = false }: { title: ReactNode; note?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; flush?: boolean }) {
  return (
    <section className={`min-w-0 rounded-lg border border-line bg-panel ${className}`}>
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 pt-3.5 pb-2">
        <h2 className="font-semibold">{title}</h2>
        {note && <p className="text-xs text-muted">{note}</p>}
        {action && <div className="ml-auto text-sm">{action}</div>}
      </header>
      <div className={flush ? "" : "px-4 pb-4"}>{children}</div>
    </section>
  );
}

export const linkCls = "text-info hover:underline";

/** A thin bar split into parts, 2px apart. The parts' counts are in its label (and in the text next to it). */
function StackBar({ parts, unit }: { parts: { label: string; value: number; color: string }[]; unit: string }) {
  const shown = parts.filter((p) => p.value > 0);
  return (
    <div role="img" aria-label={shown.length ? shown.map((p) => `${p.label}: ${n(p.value)} ${unit}`).join(", ") : `no ${unit}`} className="flex h-1.5 gap-0.5 overflow-hidden rounded-full">
      {shown.length === 0 ? (
        <span className="flex-1 bg-line" />
      ) : (
        shown.map((p) => (
          <Tooltip fromServer key={p.label} label={`${p.label}: ${n(p.value)} ${unit}`} side="top">
            <span style={{ flexGrow: p.value, background: p.color }} />
          </Tooltip>
        ))
      )}
    </div>
  );
}

/** A horizontal meter, 0–100. */
function Meter({ value, color, label, className = "w-16" }: { value: number; color: string; label: string; className?: string }) {
  return (
    <span role="img" aria-label={label} className={`block h-1.5 shrink-0 overflow-hidden rounded-full bg-line ${className}`}>
      <span className="block h-full rounded-full" style={{ width: `${Math.max(0, Math.min(100, value))}%`, background: color }} />
    </span>
  );
}

type Part = { label: string; value: number; color: string; href?: string };

/** The legend under a bar; a part with an `href` links to the filtered list behind its number. */
function Swatches({ parts, unit }: { parts: Part[]; unit?: string }) {
  // Only counts with something behind them link.
  const linked = parts.some((p) => p.href && p.value > 0);
  return (
    <ul className="flex flex-wrap gap-x-2.5 gap-y-0.5 text-[11px] text-muted" aria-hidden={linked ? undefined : "true"}>
      {parts.map((p) => {
        const body = (
          <>
            <span aria-hidden="true" className="size-2 rounded-sm" style={{ background: p.color }} />
            {p.label} <span className="tabular-nums text-fg-2">{n(p.value)}</span>
          </>
        );
        return (
          <li key={p.label}>
            {p.href && p.value > 0 ? (
              <Link href={p.href} className="flex items-center gap-1 hover:text-fg hover:underline" aria-label={`${p.label}: ${n(p.value)}${unit ? ` ${unit}` : ""}. Show them`}>
                {body}
              </Link>
            ) : (
              <span className="flex items-center gap-1" aria-hidden={linked ? "true" : undefined}>
                {body}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A count in a card's callout line that links to the list behind it (only when there's something to show). */
function CountLink({ href, children, value }: { href: string; children: ReactNode; value: number }) {
  if (value <= 0) return <>{children}</>;
  return (
    <Link href={href} className="hover:text-fg hover:underline">
      {children}
    </Link>
  );
}

const withEnv = (path: string, env: string | null | undefined, envKey = "environment") => {
  if (!env) return path;
  return `${path}${path.includes("?") ? "&" : "?"}${envKey}=${encodeURIComponent(env)}`;
};

// ─── Row A ────────────────────────────────────────────────────────────────

function dragDetail(o: O): string | null {
  const c = o.categories;
  switch (o.posture.drag) {
    case "security":
      return [c.vulnerabilities.exploited && plural(c.vulnerabilities.exploited, "exploited CVE"), c.vulnerabilities.bySeverity.critical && `${n(c.vulnerabilities.bySeverity.critical)} critical`, c.vulnerabilities.unsignedImages && plural(c.vulnerabilities.unsignedImages, "unsigned image")].filter(Boolean).join(", ") || null;
    case "drift":
      return `${plural(c.drift.crdsBehind, "CRD")} behind on ${plural(c.drift.clusters, "cluster")}${c.drift.crdsModified ? `, ${n(c.drift.crdsModified)} modified live` : ""}`;
    case "currency":
      return `${plural(c.currency.behind, "release")} behind${c.currency.endOfLife ? `, ${n(c.currency.endOfLife)} end-of-life` : ""}`;
    case "configuration":
      return `${n(c.misconfig.bySeverity.critical + c.misconfig.bySeverity.high)} critical or high misconfigurations${c.misconfig.privileged ? `, ${n(c.misconfig.privileged)} privileged` : ""}`;
    case "delivery":
      return [c.delivery.failing && `${n(c.delivery.failing)} failing`, c.delivery.autoPaused && `${n(c.delivery.autoPaused)} auto-paused`].filter(Boolean).join(", ") || null;
    default:
      return null;
  }
}

export function PostureCard({ o }: { o: O }) {
  const p = o.posture;
  const R = 50;
  const C = 2 * Math.PI * R;
  const color = scoreColor(p.overall);
  const drag = p.drag ? dragDetail(o) : null;
  return (
    <Card
      title="Fleet posture"
      action={
        <HelpPopover label="How it's scored">
          <div>
            <p>Each area scores 0–100 from what&apos;s running in scope; the overall score weighs them:</p>
            <ul className="mt-1.5 space-y-0.5">
              {(Object.keys(POSTURE_WEIGHTS) as Area[]).map((a) => (
                <li key={a} className="flex justify-between">
                  <span>{AREA_LABEL[a]}</span>
                  <span className="tabular-nums">{Math.round(POSTURE_WEIGHTS[a] * 100)}%</span>
                </li>
              ))}
            </ul>
            <p className="mt-1.5 text-muted">An area with nothing to measure shows — and is left out.</p>
          </div>
        </HelpPopover>
      }
    >
      <div className="flex items-center gap-4">
        <svg width="120" height="120" viewBox="0 0 120 120" role="img" aria-label={p.overall === null ? "Posture not measured" : `Posture score ${p.overall} out of 100, ${p.label}`} className="shrink-0">
          <circle cx="60" cy="60" r={R} fill="none" stroke="var(--color-line)" strokeWidth="10" />
          {p.overall !== null && p.overall > 0 && (
            <circle cx="60" cy="60" r={R} fill="none" stroke={color} strokeWidth="10" strokeLinecap="round" strokeDasharray={`${(p.overall / 100) * C} ${C}`} transform="rotate(-90 60 60)" />
          )}
          <text x="60" y="63" textAnchor="middle" fill="var(--color-fg)" fontSize="30" fontWeight="600">
            {p.overall ?? "—"}
          </text>
          <text x="60" y="82" textAnchor="middle" fill="var(--color-muted)" fontSize="11">
            {p.overall === null ? p.label : `of 100 · ${p.label}`}
          </text>
        </svg>
        <p className="text-sm text-muted">
          {p.drag ? (
            // One text run, so the accessible name reads "Biggest drag: Security, 6 critical." whole.
            <>
              <span className="sr-only">{`Biggest drag: ${AREA_LABEL[p.drag]}${drag ? `, ${drag}` : ""}.`}</span>
              <span aria-hidden="true">
                {"Biggest drag: "}
                <span className="font-medium text-fg">{AREA_LABEL[p.drag]}</span>
                {drag ? `, ${drag}.` : "."}
              </span>
            </>
          ) : p.overall === null ? (
            "Nothing to measure yet."
          ) : (
            "No area stands out."
          )}
        </p>
      </div>
      <dl className="mt-4 grid grid-cols-[6.5rem_1fr_2rem] items-center gap-x-3 gap-y-2 text-sm">
        {(Object.keys(AREA_LABEL) as Area[]).map((a) => {
          const v = p[a];
          return (
            <div key={a} className="contents">
              <dt className={p.drag === a ? "font-medium" : "text-fg-2"}>{AREA_LABEL[a]}</dt>
              <dd>
                <Meter value={v ?? 0} color={scoreColor(v)} label={v === null ? `${AREA_LABEL[a]}: not measured` : `${AREA_LABEL[a]}: ${v} of 100`} className="w-full" />
              </dd>
              <dd className="text-right tabular-nums text-muted">{v ?? "—"}</dd>
            </div>
          );
        })}
      </dl>
    </Card>
  );
}

function CategoryCard({ label, href, value, unit, hint, pill, parts, partsUnit, callouts, swatches = true }: { label: string; href: string; value: ReactNode; unit?: string; hint?: string; pill?: ReactNode; parts: Part[]; partsUnit: string; callouts: ReactNode[]; swatches?: boolean }) {
  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-lg border border-line bg-panel px-4 py-3.5">
      <div className="flex items-baseline gap-2">
        <h3 className="text-xs font-medium tracking-wide text-muted uppercase">{label}</h3>
        <Link href={href} className={`ml-auto text-xs ${linkCls}`} aria-label={`View ${label.toLowerCase()}`}>
          View
        </Link>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-[1.65rem] leading-none font-semibold tabular-nums">{value}</span>
        {unit && <span className="text-xs text-muted">{unit}</span>}
        {hint && <span className="self-center"><InfoHint label={hint} /></span>}
        {pill}
      </div>
      <StackBar parts={parts} unit={partsUnit} />
      {swatches && <Swatches parts={parts} unit={partsUnit} />}
      <p className="text-xs text-muted">{callouts.filter(Boolean).map((c, i) => [i > 0 && " · ", c])}</p>
    </section>
  );
}

export function CategoryCards({ o }: { o: O }) {
  const { vulnerabilities: v, drift: d, currency: cu, misconfig: m, delivery: de, coverage: co } = o.categories;
  const env = o.environment;
  // Every count links to the list behind it, in this environment: the Vulnerabilities page defaults to exploited only, so totals pass exploited=0.
  const vulns = (q: string) => withEnv(`/vulnerabilities?exploited=0${q}`, env);
  const sev = (c: O["categories"]["vulnerabilities"]["bySeverity"], href?: (s: string) => string | undefined): Part[] => [
    { label: "Critical", value: c.critical, color: S.critical, href: href?.("critical") },
    { label: "High", value: c.high, color: S.serious, href: href?.("high") },
    { label: "Medium", value: c.medium, color: S.warning, href: href?.("medium") },
    { label: "Low", value: c.low, color: S.neutral, href: href?.("low") },
  ];
  const finished = de.successRate;
  return (
    <section aria-labelledby="by-category" className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
      <h2 id="by-category" className="sr-only">
        Issues by category
      </h2>
      <CategoryCard
        label="Vulnerabilities"
        href={vulns("")}
        value={n(v.total)}
        unit="unique CVEs"
        hint={o.environment ? CVE_COUNT_HINT.environment : CVE_COUNT_HINT.fleet}
        pill={
          v.exploited > 0 && (
            <Link href={withEnv("/vulnerabilities", env)} aria-label={`${n(v.exploited)} exploited: show them`}>
              <Badge tone="breaking">{n(v.exploited)} exploited</Badge>
            </Link>
          )
        }
        parts={sev(v.bySeverity, (s) => vulns(`&severity=${s}`))}
        partsUnit="unique CVEs"
        callouts={[
          <CountLink key="fix" href={vulns("&severity=critical&fix=1")} value={v.criticalWithFix}>{`${n(v.criticalWithFix)} critical with a fix`}</CountLink>,
          <CountLink key="unsigned" href="/images?signature=unsigned" value={v.unsignedImages}>{plural(v.unsignedImages, "unsigned image")}</CountLink>,
        ]}
      />
      <CategoryCard
        label="CRD drift"
        href={fleetLink({ drift: true, environment: env ?? undefined })}
        value={n(d.clusters)}
        unit={d.clusters === 1 ? "cluster" : "clusters"}
        pill={d.modifiedClusters > 0 && <Badge tone="breaking">{n(d.modifiedClusters)} modified live</Badge>}
        parts={[
          { label: "Modified", value: d.modifiedClusters, color: S.critical },
          { label: "Behind", value: Math.max(0, d.clusters - d.modifiedClusters), color: S.warning },
          { label: "In sync", value: Math.max(0, o.clusters - d.clusters), color: S.good },
        ]}
        partsUnit="clusters"
        callouts={[`${plural(d.crdsBehind, "CRD")} behind their chart`, d.crdsModified > 0 && `${n(d.crdsModified)} modified live`]}
      />
      <CategoryCard
        label="Version currency"
        href="/charts"
        value={cu.releases ? pct(cu.onLatest / cu.releases) : "—"}
        unit="of catalogued releases on latest"
        hint="Releases of charts in the catalog only: releases running charts Charthouse hasn't imported have no latest version to compare with"
        pill={cu.endOfLife > 0 && <Badge tone="breaking">{n(cu.endOfLife)} end-of-life</Badge>}
        parts={[
          { label: "On latest", value: cu.onLatest, color: S.good },
          { label: "Behind", value: cu.behind, color: S.warning },
        ]}
        partsUnit="catalogued releases"
        callouts={[
          `${n(cu.onLatest)} of ${plural(cu.releases, "catalogued release")} on latest`,
          co.releasesNotInCatalog > 0 && `${n(co.releasesNotInCatalog)} not in catalog`,
          cu.violations > 0 && plural(cu.violations, "policy violation"),
        ]}
      />
      <CategoryCard
        label="Misconfigurations"
        href="/misconfigurations"
        value={n(m.total)}
        pill={m.privileged > 0 && <Badge tone="warning">{n(m.privileged)} privileged</Badge>}
        // The Misconfigurations page filters "critical or high" together (sev=high).
        parts={sev(m.bySeverity, (s) => (s === "critical" || s === "high" ? "/misconfigurations?sev=high" : undefined))}
        partsUnit="misconfigurations"
        callouts={["checked on each running version rendered with its chart defaults; as-deployed results come with a rollout plan's render"]}
      />
      <CategoryCard
        label="Delivery"
        href="/rollouts"
        value={n(de.inFlight)}
        unit="in flight"
        pill={
          (de.autoPaused > 0 || de.failing > 0) && <Badge tone="breaking">{[de.failing && `${n(de.failing)} failing`, de.autoPaused && `${n(de.autoPaused)} auto-paused`].filter(Boolean).join(" · ")}</Badge>
        }
        parts={
          finished === null
            ? []
            : [
                { label: "Succeeded", value: Math.round(finished * 100), color: S.good },
                { label: "Failed", value: 100 - Math.round(finished * 100), color: S.critical },
              ]
        }
        partsUnit="percent of finished rollouts"
        swatches={false}
        callouts={[finished === null ? `no finished rollouts in ${o.days} d` : `${pct(finished)} succeeded in ${o.days} d`, de.medianHoursToDone !== null && `median ${formatHours(de.medianHoursToDone)} to done`, de.awaiting > 0 && `${n(de.awaiting)} awaiting`]}
      />
      <CategoryCard
        label="Coverage"
        href={withEnv("/fleet", env, "env")}
        value={pct(co.share)}
        unit="of running versions scanned"
        hint="Catalog chart versions running in scope with a finished scan. Agents reporting are in the bar below."
        pill={
          co.agentsSilent > 0 && (
            <Link href={fleetLink({ silent: true, environment: env ?? undefined })} aria-label={`${plural(co.agentsSilent, "agent")} silent: show those clusters`}>
              <Badge tone="warning">{plural(co.agentsSilent, "agent")} silent</Badge>
            </Link>
          )
        }
        parts={[
          { label: "Reporting", value: co.agentsReporting, color: S.good },
          { label: "Silent", value: co.agentsSilent, color: S.neutral, href: co.agentsSilent > 0 ? fleetLink({ silent: true, environment: env ?? undefined }) : undefined },
        ]}
        partsUnit="agents"
        callouts={[`${n(co.versionsScanned)} of ${n(co.runningVersions)} running versions scanned`, co.releasesNotInCatalog > 0 && `${plural(co.releasesNotInCatalog, "release")} not in the catalog`]}
      />
    </section>
  );
}

// ─── Row B ────────────────────────────────────────────────────────────────

export function ChartsByRisk({ o }: { o: O }) {
  const rows = o.chartsByRisk;
  return (
    <Card title="Charts by risk" note="security, drift and currency per chart, worst first" action={<Link href="/charts" className={linkCls}>All charts →</Link>} flush>
      {rows.length === 0 ? (
        <p className="px-4 pb-4 text-sm text-muted">No charts running in scope.</p>
      ) : (
        // relative: the sr-only text in cells stays inside this scroller instead of widening the page on phones.
        <div className="relative overflow-x-auto">
          <table className="w-full min-w-[820px] border-collapse text-left text-sm">
            <caption className="sr-only">Charts by risk, worst first</caption>
            <thead className="text-muted">
              <tr className="border-y border-line">
                {["Chart", "Risk", "CVEs", "Misconfig", "CRD drift", "On latest", "Runs on"].map((h) => (
                  <th key={h} scope="col" className="px-3 py-2 font-medium whitespace-nowrap first:pl-4">
                    {h === "CVEs" ? <span className="inline-flex items-center gap-1">CVEs <InfoHint label={`${CVE_COUNT_HINT.chart}; critical · high`} /></span> : h}
                  </th>
                ))}
                <th scope="col" className="py-2 pr-4">
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody className="[&>tr:not(:last-child)]:border-b [&>tr]:border-line/70 [&_td]:px-3 [&_td]:py-2.5 [&_td:first-child]:pl-4 [&_td:last-child]:pr-4">
              {rows.map((r) => {
                const behind = r.latest !== null && r.running.some((v) => v !== r.latest);
                const extra = r.environments.slice(2);
                return (
                  <tr key={r.chartId}>
                    <th scope="row" className="py-2.5 pr-3 pl-4 text-left font-normal">
                      <PanelLink entry={chartPanel(r.chartId)} className="font-medium hover:text-brass">
                        {r.name}
                      </PanelLink>
                      <div className="font-mono text-[11px] whitespace-nowrap text-muted">
                        {r.running[0] ?? "—"}
                        {r.running.length > 1 && (
                          <Tooltip fromServer label={`running ${r.running.join(", ")}`} side="top">
                            <span className="font-sans">
                              {" "}+{r.running.length - 1}
                              <span className="sr-only"> more: {r.running.slice(1).join(", ")}</span>
                            </span>
                          </Tooltip>
                        )}
                        {behind && <> → {r.latest}</>}
                      </div>
                    </th>
                    <td>
                      <div className="flex items-center gap-2">
                        <Meter value={r.risk.score} color={SEV_COLOR[r.risk.severity]} label={`Risk ${r.risk.score} of 100`} />
                        <IssueSeverityBadge severity={r.risk.severity} />
                      </div>
                    </td>
                    <td className="whitespace-nowrap">
                      {r.cves.scanned ? (
                        <span className="flex items-center gap-1.5">
                          {r.cves.kev > 0 && <Badge tone="breaking">{n(r.cves.kev)} KEV</Badge>}
                          <span className="text-xs text-muted tabular-nums">
                            <span aria-hidden="true">
                              {r.cves.critical}·{r.cves.high}
                            </span>
                            <span className="sr-only">
                              {r.cves.critical} critical, {r.cves.high} high
                            </span>
                          </span>
                        </span>
                      ) : (
                        <span className="text-xs text-muted">not scanned</span>
                      )}
                    </td>
                    <td className="whitespace-nowrap">
                      <span className="flex items-center gap-1.5">
                        <span className="text-muted tabular-nums">
                          {r.misconfig.high}
                          <span className="sr-only"> high</span>
                        </span>
                        {r.misconfig.privileged > 0 && <Badge tone="warning">{n(r.misconfig.privileged)} privileged</Badge>}
                      </span>
                    </td>
                    <td className="whitespace-nowrap">
                      {r.drift.behind === 0 && r.drift.modified === 0 ? (
                        <Badge tone="safe">in sync</Badge>
                      ) : (
                        <span className="flex items-center gap-1.5">
                          {r.drift.modified > 0 && <Badge tone="breaking">{n(r.drift.modified)} modified</Badge>}
                          {r.drift.behind > 0 && <Badge tone="warning">{n(r.drift.behind)} behind</Badge>}
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <Meter
                          value={r.currency.releases ? (r.currency.onLatest / r.currency.releases) * 100 : 0}
                          color={r.currency.releases && r.currency.onLatest === r.currency.releases ? S.good : r.currency.onLatest === 0 ? S.serious : S.warning}
                          label={`${r.currency.onLatest} of ${r.currency.releases} releases on latest`}
                        />
                        <span className="text-xs text-muted tabular-nums" aria-hidden="true">
                          {r.currency.onLatest}/{r.currency.releases}
                        </span>
                        {r.currency.endOfLife > 0 && <Badge tone="breaking">EOL</Badge>}
                      </div>
                    </td>
                    <td>
                      <span className="flex gap-1 whitespace-nowrap">
                        {r.environments.slice(0, 2).map((e) => (
                          <Badge key={e.name}>
                            {e.name} {e.clusters}
                          </Badge>
                        ))}
                        {extra.length > 0 && (
                          <Badge>
                            <Tooltip fromServer label={extra.map((e) => `${e.name} ${e.clusters}`).join(", ")} side="top">
                              <span>
                                +{extra.reduce((s, e) => s + e.clusters, 0)}
                                <span className="sr-only"> more: {extra.map((e) => `${e.name} ${e.clusters}`).join(", ")}</span>
                              </span>
                            </Tooltip>
                          </Badge>
                        )}
                      </span>
                    </td>
                    <td className="text-right">
                      {r.action && (
                        <Link href={r.action.href} className="inline-flex min-h-8 items-center rounded-md border border-line-strong bg-panel px-2.5 text-xs font-medium whitespace-nowrap hover:bg-hover">
                          {r.action.label}
                        </Link>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

const COMBO_CLS: Record<IssueSeverity, string> = {
  critical: "border-break/50 bg-break/5",
  high: "border-warn/50 bg-warn/5",
  medium: "border-line",
  low: "border-line",
};

export function RiskCombinations({ o }: { o: O }) {
  return (
    <Card title="Risk combinations" note="where several kinds of issue stack on one cluster">
      {o.combinations.length === 0 ? (
        <p className="rounded-md border border-dashed border-line-strong px-3 py-6 text-center text-sm text-muted">No cluster has several kinds of issue at once. Each issue is still ranked on its own in the inbox.</p>
      ) : (
        <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 2xl:grid-cols-1">
          {o.combinations.map((c) => (
            <li key={c.clusterId} className={`min-w-0 space-y-2 rounded-md border p-3 ${COMBO_CLS[c.severity]}`}>
              <div className="flex items-baseline gap-2">
                <Link href={`/fleet/${c.clusterId}`} className="min-w-0 truncate font-mono text-sm font-medium hover:text-brass">
                  {c.cluster}
                </Link>
                {c.environment && <span className="text-xs text-muted">{c.environment}</span>}
                <span className="ml-auto">
                  <IssueSeverityBadge severity={c.severity} />
                </span>
              </div>
              <ul className="flex flex-wrap gap-1.5" aria-label="Risk factors">
                {c.kinds.map((k) => (
                  <li key={k}>
                    <Badge tone={k === "vulnerability" || k === "rollout_failed" ? "breaking" : "warning"}>{KIND_FACTOR[k]}</Badge>
                  </li>
                ))}
                {c.conditions.map((cond) => (
                  <li key={cond}>
                    <Badge tone="brass">{cond === "direct driver" ? `${DRIVER_LABEL[c.driver]} driver, no Git review` : cond}</Badge>
                  </li>
                ))}
              </ul>
              {c.issues.length > 0 && (
                <ul className="space-y-0.5 text-xs">
                  {c.issues.slice(0, 3).map((i) => (
                    <li key={i.key} className="truncate">
                      <Link href={`/issues?panel=${encodeURIComponent(`issue:${i.key}`)}`} className="text-fg-2 hover:text-fg hover:underline">
                        {i.title}
                      </Link>
                    </li>
                  ))}
                  {c.issues.length > 3 && <li className="text-muted">and {c.issues.length - 3} more</li>}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ─── Row C ────────────────────────────────────────────────────────────────

const CELL: Record<O["matrix"]["rows"][number]["cells"][string]["status"], { cls: string; mark: string; word: string }> = {
  ok: { cls: "border-safe/40 bg-safe/10 text-safe", mark: "✓", word: "latest and clean" },
  warn: { cls: "border-warn/40 bg-warn/10 text-warn", mark: "▲", word: "needs attention" },
  bad: { cls: "border-break/50 bg-break/10 text-break", mark: "■", word: "at risk" },
  none: { cls: "border-dashed border-line-strong text-muted", mark: "", word: "not running" },
};

export function EnvironmentMatrix({ o }: { o: O }) {
  const { environments, rows } = o.matrix;
  return (
    <Card title="Charts across environments" note="what each environment runs, and how it's doing">
      {rows.length === 0 || environments.length === 0 ? (
        <p className="text-sm text-muted">No charts running in scope.</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[420px] table-fixed border-separate border-spacing-1 text-sm">
              <caption className="sr-only">Chart versions per environment, with status</caption>
              <thead>
                <tr>
                  <th scope="col" className="w-[30%]">
                    <span className="sr-only">Chart</span>
                  </th>
                  {environments.map((e) => (
                    <th key={e} scope="col" className="text-left text-xs font-medium text-muted">
                      {e}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.chartId}>
                    <th scope="row" className="truncate pr-2 text-left font-normal">
                      <Tooltip fromServer label={r.name} side="top">
                        <Link href={`/charts/${r.chartId}`} className="hover:text-brass">
                          {r.name}
                        </Link>
                      </Tooltip>
                    </th>
                    {environments.map((e) => {
                      const c = r.cells[e] ?? { status: "none" as const, label: "—", flags: [] };
                      const s = CELL[c.status];
                      const text = (
                        <>
                          <span className="flex max-w-full items-center gap-1">
                            {s.mark && <span aria-hidden="true">{s.mark}</span>}
                            <span className="truncate">{c.label}</span>
                          </span>
                          {c.flags.length > 0 && <span className="max-w-full truncate font-sans text-[11px] opacity-90">{c.flags.join(" · ")}</span>}
                        </>
                      );
                      const cls = `flex min-h-11 flex-col items-center justify-center rounded-md border px-1.5 py-1 font-mono text-xs leading-tight ${s.cls}`;
                      const aria = `${r.name} in ${e}: ${c.label}, ${s.word}${c.flags.length ? `, ${c.flags.join(", ")}` : ""}`;
                      return (
                        <td key={e}>
                          {c.status === "none" ? (
                            <div className={cls} aria-label={aria}>
                              {text}
                            </div>
                          ) : (
                            <Link href={fleetLink({ chart: r.name, environment: e })} className={`${cls} hover:brightness-110 hover:saturate-150`} aria-label={`${aria}. Show those clusters`}>
                              {text}
                            </Link>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" aria-label="Legend">
            <li>
              <span className="text-safe" aria-hidden="true">
                ✓
              </span>{" "}
              latest and clean
            </li>
            <li>
              <span className="text-warn" aria-hidden="true">
                ▲
              </span>{" "}
              behind, drift or end-of-life
            </li>
            <li>
              <span className="text-break" aria-hidden="true">
                ■
              </span>{" "}
              exploited CVE, CRD modified live or failing
            </li>
            <li>— not running · select a cell for those clusters</li>
          </ul>
        </>
      )}
    </Card>
  );
}

export function TrendCard({ o }: { o: O }) {
  const ch = o.trend.change;
  return (
    <Card
      title="Open issues by severity"
      note={
        ch !== null && (
          <span className={ch < 0 ? "text-safe" : ch > 0 ? "text-break" : "text-muted"}>
            <span aria-hidden="true">{ch < 0 ? "▼ " : ch > 0 ? "▲ " : ""}</span>
            {ch > 0 ? "+" : ch < 0 ? "−" : "±"}
            {Math.abs(Math.round(ch * 100))}% in {o.days} days
          </span>
        )
      }
      action={<TrendLegend />}
    >
      <IssueTrend points={o.trend.points} days={o.days} />
    </Card>
  );
}

// ─── Row D ────────────────────────────────────────────────────────────────

export function NeedsYou({ o }: { o: O }) {
  return (
    <Card title="Needs you now" action={<Link href="/issues" className={linkCls}>Issues inbox ({n(o.activeIssues)}) →</Link>} flush>
      {o.needsYou.length === 0 ? (
        <p className="px-4 pb-4 text-sm text-muted">Nothing needs you right now.</p>
      ) : (
        <ul className="text-sm">
          {o.needsYou.map((i) => (
            <li key={i.key} className="flex items-center gap-3 border-t border-line/70 px-4 py-2.5">
              <IssueSeverityBadge severity={i.severity} />
              <Link href={i.href} className="min-w-0 flex-1 hover:text-brass">
                {i.title}
              </Link>
              <span className="shrink-0 text-xs text-muted tabular-nums">
                <span className="sr-only">open for </span>
                {age(i.firstSeenAt)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function Tile({ label, value, detail }: { label: string; value: ReactNode; detail: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs tracking-wide text-muted uppercase">{label}</dt>
      <dd className="mt-0.5 text-xl font-semibold tabular-nums">{value}</dd>
      <dd className="text-xs text-muted">{detail}</dd>
    </div>
  );
}

const DRIVER_COLOR: Record<keyof typeof DRIVER_LABEL, string> = { flux: "var(--color-series-1)", argocd: "var(--color-series-7)", helm: "var(--color-series-2)", managed: "var(--color-series-4)" };

export function DeliveryAndFleet({ o }: { o: O }) {
  const d = o.delivery;
  const drivers = (Object.keys(DRIVER_LABEL) as (keyof typeof DRIVER_LABEL)[]).map((k) => ({ k, label: DRIVER_LABEL[k], value: d.byDriver[k] }));
  return (
    <Card title="Delivery and fleet" action={<Link href="/rollouts/metrics" className={linkCls}>Delivery metrics →</Link>}>
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Tile label="Rollouts in flight" value={n(d.inFlight)} detail={d.awaiting ? `${n(d.awaiting)} awaiting approval` : "none awaiting"} />
        <Tile label={`Success, ${o.days} d`} value={pct(d.successRate)} detail={d.successRate === null ? "no finished rollouts" : "of finished rollouts"} />
        <Tile label="Clusters" value={n(o.clusters)} detail={`${n(d.byDriver.helm + d.byDriver.managed)} on direct drivers`} />
        <Tile label="Upgrades waiting" value={n(d.upgradesWaiting)} detail={d.breakingUpgrades ? `${n(d.breakingUpgrades)} with breaking CRD changes` : "no breaking CRD changes"} />
      </dl>
      <div className="mt-4 space-y-2">
        <h3 className="text-xs font-medium tracking-wide text-muted uppercase">Clusters by driver</h3>
        <StackBar
          parts={drivers.map((x) => ({ label: x.label, value: x.value, color: DRIVER_COLOR[x.k] }))}
          unit="clusters"
        />
        <ul className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
          {drivers.map((x) => (
            <li key={x.k} className="flex items-center gap-1.5">
              <span className="size-2.5 rounded-sm" style={{ background: DRIVER_COLOR[x.k] }} aria-hidden="true" />
              <Link href={fleetLink({ driver: x.k, environment: o.environment ?? undefined })} className="flex-1 text-fg-2 hover:text-fg">
                {x.label}
              </Link>
              <span className="font-medium tabular-nums">{n(x.value)}</span>
            </li>
          ))}
        </ul>
      </div>
    </Card>
  );
}
