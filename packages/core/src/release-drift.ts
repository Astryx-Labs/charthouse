/**
 * Release drift: a release Charthouse delivered (or adopted) that moved away from what it delivered, on any
 * driver. The baseline is the newest last-known-good record of the (cluster, release) (a finished Charthouse
 * rollout, or a state a person accepted): chart version, a values fingerprint, the Helm revision, and for GitOps
 * the files Charthouse wrote. Releases without a baseline aren't compared (they belong to Adopt).
 *
 * The same five kinds on every driver (`git` exists only where there's a repo):
 *
 *   version   the live chart version isn't the delivered one                Breaking (Warning: back on a version
 *                                                                           Charthouse delivered before)
 *   values    the values fingerprint changed with no rollout behind it       Warning
 *   outside   the Helm revision moved on with no Charthouse rollout behind   Warning
 *             it, and no fingerprint can tell whether the values changed
 *             (agents that don't send fingerprints yet)
 *   git       the file Charthouse wrote was edited in the repo (flux, argocd) Breaking when the edit changes the
 *                                                                           chart version, else Warning
 *   objects   live objects differ from the release manifest                  Warning
 *   paused    suspended / not Ready (Flux), OutOfSync (Argo CD), stuck       Notice
 *             pending-* or failed (Helm)
 *
 * Values fingerprints: the agent HMACs the canonical (key-sorted) JSON of a release's values with a key derived
 * from its own token, so the hub can compare two reports for equality but never learn the values. A new token
 * means a new key: fingerprints are only compared under the same key id.
 *
 * Object comparison (agent side, compareObject) looks only at fields the manifest sets, like Flux's drift
 * detection: whatever the API server or a controller adds is never drift. Ignore rules (built-in and per
 * cluster) drop paths after that. Field paths only: no values leave the cluster.
 *
 * Pure: no DB, no network.
 */
import { createHash, createHmac } from "node:crypto";

export type DriftKind = "version" | "values" | "outside" | "git" | "objects" | "paused" | "crd";
export type DriftSeverity = "breaking" | "warning" | "notice";
export type DriftResponse = "notify" | "notify_and_plan" | "track";
export type Driver = "flux" | "argocd" | "helm" | "managed";

export const DRIFT_KIND_LABEL: Record<DriftKind, string> = {
  version: "Version moved",
  values: "Values changed",
  outside: "Changed outside Charthouse",
  git: "Edited in Git",
  objects: "Objects edited",
  paused: "Paused or out of sync",
  crd: "CRD drift",
};

/** Kinds in running text: "version moved, edited in Git" (acronyms keep their case). */
export const driftKindsText = (kinds: readonly DriftKind[]) => kinds.map((k) => DRIFT_KIND_LABEL[k]).map((l) => (/^[A-Z]{2}/.test(l) ? l : `${l[0]!.toLowerCase()}${l.slice(1)}`)).join(", ");

const SEVERITY_RANK: Record<DriftSeverity, number> = { notice: 0, warning: 1, breaking: 2 };
export const worseDrift = (a: DriftSeverity, b: DriftSeverity): DriftSeverity => (SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a);
export const driftRank = (s: DriftSeverity) => SEVERITY_RANK[s];

// ---------------------------------------------------------------------------
// Canonical JSON and the values fingerprint

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Key-sorted JSON (arrays keep their order; undefined map entries dropped), the same bytes for equal values. */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): Json => {
    if (v === undefined || v === null) return null;
    if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : norm(x)));
    if (typeof v === "object") {
      const o = v as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(o)
          .filter((k) => o[k] !== undefined)
          .sort()
          .map((k) => [k, norm(o[k])]),
      );
    }
    if (typeof v === "number" || typeof v === "boolean" || typeof v === "string") return v;
    return String(v);
  };
  return JSON.stringify(norm(value));
}

const FINGERPRINT_CONTEXT = "charthouse-values-fingerprint";

