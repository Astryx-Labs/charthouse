/**
 * Lint a values layer as it's typed, against the chart it overrides. Pure and
 * browser-safe; positions are 1-based lines/columns for the editor.
 *
 * - YAML syntax, and the layer must be a map
 * - literal credentials (the API refuses them; same rule as core)
 * - keys the chart's values.yaml doesn't have (likely typos), except under
 *   free-form maps such as `podAnnotations: {}`
 * - values whose type differs from the chart's default
 * - the merged values (defaults + this layer) against values.schema.json
 */
import { findSecretLikeValues, mergeValues, type Values } from "@charthouse/core/values";
import Ajv, { type ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Document, type Node, type Pair } from "yaml";

export type Problem = { severity: "error" | "warning"; message: string; line: number; column: number; endLine: number; endColumn: number; path?: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const typeName = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "list" : isObj(v) ? "map" : typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "string");

/** Split "a.b[0].c" (core's secret paths) or "/a/b/0/c" (ajv) into segments. */
function segments(path: string): (string | number)[] {
  if (path.startsWith("/")) return path.slice(1).split("/").filter(Boolean).map((s) => (/^\d+$/.test(s) ? Number(s) : s.replaceAll("~1", "/").replaceAll("~0", "~")));
  return path
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean)
    .map((s) => (/^\d+$/.test(s) ? Number(s) : s));
}

export function compileSchema(schemaJson: string | null): ValidateFunction | null {
  if (!schemaJson) return null;
  try {
    const schema = JSON.parse(schemaJson) as { $schema?: string };
    const ajv = schema.$schema?.includes("2020-12") ? new Ajv2020({ allErrors: true, strict: false }) : new Ajv({ allErrors: true, strict: false });
    return ajv.compile(schema);
  } catch {
    return null;
  }
}

