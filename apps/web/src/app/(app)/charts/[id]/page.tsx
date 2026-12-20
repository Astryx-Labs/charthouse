import { plural } from "@charthouse/core/format";
import type { ChartDetail } from "@charthouse/contracts";
import Link from "next/link";
import { notFound } from "next/navigation";

import { BlastRadiusView } from "@/components/blast-radius";
import { YamlView } from "@/components/yaml-view";

import { ImagesTab } from "./images-tab";
import { ArchiveButton, DeleteChart } from "./lifecycle";
import { PolicyTab } from "./policy-tab";
import { SecretsTab } from "./secrets-tab";
import { SECURITY_LIMIT, SecuritySummary } from "./security-summary";
import { ValuesTab } from "./values-tab";
import { DependencyList } from "./versions/[versionId]/rendered-panel";
import { PinButton } from "@/components/pin-button";
import { Badge, Button, ErrorNotice, PageHeader, Panel, SeverityBadge, Table, Tabs, fmtDate } from "@/components/ui";
import { errorMessage, isNotFound } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string; file?: string; cluster?: string; watch?: string; to?: string; view?: string }> };

/** "breaking · 4 changed, 6 removed vs 33.0.0", or "first version". */
function CrdChangeCell({ changes }: { changes: ChartDetail["versions"][number]["crdChanges"] }) {
  if (!changes) return <span className="text-muted">—</span>;
  if (!changes.comparedTo) return <span className="text-muted">first version{changes.added ? ` · ${plural(changes.added, "CRD")}` : ""}</span>;
  const parts = [
    changes.changed && `${changes.changed} changed`,
    changes.added && `${changes.added} added`,
    changes.removed && `${changes.removed} removed`,
  ].filter(Boolean);
  return (
    <span className="flex flex-wrap items-center gap-2">
      {changes.worst ? <SeverityBadge severity={changes.worst} /> : <Badge>no changes</Badge>}
      {parts.length > 0 && <span className="text-muted">{parts.join(", ")}</span>}
      <span className="text-xs text-muted">vs {changes.comparedTo}</span>
    </span>
  );
}