/** The fingerprint key: HMAC(token, context). Never sent; its id (first 16 hex of its sha256) is. */
export function fingerprintKey(token: string): { key: Buffer; id: string } {
  const key = createHmac("sha256", token).update(FINGERPRINT_CONTEXT).digest();
  return { key, id: createHash("sha256").update(key).digest("hex").slice(0, 16) };
}

/** `<keyId>:<hmac>`: HMAC-SHA256 of the canonical JSON of `values` under the token's derived key. Empty values ({} or null) fingerprint like {}. */
export function valuesFingerprint(token: string, values: unknown): string {
  const { key, id } = fingerprintKey(token);
  const v = values === null || values === undefined ? {} : values;
  return `${id}:${createHmac("sha256", key).update(canonicalJson(v)).digest("hex")}`;
}

export const fingerprintKeyId = (fp: string | null | undefined): string | null => (fp && /^[0-9a-f]{16}:[0-9a-f]{64}$/.test(fp) ? fp.slice(0, 16) : null);
/** Short form for display: the first 8 hex of the HMAC. */
export const shortFingerprint = (fp: string | null | undefined): string | null => (fp && fingerprintKeyId(fp) ? fp.slice(17, 25) : null);

/** Both fingerprints exist under the same key and differ. Different keys (a rotated token) can't be compared: null. */
export function valuesDiffer(baseline: string | null | undefined, live: string | null | undefined): boolean | null {
  const a = fingerprintKeyId(baseline);
  const b = fingerprintKeyId(live);
  if (!a || !b || a !== b) return null;
  return baseline !== live;
}

// ---------------------------------------------------------------------------
// Field paths

/**
 * Path syntax: dotted keys (`spec.replicas`), keys that aren't plain identifiers in quotes
 * (`metadata.annotations["kubectl.kubernetes.io/restartedAt"]`), list items by name (`containers[name=app]`) or by
 * index (`args[0]`). Patterns add `*` (any characters inside one segment) and `**` (any number of segments).
 */
export type PathSeg = { key: string } | { name: string } | { index: number };

const PLAIN = /^[A-Za-z_$][A-Za-z0-9_$-]*$/;

export function formatPath(segs: PathSeg[]): string {
  let out = "";
  for (const s of segs) {
    if ("key" in s) out += PLAIN.test(s.key) ? (out ? `.${s.key}` : s.key) : `[${JSON.stringify(s.key)}]`;
    else if ("name" in s) out += `[name=${s.name}]`;
    else out += `[${s.index}]`;
  }
  return out;
}

/** Tokens: `k:<key>` for keys, `b:<inside>` for name/index brackets, `**` for any segments. Patterns keep their `*`. */
export function pathTokens(path: string): string[] {
  const out: string[] = [];
  let i = 0;
  let cur = "";
  const flush = () => {
    if (cur) out.push(cur === "**" ? "**" : `k:${cur}`);
    cur = "";
  };
  while (i < path.length) {
    const ch = path[i]!;
    if (ch === ".") {
      flush();
      i++;
    } else if (ch === "[") {
      flush();
      const quoted = path[i + 1] === '"';
      if (quoted) {
        let j = i + 2;
        let key = "";
        while (j < path.length && path[j] !== '"') {
          if (path[j] === "\\" && j + 1 < path.length) j++;
          key += path[j];
          j++;
        }
        out.push(`k:${key}`);
        i = path.indexOf("]", j) + 1 || path.length;
      } else {
        const end = path.indexOf("]", i);
        const inner = end === -1 ? path.slice(i + 1) : path.slice(i + 1, end);
        out.push(`b:${inner}`);
        i = end === -1 ? path.length : end + 1;
      }
    } else {
      cur += ch;
      i++;
    }
  }
  flush();
  return out;
}

const globCache = new Map<string, RegExp>();
function glob(pattern: string): RegExp {
  let re = globCache.get(pattern);
  if (!re) {
    re = new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    globCache.set(pattern, re);
  }
  return re;
}

