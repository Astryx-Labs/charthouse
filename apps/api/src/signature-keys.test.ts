import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { signatureKeyReader } from "./signature-keys";

const PUB = "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEexample0000000000000000000000\n-----END PUBLIC KEY-----\n";

describe("signature key reader", () => {
  test("reads a mounted public key by reference; refuses private keys, traversal and missing files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sigkeys-"));
    await mkdir(join(dir, "release-key"));
    await writeFile(join(dir, "release-key", "cosign.pub"), PUB);
    await writeFile(join(dir, "release-key", "other.pub"), PUB);
    await mkdir(join(dir, "private"));
    await writeFile(join(dir, "private", "cosign.pub"), "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n");
    const read = signatureKeyReader(dir);
    expect(await read("charthouse/release-key")).toBe(PUB);
    expect(await read("charthouse/release-key:other.pub")).toBe(PUB);
    expect(await read("charthouse/private")).toBeNull();
    expect(await read("charthouse/missing")).toBeNull();
    expect(await read("../etc/passwd")).toBeNull();
    expect(await read("charthouse/release-key:../../x")).toBeNull();
  });
});
