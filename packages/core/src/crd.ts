/**
 * CustomResourceDefinitions: extraction and the upgrade diff.
 *
 * Helm installs everything under a chart's `crds/` directory on first install
 * and then never touches it again: no upgrade, no delete (by design, see
 * https://helm.sh/docs/chart_best_practices/custom_resource_definitions/).
 * Charthouse tracks CRDs as their own versioned objects, so it can show what
 * a chart upgrade would change in them and apply that change itself.
 */
import { parseManifests, type KubeObject } from "./manifest";

export type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  required?: string[];
  enum?: unknown[];
  additionalProperties?: boolean | JsonSchema;
  "x-kubernetes-preserve-unknown-fields"?: boolean;
  [key: string]: unknown;
};

export type CrdVersion = {
  name: string;
  served: boolean;
  storage: boolean;
  deprecated?: boolean;
  schema?: { openAPIV3Schema?: JsonSchema };
};

export type Crd = {
  /** metadata.name: `<plural>.<group>` */
  name: string;
  group: string;
  kind: string;
  plural: string;
  scope: "Namespaced" | "Cluster";
  versions: CrdVersion[];
  /** The whole object, as found. */
  manifest: KubeObject;
};

const CRD_API = "apiextensions.k8s.io/v1";

export function isCrdObject(obj: KubeObject): boolean {
  return obj.kind === "CustomResourceDefinition" && obj.apiVersion.startsWith("apiextensions.k8s.io/");
}

export function toCrd(obj: KubeObject): Crd {
  if (!isCrdObject(obj)) throw new Error(`${obj.kind}/${obj.metadata.name} is not a CustomResourceDefinition`);
  if (obj.apiVersion !== CRD_API) {
    throw new Error(`${obj.metadata.name}: ${obj.apiVersion} CRDs were removed in Kubernetes 1.22; only ${CRD_API} is supported`);
  }
  const spec = (obj.spec ?? {}) as Record<string, unknown>;
  const names = (spec.names ?? {}) as Record<string, unknown>;
  return {
    name: obj.metadata.name,
    group: String(spec.group ?? ""),
    kind: String(names.kind ?? ""),
    plural: String(names.plural ?? ""),
    scope: spec.scope === "Cluster" ? "Cluster" : "Namespaced",
    versions: (Array.isArray(spec.versions) ? spec.versions : []) as CrdVersion[],
    manifest: obj,
  };
}

/** Every CRD in a YAML stream (a `crds/*.yaml` file, a rendered chart, a vendor's install.yaml). */
export function extractCrds(source: string): { crds: Crd[]; errors: string[] } {
  const { objects, errors } = parseManifests(source);
  const crds: Crd[] = [];
  const problems = errors.map((e) => `document ${e.index}: ${e.message}`);
  for (const { object } of objects) {
    if (!isCrdObject(object)) continue;
    try {
      crds.push(toCrd(object));
    } catch (err) {
      problems.push((err as Error).message);
    }
  }
  return { crds, errors: problems };
}

export function storageVersion(crd: Crd): string | null {
  return crd.versions.find((v) => v.storage)?.name ?? null;
}

// ---------------------------------------------------------------------------
// Diff

export type CrdChangeSeverity = "safe" | "warning" | "breaking";

export type CrdChange = {
  severity: CrdChangeSeverity;
  /** Where: `v1` for a version, `v1:.spec.replicas` for a schema field. */
  path: string;
  message: string;
};

export type CrdDiff = {
  name: string;
  changes: CrdChange[];
  /** Worst severity among the changes; "safe" when there are none. */
  severity: CrdChangeSeverity;
};

const RANK: Record<CrdChangeSeverity, number> = { safe: 0, warning: 1, breaking: 2 };

function worst(changes: CrdChange[]): CrdChangeSeverity {
  return changes.reduce<CrdChangeSeverity>((acc, c) => (RANK[c.severity] > RANK[acc] ? c.severity : acc), "safe");
}

function typeOf(s: JsonSchema | undefined): string {
  if (!s?.type) return "any";
  return Array.isArray(s.type) ? s.type.join("|") : s.type;
}

const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
const num = (x: unknown): number | undefined => (typeof x === "number" ? x : undefined);
const ONLY_INVALID = "only existing objects that violate it break, on their next write";

/**
 * Validation that tightens. The API server enforces it when an object is
 * written, so existing objects that already comply are unaffected: a warning,
 * not breaking. Counting the live objects that fail it is the agent's job.
 */
