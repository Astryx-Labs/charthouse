"use client";

import type { ClusterDetail, HealthState } from "@charthouse/contracts";
import { CVE_COUNT_HINT } from "@charthouse/core/cve-counts";
import { parseReleasePanelId } from "@charthouse/core/panel-stack";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";

import { loadReleasePanel, loadReleaseValues, type ReleasePanelData, type ReleaseValues } from "@/app/(app)/panel-actions";
import { InfoHint } from "@/components/hint";
import { KeepStateView } from "@/components/keep-state";
import { useLiveVersion } from "@/components/realtime";
import { ago } from "@/components/resource-tree";
import { CurrencyNote, ImagesVersion, showsCurrency, upgradeAction, ValuesNote } from "@/components/running-version";
import { SlidePanel, type PanelTab } from "@/components/slide-panel";
import { Badge, Button, ErrorNotice } from "@/components/ui";
import { YamlView } from "@/components/yaml-view";
import { RollbackLink, rollbackHref } from "@/app/(app)/rollouts/rollback-link";

type Release = ClusterDetail["releases"][number];
type Loaded = Extract<ReleasePanelData, { ok: true }>;

const HEALTH_TONE = { healthy: "safe", progressing: "info", degraded: "breaking", unknown: "muted" } as const;
const DOT: Record<HealthState, string> = { healthy: "bg-safe", progressing: "bg-warn", degraded: "bg-break", unknown: "bg-muted" };
const MANAGER = { helm: "Helm", flux: "Flux HelmRelease", argocd: "Argo CD Application" } as const;

function HealthPill({ r }: { r: Release }) {
  const w = r.health.workloads;
  return (
    <Badge tone={HEALTH_TONE[r.health.state]}>
      {r.health.state}
      {w && w.workloads > 0 && ` · ${w.ready}/${w.workloads}`}
    </Badge>
  );
}

function DeliveredPill({ r }: { r: Release }) {
  const d = r.deliveredBy;
  if (d.kind === "charthouse") return <Badge tone="brass">Charthouse{d.rolloutRef ? ` · ${d.rolloutRef}` : ""}</Badge>;
  if (d.kind === "gitops") return <Badge>GitOps repo</Badge>;
  return <Badge>Outside Git</Badge>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-dashed border-line-strong px-4 py-6 text-center text-sm text-muted">{children}</p>;
}

function Kv({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2 rounded-lg border border-line p-3.5">
      <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">{title}</h3>
      {children}
    </section>
  );
}

