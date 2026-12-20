/**
 * The Flux index of a cluster: `<prefix>/clusters/<cluster>/kustomization.yaml`,
 * a Kustomize Kustomization whose `resources:` lists the `<chart>.flux.yaml`
 * files (Flux Kustomization objects) Charthouse delivers to that cluster.
 *
 * One bootstrap Flux Kustomization points at `clusters/<cluster>`; with this
 * index there, kustomize-controller applies only the listed `.flux.yaml` files
 * and never recurses into the per-chart overlay directories (those are applied
 * by the child Flux Kustomizations, so each HelmRelease has one owner).
 *
 * The index is merged, never clobbered: entries other charts or people added
 * stay, as do other fields and comments. Pure: no I/O.
 */
import { isMap, isSeq, parseDocument, YAMLSeq } from "yaml";

/** The index's file name inside `clusters/<cluster>/`. */
export const FLUX_INDEX_FILE = "kustomization.yaml";

/** `<chart>.flux.yaml` file names Charthouse manages: plain names, no directories. */
const ENTRY = /^[a-z0-9][a-z0-9._-]*\.flux\.yaml$/;

/**
 * Namespace objects the bootstrap PR adds (`<prefix>/namespaces/<ns>.yaml`),
 * listed relative to `<prefix>/clusters/<cluster>/`. The only entry that leaves
 * the cluster directory, and only to that exact place.
 */
const NAMESPACE_ENTRY = /^\.\.\/\.\.\/namespaces\/[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.yaml$/;

/** The index entry for a namespace file written by the bootstrap PR. */
export const namespaceIndexEntry = (ns: string) => `../../namespaces/${ns}.yaml`;

export function assertFluxIndexEntry(entry: string) {
  if (NAMESPACE_ENTRY.test(entry)) return;
  if (!ENTRY.test(entry) || entry.includes("..")) throw new Error(`Not a Flux index entry: ${JSON.stringify(entry)} (expected <chart>.flux.yaml, no directories)`);
}

/** Is this path (repo-relative) a `.flux.yaml` file directly under `clusters/<cluster>/`? Returns the cluster dir and entry. */
export function fluxIndexEntryOf(path: string, prefix = ""): { dir: string; entry: string } | null {
  const p = prefix.replace(/^\/+|\/+$/g, "");
  const rest = p ? (path.startsWith(`${p}/`) ? path.slice(p.length + 1) : null) : path;
  if (rest === null) return null;
  const m = /^clusters\/([^/]+)\/([^/]+)$/.exec(rest);
  if (!m || !ENTRY.test(m[2]!) || m[2]!.includes("..")) return null;
  return { dir: p ? `${p}/clusters/${m[1]}` : `clusters/${m[1]}`, entry: m[2]! };
}

/**
 * Add and remove `.flux.yaml` entries in a cluster's index. `existing` is the
 * current kustomization.yaml (null when there is none). Resources come out
 * sorted and de-duplicated; unknown entries and every other field are kept.
 * Throws on an entry that isn't a plain `<chart>.flux.yaml` name, or on an
 * existing file that isn't a YAML map with a list of resources.
 */
export function mergeFluxIndex(existing: string | null, add: string[], remove: string[] = []): string {
  for (const e of [...add, ...remove]) assertFluxIndexEntry(e);
  const doc = existing?.trim() ? parseDocument(existing) : parseDocument("apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources: []\n");
  if (doc.errors.length) throw new Error(`The cluster's kustomization.yaml isn't valid YAML: ${doc.errors[0]!.message}`);
  if (!isMap(doc.contents)) throw new Error("The cluster's kustomization.yaml isn't a YAML map");
  const current = doc.get("resources");
  if (current !== undefined && current !== null && !isSeq(current)) throw new Error("The cluster's kustomization.yaml has resources that aren't a list");

  const drop = new Set(remove);
  const entries = new Set<string>();
  for (const item of (current as YAMLSeq | undefined)?.items ?? []) {
    const v = (item as { value?: unknown })?.value ?? item;
    if (typeof v !== "string") throw new Error("The cluster's kustomization.yaml has a resource that isn't a string");
    if (!drop.has(v)) entries.add(v);
  }
  for (const e of add) if (!drop.has(e)) entries.add(e);

  const seq = new YAMLSeq();
  for (const e of [...entries].sort()) seq.add(doc.createNode(e));
  if (isSeq(current)) seq.commentBefore = current.commentBefore;
  doc.set("resources", seq);
  if (!doc.has("apiVersion")) doc.set("apiVersion", "kustomize.config.k8s.io/v1beta1");
  if (!doc.has("kind")) doc.set("kind", "Kustomization");
  return doc.toString();
}
