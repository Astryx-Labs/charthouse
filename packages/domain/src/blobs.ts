/**
 * Content-addressed storage for binary artifacts (original chart archives,
 * nested subchart .tgz included), keyed by sha256.
 *
 *   postgres  the `blobs` table; the default, fine for local dev and small installs
 *   s3        any S3-compatible store (SeaweedFS, MinIO, AWS S3) via Bun's S3 client
 *
 * Credentials for S3 come from the environment (a Kubernetes/SOPS secret
 * mounted as env), never from the database.
 *
 * `list` and `delete` exist for the retention job's garbage collection only
 * (packages/domain/src/retention.ts): it deletes blobs no chart version has
 * referenced for over 7 days, and nothing else calls `delete`.
 */
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { asc, eq, gt } from "drizzle-orm";

export interface BlobStore {
  readonly kind: "postgres" | "s3";
  /** Idempotent: storing the same digest twice is a no-op. */
  put(digest: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(digest: string): Promise<Uint8Array | null>;
  /** Every stored blob's digest and when it was stored (GC only). */
  list(): AsyncIterable<{ digest: string; storedAt: Date }>;
  /** Remove one blob; a missing one is not an error (GC only). */
  delete(digest: string): Promise<void>;
}

const DIGEST = /^[0-9a-f]{64}$/;
function checkDigest(digest: string) {
  if (!DIGEST.test(digest)) throw new Error(`Not a sha256 digest: ${digest}`);
}

export function postgresBlobStore(db: Db): BlobStore {
  return {
    kind: "postgres",
    async put(digest, bytes, contentType) {
      checkDigest(digest);
      await db.insert(schema.blobs).values({ digest, contentType, size: bytes.byteLength, bytes }).onConflictDoNothing();
    },
    async get(digest) {
      checkDigest(digest);
      const [row] = await db.select({ bytes: schema.blobs.bytes }).from(schema.blobs).where(eq(schema.blobs.digest, digest));
      return row?.bytes ?? null;
    },
    async *list() {
      // Keyset pages of digests only: never the bytes.
      let after = "";
      for (;;) {
        const page = await db
          .select({ digest: schema.blobs.digest, storedAt: schema.blobs.createdAt })
          .from(schema.blobs)
          .where(gt(schema.blobs.digest, after))
          .orderBy(asc(schema.blobs.digest))
          .limit(1000);
        yield* page;
        if (page.length < 1000) return;
        after = page[page.length - 1]!.digest;
      }
    },
    async delete(digest) {
      checkDigest(digest);
      await db.delete(schema.blobs).where(eq(schema.blobs.digest, digest));
    },
  };
}

export type S3BlobStoreOptions = {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
};

export function s3BlobStore(opts: S3BlobStoreOptions): BlobStore {
  const client = new Bun.S3Client({
    endpoint: opts.endpoint,
    bucket: opts.bucket,
    accessKeyId: opts.accessKeyId,
    secretAccessKey: opts.secretAccessKey,
    region: opts.region ?? "us-east-1",
  });
  const key = (digest: string) => `sha256/${digest.slice(0, 2)}/${digest}`;
  return {
    kind: "s3",
    async put(digest, bytes, contentType) {
      checkDigest(digest);
      const file = client.file(key(digest));
      if (await file.exists()) return;
      await file.write(bytes, { type: contentType });
    },
    async get(digest) {
      checkDigest(digest);
      const file = client.file(key(digest));
      if (!(await file.exists())) return null;
      return new Uint8Array(await file.arrayBuffer());
    },
    async *list() {
      let continuationToken: string | undefined;
      do {
        const page = await client.list({ prefix: "sha256/", maxKeys: 1000, ...(continuationToken ? { continuationToken } : {}) });
        for (const o of page.contents ?? []) {
          const digest = o.key.split("/").pop() ?? "";
          if (DIGEST.test(digest)) yield { digest, storedAt: o.lastModified ? new Date(o.lastModified) : new Date() };
        }
        continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
      } while (continuationToken);
    },
    async delete(digest) {
      checkDigest(digest);
      await client.file(key(digest)).delete();
    },
  };
}

/** In-memory store for tests. `storedAt` can be backdated for GC tests. */
export function memoryBlobStore(): BlobStore & { size: () => number; backdate: (digest: string, at: Date) => void } {
  const map = new Map<string, { bytes: Uint8Array; storedAt: Date }>();
  return {
    kind: "postgres",
    async put(digest, bytes) {
      checkDigest(digest);
      if (!map.has(digest)) map.set(digest, { bytes, storedAt: new Date() });
    },
    async get(digest) {
      return map.get(digest)?.bytes ?? null;
    },
    async *list() {
      for (const [digest, b] of [...map]) yield { digest, storedAt: b.storedAt };
    },
    async delete(digest) {
      map.delete(digest);
    },
    size: () => map.size,
    backdate(digest, at) {
      const b = map.get(digest);
      if (b) b.storedAt = at;
    },
  };
}
