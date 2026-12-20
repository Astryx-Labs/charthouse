"use client";

import type { Draft, DraftChanges, DraftRender, LintProblem } from "@charthouse/contracts";
import type { OnMount } from "@monaco-editor/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useConfirm } from "@/components/confirm-dialog";
import { defineThemes, Editor, useDarkMode } from "@/components/monaco";
import { Tooltip } from "@/components/tooltip";

import { deleteFile, discard, lintAndChanges, publish, renderDraft, saveFile } from "../../authoring-actions";
import { DraftPreview, type PreviewCluster, type PreviewTarget } from "./draft-preview";

type FileState = { path: string; role: string; content: string; saved: string };
type Bump = "patch" | "minor" | "major";
type MonacoEditor = Parameters<OnMount>[0];

const AUTOSAVE_MS = 1200;
/** The Preview tab's key in the tab strip (never a file path). */
const PREVIEW = "\u0000preview";
const SOURCE_LABEL: Record<NonNullable<LintProblem["source"]>, string> = { schema: "values schema", helm: "helm lint" };

/** helm lint findings and values-layer schema errors from the last draft render, for the Problems list. */
function renderProblems(r: DraftRender): LintProblem[] {
  const lint = r.lint.messages
    .filter((m) => m.severity !== "info")
    .map((m): LintProblem => ({ path: m.path || "Chart.yaml", severity: m.severity === "error" ? "error" : "warning", message: m.message, ...(m.line ? { line: m.line } : {}), source: "helm" }));
  // values.yaml schema errors are already in lint; a layer's only matter for the cluster it applies to (its rollouts are held), so they warn.
  const layers = r.schema
    .filter((p) => p.source !== "values.yaml")
    .map((p): LintProblem => ({ path: p.source, severity: "warning", message: `${p.path}: ${p.message}${r.cluster ? ` (with ${r.cluster.name}'s values; rollouts there would be held)` : ""}`, source: "schema" }));
  return [...lint, ...layers];
}

function languageFor(path: string): string {
  if (path.endsWith(".json")) return "json";
  if (path.endsWith(".md")) return "markdown";
  if (path.endsWith(".txt")) return "plaintext";
  return "yaml"; // Chart.yaml, values.yaml, templates (Go templates over YAML), .tpl helpers
}

function bump(version: string, kind: Bump): string {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!m) return version;
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return kind === "major" ? `${maj + 1}.0.0` : kind === "minor" ? `${maj}.${min + 1}.0` : `${maj}.${min}.${pat + 1}`;
}

type TreeNode = { name: string; path: string; children: TreeNode[]; file?: FileState };

function buildTree(files: FileState[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", children: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let node = root;
    parts.forEach((part, i) => {
      const path = parts.slice(0, i + 1).join("/");
      let child = node.children.find((c) => c.name === part && !!c.file === (i === parts.length - 1));
      if (!child) {
        child = { name: part, path, children: [], file: i === parts.length - 1 ? f : undefined };
        node.children.push(child);
      }
      node = child;
    });
  }
  const sort = (n: TreeNode) => {
    n.children.sort((a, b) => (!!a.file === !!b.file ? a.name.localeCompare(b.name) : a.file ? 1 : -1));
    n.children.forEach(sort);
  };
  sort(root);
  return root.children;
}

export function ChartEditor({ draft, clusters = [] }: { draft: Draft; clusters?: PreviewCluster[] }) {
  const router = useRouter();
  const dark = useDarkMode();
  const { ask, askText, dialog } = useConfirm();
  const [files, setFiles] = useState<Map<string, FileState>>(() => new Map(draft.files.map((f) => [f.path, { ...f, saved: f.content }])));
  const firstFile = draft.files.find((f) => f.path === "values.yaml")?.path ?? draft.files[0]?.path ?? "";
  const [tabs, setTabs] = useState<string[]>(firstFile ? [firstFile] : []);
  const [active, setActive] = useState(firstFile);
  const [problems, setProblems] = useState<LintProblem[]>([]);
  const [changes, setChanges] = useState<DraftChanges | null>(null);
  const [panel, setPanel] = useState<"problems" | "changes">("problems");
  const [sidebar, setSidebar] = useState<"explorer" | "versions">("explorer");
  const [status, setStatus] = useState<string>("All changes saved");
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  const [publishOpen, setPublishOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [published, setPublished] = useState<{ chartVersionId: string; version: string; notes: string[] } | null>(null);
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget>({ clusterId: null, kubeVersion: "" });
  const [render, setRender] = useState<DraftRender | null>(null);
  const [rendering, setRendering] = useState(false);
  const [renderStale, setRenderStale] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const editorRef = useRef<MonacoEditor | null>(null);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const filesRef = useRef(files);
  filesRef.current = files;

  const refreshChecks = useCallback(async () => {
    const r = await lintAndChanges(draft.draftId);
    if (r.ok) {
      setProblems(r.value.problems);
      setChanges(r.value.changes);
    }
  }, [draft.draftId]);

  useEffect(() => {
    void refreshChecks();
  }, [refreshChecks]);

  const save = useCallback(
    async (path: string) => {
      const f = filesRef.current.get(path);
      if (!f || f.content === f.saved) return;
      const content = f.content;
      setStatus(`Saving ${path}…`);
      const r = await saveFile(draft.draftId, path, content);
      if (!r.ok) {
        setStatus("Save failed");
        setError(`${path}: ${r.message}`);
        return;
      }
      setError(null);
      setFiles((prev) => {
        const next = new Map(prev);
        const cur = next.get(path);
        if (cur) next.set(path, { ...cur, saved: content });
        return next;
      });
      setStatus("All changes saved");
      setRenderStale(true);
      void refreshChecks();
    },
    [draft.draftId, refreshChecks],
  );

  const onChange = (value: string | undefined) => {
    if (!active) return;
    setFiles((prev) => {
      const next = new Map(prev);
      const cur = next.get(active);
      if (cur) next.set(active, { ...cur, content: value ?? "" });
      return next;
    });
    setStatus("Unsaved changes");
    const t = timers.current.get(active);
    if (t) clearTimeout(t);
    const path = active;
    timers.current.set(
      path,
      setTimeout(() => void save(path), AUTOSAVE_MS),
    );
  };

  const openPreview = () => {
    setActive(PREVIEW);
    setTabs((t) => (t.includes(PREVIEW) ? t : [...t, PREVIEW]));
  };

  async function doRender() {
    setRendering(true);
    setRenderError(null);
    const r = await renderDraft(draft.draftId, previewTarget.clusterId ? { clusterId: previewTarget.clusterId } : previewTarget.kubeVersion.trim() ? { kubeVersion: previewTarget.kubeVersion.trim() } : {});
    setRendering(false);
    if (!r.ok) return setRenderError(r.message);
    setRender(r.value);
    setRenderStale(false);
  }

  const open = (path: string, line?: number) => {
    setActive(path);
    setTabs((t) => (t.includes(path) ? t : [...t, path]));
    if (line) {
      setTimeout(() => {
        editorRef.current?.revealLineInCenter(line);
        editorRef.current?.setPosition({ lineNumber: line, column: 1 });
        editorRef.current?.focus();
      }, 50);
    }
  };

  const close = (path: string) => {
    setTabs((t) => {
      const next = t.filter((p) => p !== path);
      if (active === path) setActive(next.at(-1) ?? "");
      return next;
    });
  };

  const onMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      const path = activeRef.current;
      const t = timers.current.get(path);
      if (t) clearTimeout(t);
      void save(path);
    });
    editor.onDidChangeCursorPosition((e) => setCursor({ line: e.position.lineNumber, col: e.position.column }));
  };
  const activeRef = useRef(active);
  activeRef.current = active;

  async function addFile() {
    const path = (await askText({ title: "New file", label: "Path", placeholder: "templates/configmap.yaml", confirmLabel: "Create file" }))?.trim();
    if (!path) return;
    if (files.has(path)) return open(path);
    const r = await saveFile(draft.draftId, path, "");
    if (!r.ok) return setError(r.message);
    setFiles((prev) => new Map(prev).set(path, { path, role: path.startsWith("templates/") ? "template" : "other", content: "", saved: "" }));
    open(path);
    void refreshChecks();
  }

  async function removeFile(path: string) {
    if (!(await ask({ body: `Delete ${path} from the draft?`, confirmLabel: "Delete file", danger: true }))) return;
    const r = await deleteFile(draft.draftId, path);
    if (!r.ok) return setError(r.message);
    setFiles((prev) => {
      const next = new Map(prev);
      next.delete(path);
      return next;
    });
    close(path);
    void refreshChecks();
  }

  const dirty = [...files.values()].filter((f) => f.content !== f.saved);
  // Problems: Charthouse's lint (schema included) plus, while it's fresh, the last render's helm lint.
  const allProblems = useMemo(() => [...problems, ...(render && !renderStale ? renderProblems(render) : [])], [problems, render, renderStale]);
  const errors = allProblems.filter((p) => p.severity === "error");
  const warnings = allProblems.filter((p) => p.severity === "warning");
  const helmErrors = errors.filter((p) => p.source === "helm");
  const problemsByPath = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of allProblems) m.set(p.path, (m.get(p.path) ?? 0) + 1);
    return m;
  }, [allProblems]);

  async function doPublish(kind: Bump) {
    setBusy(true);
    const r = await publish(draft.chartId, draft.draftId, kind);
    setBusy(false);
    setPublishOpen(false);
    if (!r.ok) {
      setError(r.problems?.length ? `${r.message}: ${r.problems.map((p) => `${p.field} ${p.message}`).join("; ")}` : r.message);
      return;
    }
    // Something wasn't checked (no renderer, or it was down): say so before leaving the editor.
    if (r.value.notes.length) return setPublished(r.value);
    router.push(`/charts/${draft.chartId}/versions/${r.value.chartVersionId}`);
  }

  async function doDiscard() {
    const body = draft.history.length ? "Discard this draft? Published versions are kept." : "Discard this draft? The chart has never been published, so it goes away too.";
    if (!(await ask({ body, confirmLabel: "Discard draft", danger: true }))) return;
    const r = await discard(draft.chartId, draft.draftId);
    if (!r.ok) return setError(r.message);
    router.push(r.value.chartDeleted ? "/charts" : `/charts/${draft.chartId}`);
  }

  const current = active ? files.get(active) : undefined;
  const base = changes?.comparedTo ?? null;
  const nothingToPublish = !!base && changes !== null && !changes.suggestedBump;
  const options: { kind: Bump; version: string }[] = base ? (["patch", "minor", "major"] as Bump[]).map((k) => ({ kind: k, version: bump(base, k) })) : [{ kind: "minor", version: "0.1.0" }];

  return (
    <div className="flex h-[calc(100dvh-3.75rem)] flex-col bg-ink text-[13px]">
      {dialog}
      {/* Title bar */}
      <div className="flex flex-wrap items-center gap-3 border-b border-line bg-panel px-3 py-2">
        <Link href={`/charts/${draft.chartId}`} className="font-medium hover:text-brass">
          {draft.chartName}
        </Link>
        <span className="rounded border border-brass/40 bg-brass/10 px-1.5 py-0.5 text-xs text-brass">draft</span>
        <span className="text-muted">{base ? `from ${base}` : "first version"}</span>
        <span className="flex-1" />
        <button type="button" onClick={openPreview} className={`rounded-md border px-2.5 py-1.5 hover:bg-hover ${active === PREVIEW ? "border-line-strong text-fg" : "border-line text-fg-2"}`}>
          Preview
        </button>
        <button type="button" onClick={doDiscard} className="rounded-md px-2.5 py-1.5 text-muted hover:bg-hover hover:text-break">
          Discard draft
        </button>
        <div className="relative">
          <Tooltip label={dirty.length ? "Save first" : helmErrors.length ? "Fix the helm lint errors first" : errors.length ? "Fix the lint errors first" : nothingToPublish ? "No changes since the last published version" : "Publish a new version"} side="bottom">
            {/* The wrapper takes the hover while the button is disabled (pointer-events-none), so the reason still shows. */}
            <span className="inline-flex">
              <button
                type="button"
                onClick={() => setPublishOpen((o) => !o)}
                disabled={dirty.length > 0 || errors.length > 0 || busy || nothingToPublish}
                className="rounded-md bg-accent px-3 py-1.5 font-semibold text-on-accent hover:bg-accent/90 disabled:pointer-events-none disabled:opacity-50"
              >
                {busy ? "Publishing…" : nothingToPublish ? "Nothing to publish" : base ? `Publish ${changes?.nextVersion ?? "…"}` : "Publish 0.1.0"}
              </button>
            </span>
          </Tooltip>
          {publishOpen && (
            <div className="absolute right-0 z-20 mt-1.5 w-80 rounded-lg border border-line bg-panel p-3 shadow-lg">
              <div className="mb-2 font-medium">Publish as</div>
              <div className="flex flex-col gap-1.5">
                {options.map((o) => (
                  <button
                    key={o.kind}
                    type="button"
                    onClick={() => doPublish(o.kind)}
                    className={`flex items-center justify-between rounded-md border px-3 py-2 text-left hover:bg-hover ${changes?.suggestedBump === o.kind ? "border-accent bg-accent/5" : "border-line"}`}
                  >
                    <span className="font-mono">{o.version}</span>
                    <span className="text-xs text-muted">
                      {base ? o.kind : "first version"}
                      {changes?.suggestedBump === o.kind && " · suggested"}
                    </span>
                  </button>
                ))}
              </div>
              {changes && <p className="mt-2 text-xs leading-relaxed text-muted">{changes.reasons.join(" · ")}</p>}
              <p className="mt-2 text-xs text-muted">Publishing runs helm lint and a render with the default values in the sandboxed renderer first; errors stop it. Published versions are immutable; keep editing in a new draft afterwards.</p>
            </div>
          )}
        </div>
      </div>
      {published && (
        <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-warn/40 bg-warn/5 px-3 py-1.5">
          <span>
            Published <span className="font-mono">{published.version}</span>. Not checked: {published.notes.join(" ")}
          </span>
          <Link href={`/charts/${draft.chartId}/versions/${published.chartVersionId}`} className="font-medium text-brass hover:underline">
            Open {published.version}
          </Link>
        </div>
      )}
      {error && (
        <div role="alert" className="flex items-center justify-between border-b border-break/40 bg-break/5 px-3 py-1.5 text-break">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="Dismiss" className="px-2">
            ✕
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* Activity bar */}
        <nav aria-label="Views" className="flex w-12 flex-none flex-col items-center gap-1 border-r border-line bg-panel-2 pt-1.5">
          {(
            [
              ["explorer", "Explorer", "M4 3h7l4 4v10H4z M11 3v4h4"],
              ["versions", "Versions", "M6 5a2 2 0 1 0 0 .01 M6 15a2 2 0 1 0 0 .01 M14 8a2 2 0 1 0 0 .01 M6 7v6 M14 10c0 3-4 3-6.5 4"],
            ] as const
          ).map(([id, label, d]) => (
            <Tooltip key={id} label={label} side="right">
              <button
                type="button"
                aria-label={label}
                onClick={() => setSidebar(id)}
                className={`flex h-11 w-12 items-center justify-center border-l-2 ${sidebar === id ? "border-accent text-fg" : "border-transparent text-muted hover:text-fg"}`}
              >
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                  <path d={d} />
                </svg>
              </button>
            </Tooltip>
          ))}
        </nav>

        {/* Side bar */}
        <aside className="flex w-64 flex-none flex-col overflow-y-auto border-r border-line bg-panel">
          {sidebar === "explorer" ? (
            <>
              <div className="flex items-center justify-between px-3 pt-2.5 pb-1.5">
                <span className="text-[11px] tracking-wider text-muted uppercase">Explorer</span>
                <Tooltip label="New file" side="bottom">
                  <button type="button" onClick={addFile} aria-label="New file" className="rounded px-1.5 text-muted hover:bg-hover hover:text-fg">
                    +
                  </button>
                </Tooltip>
              </div>
              <Tree nodes={buildTree([...files.values()])} depth={0} active={active} onOpen={open} onDelete={removeFile} problems={problemsByPath} />
            </>
          ) : (
            <>
              <div className="px-3 pt-2.5 pb-1.5 text-[11px] tracking-wider text-muted uppercase">Versions</div>
              <ol className="space-y-0.5 px-3 pb-3">
                <li className="flex items-center gap-2 py-1">
                  <span className="size-2.5 rounded-full border-2 border-accent" />
                  <span className="font-mono">draft</span>
                  <span className="text-xs text-muted">{dirty.length ? `${dirty.length} unsaved` : "saved"}</span>
                </li>
                {draft.history.map((h) => (
                  <li key={h.id}>
                    <Link href={`/charts/${draft.chartId}/versions/${h.id}`} className="flex items-center gap-2 py-1 hover:text-brass">
                      <span className="size-2.5 rounded-full bg-safe" />
                      <span className="font-mono">{h.version}</span>
                      <span className="text-xs text-muted">{h.createdAt.slice(0, 10)}</span>
                    </Link>
                  </li>
                ))}
                {draft.history.length === 0 && <li className="py-1 text-xs text-muted">Never published. The first publish is 0.1.0.</li>}
              </ol>
              <p className="mt-auto border-t border-line px-3 py-2.5 text-xs leading-relaxed text-muted">Published versions are immutable. Editing starts from a draft.</p>
            </>
          )}
        </aside>

        {/* Editor group */}
        <section className="flex min-w-0 flex-1 flex-col">
          <div role="tablist" className="flex overflow-x-auto border-b border-line bg-panel-2">
            {tabs.map((p) => {
              if (p === PREVIEW)
                return (
                  <div key={p} className={`group flex items-center border-r border-line ${p === active ? "border-t-2 border-t-accent bg-ink" : "border-t-2 border-t-transparent"}`}>
                    <button type="button" role="tab" aria-selected={p === active} onClick={() => setActive(p)} className={`py-2 pl-3 text-xs ${p === active ? "text-fg" : "text-muted"}`}>
                      Preview{render && !renderStale ? "" : render ? " (stale)" : ""}
                    </button>
                    <button type="button" aria-label="Close preview" onClick={() => close(p)} className="px-2 text-xs text-muted hover:text-fg">
                      ✕
                    </button>
                  </div>
                );
              const f = files.get(p);
              const unsaved = f && f.content !== f.saved;
              return (
                <div key={p} className={`group flex items-center border-r border-line ${p === active ? "border-t-2 border-t-accent bg-ink" : "border-t-2 border-t-transparent"}`}>
                  <button type="button" role="tab" aria-selected={p === active} onClick={() => setActive(p)} className={`py-2 pl-3 font-mono text-xs ${p === active ? "text-fg" : "text-muted"}`}>
                    {p.split("/").at(-1)}
                  </button>
                  <button type="button" aria-label={`Close ${p}`} onClick={() => close(p)} className="px-2 text-xs text-muted hover:text-fg">
                    {unsaved ? "●" : "✕"}
                  </button>
                </div>
              );
            })}
          </div>
          {current && <div className="border-b border-line/60 px-4 py-1 font-mono text-[11.5px] text-muted">{[draft.chartName, ...current.path.split("/")].join(" › ")}</div>}
          <div className="min-h-0 flex-1">
            {active === PREVIEW ? (
              <DraftPreview
                clusters={clusters}
                target={previewTarget}
                onTarget={setPreviewTarget}
                result={render}
                rendering={rendering}
                stale={renderStale}
                error={renderError}
                onRender={doRender}
                onOpenFile={(path, line) => files.has(path) && open(path, line)}
                dark={dark}
              />
            ) : current ? (
              <Editor
                key={current.path}
                path={current.path}
                defaultLanguage={languageFor(current.path)}
                value={current.content}
                onChange={onChange}
                onMount={onMount}
                beforeMount={defineThemes}
                theme={dark ? "charthouse-dark" : "charthouse-light"}
                options={{ minimap: { enabled: true }, fontSize: 13, tabSize: 2, scrollBeyondLastLine: false, automaticLayout: true, renderWhitespace: "boundary" }}
              />
            ) : (
              <div className="p-6 text-muted">Open a file from the explorer.</div>
            )}
          </div>

          {/* Bottom panel */}
          <div className="flex h-48 flex-none flex-col border-t border-line bg-panel-2">
            <div role="tablist" className="flex gap-1 border-b border-line px-3 text-[11px] tracking-wider uppercase">
              <button type="button" role="tab" aria-selected={panel === "problems"} onClick={() => setPanel("problems")} className={`px-2.5 py-2 ${panel === "problems" ? "border-b border-accent text-fg" : "text-muted"}`}>
                Problems {allProblems.length > 0 && <span className="ml-1 rounded-full bg-line px-1.5">{allProblems.length}</span>}
              </button>
              <button type="button" role="tab" aria-selected={panel === "changes"} onClick={() => setPanel("changes")} className={`px-2.5 py-2 ${panel === "changes" ? "border-b border-accent text-fg" : "text-muted"}`}>
                Changes {base && `vs ${base}`}
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
              {panel === "problems" ? (
                <>
                {allProblems.length === 0 ? (
                  <p className="text-muted">No problems. Chart.yaml, values (against values.schema.json) and templates check out.</p>
                ) : (
                  <ul className="space-y-1">
                    {allProblems.map((p, i) => (
                      <li key={i}>
                        <button type="button" onClick={() => files.has(p.path) && open(p.path, p.line)} className="flex w-full items-baseline gap-2 text-left hover:text-fg">
                          <span className={p.severity === "error" ? "text-break" : "text-warn"}>{p.severity === "error" ? "✕" : "▲"}</span>
                          <span className="whitespace-pre-wrap">{p.message}</span>
                          <span className="font-mono text-xs text-muted">
                            {p.path}
                            {p.line ? `:${p.line}` : ""}
                          </span>
                          {p.source && <span className="rounded border border-line px-1 text-[10.5px] text-muted">{SOURCE_LABEL[p.source]}</span>}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <p className="mt-2 text-xs text-muted">
                  {!render ? (
                    <>
                      helm lint runs when you render the draft.{" "}
                      <button type="button" onClick={openPreview} className="text-brass hover:underline">
                        Open Preview
                      </button>
                    </>
                  ) : renderStale ? (
                    <>
                      helm lint results are hidden: the draft changed since the last render.{" "}
                      <button type="button" onClick={() => { openPreview(); void doRender(); }} className="text-brass hover:underline">
                        Render again
                      </button>
                    </>
                  ) : render.lint.status === "ok" ? (
                    `helm lint ran with ${render.cluster ? `${render.cluster.name}'s values` : "the chart's defaults"}.`
                  ) : render.lint.status === "not_configured" ? (
                    "helm lint needs the sandboxed renderer, which isn't configured: publish will skip it."
                  ) : (
                    `helm lint couldn't run: ${render.lint.errors.join("; ")}`
                  )}
                </p>
                </>
              ) : changes ? (
                <div className="space-y-2">
                  <p>
                    {changes.suggestedBump ? (
                      <>
                        Suggested <span className="font-semibold">{changes.suggestedBump}</span> → <span className="font-mono">{changes.nextVersion}</span>
                      </>
                    ) : changes.comparedTo ? (
                      "No changes yet."
                    ) : (
                      "First version: publishes as 0.1.0."
                    )}
                  </p>
                  <ul className="list-disc space-y-0.5 pl-5 text-muted">
                    {changes.reasons.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                  {(["added", "removed", "changed"] as const).map((k) =>
                    changes.files[k].length ? (
                      <p key={k} className="font-mono text-xs">
                        <span className={k === "added" ? "text-safe" : k === "removed" ? "text-break" : "text-warn"}>{k}</span>: {changes.files[k].join(", ")}
                      </p>
                    ) : null,
                  )}
                </div>
              ) : (
                <p className="text-muted">Checking…</p>
              )}
            </div>
          </div>
        </section>
      </div>

      {/* Status bar */}
      <footer className="flex flex-wrap items-center gap-4 border-t border-line bg-panel px-3 py-1 text-xs text-fg-2">
        <span className="font-mono">⎇ draft{base ? ` ← ${base}` : ""}</span>
        <span className={errors.length ? "text-break" : ""}>✕ {errors.length}</span>
        <span className={warnings.length ? "text-warn" : ""}>▲ {warnings.length}</span>
        <span className="flex-1" />
        {current && (
          <>
            <span>
              Ln {cursor.line}, Col {cursor.col}
            </span>
            <span>Spaces: 2</span>
            <span>{languageFor(current.path) === "yaml" ? (current.role === "template" || current.role === "helper" ? "YAML · Helm template" : "YAML") : languageFor(current.path)}</span>
          </>
        )}
        <span>{status}</span>
      </footer>
    </div>
  );
}

function Tree({
  nodes,
  depth,
  active,
  onOpen,
  onDelete,
  problems,
}: {
  nodes: TreeNode[];
  depth: number;
  active: string;
  onOpen: (p: string) => void;
  onDelete: (p: string) => void;
  problems: Map<string, number>;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  return (
    <ul className="font-mono text-xs">
      {nodes.map((n) =>
        n.file ? (
          <li key={n.path} className="group flex items-center">
            <button
              type="button"
              onClick={() => onOpen(n.path)}
              style={{ paddingLeft: `${0.75 + depth * 0.9}rem` }}
              className={`flex min-w-0 flex-1 items-center justify-between gap-2 py-1 pr-2 text-left ${active === n.path ? "bg-hover text-fg" : "text-fg-2 hover:bg-hover"}`}
            >
              <span className="truncate">{n.name}</span>
              <span className="flex items-center gap-1.5">
                {problems.get(n.path) ? <span className="text-break">{problems.get(n.path)}</span> : null}
                {n.file.content !== n.file.saved && <span className="text-warn">M</span>}
              </span>
            </button>
            {n.path !== "Chart.yaml" && n.path !== "values.yaml" && (
              <button type="button" aria-label={`Delete ${n.path}`} onClick={() => onDelete(n.path)} className="hidden px-2 text-muted group-hover:block hover:text-break">
                ✕
              </button>
            )}
          </li>
        ) : (
          <li key={n.path}>
            <button
              type="button"
              onClick={() => setCollapsed((c) => {
                const next = new Set(c);
                if (next.has(n.path)) next.delete(n.path);
                else next.add(n.path);
                return next;
              })}
              style={{ paddingLeft: `${0.75 + depth * 0.9}rem` }}
              className="w-full py-1 text-left text-muted hover:text-fg"
            >
              {collapsed.has(n.path) ? "▸" : "▾"} {n.name}
            </button>
            {!collapsed.has(n.path) && <Tree nodes={n.children} depth={depth + 1} active={active} onOpen={onOpen} onDelete={onDelete} problems={problems} />}
          </li>
        ),
      )}
    </ul>
  );
}