/** A segment glob: `*` matches anything (also inside a segment), otherwise literal. */
export const globMatch = (pattern: string, value: string) => (pattern.includes("*") ? glob(pattern).test(value) : pattern === value);

/** Does `pattern` match `path` or one of its parents (ignoring `spec.replicas` covers everything under it)? */
export function pathMatches(pattern: string, path: string): boolean {
  const p = pathTokens(pattern);
  const t = pathTokens(path);
  const go = (pi: number, ti: number): boolean => {
    if (pi === p.length) return true; // a prefix matched
    if (p[pi] === "**") {
      for (let k = ti; k <= t.length; k++) if (go(pi + 1, k)) return true;
      return false;
    }
    if (ti === t.length) return false;
    const a = p[pi]!;
    const b = t[ti]!;
    if (a.slice(0, 2) !== b.slice(0, 2)) return false;
    return globMatch(a.slice(2), b.slice(2)) && go(pi + 1, ti + 1);
  };
  return go(0, 0);
}

// ---------------------------------------------------------------------------
// Ignore rules

export type IgnoreRule = { id: string; kind?: string | null; path: string; namespace?: string | null; label?: string | null; note?: string | null };
export type RuleSource = "builtin" | "environment" | "cluster";

const SIDECARS = ["istio-proxy", "istio-init", "istio-validation", "linkerd-proxy", "linkerd-init", "linkerd-network-validator", "vault-agent", "vault-agent-init"];
const POD = ["spec.template.spec", "spec.jobTemplate.spec.template.spec"];

/** Built-in rules: on for every cluster, shown as Built-in and not removable. */
export const BUILTIN_IGNORE_RULES: readonly IgnoreRule[] = [
  { id: "builtin:hpa-replicas", path: "spec.replicas", note: "When a HorizontalPodAutoscaler targets the object" },
  { id: "builtin:restarted-at", path: '**.annotations["kubectl.kubernetes.io/restartedAt"]', note: "kubectl rollout restart" },
  { id: "builtin:ca-bundle", path: "**.caBundle", note: "cert-manager (and other) CA bundle injection" },
  ...POD.flatMap((p, i) => [
    ...SIDECARS.flatMap((c) => [
      { id: `builtin:sidecar-${i}-${c}`, path: `${p}.containers[name=${c}]`, note: "Injected sidecar" },
      { id: `builtin:init-${i}-${c}`, path: `${p}.initContainers[name=${c}]`, note: "Injected init container" },
    ]),
    { id: `builtin:mesh-volumes-${i}`, path: `${p}.volumes[name=istio-*]`, note: "Injected mesh volumes" },
    { id: `builtin:linkerd-volumes-${i}`, path: `${p}.volumes[name=linkerd-*]`, note: "Injected mesh volumes" },
    { id: `builtin:vault-volumes-${i}`, path: `${p}.volumes[name=vault-*]`, note: "Injected Vault agent volumes" },
  ]),
  { id: "builtin:istio-annotations", path: '**.annotations["sidecar.istio.io/*"]', note: "Istio injection annotations" },
  { id: "builtin:linkerd-annotations", path: '**.annotations["linkerd.io/*"]', note: "Linkerd injection annotations" },
  { id: "builtin:vault-annotations", path: '**.annotations["vault.hashicorp.com/agent-inject-status"]', note: "Vault agent injection status" },
];

/** Problems with a custom rule, or null. */
export function ignoreRuleProblem(r: { path: string; label?: string | null; namespace?: string | null }): string | null {
  const path = r.path.trim();
  if (!path) return "Give a field path";
  if (/[\s]/.test(path)) return "A field path has no spaces";
  if (!pathTokens(path).length) return "That isn't a field path";
  if (r.label && !/^[^=\s]+=[^=\s]*$/.test(r.label.trim())) return "A label is key=value";
  if (r.namespace && /\s/.test(r.namespace)) return "A namespace pattern has no spaces";
  return null;
}

export type DriftObjectRef = { kind: string; namespace: string | null; name: string; labels?: Record<string, string> | null };

