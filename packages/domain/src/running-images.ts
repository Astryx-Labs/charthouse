/**
 * The images releases actually run (agent reports: spec image reference + digest from pod status), stored
 * per cluster and release in observed_release_images. Scanning and every security view read them through
 * scanning.ts (runningReleaseImages): values override images (a FIPS rebuild instead of the vendor's image,
 * Flux image automation bumping tags), so a chart version's defaults aren't what runs.
 */
import { runningImageSource } from "@charthouse/core/vulnerabilities";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray } from "drizzle-orm";

const { observedReleaseImages } = schema;

type Managed = "helm" | "flux" | "argocd";
export type ReportedImage = { image: string; digest: string | null; containers: string[]; init: boolean };
type ReportedRelease = { managedBy: Managed; namespace: string; name: string; images?: ReportedImage[] };

export const releaseKey = (r: { managedBy: string; namespace: string; name: string }) => `${r.managedBy}/${r.namespace}/${r.name}`;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** contracts AGENT_IMAGES_PER_RELEASE (the API validates reports against it). */
const AGENT_IMAGES_PER_RELEASE = 50;

/**
 * Apply one report (inside its transaction, clusters.ingestReport): releases that carry `images` replace
 * theirs; releases without the field (older agents, RUNNING_IMAGES=false, no pod access) keep what was last
 * seen; releases gone from the report lose theirs.
 */
export async function storeRunningImages(db: Db, clusterId: string, releases: ReportedRelease[], now: Date): Promise<void> {
  const present = new Set(releases.map(releaseKey));
  const existing = await db
    .select({ id: observedReleaseImages.id, managedBy: observedReleaseImages.managedBy, namespace: observedReleaseImages.namespace, name: observedReleaseImages.name })
    .from(observedReleaseImages)
    .where(eq(observedReleaseImages.clusterId, clusterId));
  const replaced = new Set(releases.filter((r) => r.images).map(releaseKey));
  const drop = existing.filter((e) => !present.has(releaseKey(e)) || replaced.has(releaseKey(e))).map((e) => e.id);
  for (let i = 0; i < drop.length; i += 1000) await db.delete(observedReleaseImages).where(and(eq(observedReleaseImages.clusterId, clusterId), inArray(observedReleaseImages.id, drop.slice(i, i + 1000))));

  const rows: (typeof observedReleaseImages.$inferInsert)[] = [];
  for (const r of releases) {
    if (!r.images) continue;
    const seen = new Set<string>();
    for (const img of r.images.slice(0, AGENT_IMAGES_PER_RELEASE)) {
      const digest = img.digest && DIGEST.test(img.digest) ? img.digest : null;
      const key = `${img.image}\u0000${digest ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const src = runningImageSource(img.image);
      rows.push({
        clusterId,
        managedBy: r.managedBy,
        namespace: r.namespace,
        name: r.name,
        image: img.image.slice(0, 512),
        registry: src?.registry ?? null,
        repository: src?.repository ?? null,
        tag: src?.tag ?? null,
        digest,
        containers: img.containers.slice(0, 20),
        init: img.init,
        observedAt: now,
      });
    }
  }
  for (let i = 0; i < rows.length; i += 1000) await db.insert(observedReleaseImages).values(rows.slice(i, i + 1000));
}
