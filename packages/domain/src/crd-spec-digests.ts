/**
 * crd_revisions.spec_digest: the core/drift spec digest of each stored CRD revision, which live CRDs (the agent
 * sends the same digest of their spec) are compared with. Computed once at import (charts.recordCrdRevisions), so
 * cluster state (clusters.loadCatalog) reads a short string instead of loading and parsing every manifest of
 * every running chart version. Revisions are immutable, so a digest never goes stale.
 *
 * Revisions stored before the column existed are filled in by the crd-spec-digests job, in batches; until then
 * readers compute the digest from the manifest themselves (specDigestsFor).
 */
import { crdSpecDigest } from "@charthouse/core/drift";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { asc, eq, inArray, isNull } from "drizzle-orm";
import { parse } from "yaml";

const { crdRevisions } = schema;

export const SPEC_DIGEST_JOB = "crd-spec-digests";
/** Manifests read per batch (a CRD manifest can be a few hundred KB). */
const BATCH = 200;

/** The spec digest of a stored manifest (YAML), as live CRDs are digested. */
export function manifestSpecDigest(manifest: string): string {
  const obj = parse(manifest) as { spec?: unknown } | null;
  return crdSpecDigest(obj?.spec);
}

/** Digests for revisions whose spec_digest isn't stored yet (from their manifests), written back as a side effect. */
export async function specDigestsFor(db: Db, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < ids.length; i += BATCH) {
    const rows = await db.select({ id: crdRevisions.id, manifest: crdRevisions.manifest }).from(crdRevisions).where(inArray(crdRevisions.id, ids.slice(i, i + BATCH)));
    for (const r of rows) {
      const d = manifestSpecDigest(r.manifest);
      out.set(r.id, d);
      await db.update(crdRevisions).set({ specDigest: d }).where(eq(crdRevisions.id, r.id));
    }
  }
  return out;
}

/**
 * The crd-spec-digests job: fill in spec_digest for revisions stored before it existed, `limit` per run in
 * batches (so a large catalog is done over a few runs, without one long transaction). Returns how many it filled
 * and whether any are left.
 */
export async function backfillSpecDigests(db: Db, limit = 5_000): Promise<{ filled: number; remaining: boolean }> {
  let filled = 0;
  while (filled < limit) {
    const rows = await db
      .select({ id: crdRevisions.id, manifest: crdRevisions.manifest })
      .from(crdRevisions)
      .where(isNull(crdRevisions.specDigest))
      .orderBy(asc(crdRevisions.id))
      .limit(Math.min(BATCH, limit - filled));
    if (!rows.length) return { filled, remaining: false };
    for (const r of rows) await db.update(crdRevisions).set({ specDigest: manifestSpecDigest(r.manifest) }).where(eq(crdRevisions.id, r.id));
    filled += rows.length;
  }
  const [left] = await db.select({ id: crdRevisions.id }).from(crdRevisions).where(isNull(crdRevisions.specDigest)).limit(1);
  return { filled, remaining: !!left };
}
