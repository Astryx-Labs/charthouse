"use client";

import { plural } from "@charthouse/core/format";
import { releasePanel } from "@charthouse/core/panel-stack";
import { behindCatalog } from "@charthouse/core/promotions";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";

import { loadChartPanel, type ChartPanelData } from "@/app/(app)/panel-actions";
import { DRIVER_LABEL } from "@/components/fleet";
import { DeepLinks, HEALTH_TONE, Kv, PanelLoading, Section } from "@/components/panel-parts";
import { CurrencyNote, RunningVersion, upgradeAction } from "@/components/running-version";
import { PanelLink, SlidePanel } from "@/components/slide-panel";
import { Badge, Button, ErrorNotice, SeverityBadge, fmtDate } from "@/components/ui";

type Loaded = Extract<ChartPanelData, { ok: true }>;

const SOURCE_KIND = { helm_repo: "Helm repository", oci: "OCI registry", git: "Git", upload: "uploaded archive" } as const;
/** Releases listed in the panel before "see all" (the full page's Where it runs tab has the rest). */
const SHOWN_RELEASES = 12;

function Body({ d }: { d: Loaded }) {
  const c = d.chart;
  const base = `/charts/${c.id}`;
  const versions = c.versions.filter((v) => v.status !== "draft").slice(0, 5);
  const releases = (d.where?.environments ?? []).flatMap((e) => e.clusters.map((r) => ({ ...r, environment: e.name })));
  const s = d.security?.summary;
  const latest = d.where?.latest ?? null;
  return (
    <div className="space-y-4">
      {c.description && <p className="text-sm text-fg-2">{c.description}</p>}
      <Kv
        rows={[
          ["Latest", <span key="l" className="font-mono text-[13px]">{c.latestVersion ?? "no published version"}</span>],
          ...(c.latestAppVersion ? ([["App version", <span key="a" className="font-mono text-[13px]">{c.latestAppVersion}</span>]] as [string, ReactNode][]) : []),
          ["Source", c.source ? `${c.source.name} (${SOURCE_KIND[c.source.kind]})` : "Authored in Charthouse"],
          ["Type", c.type],
          ["Versions", `${plural(c.versionCount, "published version")}${c.draft ? " · a draft in progress" : ""}`],
          ["CRDs", plural(c.crdCount, "CRD")],
        ]}
      />

      <Section title="Latest versions" action={<Link href={`${base}?tab=versions`} className="text-xs text-brass hover:underline">All versions</Link>}>
        {versions.length === 0 ? (
          <p className="text-sm text-muted">Nothing published yet.</p>
        ) : (
          <ul className="divide-y divide-line/70 text-sm">
            {versions.map((v) => (
              <li key={v.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
                <Link href={`${base}/versions/${v.id}`} className="font-mono hover:text-brass">
                  {v.version}
                </Link>
                {v.status === "deprecated" && <Badge tone="warning">deprecated</Badge>}
                <span className="text-xs text-muted">{fmtDate(v.createdAt)}</span>
                <span className="ml-auto">
                  {v.crdChanges?.worst ? <SeverityBadge severity={v.crdChanges.worst} /> : v.crdChanges?.comparedTo ? <span className="text-xs text-muted">no CRD changes</span> : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Where it runs" action={<Link href={`${base}?tab=where`} className="text-xs text-brass hover:underline">Blast radius</Link>}>
        {d.whereError ? (
          <p className="text-sm text-break">{d.whereError}</p>
        ) : releases.length === 0 ? (
          <p className="text-sm text-muted">No agent reports a release of {c.name}.</p>
        ) : (
          <>
            <p className="text-xs text-muted">
              {plural(releases.length, "release")} on {plural(d.where!.totals.clusters, "cluster")}, as the agents report them.
            </p>
            <ul className="divide-y divide-line/70 text-sm">
              {releases.slice(0, SHOWN_RELEASES).map((r) => (
                <li key={`${r.clusterId}/${r.managedBy}/${r.namespace}/${r.name}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5">
                  <PanelLink entry={releasePanel(r)} className="font-medium hover:text-brass">
                    {r.cluster}
                  </PanelLink>
                  <span className="text-xs text-muted">
                    {r.namespace}/{r.name} · {DRIVER_LABEL[r.driver]}
                    {r.environment ? ` · ${r.environment}` : ""}
                  </span>
                  <span className="ml-auto flex items-center gap-1.5">
                    <Badge tone={HEALTH_TONE[r.health]}>{r.health}</Badge>
                  </span>
                  <span className="basis-full">
                    <RunningVersion version={r.version} images={r.runningImages} />
                    {latest && (r.currency ? r.currency.state !== "latest" : behindCatalog(latest.version, [r.version])) && (
                      <CurrencyNote
                        version={r.version}
                        latest={latest.version}
                        currency={r.currency}
                        action={upgradeAction({ canManage: d.canManage, deliveredBy: r.deliveredBy, chartId: c.id, latestVersionId: latest.id, release: { clusterId: r.clusterId, namespace: r.namespace, name: r.name, managedBy: r.managedBy } })}
                      />
                    )}
                  </span>
                </li>
              ))}
            </ul>
            {releases.length > SHOWN_RELEASES && (
              <Link href={`${base}?tab=where&view=table`} className="text-xs text-brass hover:underline">
                {plural(releases.length - SHOWN_RELEASES, "more release")} on the full page
              </Link>
            )}
          </>
        )}
      </Section>

      <Section title="Vulnerabilities" action={<Link href={`/vulnerabilities?chart=${encodeURIComponent(c.name)}`} className="text-xs text-brass hover:underline">What runs, fleet-wide</Link>}>
        {!d.security ? (
          <p className="text-sm text-muted">{c.latestVersion ? "No scan of the newest version to show." : "Nothing published to scan yet."}</p>
        ) : !d.security.scanned && !s?.findings ? (
          <p className="text-sm text-muted">{d.security.version} hasn&apos;t been scanned yet.</p>
        ) : (
          <>
            <p className="text-xs text-muted">Default images of {d.security.version}, before any values override (pre-deploy scan).</p>
            <p className="text-sm">
              {s!.kev > 0 && <span className="text-break">{s!.kev} known exploited · </span>}
              {s!.critical} critical · {s!.high} high · {s!.mediumLow} medium or low
              <span className="text-muted"> · {plural(s!.images, "image")}</span>
            </p>
            <Link href={`${base}/versions/${d.security.chartVersionId}?view=security`} className="text-xs text-brass hover:underline">
              Security tab for {d.security.version}
            </Link>
          </>
        )}
      </Section>

      <DeepLinks
        links={[
          { href: `${base}?tab=files`, label: "Files" },
          { href: `${base}?tab=values`, label: "Default values" },
          { href: `${base}?tab=layers`, label: "Values per cluster" },
          { href: `${base}?tab=crds`, label: "CRDs" },
          { href: `${base}?tab=policy`, label: "Policy" },
          { href: `${base}?tab=secrets`, label: "Secrets" },
        ]}
      />
    </div>
  );
}

/** A catalog chart's slide-in panel (`?panel=chart:<id>`): summary, latest versions, where it runs, CVE counts, links to the full page. */
export function ChartPanel({ id, name }: { id: string; name?: string }) {
  const [d, setD] = useState<ChartPanelData | null>(null);
  useEffect(() => {
    let live = true;
    loadChartPanel(id).then((x) => live && setD(x));
    return () => {
      live = false;
    };
  }, [id]);
  const chart = d?.ok ? d.chart : null;
  return (
    <SlidePanel
      title={chart?.name ?? name ?? "Chart"}
      crumbs={<>Charts</>}
      meta={
        chart && (
          <>
            {chart.latestVersion && <Badge>{chart.latestVersion}</Badge>}
            {chart.source ? <Badge>imported</Badge> : <Badge tone="brass">authored</Badge>}
            {chart.hasDraft && <Badge tone="brass">draft</Badge>}
          </>
        )
      }
      fullPageHref={`/charts/${id}`}
      footer={
        chart && d?.ok && d.canManage && chart.latestVersion ? (
          <Button href={`/rollouts/new?chart=${chart.id}`} variant="primary">
            Plan a rollout
          </Button>
        ) : undefined
      }
    >
      {!d ? <PanelLoading /> : !d.ok ? <ErrorNotice>{d.error}</ErrorNotice> : <Body d={d} />}
    </SlidePanel>
  );
}