/** A plain anchor (not next/link): the response is a file download. */
function DownloadLink({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      download
      className="inline-flex min-h-10 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-line-strong bg-panel px-3.5 font-medium text-fg hover:bg-hover"
    >
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M3 13h10" />
      </svg>
      {label}
    </a>
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function load(id: string) {
  if (!UUID.test(id)) notFound();
  try {
    return await api().charts.get({ id });
  } catch (err) {
    if (isNotFound(err)) notFound();
    throw err;
  }
}

export async function generateMetadata({ params }: Props) {
  const { id } = await params;
  try {
    return { title: (await load(id)).name };
  } catch {
    return { title: "Chart" };
  }
}

export default async function ChartPage({ params, searchParams }: Props) {
  const { id } = await params;
  const { tab = "versions", file, cluster, watch, to, view } = await searchParams;
  const [chart, viewer] = await Promise.all([load(id), getViewer()]);
  const client = api();
  const base = `/charts/${id}`;
  const latest = chart.versions[0];

  const published = chart.versions.find((v) => v.status !== "draft");
  const [crdsResult, fileResult, depsResult, blastResult, securityResult] = await Promise.allSettled([
    client.crds.list(),
    tab === "files" && file && latest ? client.charts.file({ chartVersionId: latest.id, path: file }) : Promise.resolve(null),
    tab === "versions" && published ? client.rendering.dependencies({ chartVersionId: published.id }) : Promise.resolve(null),
    tab === "where" ? client.relations.blastRadius({ chartId: id, toVersionId: to && UUID.test(to) ? to : undefined }) : Promise.resolve(null),
    published ? client.security.version({ chartVersionId: published.id, limit: SECURITY_LIMIT }) : Promise.resolve(null),
  ]);
  const security = securityResult.status === "fulfilled" ? securityResult.value : null;
  const blastView = view === "table" ? "table" : "graph";
  const blastHref = (q: { view?: string; to?: string }) => `${base}?${new URLSearchParams({ tab: "where", ...(q.view ? { view: q.view } : {}), ...(q.to ? { to: q.to } : {}) })}`;
  const deps = depsResult.status === "fulfilled" ? depsResult.value : null;
  const chartCrds = crdsResult.status === "fulfilled" ? crdsResult.value.filter((c) => c.charts.includes(chart.name)) : [];
  const fileContent = fileResult.status === "fulfilled" ? fileResult.value : null;

  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[
          { href: "/charts", label: "Charts" },
          { href: base, label: chart.name },
        ]}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {chart.name}
            {chart.latestVersion && <span className="font-mono text-base font-normal text-muted">{chart.latestVersion}</span>}
          </span>
        }
        subtitle={chart.description}
        actions={
          chart.source ? (
            <>
              <PinButton pin={{ kind: "chart", id: chart.id, label: chart.name }} />
              {latest && <DownloadLink href={`${base}/versions/${latest.id}/archive`} label={`Download ${latest.version}`} />}
              {published && (
                <Button href={`/rollouts/new?kind=remove&chart=${id}`} variant="danger">
                  Remove from clusters…
                </Button>
              )}
              {published && <Button href={`/rollouts/new?chart=${id}`}>Plan a rollout</Button>}
            </>
          ) : (
            <>
              <PinButton pin={{ kind: "chart", id: chart.id, label: chart.name }} />
              {latest && <DownloadLink href={`${base}/versions/${latest.id}/archive`} label={`Download ${latest.version}`} />}
              <Button href={`${base}/edit`}>{chart.draft ? "Continue draft" : "Edit in a new draft"}</Button>
              {published && (
                <Button href={`/rollouts/new?kind=remove&chart=${id}`} variant="danger">
                  Remove from clusters…
                </Button>
              )}
              {published && (
                <Button href={`/rollouts/new?chart=${id}`} variant="primary">
                  Plan a rollout
                </Button>
              )}
            </>
          )
        }
      />

      <div className="flex flex-wrap gap-2">
        <Badge>{chart.type}</Badge>
        {chart.source ? <Badge>source: {chart.source.name}</Badge> : <Badge tone="brass">authored</Badge>}
        {chart.latestAppVersion && <Badge>app {chart.latestAppVersion}</Badge>}
        <Badge>{plural(chart.versionCount, "version")}</Badge>
      </div>

      {published && <SecuritySummary chartId={id} version={published} s={security} />}

      {chart.archived && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-line-strong bg-panel px-4 py-3">
          <p className="min-w-0 flex-1 text-sm">
            <b className="font-semibold">Archived.</b> <span className="text-fg-2">Hidden from the chart list, promotions and automation. Its versions stay and releases that run it keep running.</span>
          </p>
          {viewer.canManage && <ArchiveButton id={chart.id} name={chart.name} archived />}
        </div>
      )}

      <Tabs
        active={tab}
        hrefFor={(t) => `${base}?tab=${t}`}
        tabs={[
          { id: "versions", label: "Versions" },
          { id: "files", label: "Files" },
          { id: "values", label: "Default values" },
          { id: "layers", label: "Values per cluster" },
          { id: "secrets", label: "Secrets" },
          { id: "subcharts", label: `Subcharts (${chart.subcharts.length})` },
          { id: "crds", label: `CRDs (${chartCrds.length})` },
          { id: "where", label: "Where it runs" },
          { id: "policy", label: "Policy" },
          { id: "images", label: "Image watches" },
        ]}
      />

      {tab === "versions" && (
        <Panel flush>
          <Table head={["Version", "App version", "Status", "CRD changes", "Created", ""]} minWidth={820}>
            {chart.versions.map((v) => (
              <tr key={v.id}>
                <td>
                  <Link href={`${base}/versions/${v.id}`} className="font-mono font-medium text-brass hover:underline">
                    {v.version}
                  </Link>
                </td>
                <td className="font-mono text-muted">{v.appVersion ?? "—"}</td>
                <td>
                  <Badge tone={v.status === "deprecated" ? "warning" : v.status === "draft" ? "brass" : "muted"}>{v.status}</Badge>
                </td>
                <td>
                  <CrdChangeCell changes={v.crdChanges} />
                </td>
                <td className="whitespace-nowrap text-muted">{fmtDate(v.createdAt)}</td>
                <td className="whitespace-nowrap text-right">
                  <a href={`${base}/versions/${v.id}/archive`} download className="text-brass hover:underline">
                    Download .tgz
                  </a>
                </td>
              </tr>
            ))}
          </Table>
        </Panel>
      )}
      {tab === "versions" && deps && published && (deps.dependsOn.length > 0 || deps.usedBy.length > 0) && (
        <Panel title={`Chart dependencies · ${published.version}`}>
          <DependencyList deps={deps} />
        </Panel>
      )}
      {tab === "versions" && viewer.canManage && (
        <section aria-labelledby="chart-danger-zone" className="rounded-lg border border-break/40 bg-panel">
          <h2 id="chart-danger-zone" className="px-4 pt-3.5 pb-2 font-semibold text-break">
            Danger zone
          </h2>
          {!chart.archived && (
            <div className="space-y-2 border-t border-break/20 px-4 py-4">
              <h3 className="font-medium">Archive chart</h3>
              <p className="text-muted">Hide {chart.name} from the chart list, promotions and automation. Nothing is removed, and you can unarchive it any time.</p>
              <ArchiveButton id={chart.id} name={chart.name} archived={false} />
            </div>
          )}
          <div className="space-y-2 border-t border-break/20 px-4 py-4">
            <h3 className="font-medium">Delete chart</h3>
            <DeleteChart id={chart.id} name={chart.name} blocker={chart.deleteBlocker} />
          </div>
        </section>
      )}

      {tab === "where" &&
        (blastResult.status === "fulfilled" && blastResult.value ? (
          <BlastRadiusView b={blastResult.value} view={blastView} hrefFor={blastHref} />
        ) : (
          <ErrorNotice>{blastResult.status === "rejected" ? errorMessage(blastResult.reason) : "Blast radius unavailable"}</ErrorNotice>
        ))}

      {tab === "policy" && <PolicyTab chartId={id} />}

      {tab === "images" && <ImagesTab chartId={id} imported={!!chart.source} watchId={watch} />}

      {tab === "secrets" && <SecretsTab chartId={id} />}

      {tab === "layers" && <ValuesTab chartId={id} clusterId={cluster} hasVersions={chart.versions.length > 0} />}

      {tab === "subcharts" && (
        <Panel flush>
          {chart.subcharts.length === 0 ? (
            <p className="p-4 text-muted">
              {latest?.version} has no subcharts. (Versions imported before subchart support show none here; re-import them to read theirs.)
            </p>
          ) : (
            <Table head={["Subchart", "Version", "App version", "Shipped as", "Condition", <span key="c" className="block text-right">CRDs</span>]} minWidth={760}>
              {chart.subcharts.map((s) => (
                <tr key={s.path}>
                  <td>
                    <span style={{ paddingLeft: `${s.depth * 1.25}rem` }} className="font-medium">
                      {s.depth > 0 && <span className="mr-1.5 text-muted">└</span>}
                      {s.name}
                    </span>
                    <div className="font-mono text-xs text-muted" style={{ paddingLeft: `${s.depth * 1.25}rem` }}>
                      {s.path}
                    </div>
                  </td>
                  <td className="font-mono">{s.version}</td>
                  <td className="font-mono text-muted">{s.appVersion ?? "—"}</td>
                  <td>{s.packaged ? <Badge>packaged .tgz</Badge> : <Badge>directory</Badge>}</td>
                  <td className="font-mono text-xs">{s.condition ?? <span className="font-sans text-muted">always installed</span>}</td>
                  <td className="text-right tabular-nums">{s.crdCount}</td>
                </tr>
              ))}
            </Table>
          )}
        </Panel>
      )}

      {tab === "files" && (
        <div className="flex flex-wrap items-start gap-4">
          <Panel title={`Files · ${latest?.version ?? ""}`} className="min-w-64 flex-[1_1_16rem]" flush>
            <ul className="p-2 font-mono text-xs">
              {chart.files.map((f) => (
                <li key={f.path}>
                  <Link
                    href={`${base}?tab=files&file=${encodeURIComponent(f.path)}`}
                    className={`flex justify-between gap-3 rounded px-2 py-1.5 ${file === f.path ? "bg-hover text-fg" : "text-fg-2 hover:bg-hover"}`}
                  >
                    <span className="truncate">{f.path}</span>
                    <span className="text-muted">{f.role}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </Panel>
          <Panel
            title={<span className="font-mono">{file ?? "Select a file"}</span>}
            action={file && chart.source ? <Badge>read-only: imported chart</Badge> : undefined}
            className="min-w-0 flex-[999_1_32rem]"
          >
            {file ? (
              fileContent ? (
                <YamlView source={fileContent.content} />
              ) : (
                <ErrorNotice>{fileResult.status === "rejected" ? errorMessage(fileResult.reason) : "File not found"}</ErrorNotice>
              )
            ) : (
              <p className="text-muted">Pick a file on the left.</p>
            )}
          </Panel>
        </div>
      )}

      {tab === "values" && (
        <Panel
          title={`values.yaml · ${latest?.version ?? ""}`}
          action={
            <span className="text-xs text-muted">
              {chart.source ? "The chart's defaults, read-only. Per-cluster values come with releases (Phase 3/4)." : "comments kept as written"}
            </span>
          }
        >
          {chart.valuesYaml ? <YamlView source={chart.valuesYaml} /> : <p className="text-muted">This chart has no values.yaml.</p>}
        </Panel>
      )}

      {tab === "crds" && (
        <Panel flush>
          {chartCrds.length === 0 ? (
            <p className="p-4 text-muted">This chart ships no CRDs.</p>
          ) : (
            <Table head={["CRD", "Kind", "Scope", "Served", "Storage", "Revisions"]}>
              {chartCrds.map((c) => (
                <tr key={c.id}>
                  <td className="font-mono">
                    <Link href={`/crds/${c.name}`} className="hover:text-brass">
                      {c.name}
                    </Link>
                  </td>
                  <td>{c.kind}</td>
                  <td className="text-muted">{c.scope}</td>
                  <td className="font-mono text-muted">{c.servedVersions.join(", ")}</td>
                  <td className="font-mono text-brass">{c.storageVersion ?? "—"}</td>
                  <td className="tabular-nums">{c.revisionCount}</td>
                </tr>
              ))}
            </Table>
          )}
        </Panel>
      )}
    </div>
  );
}
