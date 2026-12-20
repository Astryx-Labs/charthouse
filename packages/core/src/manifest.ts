import { parseAllDocuments } from "yaml";

/** A Kubernetes object as parsed from YAML: only the envelope is typed. */
export type KubeObject = {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  [key: string]: unknown;
};

export function isKubeObject(value: unknown): value is KubeObject {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const meta = v.metadata as Record<string, unknown> | undefined;
  return typeof v.apiVersion === "string" && typeof v.kind === "string" && !!meta && typeof meta.name === "string";
}

export type ParsedDocument = { index: number; object: KubeObject };
export type ManifestError = { index: number; message: string };

/**
 * Split a multi-document YAML stream into Kubernetes objects. Empty documents
 * (a trailing `---`) are skipped; documents that don't parse, or aren't objects
 * with apiVersion/kind/metadata.name, are reported instead of thrown.
 */
export function parseManifests(source: string): { objects: ParsedDocument[]; errors: ManifestError[] } {
  const objects: ParsedDocument[] = [];
  const errors: ManifestError[] = [];
  parseAllDocuments(source).forEach((doc, index) => {
    if (doc.errors.length) {
      errors.push({ index, message: doc.errors[0]!.message });
      return;
    }
    const value: unknown = doc.toJS();
    if (value === null || value === undefined) return;
    if (!isKubeObject(value)) {
      errors.push({ index, message: "Not a Kubernetes object (needs apiVersion, kind and metadata.name)" });
      return;
    }
    objects.push({ index, object: value });
  });
  return { objects, errors };
}
