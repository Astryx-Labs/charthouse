/**
 * Best-effort CRDs from Helm *templates* (cert-manager, Argo CD and
 * external-secrets ship CRDs under templates/, wrapped in
 * `{{- if .Values.crds.enabled }}`), without rendering anything.
 *
 * CRD templates are almost entirely static YAML. Lines that hold only
 * template actions (`{{- if … }}`, `{{- end }}`, `{{- include … | nindent 4 }}`)
 * are dropped; inline expressions in values (`app: {{ include "x" . }}`) are
 * replaced with a placeholder; then the CRD documents are parsed as usual.
 * CRDs whose identity (name, group, kind, plural) is itself templated are
 * reported and skipped, never guessed.
 */
import { extractCrds, type Crd } from "./crd";

export const TEMPLATE_PLACEHOLDER = "__templated__";

const ACTION = /\{\{-?[\s\S]*?-?\}\}/g;
const COMMENT = /\{\{-?\s*\/\*[\s\S]*?\*\/\s*-?\}\}/g;

/** Strip Go-template syntax from YAML so static parts parse. Not a renderer. */
export function stripHelmTemplate(source: string): string {
  const text = source.replace(COMMENT, "");
  const out: string[] = [];
  let pending: string | null = null; // an action spanning several lines
  for (const raw of text.split("\n")) {
    let line = raw;
    if (pending !== null) {
      pending += `\n${line}`;
      if (!line.includes("}}")) continue;
      line = pending;
      pending = null;
    } else if (line.includes("{{") && line.lastIndexOf("{{") > line.lastIndexOf("}}")) {
      pending = line;
      continue;
    }
    // Only actions on the line (control flow, includes, toYaml blocks): drop it.
    if (line.replace(ACTION, "").trim() === "" && ACTION.test(line)) {
      ACTION.lastIndex = 0;
      continue;
    }
    ACTION.lastIndex = 0;
    out.push(line.replace(ACTION, TEMPLATE_PLACEHOLDER));
  }
  return out.join("\n");
}

/**
 * CRDs found in a templated file. Only documents that declare
 * `kind: CustomResourceDefinition` are considered; other kinds in the same
 * file are ignored, since their stripped YAML may not parse.
 */
export function extractTemplatedCrds(source: string): { crds: Crd[]; errors: string[] } {
  if (!source.includes("CustomResourceDefinition")) return { crds: [], errors: [] };
  const crds: Crd[] = [];
  const errors: string[] = [];
  for (const doc of stripHelmTemplate(source).split(/^---\s*$/m)) {
    if (!/^\s*kind:\s*["']?CustomResourceDefinition["']?\s*$/m.test(doc)) continue;
    const found = extractCrds(doc);
    errors.push(...found.errors);
    for (const crd of found.crds) {
      const identity = [crd.name, crd.group, crd.kind, crd.plural];
      if (identity.some((v) => !v || v.includes(TEMPLATE_PLACEHOLDER))) {
        errors.push(`${crd.name || "a CRD"}: its name, group, kind or plural is templated; skipped`);
        continue;
      }
      if (crd.name !== `${crd.plural}.${crd.group}`) {
        errors.push(`${crd.name}: name doesn't match <plural>.<group> (${crd.plural}.${crd.group}); skipped`);
        continue;
      }
      crds.push(crd);
    }
  }
  return { crds, errors };
}
