"use client";

import type { DraftRender } from "@charthouse/contracts";
import { useMemo, useState, type ReactNode } from "react";

import { defineThemes, Editor } from "@/components/monaco";

export type PreviewCluster = { id: string; name: string; environment: string | null; kubeVersion: string | null };
export type PreviewTarget = { clusterId: string | null; kubeVersion: string };

const KUBE_VERSION = /^v?\d+\.\d+(\.\d+)?$/;
const SEVERITY_TONE: Record<string, string> = { critical: "text-break", high: "text-break", medium: "text-warn", low: "text-muted" };
const docKey = (d: { kind: string; namespace: string | null; name: string }) => `${d.kind}/${d.namespace ?? ""}/${d.name}`;
/** "vara-web/templates/deployment.yaml" → "templates/deployment.yaml" (the draft file). */
const draftPath = (source: string | null) => source?.replace(/^[^/]+\//, "") ?? null;

/**
 * The draft rendered by the sandboxed renderer: pick the values (the chart's defaults, or a cluster's
 * values layers and Capabilities), render, then browse the documents (YAML, read-only) and what the
 * checks found. helm lint and values-schema findings also go to the editor's Problems list.
 */
export function DraftPreview({
  clusters,
  target,
  onTarget,
  result,
  rendering,
  stale,
  error,
  onRender,
  onOpenFile,
  dark,
}: {
  clusters: PreviewCluster[];
  target: PreviewTarget;
  onTarget: (t: PreviewTarget) => void;
  result: DraftRender | null;
  rendering: boolean;
  stale: boolean;
  error: string | null;
  onRender: () => void;
  onOpenFile: (path: string, line?: number) => void;
  dark: boolean;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const kubeInvalid = !target.clusterId && target.kubeVersion.trim() !== "" && !KUBE_VERSION.test(target.kubeVersion.trim());
  const docs = result?.documents ?? [];
  const current = docs.find((d) => docKey(d) === selected) ?? docs[0] ?? null;
  const findingsByDoc = useMemo(() => {
    const m = new Map<string, number>();
    for (const x of [...(result?.misconfigurations ?? []).map((f) => f.object), ...(result?.removedApis ?? [])]) m.set(docKey(x), (m.get(docKey(x)) ?? 0) + 1);
    return m;
  }, [result]);
  const lintErrors = result?.lint.messages.filter((m) => m.severity === "error").length ?? 0;
  const lintWarnings = result?.lint.messages.filter((m) => m.severity === "warning").length ?? 0;
  const removedNow = result?.removedApis.filter((r) => r.removed) ?? [];
  const currentFindings = current ? (result?.misconfigurations ?? []).filter((m) => docKey(m.object) === docKey(current)) : [];

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Target */}
      <form
        className="flex flex-wrap items-end gap-3 border-b border-line bg-panel px-4 py-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (!kubeInvalid) onRender();
        }}
      >
        <label className="flex flex-col gap-1">
          <span className="text-[11px] tracking-wider text-muted uppercase">Values and Capabilities</span>
          <select
            value={target.clusterId ?? ""}
            onChange={(e) => onTarget({ ...target, clusterId: e.target.value || null })}
            className="rounded-md border border-line bg-ink px-2 py-1.5 text-[13px] focus:border-line-strong focus:outline-none"
          >
            <option value="">Chart defaults (values.yaml)</option>
            {clusters.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.environment ? ` · ${c.environment}` : ""}
                {c.kubeVersion ? ` · ${c.kubeVersion}` : ""}
              </option>
            ))}
          </select>
        </label>
        {!target.clusterId && (
          <label className="flex flex-col gap-1">
            <span className="text-[11px] tracking-wider text-muted uppercase">Kubernetes version</span>
            <input
              value={target.kubeVersion}
              onChange={(e) => onTarget({ ...target, kubeVersion: e.target.value })}
              placeholder="helm's default"
              aria-invalid={kubeInvalid}
              className={`w-32 rounded-md border bg-ink px-2 py-1.5 font-mono text-[12.5px] focus:outline-none ${kubeInvalid ? "border-break" : "border-line focus:border-line-strong"}`}
            />
          </label>
        )}
        <button type="submit" disabled={rendering || kubeInvalid} className="rounded-md bg-accent px-3 py-1.5 font-semibold text-on-accent hover:bg-accent/90 disabled:opacity-50">
          {rendering ? "Rendering…" : result ? "Render again" : "Render"}
        </button>
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted">
          {target.clusterId
            ? "The cluster's values layers merged over values.yaml, with its Kubernetes version and API resources, as a rollout plan renders it."
            : "values.yaml as it is, with helm's default Capabilities or the Kubernetes version you enter (for removed-API checks)."}{" "}
          Rendered in the sandbox; nothing is stored.
        </p>
      </form>

      {error && <div role="alert" className="border-b border-break/40 bg-break/5 px-4 py-2 text-break">{error}</div>}
      {stale && result && <div className="border-b border-warn/40 bg-warn/5 px-4 py-1.5 text-xs text-warn">The draft changed since this render. Render again to refresh it and the helm lint results.</div>}

      {!result ? (
        <div className="max-w-xl space-y-2 p-6 text-muted">
          <p>Render the draft to see the manifests Helm would produce, before you publish.</p>
          <p className="text-xs leading-relaxed">The render also runs helm lint, validates the values against values.schema.json (each values layer, for a cluster), and checks the result for misconfigurations and APIs the Kubernetes version removed. Publishing runs helm lint and a render with the defaults again as a final gate.</p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          {/* Documents and checks */}
          <aside className="flex w-80 flex-none flex-col overflow-y-auto border-r border-line bg-panel">
            <div className="space-y-1 border-b border-line px-3 py-2.5 text-xs">
              <div className="font-mono">
                {result.release.name} <span className="text-muted">in</span> {result.release.namespace} <span className="text-muted">·</span> {result.version}
              </div>
              <div className="text-muted">
                Kubernetes {result.capabilities.kubeVersion ?? "helm default"}
                {result.capabilities.apiVersions ? ` · ${result.capabilities.apiVersions} API versions` : ""}
              </div>
              <div className="text-muted">Values: {result.valuesSources.join(" → ")}</div>
            </div>

            {result.status !== "ok" && (
              <div className={`border-b border-line px-3 py-2.5 text-xs ${result.status === "not_configured" ? "text-muted" : "text-break"}`}>
                <p className="font-medium">{result.message}</p>
                {result.errors.map((e, i) => (
                  <pre key={i} className="mt-1 font-mono text-[11px] break-words whitespace-pre-wrap">
                    {e}
                  </pre>
                ))}
              </div>
            )}
            {result.status === "ok" && result.errors.length > 0 && <p className="border-b border-line px-3 py-2 text-xs text-warn">{result.errors.join(" ")}</p>}

            {docs.length > 0 && (
              <section aria-label="Rendered documents">
                <h3 className="px-3 pt-2.5 pb-1 text-[11px] tracking-wider text-muted uppercase">Documents · {docs.length}</h3>
                <ul className="pb-2">
                  {docs.map((d) => {
                    const key = docKey(d);
                    const active = current && docKey(current) === key;
                    return (
                      <li key={key}>
                        <button type="button" onClick={() => setSelected(key)} aria-current={active ? "true" : undefined} className={`flex w-full items-baseline justify-between gap-2 px-3 py-1 text-left ${active ? "bg-hover text-fg" : "text-fg-2 hover:bg-hover"}`}>
                          <span className="min-w-0 truncate">
                            <span className="text-muted">{d.kind}</span> <span className="font-mono text-xs">{d.name}</span>
                          </span>
                          {findingsByDoc.get(key) ? <span className="flex-none text-xs text-warn">{findingsByDoc.get(key)}</span> : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}

            <section aria-label="Checks" className="space-y-3 border-t border-line px-3 py-2.5 text-xs">
              <Check title="helm lint" status={result.lint.status === "not_configured" ? "not run" : result.lint.status === "failed" ? "couldn't run" : lintErrors ? `${lintErrors} error${lintErrors === 1 ? "" : "s"}` : lintWarnings ? `${lintWarnings} warning${lintWarnings === 1 ? "" : "s"}` : "passed"} tone={lintErrors || result.lint.status === "failed" ? "text-break" : lintWarnings ? "text-warn" : "text-safe"}>
                {result.lint.errors.map((e, i) => (
                  <li key={i} className="text-muted">{e}</li>
                ))}
                {result.lint.messages.map((m, i) => (
                  <li key={i}>
                    <button type="button" onClick={() => m.path && onOpenFile(m.path, m.line ?? undefined)} className="text-left hover:text-fg">
                      <span className={m.severity === "error" ? "text-break" : m.severity === "warning" ? "text-warn" : "text-muted"}>{m.severity}</span> <span className="font-mono text-muted">{m.path}{m.line ? `:${m.line}` : ""}</span> <span className="whitespace-pre-wrap">{m.message}</span>
                    </button>
                  </li>
                ))}
              </Check>
              <Check title="Values schema" status={result.schema.length ? `${result.schema.length} error${result.schema.length === 1 ? "" : "s"}` : "passed"} tone={result.schema.length ? "text-break" : "text-safe"}>
                {result.schema.map((p, i) => (
                  <li key={i}>
                    <button type="button" onClick={() => p.source === "values.yaml" && onOpenFile("values.yaml", p.line ?? undefined)} className="text-left hover:text-fg">
                      <span className="text-muted">{p.source}</span> <span className="font-mono">{p.path}</span>: {p.message}
                    </button>
                  </li>
                ))}
              </Check>
              <Check title="Removed APIs" status={result.status !== "ok" ? "not run" : removedNow.length ? `${removedNow.length} removed in ${result.capabilities.kubeVersion}` : result.removedApis.length ? `${result.removedApis.length} deprecated` : "none"} tone={removedNow.length ? "text-break" : result.removedApis.length ? "text-warn" : "text-safe"}>
                {result.removedApis.map((r, i) => (
                  <li key={i}>
                    {r.kind} <span className="font-mono">{r.name}</span>: {r.apiVersion} {r.removed ? "is removed" : "goes away"} in {r.removedIn}
                    {r.replacement ? `; use ${r.replacement}` : ""}
                  </li>
                ))}
                {result.unservedApis.map((o, i) => (
                  <li key={`u${i}`}>
                    {o.kind} <span className="font-mono">{o.name}</span>: the cluster doesn't serve {o.apiVersion}
                  </li>
                ))}
              </Check>
              <Check title="Misconfigurations" status={result.status !== "ok" ? "not run" : result.misconfigurations.length ? String(result.misconfigurations.length) : "none"} tone={result.misconfigurations.some((m) => m.severity === "critical" || m.severity === "high") ? "text-break" : result.misconfigurations.length ? "text-warn" : "text-safe"}>
                {result.misconfigurations.map((m, i) => (
                  <li key={i}>
                    <span className={SEVERITY_TONE[m.severity]}>{m.severity}</span> {m.message} <span className="text-muted">({m.object.kind} {m.object.name})</span>
                  </li>
                ))}
              </Check>
            </section>
          </aside>

          {/* YAML of the selected document */}
          <section className="flex min-w-0 flex-1 flex-col" aria-label="Document YAML">
            {current ? (
              <>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line/60 px-4 py-1.5 text-xs">
                  <span className="font-mono">
                    {current.apiVersion} {current.kind} {current.namespace ? `${current.namespace}/` : ""}
                    {current.name}
                  </span>
                  {draftPath(current.source) && (
                    <button type="button" onClick={() => onOpenFile(draftPath(current.source)!)} className="font-mono text-brass hover:underline">
                      {draftPath(current.source)}
                    </button>
                  )}
                  {current.redacted && <span className="text-muted">Secret values are shown as digests</span>}
                </div>
                {currentFindings.length > 0 && (
                  <ul className="space-y-0.5 border-b border-line/60 px-4 py-1.5 text-xs">
                    {currentFindings.map((m, i) => (
                      <li key={i}>
                        <span className={SEVERITY_TONE[m.severity]}>{m.severity}</span> {m.message}. <span className="text-muted">Fix: {m.fix}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="min-h-0 flex-1">
                  <Editor
                    key={docKey(current)}
                    path={`preview/${docKey(current)}.yaml`}
                    defaultLanguage="yaml"
                    value={current.yaml}
                    beforeMount={defineThemes}
                    theme={dark ? "charthouse-dark" : "charthouse-light"}
                    options={{ readOnly: true, domReadOnly: true, minimap: { enabled: false }, fontSize: 13, tabSize: 2, scrollBeyondLastLine: false, automaticLayout: true }}
                  />
                </div>
              </>
            ) : (
              <div className="p-6 text-muted">{result.status === "ok" ? "The chart rendered no objects with these values." : "Nothing rendered."}</div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

function Check({ title, status, tone, children }: { title: string; status: string; tone: string; children: ReactNode }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-[11px] tracking-wider text-muted uppercase">{title}</h3>
        <span className={tone}>{status}</span>
      </div>
      <ul className="mt-1 space-y-1 leading-relaxed">{children}</ul>
    </div>
  );
}