function Summary({ d, r }: { d: Loaded; r: Release }) {
  const delivered = d.rollouts[0];
  const w = r.health.workloads;
  return (
    <div className="space-y-4">
      <Kv
        rows={[
          [
            "Chart",
            <span key="c" className="font-mono text-[13px]">
              {r.catalog ? (
                <Link href={r.catalog.chartVersionId ? `/charts/${r.catalog.chartId}/versions/${r.catalog.chartVersionId}` : `/charts/${r.catalog.chartId}`} className="hover:text-brass">
                  {r.chart} {r.version}
                </Link>
              ) : (
                `${r.chart} ${r.version}`
              )}{" "}
              <span className="font-sans text-xs text-muted">{!r.catalog ? "(not in the catalog)" : showsCurrency(r.catalog.behind, r.catalog.currency) ? null : "(latest in catalog)"}</span>
              {r.catalog && showsCurrency(r.catalog.behind, r.catalog.currency) && r.catalog.latestVersion && (
                <CurrencyNote
                  className="font-sans"
                  version={r.version}
                  latest={r.catalog.latestVersion}
                  currency={r.catalog.currency}
                  action={upgradeAction({ canManage: d.canManage, deliveredBy: r.deliveredBy.kind, chartId: r.catalog.chartId, latestVersionId: r.catalog.latestVersionId, release: { clusterId: d.cluster.id, namespace: r.namespace, name: r.name, managedBy: r.managedBy } })}
                />
              )}
            </span>,
          ],
          ...(r.runningImages
            ? ([
                [
                  "Images",
                  <span key="i" className="inline-flex flex-wrap items-baseline gap-x-1.5 text-[13px]">
                    <ImagesVersion images={r.runningImages} />
                    {r.runningImages.differsFromChartDefaults && <ValuesNote />}
                  </span>,
                ],
              ] as [string, ReactNode][])
            : []),
          ...(r.appVersion ? ([["Chart appVersion", <span key="a" className="font-mono text-[13px]">{r.appVersion}</span>]] as [string, ReactNode][]) : []),
          ["Managed by", MANAGER[r.managedBy]],
          ["Helm status", r.status],
          ...(r.artifact ? ([["Artifact", <span key="art" className="font-mono text-xs">{r.artifact}</span>]] as [string, ReactNode][]) : []),
          [
            "Delivered",
            r.deliveredBy.kind === "charthouse" ? (
              <span key="d">
                {r.deliveredBy.rolloutRef ? (
                  <Link href={`/rollouts/${r.deliveredBy.rolloutRef}`} className="font-mono hover:text-brass">
                    {r.deliveredBy.rolloutRef}
                  </Link>
                ) : (
                  "by a Charthouse rollout"
                )}
                {delivered?.prUrl && (
                  <>
                    {" · "}
                    <a href={delivered.prUrl} className="hover:text-brass" target="_blank" rel="noreferrer">
                      pull request{delivered.prState ? ` (${delivered.prState === "closed" ? "closed without merging" : delivered.prState})` : ""}
                    </a>
                  </>
                )}
                {delivered && <span className="text-muted"> · {ago(delivered.updatedAt)}</span>}
              </span>
            ) : r.deliveredBy.kind === "gitops" ? (
              `From ${d.cluster.gitopsRepo ? `the ${d.cluster.gitopsRepo} repo` : "a GitOps repo"}, not by Charthouse`
            ) : (
              "Installed outside Git; Charthouse doesn't manage it"
            ),
          ],
        ]}
      />
      <Section title="Workloads">
        {w && w.workloads > 0 ? (
          <p className="text-sm">
            {w.ready}/{w.workloads} ready{w.restarts > 0 && ` · ${w.restarts} restarts`}
            {w.crashLooping > 0 && <span className="text-break"> · {w.crashLooping} crash-looping</span>}
            {w.imagePullBackOff > 0 && <span className="text-break"> · {w.imagePullBackOff} can&apos;t pull images</span>}
          </p>
        ) : (
          <p className="text-sm text-muted">The agent reported no workloads for this release.</p>
        )}
        {r.health.reasons.length > 0 && (
          <ul className="space-y-0.5 text-xs text-muted">
            {r.health.reasons.map((x) => (
              <li key={x.rule}>{x.message}</li>
            ))}
          </ul>
        )}
      </Section>
      {r.security && (
        <Section title="Vulnerabilities in running images">
          <p className="flex items-center gap-1.5 text-xs text-muted">
            Source: the images this release runs (agent-reported, scanned by digest). Unique CVEs. <InfoHint label={CVE_COUNT_HINT.release} />
          </p>
          <p className="text-sm">
            {r.security.kev > 0 && <span className="text-break">{r.security.kev} known exploited · </span>}
            {r.security.critical} critical · {r.security.high} high · {r.security.medium} medium · {r.security.low} low
          </p>
        </Section>
      )}
    </div>
  );
}

function Values({ d, r }: { d: Loaded; r: Release }) {
  const [v, setV] = useState<ReleaseValues | null>(null);
  const catalog = r.catalog;
  const ours = r.deliveredBy.kind === "charthouse" && catalog;
  useEffect(() => {
    if (!ours || !catalog) return;
    let live = true;
    loadReleaseValues(catalog.chartId, d.cluster.id, catalog.chartVersionId).then((x) => live && setV(x));
    return () => {
      live = false;
    };
  }, [ours, catalog, d.cluster.id]);
  if (!ours) {
    return (
      <Empty>
        Charthouse doesn&apos;t see this release&apos;s values: agents never send them.{" "}
        {r.deliveredBy.kind === "gitops" ? "They live in your GitOps repo with the release." : "They're wherever it was installed from."}
      </Empty>
    );
  }
  if (!v) return <p className="text-sm text-muted">Loading values…</p>;
  if (!v.ok) return <ErrorNotice>{v.error}</ErrorNotice>;
  const x = v.values;
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">
        What Charthouse delivers to {d.cluster.name} for {x.chartVersion.version}: the chart&apos;s defaults plus {x.layers.length ? `${x.layers.length} values layer${x.layers.length === 1 ? "" : "s"} (${x.layers.map((l) => l.label).join(", ")})` : "no layers"}.
      </p>
      {x.overridesYaml.trim() ? <YamlView source={x.overridesYaml} maxHeight="24rem" /> : <Empty>Chart defaults: no overrides for this cluster.</Empty>}
    </div>
  );
}

