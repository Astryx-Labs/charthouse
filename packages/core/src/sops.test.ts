import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateX25519Identity, identityToRecipient } from "age-encryption";
import { parse, stringify } from "yaml";

import { checkSecretDocument, checkSopsDocument, decryptSops, encryptSecretManifest, encryptSops, isAgeIdentity, isAgeRecipient, SECRET_ENCRYPTED_REGEX } from "./sops";

const identity = await generateX25519Identity();
const recipient = await identityToRecipient(identity);
const other = await generateX25519Identity();
const otherRecipient = await identityToRecipient(other);

describe("age keys", () => {
  test("recognises recipients and identities", () => {
    expect(isAgeRecipient(recipient)).toBe(true);
    expect(isAgeIdentity(identity)).toBe(true);
    expect(isAgeRecipient(identity)).toBe(false);
    expect(isAgeRecipient("age1short")).toBe(false);
  });
});

describe("encryptSops / decryptSops", () => {
  test("round trip with types, nesting and lists", async () => {
    const tree = { auth: { password: "s3cr3t", port: 5432, ratio: 0.5, on: true }, list: ["a", "b"], empty: "" };
    const doc = await encryptSops(tree, { recipients: [recipient] });
    expect(doc).not.toContain("s3cr3t");
    const parsed = parse(doc) as { auth: { password: string }; sops: { age: { recipient: string }[]; mac: string; unencrypted_suffix: string } };
    expect(parsed.auth.password).toMatch(/^ENC\[AES256_GCM,data:.*,type:str\]$/);
    expect(parsed.sops.age[0]!.recipient).toBe(recipient);
    expect(parsed.sops.unencrypted_suffix).toBe("_unencrypted");
    expect(await decryptSops(doc, [identity])).toEqual(tree);
  });

  test("every recipient can decrypt; others can't", async () => {
    const doc = await encryptSops({ a: "x" }, { recipients: [recipient, otherRecipient] });
    expect(await decryptSops(doc, [other])).toEqual({ a: "x" });
    const stranger = await generateX25519Identity();
    await expect(decryptSops(doc, [stranger])).rejects.toThrow(/not a recipient|None of the given/);
  });

  test("a tampered value fails", async () => {
    const doc = parse(await encryptSops({ a: "x", b: "y" }, { recipients: [recipient] })) as Record<string, unknown>;
    // Swap two ciphertexts: each is bound to its path by the additional data.
    [doc.a, doc.b] = [doc.b, doc.a];
    await expect(decryptSops(stringify(doc), [identity])).rejects.toThrow(/tampered/);
  });

  test("changing an unencrypted field breaks the MAC", async () => {
    const doc = await encryptSecretManifest({ name: "web-secrets-env-prod", namespace: "web", values: { "auth.password": "pw" }, recipients: [recipient] });
    const tampered = doc.replace("namespace: web", "namespace: evil");
    expect(tampered).not.toBe(doc);
    await expect(decryptSops(tampered, [identity])).rejects.toThrow(/MAC mismatch/);
    const plain = await decryptSops(doc, [identity]);
    expect((plain.stringData as Record<string, string>)["auth.password"]).toBe("pw");
  });

  test("refuses bad recipients", async () => {
    await expect(encryptSops({ a: "x" }, { recipients: [] })).rejects.toThrow();
    await expect(encryptSops({ a: "x" }, { recipients: [identity] })).rejects.toThrow(/Not an age public key/);
  });
});

describe("checkSecretDocument", () => {
  test("accepts an encrypted Secret and reads its name, namespace, keys and recipients", async () => {
    const doc = await encryptSecretManifest({ name: "web-secrets-env-prod", namespace: "web", values: { "db.url": "postgres://x", "auth.password": "pw" }, recipients: [recipient, otherRecipient] });
    const c = checkSecretDocument(doc);
    expect(c.problems).toEqual([]);
    expect(c.ok).toBe(true);
    expect(c.name).toBe("web-secrets-env-prod");
    expect(c.namespace).toBe("web");
    expect(c.keys).toEqual(["auth.password", "db.url"]);
    expect(c.recipients.sort()).toEqual([recipient, otherRecipient].sort());
    expect(parse(doc).metadata.name).toBe("web-secrets-env-prod");
  });

  test("refuses plaintext", async () => {
    const doc = parse(await encryptSecretManifest({ name: "s", namespace: "web", values: { pw: "x" }, recipients: [recipient] }));
    doc.stringData.pw = "plaintext";
    const c = checkSecretDocument(stringify(doc));
    expect(c.ok).toBe(false);
    expect(c.problems.join(" ")).toMatch(/not encrypted/);
    expect(checkSecretDocument(stringify({ apiVersion: "v1", kind: "Secret", metadata: { name: "s", namespace: "web" }, stringData: { pw: "x" } })).ok).toBe(false);
  });

  test("refuses data:, other kinds and a missing sops block", async () => {
    const doc = parse(await encryptSecretManifest({ name: "s", namespace: "web", values: { pw: "x" }, recipients: [recipient] }));
    expect(checkSecretDocument(stringify({ ...doc, kind: "ConfigMap" })).ok).toBe(false);
    expect(checkSecretDocument(stringify({ ...doc, data: { a: "eA==" } })).ok).toBe(false);
    const { sops: _, ...noSops } = doc;
    expect(checkSecretDocument(stringify(noSops)).ok).toBe(false);
    expect(checkSopsDocument({ a: "x" }).ok).toBe(false);
  });
});

// Interop with the real sops binary, when it's installed (brew install sops).
const sops = Bun.which("sops");
describe.skipIf(!sops)("sops binary interop", () => {
  const run = async (args: string[], env: Record<string, string>) => {
    const p = Bun.spawn([sops!, ...args], { env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), ...env }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(`sops ${args[0]}: ${err}`);
    return out;
  };

  test("sops decrypts what we encrypt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "charthouse-sops-"));
    try {
      const doc = await encryptSecretManifest({ name: "web-secrets-env-prod", namespace: "web", values: { "auth.password": "pw", "db.url": "postgres://u@h/db" }, recipients: [recipient, otherRecipient] });
      writeFileSync(join(dir, "secret.yaml"), doc);
      const out = parse(await run(["--decrypt", join(dir, "secret.yaml")], { SOPS_AGE_KEY: identity }));
      expect(out.stringData).toEqual({ "auth.password": "pw", "db.url": "postgres://u@h/db" });
      const generic = await encryptSops({ a: { b: "c", n: 3, f: 1.5, t: false }, l: ["x", "y"] }, { recipients: [recipient] });
      writeFileSync(join(dir, "values.yaml"), generic);
      expect(parse(await run(["--decrypt", join(dir, "values.yaml")], { SOPS_AGE_KEY: identity }))).toEqual({ a: { b: "c", n: 3, f: 1.5, t: false }, l: ["x", "y"] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("we decrypt what sops encrypts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "charthouse-sops-"));
    try {
      writeFileSync(join(dir, "secret.yaml"), stringify({ apiVersion: "v1", kind: "Secret", metadata: { name: "x", namespace: "web" }, type: "Opaque", stringData: { "auth.password": "pw" } }));
      const enc = await run(["--encrypt", "--age", recipient, "--encrypted-regex", SECRET_ENCRYPTED_REGEX, join(dir, "secret.yaml")], {});
      expect(checkSecretDocument(enc).ok).toBe(true);
      const plain = await decryptSops(enc, [identity]);
      expect((plain.stringData as Record<string, string>)["auth.password"]).toBe("pw");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
