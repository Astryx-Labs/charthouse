/**
 * Pieces of the pre-publish checks on an authored chart's draft (domain/draft-checks.ts runs them). Pure.
 *
 *   renderedDocuments   rendered YAML (what the sandboxed renderer returns) → one entry per object, with
 *                       its template (`# Source:`) and its YAML; Secret data/stringData values are
 *                       replaced by digests so the preview never shows them
 *   valuesLine          the line of a JSON-pointer path (a schema error's instancePath) in values YAML,
 *                       so the problems list can jump to it
 *   pointerToPath       "/image/tag" → "image.tag", "/ports/0" → "ports[0]" (how problems name values)
 */
import { createHash } from "node:crypto";

import { isMap, isSeq, LineCounter, parseAllDocuments, parseDocument, stringify, type Node, type Pair } from "yaml";

import { objectIdentity, type RenderedObject } from "./rendered";

export type RenderedDocument = RenderedObject & {
  /** The template it came from (helm's `# Source:` comment), e.g. "demo/templates/deployment.yaml". */
  source: string | null;
  yaml: string;
  /** Secret values were replaced by digests. */
  redacted: boolean;
};

const MAX_DOCUMENTS = 2000;
const digest = (v: unknown) => `sha256:${createHash("sha256").update(String(v)).digest("hex").slice(0, 16)}`;

function redactSecret(obj: Record<string, unknown>): Record<string, unknown> {
  const hide = (m: unknown) => (m && typeof m === "object" && !Array.isArray(m) ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, digest(v)])) : m);
  return { ...obj, ...(obj.data !== undefined ? { data: hide(obj.data) } : {}), ...(obj.stringData !== undefined ? { stringData: hide(obj.stringData) } : {}) };
}

/** Rendered YAML → documents (List kinds expanded, empty documents skipped). */
export function renderedDocuments(yaml: string, releaseNamespace: string): RenderedDocument[] {
  const out: RenderedDocument[] = [];
  // helm puts "# Source: <path>" at the top of each document; parseAllDocuments keeps it as the document's commentBefore.
  for (const doc of parseAllDocuments(yaml)) {
    if (doc.errors.length) continue;
    const comment = `${doc.commentBefore ?? ""}\n${(doc.contents as Node | null)?.commentBefore ?? ""}`;
    const source = /(?:^|\n)\s*Source:\s*(\S+)/.exec(comment)?.[1] ?? null;
    const value = doc.toJS({ maxAliasCount: 100 }) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const v = value as Record<string, unknown>;
    const items = v.kind === "List" && Array.isArray(v.items) ? (v.items as unknown[]) : [v];
    for (const item of items) {
      const id = objectIdentity(item, releaseNamespace);
      if (!id) continue;
      const secret = id.kind === "Secret";
      const body = secret ? redactSecret(item as Record<string, unknown>) : item;
      out.push({ ...id, source, yaml: stringify(body, { lineWidth: 0 }), redacted: secret });
      if (out.length >= MAX_DOCUMENTS) return out;
    }
  }
  return out;
}

const unescape = (s: string) => s.replaceAll("~1", "/").replaceAll("~0", "~");

/** "/image/tag" → "image.tag"; "/ports/0/name" → "ports[0].name"; "" → "(root)". */
export function pointerToPath(pointer: string): string {
  if (!pointer || pointer === "/") return "(root)";
  let out = "";
  for (const seg of pointer.replace(/^\//, "").split("/").map(unescape)) out += /^\d+$/.test(seg) ? `[${seg}]` : out ? `.${seg}` : seg;
  return out;
}

/**
 * The 1-based line of a JSON pointer in YAML source: the deepest node that exists along the path (so a
 * missing required key points at its parent). null when the source doesn't parse or the path is the root.
 */
export function valuesLine(source: string, pointer: string): number | null {
  const lc = new LineCounter();
  const doc = parseDocument(source, { lineCounter: lc });
  if (doc.errors.length || !doc.contents) return null;
  let node: Node | null = doc.contents as Node;
  let line: number | null = null;
  for (const seg of pointer.replace(/^\//, "").split("/").filter(Boolean).map(unescape)) {
    if (isMap(node)) {
      const pair: Pair | undefined = node.items.find((p: Pair) => String((p.key as { value?: unknown } | null)?.value ?? p.key) === seg);
      if (!pair) break;
      const keyRange = (pair.key as Node | null)?.range;
      if (keyRange) line = lc.linePos(keyRange[0]).line;
      node = (pair.value as Node | null) ?? null;
    } else if (isSeq(node) && /^\d+$/.test(seg)) {
      const item = node.items[Number(seg)] as Node | undefined;
      if (!item) break;
      if (item.range) line = lc.linePos(item.range[0]).line;
      node = item;
    } else break;
  }
  return line;
}