function diffValidation(at: string, b: JsonSchema, a: JsonSchema, out: CrdChange[]): void {
  const warn = (message: string) => out.push({ severity: "warning", path: at, message });

  for (const key of ["pattern", "format"] as const) {
    if (a[key] === undefined || same(a[key], b[key])) continue;
    warn(b[key] === undefined ? `${key} added (${String(a[key])}): ${ONLY_INVALID}` : `${key} changed ${String(b[key])} → ${String(a[key])}: ${ONLY_INVALID}`);
  }

  // Lower bounds tighten when they rise, upper bounds when they fall.
  const bounds: [key: string, tighter: (before: number, after: number) => boolean][] = [
    ["minimum", (x, y) => y > x],
    ["minLength", (x, y) => y > x],
    ["minItems", (x, y) => y > x],
    ["minProperties", (x, y) => y > x],
    ["maximum", (x, y) => y < x],
    ["maxLength", (x, y) => y < x],
    ["maxItems", (x, y) => y < x],
    ["maxProperties", (x, y) => y < x],
  ];
  for (const [key, tighter] of bounds) {
    const x = num(b[key]);
    const y = num(a[key]);
    if (y === undefined) continue;
    if (x === undefined) warn(`${key} ${y} added: ${ONLY_INVALID}`);
    else if (tighter(x, y)) warn(`${key} tightened ${x} → ${y}: ${ONLY_INVALID}`);
  }
  // CRDs use OpenAPI v3.0, where exclusiveMinimum/exclusiveMaximum are booleans
  // next to minimum/maximum. Numeric forms (newer JSON Schema) are handled too.
  const exclusive: [key: string, bound: string, tighter: (before: number, after: number) => boolean][] = [
    ["exclusiveMinimum", "minimum", (x, y) => y > x],
    ["exclusiveMaximum", "maximum", (x, y) => y < x],
  ];
  for (const [key, bound, tighter] of exclusive) {
    const x = b[key];
    const y = a[key];
    if (y === true && x !== true && a[bound] !== undefined) warn(`${key} turned on (${bound} ${String(a[bound])} itself is no longer allowed): ${ONLY_INVALID}`);
    else if (typeof y === "number" && typeof x !== "number") warn(`${key} ${y} added: ${ONLY_INVALID}`);
    else if (typeof y === "number" && typeof x === "number" && tighter(x, y)) warn(`${key} tightened ${x} → ${y}: ${ONLY_INVALID}`);
  }

  const rules = (s: JsonSchema) => (Array.isArray(s["x-kubernetes-validations"]) ? (s["x-kubernetes-validations"] as { rule?: unknown }[]) : []);
  const known = new Set(rules(b).map((r) => JSON.stringify(r)));
  const added = rules(a).filter((r) => !known.has(JSON.stringify(r)));
  if (added.length) {
    warn(
      `CEL validation ${known.size ? "rules added or changed" : "rules added"} (${added.map((r) => String(r.rule ?? "?")).join("; ")}): ${ONLY_INVALID}; Kubernetes 1.30+ ratchets validation, so fields left unchanged on update still pass`,
    );
  }

  if ("default" in a && !same(a.default, b.default)) {
    warn(
      "default" in b
        ? `default changed ${JSON.stringify(b.default)} → ${JSON.stringify(a.default)}: a behavior change for objects that leave it unset`
        : `default ${JSON.stringify(a.default)} added: a behavior change for objects that leave it unset`,
    );
  }
}

function diffSchema(prefix: string, before: JsonSchema | undefined, after: JsonSchema | undefined, out: CrdChange[]): void {
  if (!before && !after) return;
  if (before && !after) {
    out.push({ severity: "breaking", path: prefix || ".", message: "schema removed" });
    return;
  }
  if (!before && after) {
    out.push({ severity: "warning", path: prefix || ".", message: "schema added (existing objects will now be validated)" });
    return;
  }
  const b = before!;
  const a = after!;

  if (typeOf(b) !== typeOf(a)) {
    out.push({ severity: "breaking", path: prefix || ".", message: `type changed ${typeOf(b)} → ${typeOf(a)}` });
    return;
  }

  const at = prefix || ".";
  if (b["x-kubernetes-preserve-unknown-fields"] === true && a["x-kubernetes-preserve-unknown-fields"] !== true) {
    out.push({ severity: "breaking", path: at, message: "x-kubernetes-preserve-unknown-fields turned off: the API server will prune unknown fields from stored objects" });
  }
  if (b.nullable === true && a.nullable !== true) {
    out.push({ severity: "warning", path: at, message: "no longer nullable: existing objects with null here fail validation on their next write" });
  }
  diffValidation(at, b, a, out);

  if (b.enum && a.enum) {
    const removed = b.enum.filter((v) => !a.enum!.some((w) => JSON.stringify(w) === JSON.stringify(v)));
    if (removed.length) out.push({ severity: "breaking", path: prefix, message: `enum values removed: ${removed.map((v) => JSON.stringify(v)).join(", ")}` });
  } else if (!b.enum && a.enum) {
    out.push({ severity: "breaking", path: prefix, message: "now restricted to an enum" });
  }

  const reqBefore = new Set(b.required ?? []);
  for (const r of a.required ?? []) {
    if (!reqBefore.has(r)) out.push({ severity: "breaking", path: `${prefix}.${r}`, message: "field became required" });
  }

  const pb = b.properties ?? {};
  const pa = a.properties ?? {};
  const preserves = a["x-kubernetes-preserve-unknown-fields"] === true;
  for (const key of Object.keys(pb)) {
    if (!(key in pa)) {
      out.push({
        severity: preserves ? "warning" : "breaking",
        path: `${prefix}.${key}`,
        message: preserves ? "field removed from schema (unknown fields are preserved)" : "field removed (the API server will prune it from stored objects)",
      });
    }
  }
  for (const key of Object.keys(pa)) {
    if (!(key in pb)) out.push({ severity: "safe", path: `${prefix}.${key}`, message: "field added" });
    else diffSchema(`${prefix}.${key}`, pb[key], pa[key], out);
  }

  if (b.items || a.items) diffSchema(`${prefix}[]`, b.items, a.items, out);
}

