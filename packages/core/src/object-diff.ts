/**
 * The rendered object diff of an upgrade: the release rendered as it runs now vs. as it will run after
 * (both through the sandboxed renderer), compared object by object.
 *
 * - Objects match by API group / kind / namespace / name. An apiVersion change within the same group
 *   (autoscaling/v2beta2 → autoscaling/v2) is the same object, flagged with `previousApiVersion`.
 * - Field changes are leaf-level dotted paths like `diffValues` (core/values). Lists of named items
 *   (containers, env, ports, volumes…) match by `name`, so `spec.template.spec.containers[app].image`
 *   rather than an index shift; other lists compare whole.
 * - Noise (the `helm.sh/chart` and `app.kubernetes.io/version` labels, `checksum/*` annotations) is counted
 *   as "metadata only", never listed.
 * - Secret `data` / `stringData`: which keys were added, removed or changed, never their values.
 * - Capped per object and per diff; totals are always exact.
 */
import { groupVersion, objectIdentity } from "./rendered";

export type FieldChange = { path: string; kind: "added" | "removed" | "changed"; before?: unknown; after?: unknown; secret?: true };

export type ObjectChange = {
  apiVersion: string;
  /** Set when the object moved to another version of the same group. */
  previousApiVersion?: string;
  kind: string;
  namespace: string | null;
  name: string;
  status: "added" | "removed" | "changed";
  changes: FieldChange[];
  changesTotal: number;
  /** Noise changes (chart/version labels, checksum annotations), counted not listed. */
  metadataOnly: number;
};

export type ObjectDiff = {
  added: number;
  removed: number;
  /** Objects with real field changes (or an apiVersion move). */
  changed: number;
  /** Objects whose only changes are noise. */
  metadataOnly: number;
  unchanged: number;
  /** Added, removed and changed objects (metadata-only ones last), at most `maxObjects`. */
  objects: ObjectChange[];
  objectsTotal: number;
};

export const OBJECT_DIFF_LIMITS = { maxObjects: 25, maxChangesPerObject: 30, maxValueChars: 200 } as const;

const NOISE_LABELS = new Set(["helm.sh/chart", "app.kubernetes.io/version"]);

type Path = string[];
type Leaf = { path: Path; kind: FieldChange["kind"]; before?: unknown; after?: unknown };

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const named = (v: unknown): v is { name: string }[] => Array.isArray(v) && v.length > 0 && v.every((x) => isMap(x) && typeof x.name === "string") && new Set(v.map((x) => (x as { name: string }).name)).size === v.length;

function diffTree(before: unknown, after: unknown, path: Path, out: Leaf[]) {
  if (isMap(before) && isMap(after)) {
    for (const k of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
      const has = { b: Object.hasOwn(before, k) && before[k] !== undefined, a: Object.hasOwn(after, k) && after[k] !== undefined };
      if (!has.a && !has.b) continue;
      if (!has.a) out.push({ path: [...path, k], kind: "removed", before: before[k] });
      else if (!has.b) out.push({ path: [...path, k], kind: "added", after: after[k] });
      else diffTree(before[k], after[k], [...path, k], out);
    }
    return;
  }
  if ((named(before) || (Array.isArray(before) && !before.length)) && (named(after) || (Array.isArray(after) && !after.length)) && (named(before) || named(after))) {
    const b = new Map((before as { name: string }[]).map((x) => [x.name, x]));
    const a = new Map((after as { name: string }[]).map((x) => [x.name, x]));
    for (const n of [...new Set([...b.keys(), ...a.keys()])]) {
      const seg = `[${n}]`;
      if (!a.has(n)) out.push({ path: [...path, seg], kind: "removed", before: b.get(n) });
      else if (!b.has(n)) out.push({ path: [...path, seg], kind: "added", after: a.get(n) });
      else diffTree(b.get(n), a.get(n), [...path, seg], out);
    }
    return;
  }
  if (JSON.stringify(before) !== JSON.stringify(after)) out.push({ path, kind: "changed", before, after });
}

/** `metadata.labels["helm.sh/chart"]`, `spec.template.spec.containers[app].image`. */
export function formatPath(path: Path): string {
  let s = "";
  for (const seg of path) {
    if (seg.startsWith("[")) s += seg;
    else if (/^[A-Za-z_$][\w$-]*$/.test(seg)) s += s ? `.${seg}` : seg;
    else s += `[${JSON.stringify(seg)}]`;
  }
  return s;
}

function isNoise(path: Path): boolean {
  const key = path.at(-1) ?? "";
  const parent = path.at(-2);
  if (parent === "labels" && NOISE_LABELS.has(key)) return true;
  if (parent === "annotations" && key.startsWith("checksum/")) return true;
  return false;
}

function clip(v: unknown, max: number): unknown {
  if (v === undefined) return undefined;
  if (typeof v === "string") return v.length > max ? `${v.slice(0, max)}… (${v.length} chars)` : v;
  if (v !== null && typeof v === "object") {
    const s = JSON.stringify(v);
    return s.length > max ? `${s.slice(0, max)}… (${s.length} chars)` : v;
  }
  return v;
}

