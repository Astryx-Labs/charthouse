import { describe, expect, test } from "bun:test";

import { generateX25519Identity, identityToRecipient } from "age-encryption";

import { encryptSecretManifest } from "./sops";
import {
  adoptableConflict,
  archivePathFor,
  buildEnvelope,
  canonicalJson,
  commandSecrets,
  generateSigningKey,
  keyId,
  outputTail,
  payloadProblem,
  privateKeyFromPem,
  publicKeyFromBase64,
  publicKeyToBase64,
  signEnvelope,
  verifyCommand,
  type CommandEnvelope,
} from "./commands";

const CLUSTER = "11111111-1111-4111-8111-111111111111";
const ORG = "org-1";
const ID = "22222222-2222-4222-8222-222222222222";

const { privateKeyPem, publicKey } = generateSigningKey();
const privateKey = privateKeyFromPem(privateKeyPem);
const now = new Date("2026-12-03T10:00:00Z");

function envelope(over: Partial<CommandEnvelope> = {}): CommandEnvelope {
  return buildEnvelope({
    id: ID,
    clusterId: CLUSTER,
    organizationId: ORG,
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString(),
    nonce: "n-1",
    kind: "helm-rollback",
    payload: { release: "billing-api", namespace: "billing", revision: 0, timeoutSeconds: 300 },
    ...over,
  });
}
const opts = { publicKey, clusterId: CLUSTER, organizationId: ORG, now };

describe("canonicalJson", () => {
  test("sorts keys at every level, no whitespace, arrays keep order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: "x" } })).toBe('{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}');
  });
  test("the same object in any key order gives the same bytes", () => {
    expect(canonicalJson({ x: 1, y: [true, null] })).toBe(canonicalJson({ y: [true, null], x: 1 }));
  });
  test("refuses what JSON can't round-trip", () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow();
    expect(() => canonicalJson({ d: new Date() })).toThrow();
  });
});

describe("keys", () => {
  test("public keys round-trip through base64 SPKI", () => {
    const b64 = publicKeyToBase64(publicKey);
    expect(keyId(publicKeyFromBase64(b64))).toBe(keyId(publicKey));
  });
});

describe("verifyCommand", () => {
  test("a good command verifies", () => {
    const signed = signEnvelope(envelope(), privateKey);
    const out = verifyCommand(signed, opts);
    expect(out.ok).toBe(true);
    expect(signed.keyId).toBe(keyId(publicKey));
  });

  test("survives a JSON round trip with keys reordered", () => {
    const signed = signEnvelope(envelope(), privateKey);
    const e = signed.envelope;
    const reordered = JSON.parse(JSON.stringify({ payloadSha256: e.payloadSha256, payload: e.payload, kind: e.kind, nonce: e.nonce, expiresAt: e.expiresAt, issuedAt: e.issuedAt, organizationId: e.organizationId, clusterId: e.clusterId, id: e.id }));
    expect(verifyCommand({ ...signed, envelope: reordered }, opts).ok).toBe(true);
  });

  test("a tampered payload is rejected", () => {
    const signed = signEnvelope(envelope(), privateKey);
    const tampered = { ...signed, envelope: { ...signed.envelope, payload: { ...(signed.envelope.payload as object), revision: 3 } } };
    expect(verifyCommand(tampered, opts)).toEqual({ ok: false, reason: "bad signature" });
  });

  test("a payload that doesn't match its digest is rejected even when signed", () => {
    const e = { ...envelope(), payloadSha256: "0".repeat(64) };
    expect(verifyCommand(signEnvelope(e, privateKey), opts)).toEqual({ ok: false, reason: "payload digest mismatch" });
  });

  test("another key's signature is rejected", () => {
    const other = privateKeyFromPem(generateSigningKey().privateKeyPem);
    expect(verifyCommand(signEnvelope(envelope(), other), opts)).toEqual({ ok: false, reason: "bad signature" });
  });

  test("a command for another cluster is rejected", () => {
    const signed = signEnvelope(envelope({ clusterId: "33333333-3333-4333-8333-333333333333" }), privateKey);
    expect(verifyCommand(signed, opts)).toEqual({ ok: false, reason: "command is for another cluster" });
  });

  test("a command for another organization is rejected", () => {
    expect(verifyCommand(signEnvelope(envelope({ organizationId: "org-2" }), privateKey), opts)).toEqual({ ok: false, reason: "command is for another organization" });
  });

  test("an expired command is rejected", () => {
    const signed = signEnvelope(envelope(), privateKey);
    expect(verifyCommand(signed, { ...opts, now: new Date(now.getTime() + 11 * 60_000) })).toEqual({ ok: false, reason: "command expired" });
  });

  test("a lifetime over 15 minutes is rejected", () => {
    const signed = signEnvelope(envelope({ expiresAt: new Date(now.getTime() + 16 * 60_000).toISOString() }), privateKey);
    expect(verifyCommand(signed, opts)).toEqual({ ok: false, reason: "command lifetime over 15 minutes" });
  });

  test("a replayed nonce or id is rejected", () => {
    const signed = signEnvelope(envelope(), privateKey);
    const seen = new Set<string>();
    const lookup = (id: string, nonce: string) => seen.has(id) || seen.has(nonce);
    expect(verifyCommand(signed, { ...opts, seen: lookup }).ok).toBe(true);
    seen.add("n-1");
    expect(verifyCommand(signed, { ...opts, seen: lookup })).toEqual({ ok: false, reason: "command replayed (id or nonce already seen)" });
  });

  test("an unknown kind is rejected, even when signed", () => {
    const e = envelope({ kind: "exec" as never });
    expect(verifyCommand(signEnvelope(e, privateKey), opts)).toEqual({ ok: false, reason: "unknown command kind exec" });
  });

  test("garbage is rejected", () => {
    expect(verifyCommand(null, opts).ok).toBe(false);
    expect(verifyCommand({ envelope: {}, signature: "x" }, opts).ok).toBe(false);
  });
});

