"use client";

import type { PromotionCheck } from "@charthouse/contracts";
import { formatDuration, plural } from "@charthouse/core/format";
import { parsePromotePanelId } from "@charthouse/core/panel-stack";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";

import { LocalDateTime } from "@/components/time";
import { DRIVER_LABEL, isDirect } from "@/components/fleet";
import { useLiveVersion } from "@/components/realtime";
import { PanelStack, SlidePanel } from "@/components/slide-panel";
import { Badge, Button, ErrorNotice, SeverityBadge } from "@/components/ui";

import { loadPromotePanel, type PromotePanelData } from "./actions";

type Tone = "ok" | "warn" | "bad" | "info";

const ICON: Record<Tone, { d: string; cls: string; label: string }> = {
  ok: { d: "M5 12.5l4.5 4.5L19 7.5", cls: "text-safe", label: "Met" },
  warn: { d: "M12 8v5M12 16.5v.5M10.3 3.9 2.5 18a2 2 0 0 0 1.7 3h15.6a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z", cls: "text-warn", label: "Warning" },
  bad: { d: "M6 6l12 12M18 6 6 18", cls: "text-break", label: "Not met" },
  info: { d: "M12 11v6M12 7.5v.5M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z", cls: "text-muted", label: "Shown, not required" },
};

function Check({ tone, title, children }: { tone: Tone; title: string; children: ReactNode }) {
  const i = ICON[tone];
  return (
    <li className="flex items-start gap-2.5 border-t border-line py-2.5 text-sm first:border-t-0">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={`mt-0.5 shrink-0 ${i.cls}`} role="img" aria-label={i.label}>
        <path d={i.d} />
      </svg>
      <div className="grid min-w-0 gap-0.5">
        <span>{title}</span>
        <div className="text-xs text-muted">{children}</div>
      </div>
    </li>
  );
}

const hours = (iso: string | null) => (iso ? formatDuration(Date.now() - new Date(iso).getTime()) : null);
const utc = (iso: string) => <LocalDateTime iso={iso} />;

