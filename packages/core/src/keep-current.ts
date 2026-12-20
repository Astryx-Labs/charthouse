/**
 * Keep current: when a new chart version reaches the catalog, plan the rollout for every cluster of an
 * environment that runs the chart, under that environment's rules (packages/domain/src/keep-current.ts
 * gathers the facts; these decide). Pure: no DB, no network.
 *
 * - Policy per chart × environment: mode off | propose | auto, follow patch | minor | any.
 * - Follow: which newer versions qualify, measured from what a cluster runs. Stable versions only; a
 *   prerelease qualifies only when the version it starts from names one of the same release (the way a
 *   SemVer range admits prereleases only when a comparator names one).
 * - Breaking or CRD-changing versions always fall back to propose. Auto-start is only for non-breaking,
 *   no-CRD-change, scan-passing versions.
 * - A newer version supersedes a pending (not started) keep-current plan for the same chart and
 *   environment instead of queueing behind it.
 * - Image tag overrides that only repeat the old chart's defaults move to the new defaults; overrides a
 *   person pinned stay and are flagged; image tags another tool owns (Flux image automation, Argo CD
 *   Image Updater) are left alone.
 * - Flux image automation markers (`# {"$imagepolicy": …}`) are read, carried and removed here.
 */
import { isMap, isScalar, isSeq, parseDocument, type Document, type Node } from "yaml";

import { compareSemVer, parseSemVer, type SemVer } from "./semver";

export type KeepMode = "off" | "propose" | "auto";
export type KeepFollow = "patch" | "minor" | "any";
export const KEEP_MODES: readonly KeepMode[] = ["off", "propose", "auto"];
export const KEEP_FOLLOWS: readonly KeepFollow[] = ["patch", "minor", "any"];

export const FOLLOW_LABEL: Record<KeepFollow, string> = { patch: "patch only", minor: "patch and minor", any: "any version" };
export const MODE_LABEL: Record<KeepMode, string> = { off: "Off", propose: "Propose", auto: "Auto-start" };

/** The system actor keep-current acts as, in rollout timelines, the automation log and the audit log. Never a person. */
export const KEEP_CURRENT_ACTOR = { id: "system:keep-current", name: "keep-current" } as const;

// ---------------------------------------------------------------------------
// Follow

const sameRelease = (a: SemVer, b: SemVer) => a.major === b.major && a.minor === b.minor && a.patch === b.patch;

/**
 * Whether `candidate` is a version keep-current may move a cluster running `running` to: newer, inside the
 * follow range (patch: same major.minor; minor: same major, i.e. "up to the next major", 0.x included;
 * any: every newer version), and stable unless `running` is a prerelease of the same major.minor.patch.
 */
export function followAllows(running: string, candidate: string, follow: KeepFollow): boolean {
  const r = parseSemVer(running);
  const c = parseSemVer(candidate);
  if (!r || !c || compareSemVer(c, r) <= 0) return false;
  if (c.prerelease.length && !(r.prerelease.length && sameRelease(r, c))) return false;
  if (follow === "patch") return c.major === r.major && c.minor === r.minor;
  if (follow === "minor") return c.major === r.major;
  return true;
}

/**
 * The version to plan for an environment: the newest catalog version some cluster's running version may
 * follow to. Null when none qualifies (every cluster is current, or newer versions are outside the range).
 */
export function pickTarget(running: readonly string[], catalog: readonly string[], follow: KeepFollow): string | null {
  let best: { v: string; s: SemVer } | null = null;
  for (const v of catalog) {
    const s = parseSemVer(v);
    if (!s || !running.some((r) => followAllows(r, v, follow))) continue;
    if (!best || compareSemVer(s, best.s) > 0) best = { v, s };
  }
  return best?.v ?? null;
}

// ---------------------------------------------------------------------------
// Propose or auto-start

