import { plural } from "@charthouse/core/format";
import type { ChartDependencies, RenderedManifests, RenderedObject } from "@charthouse/contracts";
import Link from "next/link";

import { Badge, Panel, inputClass } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

/** Charts this version depends on (and that depend on it), from rendered manifests or, failing that, template text. */
export function DependencyList({ deps }: { deps: ChartDependencies }) {
  if (!deps.dependsOn.length && !deps.usedBy.length) return <p className="text-muted">No dependencies on other charts in the catalog.</p>;
  const edge = (d: ChartDependencies["dependsOn"][number]) => (
    <li key={`${d.chart}/${d.apiVersion}/${d.kind}`}>
      {d.chartId ? (
        <Link href={`/charts/${d.chartId}`} className="font-medium hover:text-brass">
          {d.chart}
        </Link>
      ) : (
        <span className="font-medium">{d.chart}</span>
      )}{" "}
      <span className="text-muted">
        · {d.kind} ({d.apiVersion})
      </span>
    </li>
  );
  return (
    <div className="space-y-3">
      {deps.dependsOn.length > 0 && (
        <div>
          <h3 className="text-xs font-medium text-muted">Depends on (must be installed first)</h3>
          <ul className="mt-1 space-y-0.5">{deps.dependsOn.map(edge)}</ul>
        </div>
      )}
      {deps.usedBy.length > 0 && (
        <div>
          <h3 className="text-xs font-medium text-muted">Used by</h3>
          <ul className="mt-1 space-y-0.5">{deps.usedBy.map(edge)}</ul>
        </div>
      )}
      <p className="text-xs text-muted">{deps.source === "rendered" ? "From the last render of this version." : "From apiVersion/kind written in the templates (nothing rendered yet)."}</p>
    </div>
  );
}

/**
 * "Rendered manifests": the version rendered with its default values by the sandboxed renderer, against a
 * cluster's Capabilities (kube version, API resources) or helm's defaults. Rendered only when asked (`render`).
 */
export async function RenderedManifestsPanel({ chartVersionId, render, keep }: { chartVersionId: string; render?: string; keep: Record<string, string | undefined> }) {
  const [clusters, deps] = await Promise.all([api().clusters.list(), api().rendering.dependencies({ chartVersionId }).catch(() => null)]);
  const clusterId = render && render !== "defaults" && clusters.some((c) => c.id === render) ? render : undefined;
  let result: RenderedManifests | null = null;
  let failure: string | null = null;
  if (render) {
    try {
      result = await api().rendering.manifests({ chartVersionId, clusterId });
    } catch (err) {
      failure = errorMessage(err);
    }
  }
  const byKind = new Map<string, RenderedObject[]>();
  for (const m of result?.manifests ?? []) byKind.set(m.kind, [...(byKind.get(m.kind) ?? []), m]);

  return (
    <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
      <Panel title="Rendered manifests" action={<span className="text-xs text-muted">default values · sandboxed renderer</span>}>
        <div className="space-y-3">
          <form method="get" className="flex flex-wrap items-center gap-2">
            {Object.entries(keep).map(([k, v]) => v && <input key={k} type="hidden" name={k} value={v} />)}
            <label htmlFor="render" className="text-muted">
              Against
            </label>
            <select id="render" name="render" defaultValue={clusterId ?? "defaults"} className={inputClass.replace("w-full", "w-auto")}>
              <option value="defaults">helm defaults (no cluster)</option>
              {clusters.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {c.kubeVersion ? ` (${c.kubeVersion})` : ""}
                </option>
              ))}
            </select>
            <button type="submit" className="inline-flex min-h-10 items-center rounded-md border border-line-strong px-3.5 font-medium hover:bg-hover">
              Render
            </button>
          </form>
          {failure && <p className="text-break">{failure}</p>}
          {result?.status === "not_configured" && <p className="text-muted">{result.message ?? "Rendering is not configured."}</p>}
          {result?.status === "failed" && (
            <div>
              <p className="text-break">{result.message}</p>
              {result.errors.map((e) => (
                <pre key={e} className="mt-1 whitespace-pre-wrap font-mono text-xs text-muted">
                  {e}
                </pre>
              ))}
            </div>
          )}
          {result?.status === "ok" && (
            <div>
              <p className="text-xs text-muted">
                {plural(result.manifests.length, "object")}{result.cluster ? ` for ${result.cluster.name}` : ""}
                {result.cached ? " · cached" : ""}
              </p>
              <ul className="mt-2 space-y-2">
                {[...byKind].map(([kind, list]) => (
                  <li key={kind}>
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{kind}</span>
                      <Badge>{list.length}</Badge>
                      <span className="font-mono text-xs text-muted">{list[0]!.apiVersion}</span>
                    </div>
                    <ul className="ml-3 font-mono text-xs text-fg-2">
                      {list.map((m) => (
                        <li key={`${m.namespace}/${m.name}`}>{m.namespace ? `${m.namespace}/${m.name}` : m.name}</li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {!render && <p className="text-xs text-muted">Pick a cluster to render against its Kubernetes version and served APIs.</p>}
        </div>
      </Panel>
      <Panel title="Chart dependencies">{deps ? <DependencyList deps={deps} /> : <p className="text-muted">Couldn&apos;t load dependencies.</p>}</Panel>
    </div>
  );
}