export function lintLayer(source: string, defaults: Values, validate: ValidateFunction | null): { problems: Problem[]; values: Values | null } {
  const lc = new LineCounter();
  const doc = parseDocument(source, { lineCounter: lc, prettyErrors: false });
  const problems: Problem[] = [];
  const at = (range: [number, number, number?] | undefined | null) => {
    const [a, b] = range ?? [0, 0];
    const s = lc.linePos(a);
    const e = lc.linePos(Math.max(a, b));
    return { line: s.line, column: s.col, endLine: e.line, endColumn: e.col === s.col && e.line === s.line ? s.col + 1 : e.col };
  };

  for (const err of doc.errors) problems.push({ severity: "error", message: err.message.split("\n")[0]!, ...at(err.pos as [number, number]) });
  if (doc.errors.length) return { problems, values: null };

  const value = doc.toJS() as unknown;
  if (value === null || value === undefined) return { problems, values: {} };
  if (!isObj(value)) {
    problems.push({ severity: "error", message: "A values layer is a YAML map (key: value)", ...at(doc.contents?.range) });
    return { problems, values: null };
  }

  const nodeAt = (path: (string | number)[]): Node | null => (doc.getIn(path, true) as Node | undefined) ?? null;
  const keyNodeAt = (path: (string | number)[]): Node | null => {
    const parent = path.length > 1 ? doc.getIn(path.slice(0, -1), true) : doc.contents;
    if (isMap(parent)) {
      const pair = parent.items.find((p) => isScalar(p.key) && p.key.value === path.at(-1)) as Pair<Node, Node> | undefined;
      if (pair?.key) return pair.key;
    }
    return nodeAt(path);
  };

  // Credentials.
  for (const p of findSecretLikeValues(value)) {
    problems.push({ severity: "error", path: p, message: `${p} looks like a literal credential; reference a secret (ExternalSecret, SOPS) instead`, ...at(nodeAt(segments(p))?.range) });
  }

  // Keys and types against the chart's defaults.
  const walk = (node: unknown, def: unknown, path: (string | number)[]) => {
    if (!isMap(node) || !isObj(def)) return;
    const freeForm = Object.keys(def).length === 0;
    for (const pair of node.items) {
      if (!isScalar(pair.key)) continue;
      const key = String(pair.key.value);
      const childPath = [...path, key];
      const dotted = childPath.join(".");
      if (!Object.hasOwn(def, key)) {
        if (!freeForm) problems.push({ severity: "warning", path: dotted, message: `${dotted} isn't in the chart's values.yaml; check the spelling (or the chart ignores it)`, ...at(pair.key.range) });
        continue;
      }
      const d = def[key];
      const v = isScalar(pair.value) ? pair.value.value : isMap(pair.value) ? {} : isSeq(pair.value) ? [] : null;
      // null and "" defaults are placeholders charts use for "set me to anything"; don't judge those.
      if (d !== null && d !== "" && v !== null && typeName(d) !== typeName(v)) {
        problems.push({ severity: "warning", path: dotted, message: `${dotted}: the chart's default is a ${typeName(d)}, this is a ${typeName(v)}`, ...at((pair.value as Node | null)?.range ?? pair.key.range) });
      }
      walk(pair.value, d, childPath);
    }
  };
  walk(doc.contents, defaults, []);

  // The merged result against values.schema.json; only errors this layer can fix.
  if (validate) {
    const merged = mergeValues(defaults, value);
    if (!validate(merged)) {
      const seen = new Set<string>();
      for (const e of validate.errors ?? []) {
        const segs = segments(e.instancePath);
        let node: Node | null = null;
        for (let i = segs.length; i > 0 && !node; i--) node = keyNodeAt(segs.slice(0, i)) as Node | null;
        if (!node && segs.length) continue; // the chart's own defaults fail; not this layer's doing
        const where = e.instancePath.replace(/^\//, "").replaceAll("/", ".") || "(root)";
        const msg = `${where}: ${e.message ?? "invalid"}${e.params && "allowedValues" in e.params ? ` (${(e.params.allowedValues as unknown[]).join(", ")})` : ""}`;
        if (seen.has(msg)) continue;
        seen.add(msg);
        problems.push({ severity: "error", path: where, message: `Schema: ${msg}`, ...at(node?.range ?? doc.contents?.range) });
      }
    }
  }

  problems.sort((a, b) => a.line - b.line || a.column - b.column);
  return { problems, values: value };
}

// ---------------------------------------------------------------------------
// Editor assistance

/** The key path of the YAML line at `lineNumber` (1-based), from indentation. */
export function pathAtLine(lines: string[], lineNumber: number): { parent: string[]; indent: number } {
  const current = lines[lineNumber - 1] ?? "";
  const indent = current.length - current.trimStart().length;
  const parent: string[] = [];
  let want = indent;
  for (let i = lineNumber - 2; i >= 0 && want > 0; i--) {
    const l = lines[i]!;
    if (!l.trim() || l.trimStart().startsWith("#")) continue;
    const ind = l.length - l.trimStart().length;
    if (ind < want) {
      const m = /^\s*(?:-\s+)?([^:#\s][^:#]*?):(?:\s|$)/.exec(l);
      if (m) parent.unshift(m[1]!.trim().replace(/^["']|["']$/g, ""));
      want = ind;
    }
  }
  return { parent, indent };
}

export function getIn(values: unknown, path: string[]): unknown {
  let v = values;
  for (const k of path) {
    if (!isObj(v)) return undefined;
    v = v[k];
  }
  return v;
}

/** One-line preview of a default value for completions and hovers. */
export function preview(v: unknown): string {
  const s = JSON.stringify(v);
  return s === undefined ? "—" : s.length > 80 ? `${s.slice(0, 77)}…` : s;
}

/** A description for a key path from values.schema.json, when the chart documents it. */
export function schemaDescription(schemaJson: string | null, path: string[]): string | null {
  if (!schemaJson) return null;
  try {
    let node = JSON.parse(schemaJson) as { properties?: Record<string, unknown>; description?: string };
    for (const k of path) {
      const next = node.properties?.[k] as typeof node | undefined;
      if (!next) return null;
      node = next;
    }
    return node.description ?? null;
  } catch {
    return null;
  }
}

export type { Document };