export type KeepFacts = {
  mode: KeepMode;
  /** The plan's CRD severity (worst upgrade path). */
  severity: "safe" | "warning" | "breaking";
  /** Any path adds, changes or removes a CRD. */
  crdChanges: boolean;
  /** The scan policy's decision for the version in this environment. */
  scan: "pass" | "warn" | "block";
  /** Delivery drivers of the plan's targets. */
  drivers?: readonly ("flux" | "argocd" | "helm" | "managed")[];
};

/**
 * Why Auto-start isn't offered for some drivers yet (shown on the policy page and on the plan):
 * - Argo CD: Charthouse's Applications don't sync automatically and the agent reports the spec's target
 *   revision, so a merged PR can look healthy before anything synced: no auto-start, no auto-merge.
 * - helm / managed: no Git review behind them and an environment may need no approval, so a person always
 *   approves (Charthouse's approvals are the only gate for direct drivers).
 */
export const AUTO_START_LIMITS = {
  argocd: "Auto-start and auto-merge aren't available for Argo CD clusters yet: Charthouse can't tell a merged PR from a synced one there",
  direct: "direct drivers (helm, managed) always wait for a person's approval: there's no Git review behind them",
} as const;

export type KeepDecision = { action: "none" } | { action: "propose"; reasons: string[] } | { action: "auto"; reason: string };

/**
 * What keep-current does with a planned version: nothing (off), propose (a person approves), or auto-start
 * (approved by the keep-current system actor, then started by auto-advance). Breaking or CRD-changing
 * versions, and versions the scan policy only warns about, always fall back to propose.
 */
export function keepDecision(f: KeepFacts): KeepDecision {
  if (f.mode === "off") return { action: "none" };
  if (f.scan === "block") return { action: "none" };
  if (f.mode === "propose") return { action: "propose", reasons: ["policy mode is Propose"] };
  const reasons: string[] = [];
  if (f.severity === "breaking") reasons.push("breaking CRD changes always wait for a person");
  if (f.crdChanges) reasons.push("CRD changes always wait for a person");
  if (f.scan !== "pass") reasons.push("the scan policy warns about this version");
  if (f.drivers?.includes("argocd")) reasons.push(AUTO_START_LIMITS.argocd);
  if (f.drivers?.some((d) => d === "helm" || d === "managed")) reasons.push(AUTO_START_LIMITS.direct);
  if (reasons.length) return { action: "propose", reasons: [...new Set(reasons)] };
  return { action: "auto", reason: "non-breaking, no CRD changes, scan policy passing" };
}

// ---------------------------------------------------------------------------
// Supersede

export type PendingKeep = { ref: string; version: string; status: "planned" | "approved" | "running" | "paused" | "done" | "aborted" };

/**
 * A new candidate against the environment's keep-current rollouts for the same chart: skip when one already
 * plans this version or a newer one (pending or running); otherwise abort the pending ones (planned or
 * approved: nothing delivered yet) for older versions, so the newer version replaces them instead of queueing.
 * Running ones stay; their locks make the new plan wait (and say so).
 */
export function supersedeDecision(pending: readonly PendingKeep[], candidate: string): { skip: string | null; supersede: string[] } {
  const c = parseSemVer(candidate);
  const active = pending.filter((p) => p.status !== "done" && p.status !== "aborted");
  for (const p of active) {
    const s = parseSemVer(p.version);
    if (p.version === candidate || (s && c && compareSemVer(s, c) >= 0)) return { skip: `${p.ref} already plans ${p.version}`, supersede: [] };
  }
  return { skip: null, supersede: active.filter((p) => p.status === "planned" || p.status === "approved").map((p) => p.ref) };
}

// ---------------------------------------------------------------------------
// Image overrides

type Vals = Record<string, unknown>;
const isObj = (v: unknown): v is Vals => !!v && typeof v === "object" && !Array.isArray(v);

function leaves(v: unknown, prefix: string[] = [], out: { path: string[]; value: unknown }[] = []) {
  if (isObj(v)) for (const [k, x] of Object.entries(v)) leaves(x, [...prefix, k], out);
  else out.push({ path: prefix, value: v });
  return out;
}

function getAt(v: unknown, path: readonly string[]): unknown {
  let cur = v;
  for (const k of path) {
    if (!isObj(cur)) return undefined;
    cur = cur[k];
  }
  return cur;
}

