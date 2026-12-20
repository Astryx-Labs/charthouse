"use client";

import type { ImageFixRoute, InventoryImage, VulnSeverity } from "@charthouse/contracts";
import { findingPanel, releasePanel } from "@charthouse/core/panel-stack";
import Link from "next/link";
import { useState, type ReactNode } from "react";

import { ago } from "@/components/resource-tree";
import { PanelLink, SlidePanel } from "@/components/slide-panel";
import { RelativeTime } from "@/components/time";
import { ImageSignatureSection, SignatureBadge } from "@/components/signatures";
import { Badge, Button } from "@/components/ui";
import { importHref } from "@charthouse/core/import-prefill";

const SEVERITY: Record<VulnSeverity, { label: string; tone: "breaking" | "warning" | "muted" }> = {
  critical: { label: "Critical", tone: "breaking" },
  high: { label: "High", tone: "warning" },
  medium: { label: "Medium", tone: "muted" },
  low: { label: "Low", tone: "muted" },
  unknown: { label: "Unknown", tone: "muted" },
};
const pct = (n: number) => `${n >= 0.1 ? Math.round(n * 100) : Math.round(n * 1000) / 10}%`;

function Kv({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

const H3 = ({ children }: { children: ReactNode }) => <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">{children}</h3>;


const routeKey = (r: ImageFixRoute) => JSON.stringify(r);

/** One distinct fix route, in words, with the link that starts it. */
function FixRoute({ route, image }: { route: ImageFixRoute; image: InventoryImage }) {
  switch (route.kind) {
    case "chart-not-imported":
      return (
        <p>
          <span className="font-medium">{route.chart}</span> isn&apos;t in the catalog, so Charthouse can&apos;t plan an upgrade for it yet.{" "}
          <Link href={importHref({ chart: route.chart })} className="text-brass hover:underline">
            Import the {route.chart} chart
          </Link>{" "}
          to get an upgrade path, CRD diff and a rollout plan.
        </p>
      );
    case "version-not-imported":
      return (
        <p>
          <Link href={`/charts/${route.chartId}`} className="font-medium hover:text-brass">
            {route.chart}
          </Link>{" "}
          is in the catalog but not {route.version}, the version this release runs, so its default images can&apos;t be compared.{" "}
          <Link href={importHref({ chart: route.chart, version: route.version })} className="text-brass hover:underline">
            Import {route.chart} {route.version}
          </Link>{" "}
          to see whether a newer version ships a fixed image.
        </p>
      );
    case "chart-default":
      return (
        <p>
          It&apos;s one of {route.chart} {route.version}&apos;s default images: the fix ships in a newer chart version (or a newer build of this image).{" "}
          <Link href={`/charts/${route.chartId}/versions/${route.chartVersionId}?view=security`} className="text-brass hover:underline">
            Compare versions on the chart&apos;s Security tab
          </Link>
          .
        </p>
      );
    case "values-override":
      return (
        <p>
          Not {route.chart} {route.version}&apos;s default image{route.sameRepository ? " (another tag of it)" : ""}: your values or image automation set it, so a newer chart version won&apos;t change it. Point the values at a fixed tag of{" "}
          <span className="font-mono text-[13px]">{image.repository ?? image.display}</span>.{" "}
          <Link href={`/charts/${route.chartId}?tab=layers`} className="text-brass hover:underline">
            Values layers
          </Link>
        </p>
      );
    case "unknown":
      return (
        <p>
          {route.chart} {route.version}&apos;s default images aren&apos;t known yet (the version hasn&apos;t been scanned), so Charthouse can&apos;t tell whether the chart or your values set this image.
        </p>
      );
  }
}

/**
 * A running image as a slide-in panel: where it runs (each release opens on top), its facts, the findings a
 * fixed version exists for (each CVE opens on top), and what fixing it takes for each chart that runs it.
 */
export function ImagePanel({ id, image }: { id: string; image?: InventoryImage }) {
  const [copied, setCopied] = useState(false);
  if (!image) {
    return (
      <SlidePanel title={<span className="break-all font-mono text-base">{id}</span>} crumbs={<>Images</>}>
        <p className="text-sm text-muted">No release runs this image right now (it may have been replaced since the page loaded).</p>
      </SlidePanel>
    );
  }
  const i = image;
  const routes = [...new Map(i.uses.map((u) => [routeKey(u.fix), u.fix])).values()];
  const importable = routes.find((r) => r.kind === "chart-not-imported");
  const versionPage = routes.find((r): r is Extract<ImageFixRoute, { chartVersionId: string }> => "chartVersionId" in r);
  const first = i.uses[0];
  const copy = async () => {
    if (!i.digest) return;
    try {
      await navigator.clipboard.writeText(i.digest);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable (insecure context).
    }
  };

  return (
    <SlidePanel
      title={<span className="break-all font-mono text-base">{i.repository ?? i.display}</span>}
      crumbs={
        <>
          Images {first && <><span aria-hidden="true">/</span> {first.chart}</>}
        </>
      }
      meta={
        <>
          <span className="break-all font-mono text-xs text-muted">
            {i.tag ?? "no tag"}
            {i.digest ? ` · ${i.digest.slice(0, 23)}…` : ""}
          </span>
          <SignatureBadge check={i.signature} signed={i.signed} />
          {i.pinned ? <Badge tone="safe">Pinned by digest</Badge> : <Badge tone="warning">Tag only</Badge>}
          {i.counts.kev > 0 && <Badge tone="breaking">{i.counts.kev} known exploited</Badge>}
        </>
      }
      fullPageHref={versionPage ? `/charts/${versionPage.chartId}/versions/${versionPage.chartVersionId}?view=security` : undefined}
      footer={
        <>
          {i.digest && (
            <button type="button" onClick={copy} className="inline-flex min-h-10 items-center rounded-md border border-line-strong bg-panel px-3.5 font-medium hover:bg-hover">
              {copied ? "Copied" : "Copy digest"}
            </button>
          )}
          <span className="flex-1" />
          {importable && (
            <Button href={importHref({ chart: importable.chart })} variant="primary">
              Import {importable.chart} chart
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-5">
        <Kv
          rows={[
            [
              "Runs in",
              <ul key="r" className="space-y-1">
                {i.uses.map((u) => (
                  <li key={`${u.clusterId}/${u.managedBy}/${u.namespace}/${u.name}/${u.specImage}`}>
                    <PanelLink entry={releasePanel(u)} className="font-medium hover:text-brass">
                      {u.name}
                    </PanelLink>{" "}
                    <span className="text-muted">
                      · {u.cluster} / {u.namespace} · chart <span className="font-mono text-[13px]">{u.version}</span>
                    </span>
                    <div className="text-xs text-muted">
                      {u.init ? "init " : ""}container{u.containers.length === 1 ? "" : "s"} {u.containers.join(", ") || "unknown"}
                      {u.specImage !== i.display && <span className="break-all font-mono"> · {u.specImage}</span>}
                    </div>
                  </li>
                ))}
              </ul>,
            ],
            [
              "Comes from",
              <div key="c" className="space-y-0.5">
                {[...new Map(i.uses.map((u) => [`${u.chart}@${u.version}`, u])).values()].map((u) => (
                  <div key={`${u.chart}@${u.version}`}>
                    chart {u.fix.kind === "chart-not-imported" ? <span className="font-medium">{u.chart}</span> : <Link href={`/charts/${u.fix.chartId}`} className="font-medium hover:text-brass">{u.chart}</Link>}{" "}
                    <span className="font-mono text-[13px]">{u.version}</span>
                    {u.fix.kind === "chart-not-imported" && <span className="text-muted"> (not imported)</span>}
                    {u.fix.kind === "values-override" && <span className="text-muted"> (set by values)</span>}
                  </div>
                ))}
              </div>,
            ],
            ["Base OS", i.os ?? <span className="text-muted">{i.status === "scanned" ? "not detected" : "known after the scan"}</span>],
            ["Digest", i.digest ? <span className="break-all font-mono text-[13px]">{i.digest}</span> : <span className="text-muted">none reported yet</span>],
            [
              "Scanned",
              i.status === "scanned" ? (
                <>
                  {ago(i.scannedAt)}
                  {i.dbUpdatedAt && <span className="text-muted"> · Trivy DB <RelativeTime iso={i.dbUpdatedAt} prefix="from" /></span>}
                </>
              ) : (
                <span className={i.status === "failed" ? "text-break" : "text-muted"}>{i.reason}</span>
              ),
            ],
          ]}
        />

        <ImageSignatureSection digest={i.digest} check={i.signature} />

        <section className="space-y-2">
          <H3>Fixable now</H3>
          {i.status !== "scanned" ? (
            <p className="text-sm text-muted">Not scanned, so nothing is known about its findings yet.</p>
          ) : i.fixable.length === 0 ? (
            <p className="text-sm text-muted">No finding in this image has a fixed version{i.notAffected ? ` (${i.notAffected} marked not affected)` : ""}.</p>
          ) : (
            <ul className="space-y-2">
              {i.fixable.map((f) => (
                <li key={`${f.cve}/${f.pkg}/${f.installed}`} className="rounded-lg border border-line px-3 py-2 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={SEVERITY[f.severity].tone}>{SEVERITY[f.severity].label}</Badge>
                    <PanelLink entry={findingPanel(f.cve)} className="font-mono text-xs underline decoration-line-strong underline-offset-2 hover:text-brass">
                      {f.cve}
                    </PanelLink>
                    {f.kev && <Badge tone="breaking">KEV</Badge>}
                    {f.epss !== null && <span className="text-xs text-muted">EPSS {pct(f.epss)}</span>}
                  </div>
                  <div className="mt-1 break-all font-mono text-[12px] text-muted">
                    {f.pkg} {f.installed} → {f.fixedIn}
                  </div>
                </li>
              ))}
              {i.fixableMatching > i.fixable.length && <li className="text-xs text-muted">{i.fixableMatching - i.fixable.length} more with a fix</li>}
            </ul>
          )}
        </section>

        <section className="space-y-2">
          <H3>What fixing it takes</H3>
          <div className="space-y-2 text-sm">
            {routes.map((r) => (
              <FixRoute key={routeKey(r)} route={r} image={i} />
            ))}
          </div>
        </section>
      </div>
    </SlidePanel>
  );
}

