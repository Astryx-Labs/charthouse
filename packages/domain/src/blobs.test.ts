import { createHash } from "node:crypto";

import { describe, expect, test } from "bun:test";

import { memoryBlobStore, s3BlobStore, type BlobStore } from "./blobs";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function roundTrip(store: BlobStore) {
  const bytes = crypto.getRandomValues(new Uint8Array(4096));
  const digest = sha(bytes);
  expect(await store.get(digest)).toBeNull();
  await store.put(digest, bytes, "application/gzip");
  await store.put(digest, bytes, "application/gzip"); // idempotent
  expect(sha((await store.get(digest))!)).toBe(digest);
  expect(store.put("not-a-digest", bytes, "application/gzip")).rejects.toThrow(/sha256/);
  // GC: listed with its stored time, then deleted (deleting again is fine).
  const listed: { digest: string; storedAt: Date }[] = [];
  for await (const b of store.list()) listed.push(b);
  const mine = listed.find((b) => b.digest === digest);
  expect(mine).toBeDefined();
  expect(Math.abs(mine!.storedAt.getTime() - Date.now())).toBeLessThan(10 * 60_000);
  await store.delete(digest);
  await store.delete(digest);
  expect(await store.get(digest)).toBeNull();
}

describe("memoryBlobStore", () => {
  test("round trip, idempotent put, digest checked", () => roundTrip(memoryBlobStore()));
});

// Runs against a real S3-compatible store when one is configured, e.g. SeaweedFS from compose:
//   docker compose --profile s3 up -d
//   S3_TEST_ENDPOINT=http://localhost:8333 S3_TEST_BUCKET=charthouse-test \
//   S3_TEST_ACCESS_KEY_ID=charthouse S3_TEST_SECRET_ACCESS_KEY=charthouse-dev-secret bun test
const s3 = process.env.S3_TEST_ENDPOINT;
describe.skipIf(!s3)("s3BlobStore (live)", () => {
  test("round trip against the configured endpoint", () =>
    roundTrip(
      s3BlobStore({
        endpoint: s3!,
        bucket: process.env.S3_TEST_BUCKET ?? "charthouse-test",
        accessKeyId: process.env.S3_TEST_ACCESS_KEY_ID ?? "",
        secretAccessKey: process.env.S3_TEST_SECRET_ACCESS_KEY ?? "",
      }),
    ));
});
