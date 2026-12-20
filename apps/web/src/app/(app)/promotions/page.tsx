import type { PromotionBoard } from "@charthouse/contracts";
import { formatDuration, plural } from "@charthouse/core/format";
import { promotePanel } from "@charthouse/core/panel-stack";
import { idleLabel, matchesPromotionFilter, PROMOTION_FILTERS, type PromotionFilter } from "@charthouse/core/promotions";
import type { Metadata } from "next";
import Link from "next/link";
import { Fragment } from "react";

import { LiveRefresh } from "@/components/realtime";
import { PanelLink } from "@/components/slide-panel";
import { Badge, Button, ErrorNotice, PageHeader, Panel } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { PromotePanels } from "./promote-panel";

export const metadata: Metadata = { title: "Promotions" };
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };
type Row = PromotionBoard["rows"][number];
type Stage = PromotionBoard["stages"][number];

const FILTER_LABEL: Record<PromotionFilter, string> = { all: "In catalog", ready: "Ready to promote", held: "Held", behind: "Behind the catalog" };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const bake = (m: number) => (m === 0 ? "no bake" : m % 60 === 0 ? `bake ${m / 60} h` : `bake ${m} min`);
const age = (iso: string | null, now: number) => (iso ? formatDuration(now - new Date(iso).getTime()) : null);

function stageRules(s: Stage) {
  const approvals = s.approvalsRequired === null ? "default approvals" : s.approvalsRequired === 0 ? "no approval" : plural(s.approvalsRequired, "approval");
  const rule = s.promotion && s.evidenceRequired ? `healthy ${s.promotion.minHours} h on ≥${s.promotion.minClusters} in ${s.evidenceFrom}` : "no promotion rule";
  return `${plural(s.clusters, "cluster")} · ${approvals} · ${bake(s.bakeMinutes)} · ${rule}`;
}

const ARROW = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12h14M13 6l6 6-6 6" />
  </svg>
);

function Cell({ row, stage, now }: { row: Row; stage: Stage; now: number }) {
  const versions = row.cells.find((c) => c.environment === stage.name)?.versions ?? [];
  if (!versions.length) {
    return (
      <div className="grid min-h-12 content-center rounded-lg border border-dashed border-line-strong px-2.5 py-2 text-xs text-muted">
        {stage.clusters === 0 ? `no clusters in ${stage.name}` : `not in ${stage.name}`}
      </div>
    );
  }
  const failing = versions.some((v) => v.failing > 0);
  const healthy = versions.every((v) => v.healthy === v.clusters);
  const tone = failing ? "border-warn/40 bg-warn/5" : healthy ? "border-safe/30 bg-safe/5" : "border-line bg-panel-2";
  return (
    <div className={`grid min-h-12 gap-1 rounded-lg border px-2.5 py-2 text-xs ${tone}`}>
      {versions.slice(0, 2).map((v) => (
        <div key={v.version} className="grid gap-0.5">
          <span className="font-mono text-[13px] text-fg">
            {v.version}
            {row.newest?.version === v.version && <span className="ml-1.5 font-sans text-[11px] text-muted">newest</span>}
          </span>
          <span className="text-muted">
            {v.failing > 0 ? <span className="text-warn">{v.failing} failing · </span> : null}
            healthy on {v.healthy} of {v.clusters}
            {v.runningSince && ` · ${age(v.runningSince, now)}`}
          </span>
        </div>
      ))}
      {versions.length > 2 && <span className="text-muted">+{versions.length - 2} more versions</span>}
    </div>
  );
}

function Action({ row }: { row: Row }) {
  const steps = row.steps.filter((s) => s.candidate);
  if (!steps.length) return <span className="text-xs text-muted">{idleLabel(row)}</span>;
  return (
    <div className="grid justify-items-end gap-1.5">
      {steps.map((s) => (
        <PanelLink
          key={s.to}
          entry={promotePanel({ chartId: row.chartId, chartVersionId: s.candidate!.chartVersionId, environment: s.to })}
          className={`inline-flex min-h-9 items-center whitespace-nowrap rounded-md px-3 text-sm font-medium ${s.verdict === "ready" ? "bg-accent text-on-accent hover:bg-accent/90" : "border border-line-strong text-fg hover:bg-hover"}`}
        >
          {s.verdict === "ready" ? `Promote to ${s.to}…` : `Held for ${s.to}: why?`}
        </PanelLink>
      ))}
    </div>
  );
}