/** `spec.conversion.strategy`; Kubernetes defaults it to None. */
export function conversionStrategy(crd: Crd): string {
  const conversion = (crd.manifest.spec as Record<string, unknown> | undefined)?.conversion as Record<string, unknown> | undefined;
  return typeof conversion?.strategy === "string" ? conversion.strategy : "None";
}

/** Served versions with differing schemas and nothing converting between them, or null. */
function lossyConversion(crd: Crd): string[] | null {
  if (conversionStrategy(crd) !== "None") return null;
  const served = crd.versions.filter((v) => v.served);
  if (served.length < 2) return null;
  const first = JSON.stringify(served[0]!.schema?.openAPIV3Schema ?? null);
  return served.some((v) => JSON.stringify(v.schema?.openAPIV3Schema ?? null) !== first) ? served.map((v) => v.name) : null;
}

function diffConversion(before: Crd, after: Crd, out: CrdChange[]): void {
  const lossy = lossyConversion(after);
  if (lossy && !same(lossyConversion(before), lossy)) {
    out.push({
      severity: "warning",
      path: "spec.conversion",
      message: `versions ${lossy.join(", ")} are served with different schemas but conversion strategy is None: objects read through another version lose the fields it doesn't have`,
    });
  }
  if (conversionStrategy(after) === "Webhook" && conversionStrategy(before) !== "Webhook") {
    out.push({
      severity: "warning",
      path: "spec.conversion",
      message: "conversion strategy is now Webhook: the webhook Service must exist before the CRD is applied, or reads and writes of these objects fail",
    });
  }
}

/**
 * What applying `after` over `before` would change. Pass `before = null` for
 * a CRD the cluster doesn't have yet.
 */
export function diffCrd(before: Crd | null, after: Crd): CrdDiff {
  const changes: CrdChange[] = [];
  if (!before) {
    changes.push({ severity: "safe", path: "", message: "new CRD" });
    return { name: after.name, changes, severity: "safe" };
  }

  if (before.group !== after.group) changes.push({ severity: "breaking", path: "spec.group", message: `group changed ${before.group} → ${after.group}` });
  if (before.kind !== after.kind) changes.push({ severity: "breaking", path: "spec.names.kind", message: `kind changed ${before.kind} → ${after.kind}` });
  if (before.scope !== after.scope) changes.push({ severity: "breaking", path: "spec.scope", message: `scope changed ${before.scope} → ${after.scope} (Kubernetes rejects this)` });

  const sb = storageVersion(before);
  const sa = storageVersion(after);
  if (sb !== sa) {
    changes.push({
      severity: "warning",
      path: "storage",
      message: `storage version ${sb ?? "none"} → ${sa ?? "none"}: existing objects stay stored as ${sb} until rewritten; run a storage version migration before removing ${sb}`,
    });
  }

  const vb = new Map(before.versions.map((v) => [v.name, v]));
  const va = new Map(after.versions.map((v) => [v.name, v]));

  for (const [name, v] of vb) {
    const next = va.get(name);
    if (!next) {
      changes.push({
        severity: "breaking",
        path: name,
        message: v.storage ? `version ${name} removed while it is the storage version` : `version ${name} removed`,
      });
      continue;
    }
    if (v.served && !next.served) changes.push({ severity: "breaking", path: name, message: `version ${name} no longer served` });
    if (!v.served && next.served) changes.push({ severity: "safe", path: name, message: `version ${name} now served` });
    if (!v.deprecated && next.deprecated) changes.push({ severity: "warning", path: name, message: `version ${name} deprecated` });
    diffSchema(`${name}:`, v.schema?.openAPIV3Schema, next.schema?.openAPIV3Schema, changes);
  }
  for (const name of va.keys()) {
    if (!vb.has(name)) changes.push({ severity: "safe", path: name, message: `version ${name} added` });
  }
  diffConversion(before, after, changes);

  return { name: after.name, changes, severity: worst(changes) };
}