function Objects({ d }: { d: Loaded }) {
  if (d.treeError) return <ErrorNotice>{d.treeError}</ErrorNotice>;
  const t = d.tree;
  if (!t || !t.reportedAt || t.nodes.length === 0) return <Empty>No live objects reported for this release yet (the agent may be older, or have the resource tree turned off).</Empty>;
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted">
        From the agent&apos;s report {ago(t.reportedAt)}
        {t.truncated && " · more objects than the agent sends; unhealthy ones first"}
      </p>
      <ul className="divide-y divide-line rounded-lg border border-line text-sm">
        {t.nodes.map((n) => (
          <li key={n.uid} className="flex items-center gap-2 px-3 py-2" style={{ paddingLeft: `${0.75 + Math.min(n.depth, 4) * 1}rem` }}>
            <span className="w-24 shrink-0 truncate text-[11px] text-muted">{n.kind}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-xs">{n.name}</span>
            <span className="shrink-0 text-xs text-muted">{n.summary}</span>
            <span className={`inline-block size-2 shrink-0 rounded-full ${DOT[n.health]}`} aria-hidden="true" />
            <span className="sr-only">{n.health}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Images({ d }: { d: Loaded }) {
  const images = d.tree?.images ?? [];
  if (!images.length) return <Empty>No running images reported for this release yet (older agents don&apos;t send them).</Empty>;
  return (
    <ul className="space-y-2">
      {images.map((i) => (
        <li key={i.image} className="space-y-1 rounded-lg border border-line p-3 text-sm">
          <div className="break-all font-mono text-xs">{i.display}</div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
            {i.status === "scanned" ? (
              <>
                {i.counts.kev > 0 && <Badge tone="breaking">{i.counts.kev} exploited</Badge>}
                <span>
                  {i.counts.critical} critical · {i.counts.high} high
                </span>
              </>
            ) : (
              <span>{i.reason ?? i.status.replace("_", " ")}</span>
            )}
            <span>· {i.containers.join(", ")}</span>
            {i.init && <Badge>init</Badge>}
          </div>
        </li>
      ))}
    </ul>
  );
}

function History({ d }: { d: Loaded }) {
  if (!d.rollouts.length) return <Empty>No Charthouse rollout has targeted this release.</Empty>;
  return (
    <div className="space-y-4">
      <ul className="divide-y divide-line rounded-lg border border-line text-sm">
        {d.rollouts.map((r) => (
          <li key={`${r.ref}-${r.wave}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
            <Link href={`/rollouts/${r.ref}`} className="font-mono hover:text-brass">
              {r.ref}
            </Link>
            <span>
              {r.kind === "remove" ? "remove" : r.kind === "adopt" ? `adopt (${r.toVersion})` : r.kind === "rollback" ? `roll back ${r.fromVersion ?? ""} → ${r.toVersion}` : `${r.fromVersion ? `${r.fromVersion} → ` : ""}${r.toVersion}`}
            </span>
            <Badge tone={r.targetStatus === "healthy" ? "safe" : r.targetStatus === "failed" ? "breaking" : "muted"}>{r.targetStatus}</Badge>
            <span className="ml-auto text-xs text-muted">{ago(r.updatedAt)}</span>
          </li>
        ))}
      </ul>
      {d.activity.length > 0 && (
        <ol className="space-y-1.5 text-sm">
          {d.activity.map((a, i) => (
            <li key={i} className="flex gap-2">
              <span className="w-20 shrink-0 text-xs text-muted">{ago(a.at)}</span>
              <span className={a.tone === "breaking" ? "text-break" : a.tone === "safe" ? "text-safe" : ""}>{a.message}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/**
 * A release on a cluster, as a slide-in panel: health, who delivers it, its values (when Charthouse delivers
 * them), live objects, running images and rollout history. Upgrade and Remove only for Charthouse-delivered
 * releases; everything comes from the API (agent reports and Charthouse's own records).
 */
export function ReleasePanel({ id, seed, crumbs }: { id: string; seed?: { release: Release; clusterName: string }; crumbs?: ReactNode }) {
  const ref = parseReleasePanelId(id);
  const [d, setD] = useState<ReleasePanelData | null>(null);
  // Live: re-load on the cluster's reports and its rollouts' signals (the shown data stays until the new arrives).
  const version = useLiveVersion(ref ? { cluster: ref.clusterId } : null);
  useEffect(() => {
    let live = true;
    loadReleasePanel(id).then((x) => live && setD(x));
    return () => {
      live = false;
    };
  }, [id, version]);

  const loaded = d?.ok ? d : null;
  const r = loaded?.release ?? seed?.release ?? null;
  const clusterName = loaded?.cluster.name ?? seed?.clusterName;
  const clusterId = ref?.clusterId;
  const fullPage = ref ? `/fleet/${ref.clusterId}?${new URLSearchParams({ tab: "releases", release: `${ref.managedBy}:${ref.namespace}/${ref.name}` })}#resources` : undefined;

  const title = (
    <>
      {ref?.name ?? "Release"} {ref && <span className="font-mono text-[13px] font-normal text-muted">{ref.namespace}</span>}
    </>
  );
  const crumbLine = crumbs ?? (
    <>
      {clusterName ?? "Cluster"} <span aria-hidden="true">/</span> Releases
    </>
  );
  const meta = r && (
    <>
      <HealthPill r={r} />
      <DeliveredPill r={r} />
    </>
  );

  if (!ref) return <SlidePanel title="Release">{<ErrorNotice>That release link isn&apos;t valid.</ErrorNotice>}</SlidePanel>;
  if (d && !d.ok) return <SlidePanel title={title} crumbs={crumbLine}>{<ErrorNotice>{d.error}</ErrorNotice>}</SlidePanel>;
  if (!loaded) {
    return (
      <SlidePanel title={title} crumbs={crumbLine} meta={meta} fullPageHref={fullPage}>
        <p className="text-sm text-muted" role="status">
          Loading…
        </p>
      </SlidePanel>
    );
  }
  if (!loaded.release) {
    return (
      <SlidePanel title={title} crumbs={crumbLine} fullPageHref={`/fleet/${loaded.cluster.id}?tab=releases`}>
        <Empty>
          {loaded.cluster.name}&apos;s latest report doesn&apos;t have this release: it may have been removed or renamed.
        </Empty>
      </SlidePanel>
    );
  }
  const rel = loaded.release;
  const tabs: PanelTab[] = [
    { id: "summary", label: "Summary", content: <Summary d={loaded} r={rel} /> },
    { id: "values", label: "Values", content: <Values d={loaded} r={rel} /> },
    { id: "objects", label: "Objects", content: <Objects d={loaded} /> },
    { id: "images", label: `Images${loaded.tree?.images.length ? ` ${loaded.tree.images.length}` : ""}`, content: <Images d={loaded} /> },
    { id: "history", label: "History", content: <History d={loaded} /> },
    { id: "keep", label: "Keep current", content: <KeepStateView release={{ clusterId: ref.clusterId, namespace: rel.namespace, name: rel.name, managedBy: rel.managedBy }} canManage={loaded.canManage} /> },
  ];
  const ours = rel.deliveredBy.kind === "charthouse" && rel.catalog;
  const footer =
    loaded.canManage && ours && rel.catalog ? (
      <>
        <Button href={`/rollouts/new?chart=${rel.catalog.chartId}&cluster=${clusterId}`} variant="primary">
          Upgrade…
        </Button>
        <Button href={`/charts/${rel.catalog.chartId}?tab=layers&cluster=${clusterId}`}>Edit values</Button>
        {rel.rollback && (
          <RollbackLink
            href={rel.rollback.available && rel.rollback.rolloutRef ? rollbackHref(rel.rollback.rolloutRef, clusterId) : null}
            toVersion={rel.rollback.toVersion}
            available={rel.rollback.available}
            reason={rel.rollback.reason}
          />
        )}
        <span className="flex-1" />
        <Button href={`/rollouts/new?kind=remove&chart=${rel.catalog.chartId}&cluster=${clusterId}`} variant="danger">
          Remove…
        </Button>
      </>
    ) : rel.deliveredBy.kind !== "charthouse" ? (
      <>
        <p className="min-w-0 flex-1 text-xs text-muted">
          {rel.deliveredBy.kind === "gitops" ? "Delivered from your GitOps repo, not by Charthouse: adopt it to upgrade, roll back or remove it here." : "Installed outside Git: adopt it to upgrade, roll back or remove it here."} Adopting keeps its name, namespace, chart and values.
        </p>
        {loaded.canManage && clusterId && (
          <Button href={`/rollouts/adopt?${new URLSearchParams({ cluster: clusterId, ns: rel.namespace, name: rel.name, managedBy: rel.managedBy })}`} variant="primary">
            Adopt into Charthouse…
          </Button>
        )}
      </>
    ) : undefined;
  return <SlidePanel title={title} crumbs={crumbLine} meta={meta} fullPageHref={fullPage} tabs={tabs} footer={footer} />;
}