/** An image tag (or a whole image reference) in values: a `tag` under a key naming an image, or a string image reference at such a key. */
export function isImagePath(path: readonly string[], value: unknown): boolean {
  if (typeof value !== "string" || !path.length) return false;
  const last = path[path.length - 1]!.toLowerCase();
  const above = path.slice(0, -1).some((k) => /image/i.test(k));
  if (last === "tag" || last === "digest") return above || path.length === 1;
  return /image$/i.test(last) && /[:@]/.test(value);
}

export type OverrideUpdate = { path: string; from: string; to: string };
export type PinnedOverride = { path: string; value: string; oldDefault: string | null; newDefault: string };

/**
 * Image overrides of one release when moving from `oldDefaults` to `newDefaults`: an override equal to the
 * old chart default only repeats it, so it moves to the new default (`updates`); one that differs was pinned
 * by a person (or a tool) and stays (`pinned`, shown on the plan). Only paths whose default changes count.
 * With `automation` (Flux image automation or Argo CD Image Updater owns the tags), nothing is updated and
 * nothing is flagged: keep-current moves the chart only.
 */
export function imageOverrideUpdates(oldDefaults: Vals, newDefaults: Vals, overrides: Vals, opts: { automation?: boolean } = {}): { updates: OverrideUpdate[]; pinned: PinnedOverride[] } {
  const updates: OverrideUpdate[] = [];
  const pinned: PinnedOverride[] = [];
  if (opts.automation) return { updates, pinned };
  for (const { path, value } of leaves(overrides)) {
    if (!isImagePath(path, value)) continue;
    const before = getAt(oldDefaults, path);
    const after = getAt(newDefaults, path);
    if (typeof after !== "string" || before === after) continue;
    const key = path.join(".");
    if (value === before) updates.push({ path: key, from: value as string, to: after });
    else if (value !== after) pinned.push({ path: key, value: value as string, oldDefault: typeof before === "string" ? before : null, newDefault: after });
  }
  return { updates, pinned };
}

/** Apply updates to a values object (a copy): each only where the value is still the one it was planned from. */
export function applyOverrideUpdates(values: Vals, updates: readonly OverrideUpdate[]): { values: Vals; applied: OverrideUpdate[] } {
  const out = structuredClone(values);
  const applied: OverrideUpdate[] = [];
  for (const u of updates) {
    const path = u.path.split(".");
    let cur: unknown = out;
    for (const k of path.slice(0, -1)) cur = isObj(cur) ? cur[k] : undefined;
    const last = path[path.length - 1]!;
    if (isObj(cur) && cur[last] === u.from) {
      cur[last] = u.to;
      applied.push(u);
    }
  }
  return { values: out, applied };
}

// ---------------------------------------------------------------------------
// Flux image automation markers

/** One `# {"$imagepolicy": "<ns>:<policy>[:tag|:name]"}` setter marker, at a values path (dots). */
export type ImageMarker = { path: string; policy: string };

const MARKER = /\{\s*"\$imagepolicy"\s*:\s*"([^"]+)"\s*\}/;

function walk(node: unknown, path: string[], visit: (n: Node, path: string[]) => void) {
  if (isMap(node)) {
    for (const pair of node.items) {
      const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
      if (isScalar(pair.value)) visit(pair.value as Node, [...path, key]);
      else walk(pair.value, [...path, key], visit);
    }
  } else if (isSeq(node)) node.items.forEach((x, i) => (isScalar(x) ? visit(x as Node, [...path, String(i)]) : walk(x, [...path, String(i)], visit)));
}

/** The image policy markers in a HelmRelease document's spec.values (paths relative to spec.values). */
export function readImageMarkers(helmReleaseText: string): ImageMarker[] {
  let doc: Document;
  try {
    doc = parseDocument(helmReleaseText);
  } catch {
    return [];
  }
  const values = doc.getIn(["spec", "values"], true);
  const out: ImageMarker[] = [];
  walk(values, [], (n, path) => {
    const m = MARKER.exec(`${(n as { comment?: string }).comment ?? ""}`);
    if (m) out.push({ path: path.join("."), policy: m[1]! });
  });
  return out;
}