/**
 * Does a rule cover this path on this object? Kind and namespace (glob) must match when set; a label rule needs
 * the object's labels (only the agent has them: the hub skips label rules on reported paths). The HPA rule only
 * applies to objects an HPA targets.
 */
export function ruleCovers(rule: IgnoreRule, obj: DriftObjectRef, path: string, ctx: { hpaTargeted?: boolean } = {}): boolean {
  if (rule.id === "builtin:hpa-replicas" && !ctx.hpaTargeted) return false;
  if (rule.kind && rule.kind !== obj.kind) return false;
  if (rule.namespace && !globMatch(rule.namespace, obj.namespace ?? "")) return false;
  if (rule.label) {
    if (!obj.labels) return false;
    const [k, v = ""] = rule.label.split("=");
    if (obj.labels[k!] !== v) return false;
  }
  return pathMatches(rule.path, path);
}

/** The paths no rule covers. */
export const unignoredPaths = (paths: string[], obj: DriftObjectRef, rules: readonly IgnoreRule[], ctx: { hpaTargeted?: boolean } = {}) => paths.filter((p) => !rules.some((r) => ruleCovers(r, obj, p, ctx)));

// ---------------------------------------------------------------------------
// Comparing a live object with its manifest

export const OBJECT_DRIFT_LIMITS = { objectsPerRelease: 50, pathsPerObject: 20, manifestObjects: 200, comparedPerReport: 2000, manifestBytes: 4 * 1024 * 1024 } as const;

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const QUANTITY = /^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$/;
const FACTOR: Record<string, number> = { m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60 };

function quantity(v: unknown): number | null {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return null;
  const m = QUANTITY.exec(v.trim());
  if (!m) return null;
  return Number(m[1]) * (m[2] ? FACTOR[m[2]]! : 1);
}

/** Equal after normalizing what the API server rewrites: numbers vs numeric strings, Kubernetes quantities (1000m = 1, 1Gi = 1073741824). */
export function scalarEqual(desired: unknown, live: unknown): boolean {
  if (desired === live) return true;
  if (live === undefined || live === null) return false;
  if (String(desired) === String(live)) return true;
  const a = quantity(desired);
  const b = quantity(live);
  return a !== null && b !== null && Math.abs(a - b) <= Math.abs(a) * 1e-9;
}

const named = (xs: unknown[]) => xs.length > 0 && xs.every((x) => isMap(x) && typeof x.name === "string");

function walk(d: unknown, l: unknown, path: PathSeg[], out: string[], max: number) {
  if (out.length > max) return;
  if (d === null || d === undefined) return; // unset in the manifest: the cluster may default it
  if (isMap(d)) {
    const keys = Object.keys(d);
    if (!keys.length) return;
    if (!isMap(l)) {
      out.push(formatPath(path));
      return;
    }
    for (const k of keys) walk(d[k], l[k], [...path, { key: k }], out, max);
    return;
  }
  if (Array.isArray(d)) {
    if (!d.length) return;
    if (!Array.isArray(l)) {
      out.push(formatPath(path));
      return;
    }
    if (named(d)) {
      for (const e of d as Record<string, unknown>[]) {
        const le = l.find((x) => isMap(x) && x.name === e.name);
        const at = [...path, { name: String(e.name) }];
        if (le === undefined) out.push(formatPath(at));
        else walk(e, le, at, out, max);
      }
      return;
    }
    if (d.some(isMap)) {
      d.forEach((e, i) => (i < l.length ? walk(e, l[i], [...path, { index: i }], out, max) : out.push(formatPath([...path, { index: i }]))));
      return;
    }
    if (d.length !== l.length || d.some((x, i) => !scalarEqual(x, l[i]))) out.push(formatPath(path));
    return;
  }
  if (!scalarEqual(d, l)) out.push(formatPath(path));
}

/**
 * Field paths where the live object differs from what the manifest sets. Only fields the manifest sets are
 * compared (status, server-set metadata and defaults never count); metadata is compared on labels and
 * annotations only. Lists of named items (containers, ports, volumes, env) match by name.
 */
