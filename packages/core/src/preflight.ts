/**
 * Preflight: validate live custom resources against the schema a CRD upgrade
 * would install, before it ships. The spoke agent runs the validator inside
 * the cluster; only counts and field paths leave it, never values.
 *
 * These are the pure parts both sides agree on: which schema a live object is
 * checked against, how a validator error becomes a field path, and how paths
 * are ranked.
 */

/** Paths reported per CRD and target revision. */
export const MAX_PREFLIGHT_PATHS = 20;

type CrdVersion = { name: string; served?: boolean; storage?: boolean; schema?: { openAPIV3Schema?: Record<string, unknown> } };

export type SchemaChoice = {
  /** The target CRD version whose schema is used. */
  version: string;
  /** Why this version: the object's own version, or the target's storage version because it stops serving the object's. */
  rule: "same-version" | "version-not-served";
  schema: Record<string, unknown> | null;
};

/**
 * The target-revision schema a live object of API version `liveVersion` is checked against:
 * the same version when the target still serves it, otherwise the target's storage version
 * (where the API server would convert it with strategy None).
 */
export function chooseSchema(targetVersions: CrdVersion[], liveVersion: string): SchemaChoice | null {
  const same = targetVersions.find((v) => v.name === liveVersion && v.served !== false);
  if (same) return { version: same.name, rule: "same-version", schema: same.schema?.openAPIV3Schema ?? null };
  const storage = targetVersions.find((v) => v.storage) ?? targetVersions.find((v) => v.served !== false);
  if (!storage) return null;
  return { version: storage.name, rule: "version-not-served", schema: storage.schema?.openAPIV3Schema ?? null };
}

/**
 * The schema as a JSON Schema validator should see it. `metadata` is left out: the API
 * server validates it itself, and object names aren't what a CRD upgrade changes.
 */
export function validationSchema(openAPIV3Schema: Record<string, unknown>): Record<string, unknown> {
  const s = structuredClone(openAPIV3Schema);
  const props = s.properties as Record<string, unknown> | undefined;
  if (props) delete props.metadata;
  if (Array.isArray(s.required)) s.required = (s.required as string[]).filter((k) => k !== "metadata");
  return s;
}

/**
 * A validator error as a field path with array indices folded, so the same
 * problem in many objects counts once per path: `/spec/rules/3/host` → `spec.rules[].host`.
 * A missing required property is named: `spec.tls` + `secretName` → `spec.tls.secretName`.
 */
export function errorPath(instancePath: string, missingProperty?: string): string {
  const parts = instancePath
    .split("/")
    .slice(1)
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  if (missingProperty) parts.push(missingProperty);
  let out = "";
  for (const p of parts) out += /^\d+$/.test(p) ? "[]" : out ? `.${p}` : p;
  return out || "(object)";
}

/** Most frequent first, then by path; at most `max`. */
export function topPaths(counts: Map<string, number>, max = MAX_PREFLIGHT_PATHS): { path: string; count: number }[] {
  return [...counts]
    .map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))
    .slice(0, max);
}