/** Remove every `$imagepolicy` setter marker from a file, line by line (nothing else is re-formatted). */
export function stripImageMarkers(text: string): string {
  return text
    .split("\n")
    .map((line) => (MARKER.test(line) ? line.replace(/\s*#\s*\{\s*"\$imagepolicy"[^}]*\}\s*$/, "") : line))
    .join("\n");
}

/** Put markers back on a rendered HelmRelease (or values patch) document: each on its spec.values path, when that path holds a value. */
export function withImageMarkers(yamlText: string, markers: readonly ImageMarker[]): string {
  if (!markers.length) return yamlText;
  const doc = parseDocument(yamlText);
  let changed = false;
  for (const m of markers) {
    const node = doc.getIn(["spec", "values", ...m.path.split(".").map((k) => (/^\d+$/.test(k) ? Number(k) : k))], true);
    if (!isScalar(node)) continue;
    node.comment = ` {"$imagepolicy": "${m.policy}"}`;
    changed = true;
  }
  return changed ? doc.toString({ lineWidth: 0 }) : yamlText;
}

/** The ImagePolicy names (`ns/name`) a set of markers points at. */
export function markerPolicies(markers: readonly ImageMarker[]): string[] {
  return [...new Set(markers.map((m) => m.policy.split(":").slice(0, 2).join("/")))].sort();
}

// ---------------------------------------------------------------------------
// External image automation (detected from the agent's report)

export const ARGO_IMAGE_UPDATER_PREFIX = "argocd-image-updater.argoproj.io/";

export type FluxImagePolicyFact = { namespace: string; name: string; /** status.latestRef / latestImage: repo[:tag]. */ image: string | null };
export type ImageAutomation = { kind: "flux"; policies: string[] } | { kind: "argocd-image-updater"; images: string | null } | null;

const repoOf = (image: string) => {
  const at = image.indexOf("@");
  const ref = at >= 0 ? image.slice(0, at) : image;
  const colon = ref.lastIndexOf(":");
  return (colon > ref.lastIndexOf("/") ? ref.slice(0, colon) : ref).replace(/^docker\.io\/(library\/)?/, "");
};

/**
 * Who changes a release's image tags besides Charthouse:
 * - Argo CD Image Updater: the Application carries argocd-image-updater.argoproj.io/* annotations.
 * - Flux image automation: the markers aren't visible in the cluster, so it's inferred: the release runs
 *   images that aren't its chart version's defaults AND ImagePolicies exist; when a policy names its image,
 *   it must be one the release runs.
 * Null without evidence (an agent without the read rules reports no policies: no detection).
 */
export function detectImageAutomation(input: {
  managedBy: "helm" | "flux" | "argocd";
  annotations?: Record<string, string> | null;
  differsFromChartDefaults: boolean | null;
  runningImages: readonly string[];
  policies: readonly FluxImagePolicyFact[] | null;
}): ImageAutomation {
  if (input.managedBy === "argocd") {
    const keys = Object.keys(input.annotations ?? {}).filter((k) => k.startsWith(ARGO_IMAGE_UPDATER_PREFIX));
    if (keys.length) return { kind: "argocd-image-updater", images: input.annotations?.[`${ARGO_IMAGE_UPDATER_PREFIX}image-list`] ?? null };
    return null;
  }
  if (input.managedBy !== "flux" || input.differsFromChartDefaults !== true || !input.policies?.length) return null;
  const running = new Set(input.runningImages.map(repoOf));
  const named = input.policies.filter((p) => p.image);
  const matched = named.length ? named.filter((p) => running.has(repoOf(p.image!))) : input.policies;
  if (!matched.length) return null;
  return { kind: "flux", policies: matched.map((p) => `${p.namespace}/${p.name}`).sort() };
}

export const AUTOMATION_LABEL = { flux: "Flux image automation", "argocd-image-updater": "Argo CD Image Updater" } as const;