export function compareObject(desired: Record<string, unknown>, live: Record<string, unknown>, max: number = OBJECT_DRIFT_LIMITS.pathsPerObject): { paths: string[]; truncated: boolean } {
  const out: string[] = [];
  const meta = isMap(desired.metadata) ? desired.metadata : {};
  const liveMeta = isMap(live.metadata) ? live.metadata : {};
  for (const k of ["labels", "annotations"] as const) walk(meta[k], liveMeta[k], [{ key: "metadata" }, { key: k }], out, max);
  for (const [k, v] of Object.entries(desired)) {
    if (k === "apiVersion" || k === "kind" || k === "metadata" || k === "status") continue;
    walk(v, live[k], [{ key: k }], out, max);
  }
  const paths = [...new Set(out)];
  return { paths: paths.slice(0, max), truncated: paths.length > max };
}

// ---------------------------------------------------------------------------
// Classification

export type FluxFacts = { suspended: boolean; ready: boolean | null; reason: string | null; driftDetection: "enabled" | "warn" | "disabled" | null };
export type ArgoFacts = { syncStatus: string | null; automated: boolean };
export type ObjectDriftFacts = { objects: { kind: string; namespace: string | null; name: string; fieldPaths: string[] }[]; truncated?: boolean };

export type ReleaseDriftInput = {
  driver: Driver;
  managedBy: "helm" | "flux" | "argocd";
  baseline: { version: string; valuesFingerprint: string | null; revision: number | null };
  /** Versions Charthouse delivered to this release before the baseline (older last-known-good records). */
  deliveredBefore: string[];
  live: {
    version: string;
    valuesFingerprint: string | null;
    revision: number | null;
    status: string;
    flux?: FluxFacts | null;
    argo?: ArgoFacts | null;
    argoOutOfSync?: { kind: string; namespace: string | null; name: string }[] | null;
    objectDrift?: ObjectDriftFacts | null;
  };
  /** Files Charthouse wrote that were edited in the repo (flux, argocd); null: not checked. */
  git?: { paths: string[]; versionChanged: boolean } | null;
  /** A Charthouse rollout for this release is in flight: version and values changes are expected. */
  rolloutInFlight: boolean;
  compareObjects: boolean;
};

export type DriftFinding = { kind: DriftKind; severity: DriftSeverity; title: string; detail: string; fact: string };

const PENDING = /^pending-(install|upgrade|rollback)$/;

