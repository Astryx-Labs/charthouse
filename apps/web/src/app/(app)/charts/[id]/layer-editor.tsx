"use client";

import type { Values } from "@charthouse/core/values";
import type { BeforeMount, OnMount } from "@monaco-editor/react";
import type { editor, Position } from "monaco-editor";
import { useEffect, useMemo, useRef, useState } from "react";

import { defineThemes, Editor, useDarkMode } from "@/components/monaco";
import { compileSchema, getIn, lintLayer, pathAtLine, preview, schemaDescription, type Problem } from "@/lib/values-lint";

type Monaco = Parameters<BeforeMount>[0];
type CodeEditor = Parameters<OnMount>[0];

/** What completions and hovers know, per editor model (one per layer on the page). */
const contexts = new Map<string, { defaults: Values; schemaJson: string | null }>();
let providersRegistered = false;

function registerProviders(monaco: Monaco) {
  if (providersRegistered) return;
  providersRegistered = true;

  // Keys of the chart's values at the cursor's indentation path, minus keys already set there.
  monaco.languages.registerCompletionItemProvider("yaml", {
    triggerCharacters: ["\n", " "],
    provideCompletionItems(model: editor.ITextModel, position: Position) {
      const ctx = contexts.get(model.uri.toString());
      if (!ctx) return { suggestions: [] };
      const lines = model.getLinesContent();
      const before = (lines[position.lineNumber - 1] ?? "").slice(0, position.column - 1);
      if (before.includes(":")) return { suggestions: [] }; // typing a value, not a key
      const { parent, indent } = pathAtLine(lines, position.lineNumber);
      const level = getIn(ctx.defaults, parent);
      if (!level || typeof level !== "object" || Array.isArray(level)) return { suggestions: [] };
      // Siblings already present at this indentation under the same parent.
      const present = new Set<string>();
      for (let i = 0; i < lines.length; i++) {
        if (i === position.lineNumber - 1) continue;
        const l = lines[i]!;
        if (l.length - l.trimStart().length !== indent) continue;
        if (pathAtLine(lines, i + 1).parent.join(".") !== parent.join(".")) continue;
        const m = /^\s*([^:#\s][^:#]*?):/.exec(l);
        if (m) present.add(m[1]!.trim());
      }
      const word = model.getWordUntilPosition(position);
      const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
      return {
        suggestions: Object.entries(level as Record<string, unknown>)
          .filter(([k]) => !present.has(k))
          .map(([k, v]) => {
            const isMapValue = !!v && typeof v === "object" && !Array.isArray(v);
            const desc = schemaDescription(ctx.schemaJson, [...parent, k]);
            return {
              label: k,
              kind: isMapValue ? monaco.languages.CompletionItemKind.Module : monaco.languages.CompletionItemKind.Property,
              detail: `default: ${preview(v)}`,
              documentation: desc ?? undefined,
              insertText: isMapValue ? `${k}:\n${" ".repeat(indent + 2)}` : `${k}: `,
              range,
              command: isMapValue ? { id: "editor.action.triggerSuggest", title: "" } : undefined,
            };
          }),
      };
    },
  });

  // Hover a key: its default and the schema's description.
  monaco.languages.registerHoverProvider("yaml", {
    provideHover(model: editor.ITextModel, position: Position) {
      const ctx = contexts.get(model.uri.toString());
      if (!ctx) return null;
      const line = model.getLineContent(position.lineNumber);
      const m = /^(\s*)(?:-\s+)?([^:#\s][^:#]*?):/.exec(line);
      if (!m) return null;
      const start = m[1]!.length + 1;
      const key = m[2]!.trim();
      if (position.column < start || position.column > start + key.length + 1) return null;
      const path = [...pathAtLine(model.getLinesContent(), position.lineNumber).parent, key];
      const def = getIn(ctx.defaults, path);
      const desc = schemaDescription(ctx.schemaJson, path);
      return {
        range: { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: start, endColumn: start + key.length },
        contents: [
          { value: `**${path.join(".")}**` },
          ...(desc ? [{ value: desc }] : []),
          { value: def === undefined ? "_Not in the chart's values.yaml_" : `Chart default:\n\n\`\`\`yaml\n${typeof def === "object" && def ? JSON.stringify(def, null, 2) : String(def)}\n\`\`\`` },
        ],
      };
    },
  });
}

/**
 * A Monaco editor for one values layer: YAML highlighting, 2-space tabs,
 * completions from the chart's values, hovers with defaults, and live
 * problems (syntax, typos, types, credentials, values.schema.json).
 */
export function LayerValuesEditor({
  id,
  value,
  onChange,
  onSave,
  defaults,
  schemaJson,
  readOnly,
  onProblems,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  onSave?: () => void;
  defaults: Values;
  schemaJson: string | null;
  readOnly?: boolean;
  onProblems?: (p: Problem[]) => void;
}) {
  const dark = useDarkMode();
  const editorRef = useRef<CodeEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const validate = useMemo(() => compileSchema(schemaJson), [schemaJson]);
  const path = `values-layer-${id}.yaml`;
  const [height, setHeight] = useState(() => Math.min(420, Math.max(140, value.split("\n").length * 19 + 24)));

  // Lint on every change (debounced) and show markers in the editor.
  useEffect(() => {
    const t = setTimeout(() => {
      const { problems } = lintLayer(value, defaults, validate);
      onProblems?.(problems);
      const monaco = monacoRef.current;
      const model = editorRef.current?.getModel();
      if (monaco && model) {
        monaco.editor.setModelMarkers(
          model,
          "charthouse-values",
          problems.map((p) => ({
            severity: p.severity === "error" ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
            message: p.message,
            startLineNumber: p.line,
            startColumn: p.column,
            endLineNumber: p.endLine,
            endColumn: Math.max(p.endColumn, p.column + 1),
          })),
        );
      }
    }, 250);
    return () => clearTimeout(t);
  }, [value, defaults, validate, onProblems]);

  useEffect(() => () => void contexts.delete(`file:///${path}`), [path]);

  const beforeMount: BeforeMount = (monaco) => {
    defineThemes(monaco);
    registerProviders(monaco);
  };
  const onMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    contexts.set(editor.getModel()!.uri.toString(), { defaults, schemaJson });
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current?.());
    editor.onDidContentSizeChange((e) => setHeight(Math.min(420, Math.max(140, e.contentHeight + 12))));
  };

  return (
    <div style={{ height }} className="border-y border-line">
      <Editor
        path={path}
        defaultLanguage="yaml"
        value={value}
        onChange={(v) => onChange(v ?? "")}
        beforeMount={beforeMount}
        onMount={onMount}
        theme={dark ? "charthouse-dark" : "charthouse-light"}
        options={{
          readOnly,
          minimap: { enabled: false },
          fontSize: 13,
          tabSize: 2,
          insertSpaces: true,
          detectIndentation: false,
          autoIndent: "full",
          scrollBeyondLastLine: false,
          automaticLayout: true,
          lineNumbers: "on",
          lineNumbersMinChars: 3,
          folding: true,
          renderWhitespace: "boundary",
          quickSuggestions: { other: true, comments: false, strings: false },
          suggestOnTriggerCharacters: true,
          wordBasedSuggestions: "off",
          scrollbar: { alwaysConsumeMouseWheel: false },
          fixedOverflowWidgets: true,
        }}
      />
    </div>
  );
}

/** The problems under the editor; clicking one would be nice, so each shows its line. */
export function ProblemList({ problems }: { problems: Problem[] }) {
  if (!problems.length) return null;
  return (
    <ul className="max-h-40 space-y-0.5 overflow-y-auto px-3 py-2 text-xs">
      {problems.map((p, i) => (
        <li key={i} className="flex gap-2">
          <span className={p.severity === "error" ? "text-break" : "text-warn"} aria-label={p.severity}>
            {p.severity === "error" ? "✕" : "▲"}
          </span>
          <span className="font-mono text-muted">L{p.line}</span>
          <span className="text-fg-2">{p.message}</span>
        </li>
      ))}
    </ul>
  );
}
