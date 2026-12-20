"use client";

import type { RolloutDetail } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import { releasePanel } from "@charthouse/core/panel-stack";
import Link from "next/link";
import { useCallback, useEffect, useState, type ReactNode } from "react";

import { loadRolloutPanel, type RolloutPanelData } from "@/app/(app)/panel-actions";
import { RolloutActions } from "@/app/(app)/rollouts/action-buttons";
import { buttonsFor } from "@/app/(app)/rollouts/buttons";
import { DriverCounts, KindBadge, PullRequestLine, STATUS_TONE } from "@/app/(app)/rollouts/plan-view";
import { RollbackLink, rollbackHref } from "@/app/(app)/rollouts/rollback-link";
import { DRIVER_LABEL } from "@/components/fleet";
import { DeepLinks, Kv, PanelLoading, Section } from "@/components/panel-parts";
import { useLiveVersion } from "@/components/realtime";
import { PanelLink, SlidePanel } from "@/components/slide-panel";
import { RelativeTime } from "@/components/time";
import { Badge, ErrorNotice, Initials, SeverityBadge } from "@/components/ui";

type Loaded = Extract<RolloutPanelData, { ok: true }>;
type Target = RolloutDetail["targets"][number];

const TARGET_TONE: Record<Target["status"], "safe" | "info" | "warning" | "breaking" | "muted"> = {
  pending: "muted",
  delivered: "info",
  healthy: "safe",
  failed: "breaking",
  held: "warning",
  skipped: "warning",
};
/** Who manages a target's release, from its cluster's driver (GitOps drivers deliver HelmReleases / Applications). */
const MANAGER = { flux: "flux", argocd: "argocd", helm: "helm", managed: "helm" } as const;

