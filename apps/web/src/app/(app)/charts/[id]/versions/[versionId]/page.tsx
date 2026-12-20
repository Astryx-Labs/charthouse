import type { ChartVersionDetail } from "@charthouse/contracts";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import Link from "next/link";
import { notFound } from "next/navigation";

import { SecurityTabLabel, VersionSecurityPanel, securityTabCount } from "@/components/security";
import { Badge, PageHeader, Panel, SeverityBadge, Tabs, fmtDate, inputClass } from "@/components/ui";
import { isNotFound } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { SuggestedPath } from "../../../../rollouts/plan-view";
import { PublishVersion } from "../../../../settings/registries/forms";
import { RenderedManifestsPanel } from "./rendered-panel";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string; versionId: string }>; searchParams: Promise<Record<string, string | undefined>> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function load(versionId: string, against?: string): Promise<ChartVersionDetail> {
  if (!UUID.test(versionId) || (against && !UUID.test(against))) notFound();
  try {
    return await api().charts.version({ chartVersionId: versionId, againstVersionId: against });
  } catch (err) {
    if (isNotFound(err)) notFound();
    throw err;
  }
}

export async function generateMetadata({ params }: Props) {
  const { versionId } = await params;
  try {
    const v = await load(versionId);
    return { title: `${v.chart.name} ${v.version}` };
  } catch {
    return { title: "Chart version" };
  }
}

type CrdRow = ChartVersionDetail["crds"][number];

function CrdLink({ crd }: { crd: { name: string; subchart: string | null; templated?: boolean; revisionId?: string } }) {
  return (
    <span className="min-w-0">
      <Link href={`/crds/${crd.name}${crd.revisionId ? `?to=${crd.revisionId}` : ""}`} className="break-all font-mono hover:text-brass">
        {crd.name}
      </Link>
      {crd.subchart && <span className="ml-2 text-xs text-muted">via {crd.subchart}</span>}
      {crd.templated && (
        <span className="ml-2 text-xs text-info" title="Extracted from a Helm template; values-dependent parts are placeholders">
          from template
        </span>
      )}
    </span>
  );
}

function ChangedCrd({ crd }: { crd: CrdRow }) {
  const shown = crd.changes.filter((c) => c.severity !== "safe");
  const safe = crd.changes.length - shown.length;
  return (
    <li className="py-3">
      <div className="flex items-start justify-between gap-3">
        <CrdLink crd={crd} />
        <SeverityBadge severity={crd.severity} />
      </div>
      {shown.length > 0 && (
        <ul className="mt-2 space-y-1 border-l border-line pl-3 text-xs">
          {shown.map((c, i) => (
            <li key={i} className="flex flex-wrap gap-x-2">
              <span className={c.severity === "breaking" ? "text-break" : "text-warn"}>{c.severity}</span>
              <code className="font-mono text-muted">{c.path || "."}</code>
              <span className="text-fg-2">{c.message}</span>
            </li>
          ))}
        </ul>
      )}
      {safe > 0 && <p className="mt-1.5 pl-3 text-xs text-muted">{shown.length ? `plus ${safe} safe change${safe === 1 ? "" : "s"}` : `${safe} safe change${safe === 1 ? "" : "s"} (fields added)`}</p>}
    </li>
  );
}