function Evidence({ c }: { c: PromotionCheck }) {
  const s = c.source;
  const env = c.environment;
  const ev = c.evidence;
  const scanTone: Tone = c.scan.decision === "pass" ? "ok" : c.scan.decision === "warn" ? "warn" : "bad";
  return (
    <ul>
      {s ? (
        <Check tone={s.failing > 0 ? "bad" : s.healthy > 0 ? "ok" : s.required ? "bad" : "warn"} title={`Healthy in ${s.from}`}>
          {s.clusters === 0
            ? `${s.from} has no clusters yet, so there's no health to show.`
            : s.onVersion === 0
              ? `None of the ${plural(s.clusters, "cluster")} in ${s.from} runs ${c.version.version}.`
              : `${s.healthy} of ${plural(s.onVersion, "cluster")} running ${c.version.version} in ${s.from} healthy${hours(s.runningSince) ? `, all for at least ${hours(s.runningSince)}` : ""}${s.failing ? `; ${s.failing} failing` : ", none failing"}.`}
        </Check>
      ) : (
        <Check tone="info" title="Healthy in an earlier stage">
          {env} is the first stage of the pipeline: there&apos;s no earlier stage to take evidence from.
        </Check>
      )}
      {ev ? (
        <Check tone={ev.allowed ? "ok" : "bad"} title="Promotion rule">
          {ev.policy && `${env} needs ${ev.policy.minHours} h healthy on ≥${ev.policy.minClusters} cluster${ev.policy.minClusters === 1 ? "" : "s"} in ${ev.from}${ev.policy.noFailures ? ", no failed target" : ""}. `}
          {ev.allowed ? `Met: ${ev.qualified} of ${ev.needed} required.` : ev.reasons.join("; ")}
          {ev.readyAt && !ev.allowed && <> Met at {utc(ev.readyAt)} if they stay healthy.</>}
        </Check>
      ) : (
        <Check tone="info" title="Promotion rule">
          {env} has none, so evidence is shown but not required.{" "}
          <Link href="/settings/environments" className="text-brass hover:underline">
            Set one
          </Link>
        </Check>
      )}
      {c.freezes.active.length ? (
        <Check tone="bad" title="Change freeze">
          {c.freezes.active.map((f, i) => (
            <span key={i}>
              {i > 0 && "; "}
              {f.environment ?? "every environment"} frozen until {utc(f.endsAt)}
              {f.reason ? `: ${f.reason}` : ""}
            </span>
          ))}
        </Check>
      ) : c.freezes.upcoming.length ? (
        <Check tone="warn" title="Change freeze coming">
          {c.freezes.upcoming.map((f, i) => (
            <span key={i}>
              {i > 0 && "; "}
              starts {utc(f.startsAt)}, until {utc(f.endsAt)}
              {f.reason ? `: ${f.reason}` : ""}
            </span>
          ))}. Waves not delivered by then wait for it to end.
        </Check>
      ) : (
        <Check tone="ok" title="No change freeze">
          None in force or scheduled for {env} in the next 7 days.
        </Check>
      )}
      <Check tone={scanTone} title="Scan policy">
        {c.scan.decision === "block" ? [...c.scan.blocking, ...(c.scan.moreBlocking ? [`${c.scan.moreBlocking} more findings block it`] : [])].join("; ") : c.scan.decision === "warn" ? c.scan.warnings.join("; ") || c.scan.summary : c.scan.summary}
      </Check>
      {(c.fleetPolicy.blocked.length > 0 || c.fleetPolicy.warnings.length > 0) && (
        <Check tone={c.fleetPolicy.blocked.length ? "bad" : "warn"} title="Fleet version policy">
          {[...c.fleetPolicy.blocked, ...c.fleetPolicy.warnings].map((m) => m.replace(/^Fleet policy: /, "")).join("; ")}
        </Check>
      )}
      {c.heldTargets.length > 0 && (
        <Check tone="warn" title="Drivers">
          {c.heldTargets.map((h) => h.reason).join("; ")}. Those clusters are held back from the plan.
        </Check>
      )}
      {c.crds.changed.length === 0 ? (
        <Check tone="ok" title="CRD changes">
          {c.crds.moving === 0 ? `No cluster in ${env} moves to ${c.version.version}, so no CRD changes there.` : `No CRD changes for the ${plural(c.crds.moving, "release")} that move.`}
        </Check>
      ) : (
        <Check tone={c.crds.worst === "breaking" ? "bad" : "warn"} title="CRD changes">
          <span className="block">
            {plural(c.crds.changed.length, "CRD")} change{c.crds.changed.length === 1 ? "s" : ""}; helm rollback won&apos;t revert them.
          </span>
          <span className="mt-1 flex flex-wrap gap-1">
            {c.crds.changed.slice(0, 8).map((d) => (
              <span key={d.name} className="inline-flex items-center gap-1">
                <span className="font-mono">{d.name}</span> <SeverityBadge severity={d.severity} />
              </span>
            ))}
            {c.crds.changed.length > 8 && <span>{c.crds.changed.length - 8} more</span>}
          </span>
          {c.crds.cantRollBack.map((m) => (
            <span key={m} className="mt-1 block text-warn">
              {m}
            </span>
          ))}
        </Check>
      )}
    </ul>
  );
}

function WhatHappens({ c, autoPromotion }: { c: PromotionCheck; autoPromotion: boolean }) {
  const drivers = [...new Set(c.targets.map((t) => t.driver))];
  const repos = [...new Set(c.targets.map((t) => t.repo).filter((r): r is string => !!r))];
  const approvals = c.approvals === 0 ? "no approval" : plural(c.approvals, "approval");
  return (
    <div className="space-y-2 rounded-lg border border-dashed border-line-strong p-3 text-sm text-fg-2">
      {c.targets.length === 0 ? (
        <p>{c.environment} has no clusters yet, so a plan would have nothing to go to.</p>
      ) : (
        <>
          <p>
            Charthouse plans a rollout of {c.chart.name} {c.version.version} to {c.environment}. It needs {approvals} before anything is delivered.
          </p>
          <ul className="list-disc space-y-1 pl-5">
            {drivers.map((d) =>
              isDirect(d) ? (
                <li key={d}>
                  {DRIVER_LABEL[d]} clusters: the spoke agent applies a signed command after approval; the page follows it live.
                </li>
              ) : (
                <li key={d}>
                  {DRIVER_LABEL[d]} clusters: a pull request to {repos.length ? repos.join(", ") : "their GitOps repo"}; merge it and {DRIVER_LABEL[d]} delivers.
                </li>
              ),
            )}
          </ul>
        </>
      )}
      <p className="text-xs text-muted">
        Automatic promotion proposals are {autoPromotion ? "on" : "off"} for your organization (they still wait for approval).{" "}
        <Link href="/settings/automation" className="text-brass hover:underline">
          Settings → Automation
        </Link>
      </p>
    </div>
  );
}

