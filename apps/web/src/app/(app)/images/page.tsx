import type { ClusterSummary, ImageInventory, InventoryImage } from "@charthouse/contracts";
import { CVE_COUNT_HINT } from "@charthouse/core/cve-counts";
import { plural } from "@charthouse/core/format";
import { shortDigest } from "@charthouse/core/image-inventory";
import { parseListQuery } from "@charthouse/core/list-filter";
import { IMAGES } from "@charthouse/core/list-pages";
import { imagePanel, releasePanel } from "@charthouse/core/panel-stack";
import type { Metadata } from "next";

import { FilterBar } from "@/components/filter-bar";
import { InfoHint } from "@/components/hint";
import { ViewsMenu } from "@/components/views-menu";
import { SignatureBadge } from "@/components/signatures";
import { LiveRefresh } from "@/components/realtime";
import { ago } from "@/components/resource-tree";
import { PanelLink } from "@/components/slide-panel";
import { ErrorNotice, PageHeader, Panel, Table } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { loadViews } from "@/lib/list-views";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { ImagePanels } from "./image-panels";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Images" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const SHOWN = 200;

function Tile({ label, value, hint, tone }: { label: string; value: number; hint: string; tone?: "breaking" }) {
  return (
    <div className={`rounded-lg border p-3.5 ${tone && value > 0 ? "border-break/40 bg-break/5" : "border-line bg-panel"}`}>
      <div className="text-[11px] uppercase tracking-wide text-muted">{label}</div>
      <div className={`mt-0.5 text-2xl font-semibold tabular-nums ${tone && value > 0 ? "text-break" : ""}`}>{value}</div>
      <div className="text-xs text-muted">{hint}</div>
    </div>
  );
}


function Counts({ c }: { c: InventoryImage["counts"] }) {
  const cell = (n: number, cls: string, label: string) => (
    <span className={`w-6 text-right tabular-nums ${n ? cls : "text-muted"}`} aria-label={`${n} ${label}`}>
      {n}
    </span>
  );
  return (
    <span className="inline-flex gap-1.5 font-mono text-xs">
      {cell(c.critical, "font-semibold text-break", "critical")}
      {cell(c.high, "text-warn", "high")}
      {cell(c.medium, "text-fg-2", "medium")}
      {cell(c.low, "text-fg-2", "low")}
    </span>
  );
}

function ImageRow({ i }: { i: InventoryImage }) {
  const first = i.uses[0];
  const name = i.repository ? i.display.slice(0, i.display.length - (i.tag ? i.tag.length + 1 : 0)) : i.display;
  return (
    <tr className={`align-top ${i.counts.kev > 0 ? "bg-break/5" : ""}`}>
      <td className="max-w-[22rem]">
        <PanelLink entry={imagePanel(i.key)} className="break-all font-mono text-xs underline decoration-line-strong underline-offset-2 hover:text-brass">
          {i.tag ? name : i.display}
        </PanelLink>
        {i.tag && <span className="break-all font-mono text-xs text-muted">:{i.tag}</span>}
        <div className="font-mono text-[11px] text-muted">{i.digest ? `@${shortDigest(i.digest)}` : <span className="font-sans">no digest reported yet</span>}</div>
      </td>
      <td className="text-sm">
        {first && (
          <>
            <PanelLink entry={releasePanel(first)} className="font-medium hover:text-brass">
              {first.name}
            </PanelLink>
            {i.uses.length > 1 && <span className="text-muted"> ×{i.uses.length}</span>}
            <div className="text-xs text-muted">
              {first.cluster} · {first.namespace} · chart <span className="font-mono">{first.version}</span>
            </div>
          </>
        )}
      </td>
      <td>
        <SignatureBadge check={i.signature} signed={i.signed} />
      </td>
      <td>{i.status === "scanned" ? <Counts c={i.counts} /> : <span className={`text-xs ${i.status === "failed" ? "text-break" : "text-muted"}`}>{i.status === "failed" ? "scan failed" : "not scanned"}</span>}</td>
      <td className="text-xs">{i.pinned ? <span className="text-safe">digest</span> : <span className="text-warn">tag only</span>}</td>
      <td className="whitespace-nowrap text-xs text-muted">{i.status === "scanned" ? ago(i.scannedAt) : "—"}</td>
    </tr>
  );
}

