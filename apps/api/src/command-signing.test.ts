import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateSigningKey, keyId, publicKeyToBase64 } from "@charthouse/core/commands";

import { commandSignerSource, loadCommandSigner } from "./command-signing";

describe("command signing key", () => {
  test("reads the mounted key file", () => {
    const dir = mkdtempSync(join(tmpdir(), "charthouse-sign-"));
    const { privateKeyPem, publicKey } = generateSigningKey();
    writeFileSync(join(dir, "key.pem"), privateKeyPem);
    const signer = loadCommandSigner({ COMMAND_SIGNING_KEY_FILE: join(dir, "key.pem"), NODE_ENV: "production" }, { log: () => {} });
    expect(signer?.keyId).toBe(keyId(publicKey));
    expect(signer?.publicKey).toBe(publicKeyToBase64(publicKey));
    rmSync(dir, { recursive: true, force: true });
  });

  test("production without a key: signing is off", () => {
    const logs: string[] = [];
    expect(loadCommandSigner({ NODE_ENV: "production" }, { log: (m) => logs.push(m) })).toBeNull();
    expect(logs[0]).toMatch(/COMMAND_SIGNING_KEY_FILE is not set/);
  });

  test("development without a key: a dev key is generated once, kept private, logged as a dev key, and reused", () => {
    const dir = mkdtempSync(join(tmpdir(), "charthouse-sign-"));
    const logs: string[] = [];
    const a = loadCommandSigner({ NODE_ENV: "development" }, { devDir: dir, log: (m) => logs.push(m) });
    const b = loadCommandSigner({ NODE_ENV: "development" }, { devDir: dir, log: () => {} });
    expect(a?.keyId).toBe(b!.keyId);
    expect(logs[0]).toMatch(/DEV command signing key/);
    expect(statSync(join(dir, "command-signing-key.pem")).mode & 0o077).toBe(0);
    expect(readFileSync(join(dir, "command-signing-key.pem"), "utf8")).toContain("PRIVATE KEY");
    rmSync(dir, { recursive: true, force: true });
  });

  test("COMMAND_SIGNING_KEY_FILE set but the file is missing: boot doesn't throw, signing is off with a clear warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "charthouse-sign-"));
    const logs: string[] = [];
    const env = { COMMAND_SIGNING_KEY_FILE: join(dir, "missing.pem"), NODE_ENV: "production" };
    expect(() => commandSignerSource(env, { log: (m) => logs.push(m) })).not.toThrow();
    expect(loadCommandSigner(env, { log: () => {} })).toBeNull();
    const src = commandSignerSource(env, { log: () => {} });
    expect(src.current()).toBeNull();
    expect(src.status().state).toBe("missing");
    expect(logs.join("\n")).toMatch(/WARNING: No command signing key at .*missing\.pem/);
    expect(logs.join("\n")).toMatch(/command signing key not configured/);
    rmSync(dir, { recursive: true, force: true });
  });

  test("an unreadable or invalid key file: signing off, no crash", () => {
    const dir = mkdtempSync(join(tmpdir(), "charthouse-sign-"));
    writeFileSync(join(dir, "bad.pem"), "not a key");
    const logs: string[] = [];
    const src = commandSignerSource({ COMMAND_SIGNING_KEY_FILE: join(dir, "bad.pem"), NODE_ENV: "production" }, { log: (m) => logs.push(m) });
    expect(src.current()).toBeNull();
    expect(src.status().state).toBe("invalid");
    // A directory where the file should be: unreadable, still no crash.
    const dirAsFile = commandSignerSource({ COMMAND_SIGNING_KEY_FILE: dir, NODE_ENV: "production" }, { log: () => {} });
    expect(dirAsFile.current()).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  test("hot reload: a key mounted later, then rotated, is picked up without a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "charthouse-sign-"));
    const file = join(dir, "key.pem");
    let clock = 0;
    const logs: string[] = [];
    const src = commandSignerSource({ COMMAND_SIGNING_KEY_FILE: file, NODE_ENV: "production" }, { log: (m) => logs.push(m), now: () => clock, checkEveryMs: 1000 });
    expect(src.current()).toBeNull();

    const first = generateSigningKey();
    writeFileSync(file, first.privateKeyPem);
    // Within the check interval nothing is re-read.
    expect(src.current()).toBeNull();
    clock += 1000;
    expect(src.current()?.keyId).toBe(keyId(first.publicKey));

    const second = generateSigningKey();
    writeFileSync(file, `${second.privateKeyPem}\n`); // different size: a change even within the same mtime tick
    clock += 1000;
    expect(src.current()?.keyId).toBe(keyId(second.publicKey));

    rmSync(file);
    clock += 1000;
    expect(src.current()).toBeNull();
    expect(logs.filter((l) => l.includes("loaded"))).toHaveLength(2);
    rmSync(dir, { recursive: true, force: true });
  });
});
