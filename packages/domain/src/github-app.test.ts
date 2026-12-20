import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { githubAppKeyFile, parseGithubAppKey } from "./github-app";

const rsa = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

describe("GitHub App key file", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ch-app-key-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  test("missing until mounted, then read; re-read when it changes; cached otherwise", async () => {
    const path = join(dir, "private-key.pem");
    let reads = 0;
    const source = githubAppKeyFile(path, {
      stat: async (p) => {
        const s = await Bun.file(p).stat();
        return { mtimeMs: s.mtimeMs, size: s.size };
      },
      readFile: async (p) => {
        reads++;
        return Bun.file(p).text();
      },
    });
    expect((await source.read()).state).toBe("missing");

    const first = rsa();
    await writeFile(path, first);
    const a = await source.read();
    expect([a.state, a.privateKey]).toEqual(["ok", first]);
    await source.read();
    expect(reads).toBe(1);

    // Rotated (Kubernetes swaps the mounted file): picked up without a restart.
    const second = rsa();
    await writeFile(path, second);
    await utimes(path, new Date(), new Date(Date.now() + 5_000));
    const b = await source.read();
    expect([b.state, b.privateKey]).toEqual(["ok", second]);
    expect(reads).toBe(2);

    await writeFile(path, "not a key");
    await utimes(path, new Date(), new Date(Date.now() + 10_000));
    expect((await source.read()).state).toBe("invalid");

    await rm(path);
    expect((await source.read()).state).toBe("missing");
  });

  test("only RSA PEM keys parse", () => {
    expect(parseGithubAppKey(rsa())).toEqual({ ok: true });
    expect(parseGithubAppKey("hello").ok).toBe(false);
    const ed = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(parseGithubAppKey(ed).ok).toBe(false);
  });
});