/** Every kind of drift a release shows now (empty: none), each with its severity. */
export function classifyReleaseDrift(x: ReleaseDriftInput): DriftFinding[] {
  const out: DriftFinding[] = [];
  const b = x.baseline;
  const l = x.live;
  if (!x.rolloutInFlight && l.version !== b.version) {
    const before = x.deliveredBefore.includes(l.version);
    out.push({
      kind: "version",
      severity: before ? "warning" : "breaking",
      title: `${b.version} → ${l.version}`,
      detail: before
        ? `Charthouse delivered ${b.version}; the release is back on ${l.version}, a version Charthouse delivered before, with no Charthouse rollout behind it.`
        : `Charthouse delivered ${b.version}; the release runs ${l.version}, which no Charthouse rollout delivered.`,
      fact: `version:${l.version}`,
    });
  }
  const differ = valuesDiffer(b.valuesFingerprint, l.valuesFingerprint);
  const revisionMoved = l.revision !== null && b.revision !== null && l.revision > b.revision;
  if (!x.rolloutInFlight && l.version === b.version && revisionMoved && differ === null) {
    out.push({
      kind: "outside",
      severity: "warning",
      title: `Helm revision ${b.revision} → ${l.revision}`,
      detail: `The release moved from Helm revision ${b.revision} (what Charthouse delivered) to ${l.revision} on the same chart version, with no Charthouse rollout behind it. Values may or may not have changed: this cluster's agent doesn't send values fingerprints.`,
      fact: `outside:${l.revision}`,
    });
  }
  if (!x.rolloutInFlight && differ) {
    out.push({
      kind: "values",
      severity: "warning",
      title: "Values fingerprint changed",
      detail: `The release's values changed since Charthouse delivered it${l.revision !== null && b.revision !== null && l.revision !== b.revision ? ` (Helm revision ${b.revision} → ${l.revision})` : ""}, with no Charthouse rollout behind it. Charthouse only compares fingerprints: it never sees the values.`,
      fact: `values:${l.valuesFingerprint}`,
    });
  }
  if ((x.driver === "flux" || x.driver === "argocd") && x.git?.paths.length) {
    out.push({
      kind: "git",
      severity: x.git.versionChanged ? "breaking" : "warning",
      title: `${x.git.paths.length === 1 ? "1 file" : `${x.git.paths.length} files`} edited in Git${x.git.versionChanged ? ", chart version changed" : ""}`,
      detail: `${x.git.paths.join(", ")} no longer match${x.git.paths.length === 1 ? "es" : ""} what Charthouse wrote${x.git.versionChanged ? "; the edit changes the chart version" : ""}.`,
      fact: `git:${[...x.git.paths].sort().join(",")}:${x.git.versionChanged}`,
    });
  }
  if (x.compareObjects) {
    let objects: ObjectDriftFacts["objects"] = [];
    if (x.managedBy === "argocd") objects = (l.argoOutOfSync ?? []).map((r) => ({ ...r, fieldPaths: [] }));
    else if (!(x.managedBy === "flux" && l.flux?.driftDetection === "enabled")) objects = (l.objectDrift?.objects ?? []).filter((o) => o.fieldPaths.length);
    if (objects.length) {
      const paths = objects.reduce((n, o) => n + o.fieldPaths.length, 0);
      out.push({
        kind: "objects",
        severity: "warning",
        title: `${objects.length === 1 ? "1 object" : `${objects.length} objects`} edited${l.objectDrift?.truncated ? " (and more)" : ""}`,
        detail:
          x.managedBy === "argocd"
            ? `Argo CD reports ${objects.map((o) => `${o.kind}/${o.name}`).join(", ")} OutOfSync.`
            : `${objects.map((o) => `${o.kind}/${o.name}`).join(", ")} differ${objects.length === 1 ? "s" : ""} from the release manifest${paths ? ` in ${paths === 1 ? "1 field" : `${paths} fields`}` : ""}.`,
        fact: `objects:${objects.map((o) => `${o.kind}/${o.namespace ?? ""}/${o.name}=${[...o.fieldPaths].sort().join(",")}`).sort().join(";")}`,
      });
    }
  }
  const paused = pausedReason(x);
  if (paused) out.push({ kind: "paused", severity: "notice", title: paused.title, detail: paused.detail, fact: `paused:${paused.title}` });
  return out;
}

function pausedReason(x: ReleaseDriftInput): { title: string; detail: string } | null {
  const l = x.live;
  if (x.managedBy === "flux" && l.flux) {
    if (l.flux.suspended) return { title: "Suspended in Flux", detail: "The HelmRelease has spec.suspend: true, so Flux won't apply changes (Charthouse's included) until it's resumed." };
    if (l.flux.ready === false) return { title: "Not Ready in Flux", detail: `The HelmRelease isn't Ready${l.flux.reason ? ` (${l.flux.reason})` : ""}: what Git holds may not be what runs.` };
  }
  if (x.managedBy === "argocd" && l.argo?.syncStatus === "OutOfSync") {
    return l.argo.automated
      ? { title: "OutOfSync in Argo CD", detail: "Argo CD reports the Application OutOfSync: the live state differs from Git." }
      : { title: "Auto-sync off, changes pending", detail: "The Application has no automated sync and is OutOfSync: changes in Git wait for someone to sync in Argo CD." };
  }
  if (x.managedBy === "helm") {
    if (PENDING.test(l.status)) return { title: `Stuck ${l.status}`, detail: `The Helm release is ${l.status}: an install, upgrade or rollback didn't finish, and Helm refuses another until it's resolved.` };
    if (l.status === "failed") return { title: "Helm release failed", detail: "The last Helm operation on the release failed." };
  }
  return null;
}

