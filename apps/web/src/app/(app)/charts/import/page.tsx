import type { ImportHint } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import { importForm, importHref, prefillCharts, type ImportForm as Prefill } from "@charthouse/core/import-prefill";
import type { Metadata } from "next";
import Link from "next/link";

import { Badge, PageHeader, Panel, Tabs } from "@/components/ui";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { ImportForm } from "./import-form";

export const metadata: Metadata = { title: "Import a chart" };

type Props = { searchParams: Promise<{ tab?: string; chart?: string | string[]; version?: string; repo?: string }> };

/** What the agents report about these charts; empty when the API can't say (the form stays as given). */
async function hints(charts: string[]): Promise<ImportHint[]> {
  if (!charts.length) return [];
  try {
    return await api().imports.hints({ charts });
  } catch {
    return [];
  }
}

/** "Import N charts": each chart with what's known about it, opening its own pre-filled form. */
function Batch({ list }: { list: ImportHint[] }) {
  return (
    <Panel title={`Import ${plural(list.length, "chart")}`} flush>
      <p className="border-b border-line px-4 py-3 text-sm text-muted">
        Each opens the import form pre-filled with what the agents report. Charthouse imports one chart at a time: nothing from the chart is executed.
      </p>
      <ul className="divide-y divide-line">
        {list.map((h) => {
          const repo = h.chartUrls[0] ?? null;
          const version = h.versions[0] ?? null;
          return (
            <li key={h.chart} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3 text-sm">
              <span className="min-w-0 flex-1">
                <span className="font-mono font-medium">{h.chart}</span>
                {version && <span className="ml-2 font-mono text-muted">{version}</span>}
                <span className="block truncate text-xs text-muted">
                  {repo ? `from ${repo}` : "The agents don't report where it comes from: you'll enter the repository."}
                  {h.releases > 0 && ` · ${plural(h.releases, "release")}`}
                </span>
              </span>
              {h.chartId && version && h.imported.includes(version) ? (
                <Badge tone="safe">{version} imported</Badge>
              ) : (
                <Link href={importHref({ chart: h.chart, version, repo })} className="inline-flex min-h-9 items-center rounded-md border border-line-strong bg-panel px-3 font-medium hover:bg-hover">
                  Import {h.chart}…
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

export default async function ImportPage({ searchParams }: Props) {
  const sp = await searchParams;
  const charts = prefillCharts(sp.chart);
  const viewer = await getViewer();
  const known = await hints(charts.length === 1 && sp.repo ? [] : charts);

  // One chart: the form pre-filled with the link's values, completed from what the agents report.
  let prefill: Prefill | null = null;
  if (charts.length === 1) {
    const h = known[0];
    prefill = importForm({ chart: charts[0]!, version: sp.version ?? h?.versions[0] ?? null, repo: sp.repo ?? h?.chartUrls[0] ?? null });
  }
  const kind = sp.tab === "upload" ? "upload" : sp.tab === "oci" ? "oci" : sp.tab === "git" ? "git" : sp.tab === "repo" ? "repo" : (prefill?.tab ?? "repo");
  // Repo, Git and OCI imports fetch server side (with source or registry credentials): owners and admins only.
  const allowed = kind === "upload" || viewer.canManage;

  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[
          { href: "/charts", label: "Charts" },
          { href: "/charts/import", label: "Import" },
        ]}
        title={charts.length > 1 ? `Import ${plural(charts.length, "chart")}` : charts.length === 1 ? `Import ${charts[0]}` : "Import a chart"}
        subtitle="Charthouse stores the chart version, every file, and each CRD it ships as a revision. Imported charts are read-only; new versions arrive by re-import."
      />
      {charts.length > 1 ? (
        <Batch list={known.length ? known : charts.map((chart) => ({ chart, chartId: null, versions: [], imported: [], chartUrls: [], releases: 0 }))} />
      ) : (
        <>
          <Tabs
            active={kind}
            hrefFor={(t) => (charts.length === 1 ? `${importHref({ chart: charts[0]!, version: sp.version, repo: sp.repo })}&tab=${t}` : `/charts/import?tab=${t}`)}
            tabs={[
              { id: "repo", label: "Helm repository" },
              { id: "oci", label: "OCI registry" },
              { id: "upload", label: "Upload .tgz" },
              { id: "git", label: "Git" },
            ]}
          />
          {allowed && prefill && kind === prefill.tab && (
            <p className="text-sm text-muted" role="status">
              Pre-filled from what {charts[0]}&apos;s releases report{prefill.version ? `: version ${prefill.version}` : ""}. Check the source before importing.
            </p>
          )}
          {allowed ? (
            <ImportForm key={kind} kind={kind} prefill={prefill && kind === prefill.tab ? prefill : prefill && kind === "repo" ? { tab: "repo", repoUrl: "", chart: charts[0]!, version: prefill.version } : null} />
          ) : (
            <p className="text-muted">Owners and admins import from Helm repositories, Git and OCI registries. You can upload a packaged chart (.tgz) instead.</p>
          )}
        </>
      )}
    </div>
  );
}