describe("payloadProblem", () => {
  const upgrade = { release: "web", namespace: "apps", chart: { ociRef: "oci://ghcr.io/acme/charts/web", version: "1.2.3" }, version: "1.2.3", valuesYaml: "a: 1\n", atomic: true, timeoutSeconds: 300 };
  test("accepts a well-formed helm-upgrade (OCI and archive)", () => {
    expect(payloadProblem("helm-upgrade", upgrade)).toBeNull();
    expect(payloadProblem("helm-upgrade", { ...upgrade, chart: { archivePath: archivePathFor(ID), sha256: null } })).toBeNull();
  });
  test("refuses flags smuggled into names and arbitrary archive URLs", () => {
    expect(payloadProblem("helm-upgrade", { ...upgrade, release: "--post-renderer=/bin/sh" })).toMatch(/release/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, version: "-1" })).toMatch(/version/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, chart: { archivePath: "https://evil.example/x.tgz", sha256: null } })).toMatch(/archivePath/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, extraArgs: ["--debug"] })).toMatch(/unexpected field extraArgs/);
  });
  test("apply-crds needs named manifests", () => {
    expect(payloadProblem("apply-crds", { crds: [] })).toMatch(/1 to 200/);
    expect(payloadProblem("apply-crds", { crds: [{ name: "widgets.example.com", manifest: "kind: CustomResourceDefinition" }] })).toBeNull();
  });
  test("timeouts are bounded", () => {
    expect(payloadProblem("helm-rollback", { release: "web", namespace: "apps", revision: 0, timeoutSeconds: 3600 })).toMatch(/timeoutSeconds/);
  });
  test("helm-uninstall: a release, a namespace and a bounded timeout, nothing else (no way to ask for --no-hooks)", () => {
    expect(payloadProblem("helm-uninstall", { release: "web", namespace: "apps", timeoutSeconds: 300 })).toBeNull();
    expect(payloadProblem("helm-uninstall", { release: "web", namespace: "apps", timeoutSeconds: 300, noHooks: true })).toMatch(/unexpected field noHooks/);
    expect(payloadProblem("helm-uninstall", { release: "--no-hooks", namespace: "apps", timeoutSeconds: 300 })).toMatch(/release/);
    expect(payloadProblem("helm-uninstall", { release: "web", namespace: "kube system", timeoutSeconds: 300 })).toMatch(/namespace/);
    expect(payloadProblem("helm-uninstall", { release: "web", namespace: "apps", timeoutSeconds: 5 })).toMatch(/timeoutSeconds/);
  });
  test("helm-upgrade signatures and their trust (signers by reference, never key material)", () => {
    const signatures = [{ digest: `sha256:${"a".repeat(64)}`, ref: "ghcr.io/acme/web", subject: "image", expected: "verified", signer: "CI", mode: "require" }];
    const keyless = { name: "CI", kind: "keyless", issuer: "https://token.actions.githubusercontent.com", identity: "https://github.com/acme/web/.github/workflows/release.yml@refs/heads/main", identityMatch: "exact", keyRef: null, trustedFor: "both" };
    const key = { name: "Release key", kind: "key", issuer: null, identity: null, identityMatch: "exact", keyRef: "security/cosign:cosign.pub", trustedFor: "images" };
    const trust = { trustedRoot: '{"mediaType":"application/vnd.dev.sigstore.trustedroot+json;version=0.1"}', signers: [keyless, key] };
    expect(payloadProblem("helm-upgrade", { ...upgrade, signatures, signatureTrust: trust })).toBeNull();
    expect(payloadProblem("helm-upgrade", { ...upgrade, signatures, signatureTrust: { ...trust, trustedRoot: null } })).toBeNull();
    expect(payloadProblem("helm-upgrade", { ...upgrade, signatureTrust: trust })).toMatch(/only with signatures/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, signatures, signatureTrust: { ...trust, extra: 1 } })).toMatch(/unexpected field extra/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, signatures, signatureTrust: { ...trust, signers: [{ ...key, publicKey: "x" }] } })).toMatch(/unexpected field publicKey/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, signatures, signatureTrust: { ...trust, signers: [{ ...key, keyRef: "/etc/passwd" }] } })).toMatch(/keyRef/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, signatures, signatureTrust: { ...trust, signers: [{ ...keyless, issuer: "http://x" }] } })).toMatch(/https issuer/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, signatures, signatureTrust: { ...trust, trustedRoot: "x".repeat(256 * 1024 + 1) } })).toMatch(/trustedRoot/);
  });
  test("apply-admission-policy: one charthouse-… object of the engine's kind, or null to delete", () => {
    const cip = "apiVersion: policy.sigstore.dev/v1beta1\nkind: ClusterImagePolicy\nmetadata:\n  name: charthouse-signatures\nspec: {}\n";
    expect(payloadProblem("apply-admission-policy", { engine: "policy-controller", name: "charthouse-signatures", manifest: cip })).toBeNull();
    expect(payloadProblem("apply-admission-policy", { engine: "kyverno", name: "charthouse-signatures", manifest: null })).toBeNull();
    expect(payloadProblem("apply-admission-policy", { engine: "kyverno", name: "charthouse-signatures", manifest: cip })).toMatch(/ClusterPolicy/);
    expect(payloadProblem("apply-admission-policy", { engine: "policy-controller", name: "other", manifest: null })).toMatch(/name/);
    expect(payloadProblem("apply-admission-policy", { engine: "policy-controller", name: "charthouse-signatures", manifest: `${cip}---\n${cip}` })).toMatch(/exactly one/);
  });
});