export default async function PromotionsPage({ searchParams }: Props) {
  const sp = await searchParams;
  const filter = PROMOTION_FILTERS.find((f) => f === one(sp.filter)) ?? "all";
  let b: PromotionBoard | null = null;
  let error: string | null = null;
  try {
    b = await api().promotions.board({});
  } catch (err) {
    error = errorMessage(err);
  }
  const now = b ? new Date(b.generatedAt).getTime() : 0;
  const rows = b?.rows.filter((r) => matchesPromotionFilter(r, filter)) ?? [];
  const stages = b?.stages ?? [];
  const cols = `minmax(150px,200px) ${stages.map(() => "minmax(150px,1fr)").join(" 28px ")} 150px`;
  const names = Object.fromEntries((b?.rows ?? []).map((r) => [r.chartId, r.chart]));
  const withClusters = stages.filter((s) => s.clusters > 0);

  return (
    <div className="space-y-5">
      <LiveRefresh match={{ rollouts: true, clusters: true }} />
      <PageHeader
        crumbs={navCrumbs("/promotions")}
        title="Promotions"
        subtitle="Where each chart version is in the pipeline, and whether it has earned the next environment."
        actions={<Button href="/settings/environments">Edit pipeline</Button>}
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {b && (
        <PromotePanels names={names} autoPromotion={b.autoPromotion}>
          {stages.length === 0 ? (
            <Panel>
              <p className="text-muted">
                No environment pipeline yet. It&apos;s seeded from your clusters&apos; environments:{" "}
                <Link href="/fleet/new" className="text-brass hover:underline">
                  register a cluster
                </Link>{" "}
                with an environment, or set up the stages in{" "}
                <Link href="/settings/environments" className="text-brass hover:underline">
                  Environments
                </Link>
                .
              </p>
            </Panel>
          ) : (
            <>
              {b.stagesWithClusters <= 1 && (
                <div className="rounded-md border border-info/40 bg-info/5 px-4 py-3 text-sm text-fg-2">
                  {withClusters.length === 1 ? (
                    <>
                      <span className="font-medium text-fg">Only {withClusters[0]!.name} has clusters</span>, so no version has evidence from an earlier stage to promote. What runs in {withClusters[0]!.name} below is real; the other stages fill in once they have clusters.{" "}
                    </>
                  ) : (
                    <>
                      <span className="font-medium text-fg">No stage has clusters yet</span>, so there&apos;s nothing to show running or to promote.{" "}
                    </>
                  )}
                  <Link href="/fleet/new" className="text-brass hover:underline">
                    Add a cluster
                  </Link>
                </div>
              )}

              <section aria-label="Pipeline" className="rounded-xl border border-line bg-panel">
                <ol className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm">
                  <li className="pr-3 text-[11px] font-medium tracking-wider text-muted uppercase">Pipeline</li>
                  {stages.map((s, i) => (
                    <Fragment key={s.name}>
                      {i > 0 && (
                        <li aria-hidden="true" className="text-muted">
                          {ARROW}
                        </li>
                      )}
                      <li className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <b className="font-mono font-semibold">{s.name}</b>
                        <span className="text-xs text-muted">{stageRules(s)}</span>
                        {s.frozen && <Badge tone="warning">frozen{s.frozen.reason ? `: ${s.frozen.reason}` : ""}</Badge>}
                      </li>
                    </Fragment>
                  ))}
                </ol>
              </section>

              <div className="flex flex-wrap items-center gap-2">
                {PROMOTION_FILTERS.map((f) => (
                  <Link
                    key={f}
                    href={f === "all" ? "/promotions" : `/promotions?filter=${f}`}
                    aria-current={f === filter ? "true" : undefined}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs ${f === filter ? "border-info/60 bg-info/10 text-fg" : "border-line-strong text-fg-2 hover:text-fg"}`}
                  >
                    {FILTER_LABEL[f]} <span className="tabular-nums text-muted">{b!.counts[f]}</span>
                  </Link>
                ))}
                <span className="ml-auto text-xs text-muted">Same rules for Flux, Argo CD, Helm and managed clusters; only delivery differs.</span>
              </div>

              <section aria-label="Charts in the pipeline" className="overflow-x-auto rounded-xl border border-line bg-panel">
                <div role="table" aria-label="Chart versions per stage" className="min-w-max">
                  <div role="row" className="grid items-center gap-2 px-4 py-2.5 text-[11px] font-medium tracking-wider text-muted uppercase" style={{ gridTemplateColumns: cols }}>
                    <span role="columnheader">Chart</span>
                    {stages.map((s, i) => (
                      <Fragment key={s.name}>
                        {i > 0 && <span aria-hidden="true" />}
                        <span role="columnheader" className="font-mono normal-case">
                          {s.name}
                        </span>
                      </Fragment>
                    ))}
                    <span role="columnheader" className="sr-only">
                      Action
                    </span>
                  </div>
                  {rows.length === 0 ? (
                    <p className="border-t border-line px-4 py-6 text-sm text-muted">
                      {b.rows.length === 0 ? (
                        <>
                          No application charts in the catalog yet.{" "}
                          <Link href="/charts/import" className="text-brass hover:underline">
                            Import one
                          </Link>
                          .
                        </>
                      ) : (
                        `No chart is ${FILTER_LABEL[filter].toLowerCase()} right now.`
                      )}
                    </p>
                  ) : (
                    rows.map((r) => (
                      <div key={r.chartId} role="row" className={`grid items-center gap-2 border-t border-line px-4 py-2.5 ${r.status === "ready" ? "bg-brand/5" : ""}`} style={{ gridTemplateColumns: cols }}>
                        <div role="cell" className="min-w-0">
                          <Link href={`/charts/${r.chartId}`} className="font-medium hover:text-brass">
                            {r.chart}
                          </Link>
                          <div className="text-[11px] text-muted">
                            newest in catalog: <span className="font-mono">{r.newest?.version ?? "no stable version"}</span>
                          </div>
                          {r.outsidePipeline > 0 && <div className="text-[11px] text-muted">{plural(r.outsidePipeline, "cluster")} outside the pipeline</div>}
                        </div>
                        {stages.map((s, i) => {
                          const step = r.steps.find((x) => x.to === s.name && x.candidate);
                          return (
                            <Fragment key={s.name}>
                              {i > 0 && (
                                <span aria-hidden="true" className={`flex justify-center ${step?.verdict === "ready" ? "text-safe" : step?.verdict === "held" ? "text-warn" : "text-muted/60"}`}>
                                  {ARROW}
                                </span>
                              )}
                              <div role="cell">
                                <Cell row={r} stage={s} now={now} />
                                {step?.verdict === "held" && step.reasons[0] && <p className="mt-1 text-[11px] text-warn">{step.reasons[0]}</p>}
                              </div>
                            </Fragment>
                          );
                        })}
                        <div role="cell" className="text-right">
                          <Action row={r} />
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </section>
            </>
          )}
        </PromotePanels>
      )}
    </div>
  );
}
