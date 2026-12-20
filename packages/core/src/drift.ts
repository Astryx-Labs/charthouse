/**
 * Comparing a live CRD (as a cluster reports it) with a revision Charthouse
 * stores. Whole manifests never match: live objects carry uid,
 * resourceVersion, managedFields and status, and controllers inject
 * conversion-webhook CA bundles. Both sides therefore hash the CRD's `spec`
 * only, normalized: keys sorted, injected or defaulted fields removed.
 *
 * The agent and the hub both use this, so equal specs give equal digests.
 */
import { createHash } from "node:crypto";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function sortKeys(v: Json): Json {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, Json>)[k]!)]),
    );
  }
  return v;
}

/** The spec minus what a cluster adds or defaults on its own. */
export function normalizeCrdSpec(spec: unknown): Json {
  const s = structuredClone((spec ?? {}) as Record<string, Json>);
  const conversion = s.conversion as Record<string, Json> | undefined;
  const webhook = conversion?.webhook as Record<string, Json> | undefined;
  const clientConfig = webhook?.clientConfig as Record<string, Json> | undefined;
  // Injected at runtime (cert-manager cainjector and friends).
  if (clientConfig) delete clientConfig.caBundle;
  // The API server defaults strategy None when conversion is absent.
  if (conversion && conversion.strategy === "None" && Object.keys(conversion).length === 1) delete s.conversion;
  return sortKeys(s);
}

/** sha256 of the normalized spec; the unit of "same CRD". */
export function crdSpecDigest(spec: unknown): string {
  return createHash("sha256").update(JSON.stringify(normalizeCrdSpec(spec))).digest("hex");
}

export type CrdDriftStatus =
  /** Live spec equals the revision the running chart version ships. */
  | "in_sync"
  /** Live spec equals an older revision: Helm skipped a CRD upgrade. */
  | "behind"
  /** Live spec equals a newer revision: something else applied a newer CRD. */
  | "ahead"
  /** Live spec matches no stored revision (edited by hand, or a version Charthouse hasn't imported). */
  | "modified"
  /** No release on the cluster ships this CRD in a chart version Charthouse knows. */
  | "untracked";

/**
 * Classify a live CRD against the revisions of the chart that owns it,
 * ordered newest first by upgrade order, and the index of the revision the
 * running chart version ships.
 */
export function classifyDrift(liveDigest: string, revisionsNewestFirst: { digest: string }[], expectedIndex: number | null): CrdDriftStatus {
  if (expectedIndex === null || expectedIndex < 0 || expectedIndex >= revisionsNewestFirst.length) return "untracked";
  if (revisionsNewestFirst[expectedIndex]!.digest === liveDigest) return "in_sync";
  const at = revisionsNewestFirst.findIndex((r) => r.digest === liveDigest);
  if (at === -1) return "modified";
  return at > expectedIndex ? "behind" : "ahead";
}
