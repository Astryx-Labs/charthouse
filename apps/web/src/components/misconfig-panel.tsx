"use client";

import type { ExceptionPolicy, MisconfigRollup, MisconfigRule } from "@charthouse/contracts";
import { exceptionPanel, releasePanel } from "@charthouse/core/panel-stack";
import type { ReactNode } from "react";

import { AcceptButton, type ScopeOption } from "@/components/exception-dialogs";
import { PanelLink, SlidePanel } from "@/components/slide-panel";
import { Badge } from "@/components/ui";

/** What the viewer may accept with (null: accepting isn't offered, e.g. the data didn't load). */
export type AcceptContext = { policy: ExceptionPolicy; canChartScope: boolean } | null;

type Occurrence = MisconfigRule["occurrences"][number];

const objectLabel = (o: Occurrence) => `${o.object.kind}/${o.object.name}${o.container ? ` · ${o.container}` : ""}`;

function releaseOption(o: Occurrence): ScopeOption {
  return {
    id: `release:${o.release.clusterId}/${o.release.namespace}/${o.release.name}`,
    scope: "release",
    label: `Every object of ${o.release.name}`,
    sub: `on ${o.release.cluster}, including ones a later version adds`,
    input: { release: { clusterId: o.release.clusterId, managedBy: o.release.managedBy, namespace: o.release.namespace, name: o.release.name } },
  };
}

function chartOption(chart: string, ctx: NonNullable<AcceptContext>): ScopeOption {
  return {
    id: `chart:${chart}`,
    scope: "chart",
    label: `Chart ${chart}, every cluster`,
    sub: ctx.canChartScope ? "for when the chart can't run any other way" : "for when the chart can't run any other way; owners and admins only",
    input: { chart },
    disabled: !ctx.canChartScope,
  };
}

function objectOptions(o: Occurrence, ctx: NonNullable<AcceptContext>): ScopeOption[] {
  return [
    {
      id: "object",
      scope: "object",
      label: "This object",
      sub: `${o.release.name} · ${objectLabel(o)} on ${o.release.cluster}`,
      input: { release: releaseOption(o).input.release, object: o.object, container: o.container },
    },
    releaseOption(o),
    chartOption(o.release.chart, ctx),
  ];
}

/** "Accept rule…": every object of one release, or a chart on every cluster. */
function ruleOptions(r: MisconfigRule, ctx: NonNullable<AcceptContext>): ScopeOption[] {
  const open = r.occurrences.filter((o) => !o.exceptionId);
  const releases = new Map(open.map((o) => [releaseOption(o).id, releaseOption(o)]));
  const charts = [...new Set(open.map((o) => o.release.chart))];
  return [...releases.values(), ...charts.map((c) => chartOption(c, ctx))];
}

const SEVERITY: Record<MisconfigRule["severity"], { label: string; tone: "breaking" | "warning" | "muted" }> = {
  critical: { label: "Critical", tone: "breaking" },
  high: { label: "High", tone: "warning" },
  medium: { label: "Medium", tone: "muted" },
  low: { label: "Low", tone: "muted" },
};

const FIX_LABEL: Record<NonNullable<MisconfigRule["fixIn"]>, string> = { chart: "chart", values: "your values", both: "chart and your values" };

const H3 = ({ children }: { children: ReactNode }) => <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">{children}</h3>;

/**
 * A misconfiguration rule as a slide-in panel: what it means, and every release, object and container it fails
 * in (each release opens on top), with where that release's fix lives when it can be told.
 */