export default async function ChartVersionPage({ params, searchParams }: Props) {
  const { id, versionId } = await params;
  const sp = await searchParams;
  const { against, from, render } = sp;
  const view = sp.view === "security" ? "security" : "overview";
  const v = await load(versionId, against);
  if (v.chart.id !== id) notFound();
  const vSv = parseSemVer(v.version);
  const older = v.versions.filter((x) => {
    const sv = parseSemVer(x.version);
    return x.id !== v.id && !!sv && !!vSv && compareSemVer(sv, vSv) < 0;
  });
  const fromVersion = from && older.some((x) => x.version === from) ? from : null;
  const path = fromVersion && v.status !== "draft" ? await api().charts.upgradePath({ chartId: id, fromVersion, toVersionId: v.id }) : null;

  const base = `/charts/${id}`;
  const s = v.summary;
  const changed = v.crds.filter((c) => c.status === "changed");
  const breaking = changed.filter((c) => c.severity === "breaking");
  const other = changed.filter((c) => c.severity !== "breaking");
  const added = v.crds.filter((c) => c.status === "added");
  const unchanged = v.crds.filter((c) => c.status === "unchanged");
  const isFirst = !v.comparedTo;
  const viewer = await getViewer();
  const [registries, publications, exploited] = await Promise.all([api().registries.list(), api().registries.publications({ chartId: id }), v.status === "draft" ? 0 : securityTabCount(v.id)]);
  const versionPath = `${base}/versions/${v.id}`;
  const published = publications.filter((p) => p.chartVersionId === v.id);

  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[
          { href: "/charts", label: "Charts" },
          { href: base, label: v.chart.name },
          { href: `${base}?tab=versions`, label: "Versions" },
        ]}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {v.chart.name} <span className="font-mono">{v.version}</span>
            {s.worst && <SeverityBadge severity={s.worst} />}
          </span>
        }
        subtitle={
          <>
            {v.appVersion && <>App {v.appVersion} · </>}
            {v.status} · imported {fmtDate(v.createdAt)}
            {v.chart.source && <> from {v.chart.source.name}</>}
            {v.provenance && (
              <>
                {" "}
                at commit <span className="font-mono">{v.provenance.commit.slice(0, 12)}</span>
              </>
            )}
          </>
        }
        actions={
          <>
            {v.status !== "draft" && (
              <Link
                href={`/rollouts/new?chart=${v.chart.id}&to=${v.id}`}
                className="inline-flex min-h-10 items-center rounded-md border border-line-strong bg-panel px-3.5 font-medium hover:bg-hover"
              >
                Plan a rollout
              </Link>
            )}
            <a
              href={`${base}/versions/${v.id}/archive`}
              download
              className="inline-flex min-h-10 items-center gap-1.5 rounded-md border border-line-strong bg-panel px-3.5 font-medium hover:bg-hover"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                <path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M3 13h10" />
              </svg>
              Download .tgz
            </a>
          </>
        }
      />

      {v.status !== "draft" && (
        <Tabs
          tabs={[
            { id: "overview", label: "Overview" },
            { id: "security", label: <SecurityTabLabel exploited={exploited} /> },
          ]}
          active={view}
          hrefFor={(t) => (t === "security" ? `${versionPath}?view=security` : versionPath)}
        />
      )}

      {view === "security" && v.status !== "draft" ? (
        <VersionSecurityPanel chartVersionId={v.id} basePath={`${versionPath}?view=security`} params={sp} canManage={viewer.canManage} />
      ) : (
      <>
      {v.status !== "draft" && (
        <Panel title="Published to registries" action={<span className="text-xs text-muted">what clusters pull</span>}>
          <div className="space-y-3">
            {published.length > 0 ? (
              <ul className="space-y-1.5">
                {published.map((p) => (
                  <li key={p.registryId} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                    <code className="font-mono text-sm text-fg">{p.ref}</code>
                    <span className="font-mono text-xs text-muted" title={p.digest}>
                      {p.digest.slice(0, 19)}…
                    </span>
                    <span className="text-xs text-muted">
                      {p.publishedBy} · {fmtDate(p.publishedAt)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted">
                {v.chart.source && (v.chart.source.kind === "oci" || v.chart.source.kind === "helm_repo") ? (
                  <>
                    Not published to your registries, and it doesn&apos;t need to be: Flux and Argo CD install it from where it was imported ({v.chart.source.name}). Helm and managed clusters get the
                    archive from Charthouse through their agent. Publish it to mirror it into a registry you run.
                  </>
                ) : (
                  <>Not published yet. Flux and Argo CD need it in a registry to install it; Helm and managed clusters get the archive from Charthouse through their agent.</>
                )}
              </p>
            )}
            {viewer.canManage &&
              (registries.length ? (
                <PublishVersion chartId={id} chartVersionId={v.id} registries={registries.map((r) => ({ id: r.id, name: r.name, url: r.url, published: published.some((p) => p.registryId === r.id) }))} />
              ) : (
                <p className="text-sm">
                  <Link href="/settings/registries" className="text-brass hover:underline">
                    Add a registry
                  </Link>{" "}
                  to publish.
                </p>
              ))}
          </div>
        </Panel>
      )}

      {v.status !== "draft" && older.length > 0 && (
        <Panel title="Plan an upgrade from…" action={<span className="text-xs text-muted">keeps stored CRD versions served</span>}>
          <div className="space-y-3">
            <form method="get" className="flex flex-wrap items-center gap-2">
              {against && <input type="hidden" name="against" value={against} />}
              <label htmlFor="from" className="text-muted">
                From
              </label>
              <select id="from" name="from" defaultValue={fromVersion ?? ""} className={inputClass.replace("w-full", "w-auto")}>
                <option value="" disabled>
                  pick a version
                </option>
                {older.map((x) => (
                  <option key={x.id} value={x.version}>
                    {x.version}
                  </option>
                ))}
              </select>
              <span className="text-muted">
                to <span className="font-mono text-fg">{v.version}</span>
              </span>
              <button type="submit" className="inline-flex min-h-10 items-center rounded-md border border-line-strong px-3.5 font-medium hover:bg-hover">
                Find a path
              </button>
            </form>
            {path && (
              <div className="text-sm">
                <SuggestedPath path={path} open />
                {path.assumed && (
                  <p className="mt-2 text-xs text-muted">
                    Assumes a cluster that stores only {fromVersion}&apos;s storage versions. Clusters that upgraded through older versions may store more: rollout plans use each
                    cluster&apos;s live storedVersions.
                  </p>
                )}
              </div>
            )}
          </div>
        </Panel>
      )}

      <form method="get" className="flex flex-wrap items-center gap-2">
        <label htmlFor="against" className="text-muted">
          Upgrading from
        </label>
        <select id="against" name="against" defaultValue={v.comparedTo?.id ?? ""} className={inputClass.replace("w-full", "w-auto")}>
          {isFirst && <option value="">nothing (first version)</option>}
          {v.versions
            .filter((x) => x.id !== v.id)
            .map((x) => (
              <option key={x.id} value={x.id}>
                {x.version}
              </option>
            ))}
        </select>
        <span className="text-muted">
          to <span className="font-mono text-fg">{v.version}</span>
        </span>
        <button type="submit" className="inline-flex min-h-10 items-center rounded-md border border-line-strong px-3.5 font-medium hover:bg-hover">
          Compare
        </button>
        {against && (
          <Link href={`${base}/versions/${v.id}`} className="text-brass hover:underline">
            Reset to previous version
          </Link>
        )}
      </form>

      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {[
          { label: "breaking", value: s.breaking, cls: s.breaking ? "border-break/40 bg-break/5 text-break" : "" },
          { label: "warning", value: s.warning, cls: s.warning ? "border-warn/40 bg-warn/5 text-warn" : "" },
          { label: "safe changes", value: s.changed - s.breaking - s.warning, cls: "" },
          { label: "added", value: s.added, cls: "" },
          { label: "no longer shipped", value: s.removed, cls: s.removed ? "border-warn/40 bg-warn/5 text-warn" : "" },
          { label: "unchanged", value: s.unchanged, cls: "" },
        ].map((t) => (
          <div key={t.label} className={`rounded-lg border px-4 py-3 ${t.cls || "border-line bg-panel"}`}>
            <div className="text-2xl font-semibold tabular-nums">{t.value}</div>
            <div className="text-xs text-muted">{t.label}</div>
          </div>
        ))}
      </div>

      {isFirst && (
        <Panel>
          <p className="text-muted">First version Charthouse has of this chart: every CRD is new, so there&apos;s nothing to grade. Its CRDs are listed below.</p>
        </Panel>
      )}

      {breaking.length > 0 && (
        <Panel title={<span className="text-break">Breaking ({breaking.length})</span>} flush>
          <p className="border-b border-line px-4 py-2.5 text-fg-2">
            Helm won&apos;t apply these on upgrade from {v.comparedTo?.version}. Apply them ahead of the release, and check existing objects against the stricter schema first.
          </p>
          <ul className="divide-y divide-line/70 px-4">
            {breaking.map((c) => (
              <ChangedCrd key={c.name} crd={c} />
            ))}
          </ul>
        </Panel>
      )}

      {v.removed.length > 0 && (
        <section className="rounded-lg border border-warn/40 bg-warn/5 p-4">
          <h2 className="font-semibold text-warn">No longer shipped ({v.removed.length})</h2>
          <p className="mt-1 text-fg-2">
            {v.comparedTo?.version} shipped these and {v.version} doesn&apos;t. Helm never deletes CRDs, so clusters upgrading keep them (and any objects of these kinds) until
            someone removes them.
          </p>
          <ul className="mt-3 grid gap-1.5 sm:grid-cols-2">
            {v.removed.map((r) => (
              <li key={r.name}>
                <CrdLink crd={r} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {other.length > 0 && (
        <Panel title={`Changed (${other.length})`} flush>
          <ul className="divide-y divide-line/70 px-4">
            {other.map((c) => (
              <ChangedCrd key={c.name} crd={c} />
            ))}
          </ul>
        </Panel>
      )}

      {added.length > 0 && (
        <Panel title={`${isFirst ? "CRDs" : "Added"} (${added.length})`} flush>
          <ul className="grid gap-x-6 gap-y-2 p-4 sm:grid-cols-2">
            {added.map((c) => (
              <li key={c.name} className="flex items-center justify-between gap-2">
                <CrdLink crd={c} />
                {!isFirst && <Badge tone="safe">new</Badge>}
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {unchanged.length > 0 && (
        <details className="rounded-lg border border-line bg-panel">
          <summary className="cursor-pointer px-4 py-3 font-medium">Unchanged ({unchanged.length})</summary>
          <ul className="grid gap-x-6 gap-y-2 border-t border-line p-4 sm:grid-cols-2">
            {unchanged.map((c) => (
              <li key={c.name}>
                <CrdLink crd={c} />
              </li>
            ))}
          </ul>
        </details>
      )}

      {v.crds.length === 0 && v.removed.length === 0 && (
        <Panel>
          <p className="text-muted">This version ships no CRDs.</p>
        </Panel>
      )}

      {v.status !== "draft" && <RenderedManifestsPanel chartVersionId={v.id} render={render} keep={{ against, from }} />}
      </>
      )}
    </div>
  );
}