type Indexed = { object: Record<string, unknown>; apiVersion: string; kind: string; namespace: string | null; name: string };

function index(objects: readonly unknown[], releaseNamespace: string): Map<string, Indexed> {
  const out = new Map<string, Indexed>();
  for (const o of objects) {
    const id = objectIdentity(o, releaseNamespace);
    if (!id) continue;
    out.set(`${groupVersion(id.apiVersion).group}\u0000${id.kind}\u0000${id.namespace ?? ""}\u0000${id.name}`, { object: o as Record<string, unknown>, ...id });
  }
  return out;
}

function fieldChanges(kind: string, before: Record<string, unknown>, after: Record<string, unknown>, maxValueChars: number) {
  const leaves: Leaf[] = [];
  // apiVersion and namespace are part of the identity (namespace defaulted), not field changes.
  const strip = ({ apiVersion: _v, ...o }: Record<string, unknown>) => (isMap(o.metadata) ? { ...o, metadata: { ...o.metadata, namespace: undefined } } : o);
  diffTree(strip(before), strip(after), [], leaves);
  const real: FieldChange[] = [];
  let noise = 0;
  for (const l of leaves) {
    if (isNoise(l.path)) {
      noise++;
      continue;
    }
    if (kind === "Secret" && (l.path[0] === "data" || l.path[0] === "stringData")) {
      // Whole data maps added/removed: list their keys, never values.
      if (l.path.length === 1 && isMap(l.kind === "removed" ? l.before : l.after)) {
        for (const key of Object.keys((l.kind === "removed" ? l.before : l.after) as object).sort()) real.push({ path: formatPath([l.path[0]!, key]), kind: l.kind, secret: true });
      } else real.push({ path: formatPath(l.path), kind: l.kind, secret: true });
      continue;
    }
    real.push({ path: formatPath(l.path), kind: l.kind, ...(l.kind !== "added" ? { before: clip(l.before, maxValueChars) } : {}), ...(l.kind !== "removed" ? { after: clip(l.after, maxValueChars) } : {}) });
  }
  return { real, noise };
}

/** Compare two renders of a release. Objects are parsed Kubernetes objects (renderer output). */
export function diffObjects(before: readonly unknown[], after: readonly unknown[], releaseNamespace: string, limits: Partial<Record<keyof typeof OBJECT_DIFF_LIMITS, number>> = {}): ObjectDiff {
  const { maxObjects, maxChangesPerObject, maxValueChars } = { ...OBJECT_DIFF_LIMITS, ...limits };
  const b = index(before, releaseNamespace);
  const a = index(after, releaseNamespace);
  const changes: ObjectChange[] = [];
  const quiet: ObjectChange[] = [];
  const diff: ObjectDiff = { added: 0, removed: 0, changed: 0, metadataOnly: 0, unchanged: 0, objects: [], objectsTotal: 0 };
  const keys = [...new Set([...b.keys(), ...a.keys()])].sort();
  for (const k of keys) {
    const was = b.get(k);
    const now = a.get(k);
    const head = { apiVersion: (now ?? was)!.apiVersion, kind: (now ?? was)!.kind, namespace: (now ?? was)!.namespace, name: (now ?? was)!.name };
    if (!was) {
      diff.added++;
      changes.push({ ...head, status: "added", changes: [], changesTotal: 0, metadataOnly: 0 });
      continue;
    }
    if (!now) {
      diff.removed++;
      changes.push({ ...head, status: "removed", changes: [], changesTotal: 0, metadataOnly: 0 });
      continue;
    }
    const moved = was.apiVersion !== now.apiVersion ? { previousApiVersion: was.apiVersion } : {};
    const { real, noise } = fieldChanges(now.kind, was.object, now.object, maxValueChars);
    if (!real.length && !moved.previousApiVersion) {
      if (noise) {
        diff.metadataOnly++;
        quiet.push({ ...head, status: "changed", changes: [], changesTotal: 0, metadataOnly: noise });
      } else diff.unchanged++;
      continue;
    }
    diff.changed++;
    changes.push({ ...head, ...moved, status: "changed", changes: real.slice(0, maxChangesPerObject), changesTotal: real.length, metadataOnly: noise });
  }
  const order = { removed: 0, changed: 1, added: 2 } as const;
  changes.sort((x, y) => order[x.status] - order[y.status]);
  const all = [...changes, ...quiet];
  diff.objectsTotal = all.length;
  diff.objects = all.slice(0, maxObjects);
  return diff;
}

/** "2 changed, 1 added, 3 metadata only" / "no changes". */
export function describeObjectDiff(d: Pick<ObjectDiff, "added" | "removed" | "changed" | "metadataOnly">): string {
  const parts = [d.changed && `${d.changed} changed`, d.added && `${d.added} added`, d.removed && `${d.removed} removed`, d.metadataOnly && `${d.metadataOnly} metadata only`].filter(Boolean);
  return parts.length ? parts.join(", ") : "no changes";
}