/** Checks that need data today's agents don't send (the Go agent does): values fingerprints, object comparison, Flux status. */
export type AgentCheck = "values" | "objects" | "flux";
export function checksNeedingAgent(x: Pick<ReleaseDriftInput, "managedBy" | "baseline" | "live" | "compareObjects">): AgentCheck[] {
  const out: AgentCheck[] = [];
  if (!fingerprintKeyId(x.live.valuesFingerprint) || !fingerprintKeyId(x.baseline.valuesFingerprint)) out.push("values");
  if (x.compareObjects && x.managedBy !== "argocd" && !x.live.objectDrift && !(x.managedBy === "flux" && x.live.flux?.driftDetection === "enabled")) out.push("objects");
  if (x.managedBy === "flux" && !x.live.flux) out.push("flux");
  return out;
}

/** The worst severity among findings (null: none). */
export const overallSeverity = (findings: { severity: DriftSeverity }[]): DriftSeverity | null => (findings.length ? findings.reduce<DriftSeverity>((w, f) => worseDrift(w, f.severity), "notice") : null);

/** A digest of the drift state: a snooze holds while it's unchanged and ends when anything else changes. */
export const driftStateDigest = (findings: { fact: string }[]) => createHash("sha256").update(findings.map((f) => f.fact).sort().join("\n")).digest("hex");

/** CRD drift (core/drift) on the Drift page: listed with these severities (its rules don't change). */
export function crdDriftSeverity(status: "behind" | "ahead" | "modified"): DriftSeverity {
  return status === "behind" ? "notice" : "warning";
}

// ---------------------------------------------------------------------------
// Settings

export type DriftSettingsRow = { enabled: boolean | null; compareObjects: boolean | null; response: DriftResponse | null; ignoreRules: IgnoreRule[] };
export type DriftSettings = {
  enabled: boolean;
  compareObjects: boolean;
  response: DriftResponse;
  from: { enabled: RuleSourceOrDefault; compareObjects: RuleSourceOrDefault; response: RuleSourceOrDefault };
  rules: (IgnoreRule & { source: RuleSource })[];
};
type RuleSourceOrDefault = "default" | "environment" | "cluster";

/** Defaults (look for drift where there's an agent, compare objects, notify), then the environment's, then the cluster's. Ignore rules add up. */
export function resolveDriftSettings(environment: DriftSettingsRow | null, cluster: DriftSettingsRow | null, hasAgent: boolean): DriftSettings {
  const pick = <K extends "enabled" | "compareObjects" | "response">(k: K, dflt: NonNullable<DriftSettingsRow[K]>): [NonNullable<DriftSettingsRow[K]>, RuleSourceOrDefault] => {
    if (cluster && cluster[k] !== null && cluster[k] !== undefined) return [cluster[k] as NonNullable<DriftSettingsRow[K]>, "cluster"];
    if (environment && environment[k] !== null && environment[k] !== undefined) return [environment[k] as NonNullable<DriftSettingsRow[K]>, "environment"];
    return [dflt, "default"];
  };
  const [enabled, fe] = pick("enabled", hasAgent);
  const [compareObjects, fc] = pick("compareObjects", true);
  const [response, fr] = pick("response", "notify" as DriftResponse);
  return {
    enabled,
    compareObjects,
    response,
    from: { enabled: fe, compareObjects: fc, response: fr },
    rules: [...BUILTIN_IGNORE_RULES.map((r) => ({ ...r, source: "builtin" as const })), ...(environment?.ignoreRules ?? []).map((r) => ({ ...r, source: "environment" as const })), ...(cluster?.ignoreRules ?? []).map((r) => ({ ...r, source: "cluster" as const }))],
  };
}