export default async function ImagesPage({ searchParams }: Props) {
  const sp = await searchParams;
  const [viewer, views] = await Promise.all([getViewer(), loadViews("images", sp)]);
  const filter = parseListQuery(IMAGES, sp);
  const clusterIds = filter.facets.cluster?.op === "any" ? filter.facets.cluster.values : [];
  let data: ImageInventory | null = null;
  let clusters: ClusterSummary[] = [];
  let error: string | null = null;
  try {
    [data, clusters] = await Promise.all([api().security.images({ filter }), api().clusters.list().catch((): ClusterSummary[] => [])]);
  } catch (err) {
    error = errorMessage(err);
  }
  const cluster = clusterIds.length === 1 ? clusters.find((c) => c.id === clusterIds[0]) : undefined;
  const t = data?.totals;
  const rows = data?.images ?? [];
  const matching = data?.matching ?? rows.length;

  return (
    <ImagePanels images={rows}>
      <div className="space-y-6">
        <LiveRefresh match={{ clusters: true }} />
        <PageHeader
          crumbs={navCrumbs("/images")}
          title="Images"
          subtitle={`Every image your releases run${cluster ? ` on ${cluster.name}` : ""}, as the agents report it, scanned by digest. Values overrides and image automation included.`}
          actions={<ViewsMenu page="images" views={views} canShare={viewer.canManage} />}
        />
        {error && <ErrorNotice>{error}</ErrorNotice>}
        {t && (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-5">
            <Tile label="Distinct images" value={t.images} hint={t.images ? `in ${plural(t.releases, "release")} on ${plural(t.clusters, "cluster")}` : "no agent has reported images yet"} />
            <Tile label="Not verified" value={t.images - t.verified} hint={`of ${t.images}: ${t.unsigned} unsigned, ${t.untrusted} untrusted signer${t.signatureUnknown ? `, ${t.signatureUnknown} not checked` : ""}`} />
            <Tile label="Critical with a fix" value={t.criticalWithFix} hint={t.criticalWithFix ? `images, across ${plural(t.criticalWithFixCharts, "chart")}` : `of ${t.scanned} scanned images`} />
            <Tile label="Exploited (KEV)" value={t.exploited} hint={t.exploited ? "images with a CVE on the KEV list" : "nothing on the KEV list"} tone="breaking" />
            <Tile label="Pulled by tag only" value={t.tagOnly} hint="a tag can move under you" />
          </div>
        )}

        {data && <FilterBar page="images" facets={data.facets} matching={matching} total={t?.images} hasDefaultView={views.some((v) => v.isDefault)} />}

        {data && (
          <Panel flush>
            {t?.images === 0 ? (
              <p className="p-4 text-muted">
                No images reported yet. Agents report the images each release runs (agent 0.4.0 or later, with access to pods); clusters show here after their next report.
                {t && t.releasesWithoutImages > 0 && ` ${plural(t.releasesWithoutImages, "release")} reported without images.`}
              </p>
            ) : rows.length === 0 ? (
              <p className="p-4 text-muted">No image matches these filters.</p>
            ) : (
              <Table head={["Image", "Runs in", "Signature", <span key="c" className="inline-flex items-center gap-1"><span aria-hidden="true">C · H · M · L</span><span className="sr-only">Unique CVEs: critical, high, medium, low</span> <InfoHint label={CVE_COUNT_HINT.image} /></span>, "Pinned", "Scanned"]} minWidth={860}>
                {rows.slice(0, SHOWN).map((i) => (
                  <ImageRow key={i.key} i={i} />
                ))}
              </Table>
            )}
            <div className="space-y-1 border-t border-line px-4 py-2.5 text-xs text-muted">
              <p>
                Showing {Math.min(rows.length, SHOWN)} of {matching}
                {t && matching !== t.images ? ` matching (${t.images} in all)` : ""}
                {data.truncated ? "; more images run than are listed" : ""}.
              </p>
              <p>
                Only images inside Helm releases are listed: that&apos;s what agents report. Workloads outside a release don&apos;t show here
                {t && t.releasesWithoutImages > 0 ? `, nor do the images of ${plural(t.releasesWithoutImages, "release")} whose agent doesn't report images (older agent, or no pod access)` : ""}.
              </p>
            </div>
          </Panel>
        )}
      </div>
    </ImagePanels>
  );
}