function Body({ d }: { d: Loaded }) {
  const r = d.rollout;
  const removal = r.kind === "remove";
  const doneWord = removal ? "removed" : "healthy";
  const healthy = r.targets.filter((t) => t.status === "healthy").length;
  const failed = r.targets.filter((t) => t.status === "failed").length;
  const held = r.targets.filter((t) => t.status === "held").length;
  const delivered = r.targets.filter((t) => t.status === "delivered").length;
  const pct = (n: number) => `${(n / Math.max(1, r.targets.length)) * 100}%`;
  const base = `/rollouts/${encodeURIComponent(r.ref)}`;
  return (
    <div className="space-y-4">
      <Kv
        rows={[
          [
            "Chart",
            removal ? (
              <span key="c">
                Remove <span className="font-medium">{r.chart.name}</span>
              </span>
            ) : (
              <span key="c">
                {r.kind === "rollback" ? "Roll back " : ""}
                {r.chart.name} {r.rollback ? `${r.rollback.fromVersion} ` : ""}→ <span className="font-mono">{r.toVersion.version}</span>
              </span>
            ),
          ],
          ...(r.rollback
            ? ([
                [
                  "Rolls back",
                  <Link key="rb" href={`/rollouts/${r.rollback.rollsBack}`} className="font-mono hover:text-brass">
                    {r.rollback.rollsBack}
                  </Link>,
                ],
                ["Can't undo", r.rollback.irreversible.length ? <span key="u" className="text-warn">{plural(r.rollback.irreversible.length, "item")}: {r.rollback.irreversible[0]}{r.rollback.irreversible.length > 1 ? "; …" : ""}</span> : "nothing CRD- or values-related"],
              ] as [string, ReactNode][])
            : []),
          ["Slice", r.slice],
          ["Planned", <span key="p">{r.createdBy.name} · <RelativeTime iso={r.createdAt} /></span>],
          [removal ? "Severity" : "CRD plan", <span key="s" className="inline-flex flex-wrap items-center gap-1.5"><SeverityBadge severity={r.severity} /><DriverCounts targets={r.targets} /></span>],
        ]}
      />

      <Section title="Progress">
        <p className="text-sm">
          <span className="text-lg font-semibold tabular-nums">{healthy}</span> <span className="text-muted">of {r.targets.length} {doneWord}</span>
          {r.currentWave > 0 && <span className="text-muted"> · wave {r.currentWave} of {r.waves.length}</span>}
          {failed > 0 && <span className="text-break"> · {failed} failed</span>}
          {held > 0 && <span className="text-warn"> · {held} held</span>}
        </p>
        <div role="img" aria-label={`${healthy} ${doneWord}, ${delivered} delivered, ${failed} failed, ${held} held`} className="flex h-1.5 overflow-hidden rounded-full bg-line">
          <span className="bg-safe" style={{ width: pct(healthy) }} />
          <span className="bg-info" style={{ width: pct(delivered) }} />
          <span className="bg-warn" style={{ width: pct(held) }} />
          <span className="bg-break" style={{ width: pct(failed) }} />
        </div>
      </Section>

      <Section title={`Waves and targets (${r.waves.length})`} action={<Link href={base} className="text-xs text-brass hover:underline">Full plan</Link>}>
        <ol className="space-y-3">
          {r.waves.map((w) => {
            const mine = r.targets.filter((t) => t.wave === w.n);
            const current = w.n === r.currentWave;
            return (
              <li key={w.n}>
                <p className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">
                    Wave {w.n}
                    {w.name ? ` · ${w.name}` : ""}
                  </span>
                  {current && <Badge tone="info">current</Badge>}
                  <span className="text-xs text-muted">
                    {mine.filter((t) => t.status === "healthy").length} of {plural(mine.length, "cluster")} {doneWord}
                  </span>
                </p>
                <ul className="mt-1 divide-y divide-line/70 text-sm">
                  {mine.map((t) => (
                    <li key={t.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 py-1">
                      <PanelLink entry={releasePanel({ clusterId: t.clusterId, managedBy: MANAGER[t.driver], namespace: t.release.namespace, name: t.release.name })} className="hover:text-brass">
                        {t.name}
                      </PanelLink>
                      <span className="text-xs text-muted">
                        {t.release.namespace}/{t.release.name} · {DRIVER_LABEL[t.driver]}
                        {t.fromVersion ? ` · from ${t.fromVersion}` : " · new install"}
                      </span>
                      <Badge tone={TARGET_TONE[t.status]} className="ml-auto">
                        {t.status}
                      </Badge>
                      {t.note && <span className="w-full text-xs text-muted">{t.note}</span>}
                      {t.prUrl && (
                        <span className="w-full">
                          <PullRequestLine url={t.prUrl} pr={t.pr} />
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ol>
      </Section>

      <Section
        title="Approvals"
        action={
          r.soloApproved ? (
            <span className="text-xs text-safe">solo-owner approval</span>
          ) : (
            <span className={`text-xs ${r.approvals.length >= r.approvalsRequired ? "text-safe" : "text-muted"}`}>
              {r.approvals.length} of {r.approvalsRequired}
            </span>
          )
        }
      >
        {r.severity === "breaking" && (
          <p className={`text-sm ${r.acknowledged ? "text-fg-2" : "text-break"}`}>
            {r.acknowledged ? `Breaking changes acknowledged by ${r.acknowledged.by}.` : "Breaking CRD changes: an owner or admin must acknowledge them before anyone approves."}
          </p>
        )}
        {r.approvals.length === 0 ? (
          <p className="text-sm text-muted">No approvals yet.</p>
        ) : (
          <ul className="space-y-1.5 text-sm">
            {r.approvals.map((a) => (
              <li key={a.userId} className="flex items-center gap-2">
                <Initials name={a.name} size="sm" />
                {a.name}
                <span className="text-muted">
                  · <RelativeTime iso={a.at} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {r.events.length > 0 && (
        <Section title="Latest activity">
          <ul className="space-y-1.5 text-sm text-fg-2">
            {r.events.slice(0, 5).map((e, i) => (
              <li key={i}>
                <span className={e.tone === "breaking" ? "text-break" : e.tone === "safe" ? "text-safe" : ""}>{e.message}</span>
                <span className="text-muted">
                  {" "}
                  · {e.actor} · <RelativeTime iso={e.at} />
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <DeepLinks
        links={[
          { href: base, label: "Upgrade paths and CRD plan" },
          { href: `/charts/${r.chart.id}`, label: r.chart.name },
          ...(removal ? [] : [{ href: `/charts/${r.chart.id}/versions/${r.toVersion.id}`, label: `${r.chart.name} ${r.toVersion.version}` }]),
        ]}
      />
    </div>
  );
}

/** A rollout's slide-in panel (`?panel=rollout:<ref>`): status, waves and targets, approvals, and the actions the viewer may take. */
export function RolloutPanel({ rolloutRef }: { rolloutRef: string }) {
  const [d, setD] = useState<RolloutPanelData | null>(null);
  const [tick, setTick] = useState(0);
  const version = useLiveVersion({ rollouts: [rolloutRef] });
  useEffect(() => {
    let live = true;
    loadRolloutPanel(rolloutRef).then((x) => live && setD(x));
    return () => {
      live = false;
    };
  }, [rolloutRef, version, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const r = d?.ok ? d.rollout : null;
  const buttons = d?.ok ? buttonsFor(d.rollout, d.viewer) : [];
  return (
    <SlidePanel
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          <span className="font-mono">{rolloutRef}</span>
          {r && (r.kind === "remove" || r.kind === "rollback") && <KindBadge kind={r.kind} />}
        </span>
      }
      crumbs={<>Rollouts</>}
      meta={r && <Badge tone={r.outcome === "done_with_skipped" ? "warning" : STATUS_TONE[r.status]}>{r.status === "planned" ? "awaiting approval" : r.outcome === "done_with_skipped" ? "done with skipped clusters" : r.status}</Badge>}
      fullPageHref={`/rollouts/${encodeURIComponent(rolloutRef)}`}
      footer={
        r && (buttons.length > 0 || (d?.ok && d.viewer.canManage && r.rollbackOffer)) ? (
          <>
            {d?.ok && d.viewer.canManage && r.rollbackOffer && <RollbackLink href={rollbackHref(r.ref)} toVersion={r.rollbackOffer.toVersion} available={r.rollbackOffer.available} reason={r.rollbackOffer.reason} />}
            {buttons.length > 0 && <RolloutActions rolloutRef={r.ref} buttons={buttons} onDone={reload} align="start" />}
          </>
        ) : undefined
      }
    >
      {!d ? <PanelLoading /> : !d.ok ? <ErrorNotice>{d.error}</ErrorNotice> : <Body d={d} />}
    </SlidePanel>
  );
}