export function MisconfigPanel({ id, rule, view, accept = null }: { id: string; rule?: MisconfigRule; view: MisconfigRollup["view"]; accept?: AcceptContext }) {
  if (!rule) {
    return (
      <SlidePanel title={<span className="font-mono">{id}</span>} crumbs={<>Misconfigurations</>}>
        <p className="text-sm text-muted">No release fails this rule in the {view === "deployed" ? "as-deployed" : "chart defaults"} view right now.</p>
      </SlidePanel>
    );
  }
  const r = rule;
  const sev = SEVERITY[r.severity];
  const hints = [...new Set(r.occurrences.map((o) => o.fix))];
  const open = r.occurrences.filter((o) => !o.exceptionId);
  const acceptedOcc = r.occurrences.filter((o) => o.exceptionId);
  return (
    <SlidePanel
      title={r.title}
      crumbs={
        <>
          Misconfigurations <span aria-hidden="true">/</span> <span className="font-mono">{r.rule}</span>
        </>
      }
      meta={
        <>
          <Badge tone={sev.tone}>{sev.label}</Badge>
          <span className="text-xs text-muted">
            {r.releases} release{r.releases === 1 ? "" : "s"} · {r.objects} object{r.objects === 1 ? "" : "s"}
            {r.accepted > 0 ? ` · ${r.accepted} accepted` : ""}
            {r.fixIn ? ` · fix in ${FIX_LABEL[r.fixIn]}` : ""}
          </span>
        </>
      }
    >
      <div className="space-y-5">
        {r.why && <p className="text-sm">{r.why}</p>}
        <section className="space-y-2">
          <H3>Where it fails</H3>
          {open.length === 0 && <p className="text-sm text-muted">Every object that fails it is accepted.</p>}
          <ul className="space-y-1.5">
            {open.map((o, n) => (
              <li key={n} className="rounded-lg border border-line px-3 py-2 text-sm">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <PanelLink entry={releasePanel(o.release)} className="font-medium hover:text-brass">
                    {o.release.name}
                  </PanelLink>
                  <span className="text-muted">
                    · {o.release.cluster} / {o.release.namespace}
                  </span>
                  {o.fixIn && <Badge tone={o.fixIn === "values" ? "info" : "muted"}>fix in {FIX_LABEL[o.fixIn]}</Badge>}
                </div>
                <div className="mt-0.5 break-all font-mono text-[12px] text-muted">
                  {o.object.kind}/{o.object.name}
                  {o.container ? ` · container ${o.container}` : ""}
                </div>
                <div className="flex flex-wrap items-end justify-between gap-2">
                  <div className="text-xs text-fg-2">{o.message}</div>
                  {accept && <AcceptButton rule={r.rule} title={r.title} severity={r.severity} policy={accept.policy} options={objectOptions(o, accept)} ariaLabel={`Accept ${r.title} on ${o.release.name} ${objectLabel(o)}`} />}
                </div>
              </li>
            ))}
          </ul>
          {open.length < r.objects && <p className="text-xs text-muted">Showing the first {open.length}.</p>}
          {accept && open.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <AcceptButton rule={r.rule} title={r.title} severity={r.severity} policy={accept.policy} options={ruleOptions(r, accept)} label="Accept rule…" className="inline-flex min-h-9 items-center rounded-md border border-line-strong bg-panel px-3 text-sm hover:bg-hover" />
              <span className="text-xs text-muted">For a whole release, or a chart on every cluster. It stays checked and expires.</span>
            </div>
          )}
        </section>
        {acceptedOcc.length > 0 && (
          <section className="space-y-2">
            <H3>Accepted</H3>
            <ul className="space-y-1.5">
              {acceptedOcc.map((o, n) => (
                <li key={n} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-panel-2 px-3 py-2 text-sm">
                  <span className="min-w-0 break-words">
                    {o.release.name} <span className="text-muted">· {o.release.cluster}</span>
                    <span className="block font-mono text-[12px] text-muted">{objectLabel(o)}</span>
                  </span>
                  <PanelLink entry={exceptionPanel(o.exceptionId!)} className="text-xs text-info hover:underline">
                    Accepted: see why
                  </PanelLink>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section className="space-y-2">
          <H3>How to fix it</H3>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {hints.map((h) => (
              <li key={h} className="font-mono text-[13px]">
                {h}
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted">
            {view === "deployed"
              ? "Where the fix is in your values, set it in the chart's values layers; where the chart's defaults fail it too, the chart's templates or defaults have to change (or your values override them)."
              : "These are the chart's defaults: your values may already override them. Switch to As deployed to see releases rendered with your values."}
          </p>
        </section>
      </div>
    </SlidePanel>
  );
}