describe("outputTail", () => {
  test("masks credentials and keeps the tail", () => {
    const text = "line\npassword: hunter2\nAuthorization: Bearer abc.def\nchagent_secrettoken123\n" + "x".repeat(5000);
    const out = outputTail(text, ["chagent_secrettoken123"]);
    expect(out.length).toBeLessThanOrEqual(4096);
    const head = outputTail(text.slice(0, 90), ["chagent_secrettoken123"]);
    expect(head).not.toContain("hunter2");
    expect(head).not.toContain("abc.def");
    expect(head).not.toContain("chagent_secrettoken123");
  });
});

describe("CRD field ownership", () => {
  test("conflicts only with Helm are adopted; any other manager is a real conflict", () => {
    const helmOnly = 'Apply failed with 1 conflict: conflict with "helm": .spec.versions';
    expect(adoptableConflict(helmOnly)).toEqual({ adopt: true, managers: ["helm"] });
    const mixed = 'Apply failed with 2 conflicts: conflict with "helm": .spec.versions, conflict with "kustomize-controller": .spec.names';
    expect(adoptableConflict(mixed)).toEqual({ adopt: false, managers: ["helm", "kustomize-controller"] });
    expect(adoptableConflict("Apply failed: something else")).toEqual({ adopt: false, managers: [] });
  });
});