export function PromotePanel({ id, chartName, autoPromotion }: { id: string; chartName?: string; autoPromotion: boolean }) {
  const ref = parsePromotePanelId(id);
  const version = useLiveVersion(ref ? { rollouts: true, clusters: true } : null);
  const [d, setD] = useState<PromotePanelData | null>(null);
  useEffect(() => {
    if (!ref) return;
    let live = true;
    loadPromotePanel(id).then((x) => live && setD(x));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ref is derived from id
  }, [id, version]);

  const name = d?.ok ? d.check.chart.name : (chartName ?? "Chart");
  const crumbs = (
    <>
      Promotions <span aria-hidden="true">/</span> {name}
    </>
  );
  if (!ref) return <SlidePanel title="Promote">{<ErrorNotice>That promotion link isn&apos;t valid.</ErrorNotice>}</SlidePanel>;
  const title = d?.ok ? `Promote ${d.check.chart.name} ${d.check.version.version} to ${ref.environment}` : `Promote ${name} to ${ref.environment}`;
  if (d && !d.ok) return <SlidePanel title={title} crumbs={crumbs}>{<ErrorNotice>{d.error}</ErrorNotice>}</SlidePanel>;
  if (!d) {
    return (
      <SlidePanel title={title} crumbs={crumbs}>
        <p className="text-sm text-muted" role="status">
          Gathering the evidence…
        </p>
      </SlidePanel>
    );
  }
  const c = d.check;
  const meta = (
    <span className="text-xs text-muted">
      {c.source ? `from ${c.source.from} · ` : ""}
      {c.targets.length === 0 ? `no clusters in ${c.environment}` : `${plural(c.targets.length, "cluster")} in ${c.environment} (${c.targets.slice(0, 3).map((t) => `${t.name}, ${DRIVER_LABEL[t.driver]}`).join("; ")}${c.targets.length > 3 ? `; ${c.targets.length - 3} more` : ""})`}
    </span>
  );
  const plan = `/rollouts/new?${new URLSearchParams({ chart: c.chart.id, to: c.version.id, env: c.environment })}`;
  return (
    <SlidePanel
      title={title}
      crumbs={crumbs}
      meta={meta}
      footer={
        <>
          {c.compareAgainst && <Button href={`/charts/${c.chart.id}/versions/${c.version.id}?against=${c.compareAgainst.chartVersionId}`}>Compare with {c.compareAgainst.version}</Button>}
          <span className="flex-1" />
          {d.canManage ? (
            <Button href={plan} variant="primary" disabled={c.targets.length === 0}>
              Plan rollout to {c.environment}
            </Button>
          ) : (
            <span className="text-xs text-muted">Owners and admins plan rollouts.</span>
          )}
        </>
      }
    >
      <div className="space-y-5">
        <section className="space-y-1">
          <h3 className="text-sm font-semibold">Evidence</h3>
          <Evidence c={c} />
        </section>
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">What happens</h3>
          <WhatHappens c={c} autoPromotion={autoPromotion} />
        </section>
        {c.targets.length > 0 && (
          <section className="space-y-2">
            <h3 className="text-sm font-semibold">Clusters in {c.environment}</h3>
            <ul className="divide-y divide-line/70 text-sm">
              {c.targets.map((t) => (
                <li key={t.clusterId} className="flex flex-wrap items-center gap-2 py-1.5">
                  <Link href={`/fleet/${t.clusterId}`} className="font-medium hover:text-brass">
                    {t.name}
                  </Link>
                  <Badge>{DRIVER_LABEL[t.driver]}</Badge>
                  <span className="ml-auto font-mono text-xs text-muted">{t.runs ? (t.moves ? `${t.runs} → ${c.version.version}` : `runs ${t.runs}`) : "doesn't run it"}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </SlidePanel>
  );
}

const KINDS = ["promote"] as const;

/** The promotions board's panel: `?panel=promote:<chartId>/<versionId>/<environment>`. */
export function PromotePanels({ names, autoPromotion, children }: { names: Record<string, string>; autoPromotion: boolean; children: ReactNode }) {
  return (
    <PanelStack kinds={KINDS} render={(entry) => <PromotePanel id={entry.id} chartName={names[entry.id.split("/")[0]!]} autoPromotion={autoPromotion} />}>
      {children}
    </PanelStack>
  );
}