describe("helm-upgrade secrets part", async () => {
  const recipient = await identityToRecipient(await generateX25519Identity());
  const sopsDoc = await encryptSecretManifest({ name: "web-secrets-env-prod", namespace: "apps", values: { "auth.password": "hunter2-plaintext" }, recipients: [recipient] });
  const externalSecret = [
    "apiVersion: external-secrets.io/v1",
    "kind: ExternalSecret",
    "metadata: { name: web-secrets, namespace: apps }",
    "spec:",
    "  secretStoreRef: { kind: SecretStore, name: apps-secret-store }",
    "  target: { name: web-secrets, creationPolicy: Owner }",
    "  data: [{ secretKey: DB_URL, remoteRef: { key: web/prod/DB_URL } }]",
    "",
  ].join("\n");
  const secrets = {
    externalSecrets: [{ name: "web-secrets", manifest: externalSecret }],
    sopsSecrets: [{ name: "web-secrets-env-prod", scope: "environment prod", document: sopsDoc }],
    values: [{ secret: "web-secrets", key: "DB_URL", targetPath: "db.url" }],
  };
  const upgrade = { release: "web", namespace: "apps", chart: { ociRef: "oci://ghcr.io/acme/charts/web", version: "1.2.3" }, version: "1.2.3", valuesYaml: "a: 1\n", atomic: true, timeoutSeconds: 300 };

  test("a well-formed secrets part is accepted; the signature and digest cover it", () => {
    expect(payloadProblem("helm-upgrade", { ...upgrade, secrets })).toBeNull();
    const e = envelope({ kind: "helm-upgrade", payload: { ...upgrade, secrets } });
    const without = envelope({ kind: "helm-upgrade", payload: upgrade });
    expect(e.payloadSha256).not.toBe(without.payloadSha256);
    const signed = signEnvelope(e, privateKey);
    expect(verifyCommand(signed, opts).ok).toBe(true);
    // Dropping the ExternalSecret (or swapping a document) breaks the signature.
    const tampered = structuredClone(signed);
    (tampered.envelope.payload as { secrets: typeof secrets }).secrets.externalSecrets = [];
    expect(verifyCommand(tampered, opts)).toEqual({ ok: false, reason: "bad signature" });
  });

  test("never plaintext: a Secret with an unencrypted value is refused", () => {
    const plain = "apiVersion: v1\nkind: Secret\nmetadata: { name: web-secrets-env-prod, namespace: apps }\nstringData: { auth.password: hunter2 }\n";
    expect(payloadProblem("helm-upgrade", { ...upgrade, secrets: { ...secrets, sopsSecrets: [{ name: "web-secrets-env-prod", scope: "x", document: plain }] } })).toMatch(/isn't an accepted SOPS Secret/);
    const leaked = sopsDoc.replace(/auth\.password: ENC\[[^\]]+\]/, "auth.password: hunter2");
    expect(leaked).not.toBe(sopsDoc);
    expect(payloadProblem("helm-upgrade", { ...upgrade, secrets: { ...secrets, sopsSecrets: [{ name: "web-secrets-env-prod", scope: "x", document: leaked }] } })).toMatch(/not encrypted|plaintext/);
  });

  test("everything stays in the release namespace and names match", () => {
    expect(payloadProblem("helm-upgrade", { ...upgrade, namespace: "other", secrets })).toMatch(/isn't in the release namespace other/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, secrets: { ...secrets, sopsSecrets: [{ ...secrets.sopsSecrets[0]!, name: "something-else" }] } })).toMatch(/metadata.name/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, secrets: { ...secrets, externalSecrets: [{ name: "web-secrets", manifest: externalSecret.replace("kind: ExternalSecret", "kind: ClusterRoleBinding") }] } })).toMatch(/isn't an ExternalSecret/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, secrets: { ...secrets, externalSecrets: [{ name: "web-secrets", manifest: `${externalSecret}---\nkind: Pod\n` }] } })).toMatch(/exactly one YAML document/);
  });

  test("values only from Secrets the command creates; no extra fields; bounded size", () => {
    expect(payloadProblem("helm-upgrade", { ...upgrade, secrets: { ...secrets, values: [{ secret: "kube-root-ca", key: "ca.crt", targetPath: "x" }] } })).toMatch(/isn't a Secret this command creates/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, secrets: { ...secrets, plaintext: {} } })).toMatch(/unexpected field plaintext/);
    expect(payloadProblem("helm-upgrade", { ...upgrade, secrets: { externalSecrets: [], sopsSecrets: [], values: [] } })).toMatch(/nothing to apply/);
    const big = { name: "web-secrets", manifest: `${externalSecret}# ${"x".repeat(1024 * 1024)}\n` };
    expect(payloadProblem("helm-upgrade", { ...upgrade, secrets: { ...secrets, externalSecrets: [big] } })).toMatch(/over 1 MiB/);
  });

  test("commandSecrets maps the secrets plan's agent part", () => {
    expect(commandSecrets(null, { name: "web" })).toBeUndefined();
    expect(commandSecrets({ sopsSecrets: [], externalSecret: null, values: [] }, { name: "web" })).toBeUndefined();
    const part = commandSecrets(
      { sopsSecrets: [{ scope: "environment prod", sopsDocument: sopsDoc, targetSecret: { name: "web-secrets-env-prod", namespace: "apps" } }], externalSecret, values: [{ secret: "web-secrets", key: "DB_URL", targetPath: "db.url" }] },
      { name: "web" },
    );
    expect(part).toEqual(secrets);
  });
});
