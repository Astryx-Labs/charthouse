/** The audit log's sanitizer: no secrets, tokens, values contents or ciphertext ever reach a stored snapshot. */
import { describe, expect, test } from "bun:test";

import { REDACTED, sanitizeAuditData, sanitizeAuditText } from "./audit";

describe("sanitizeAuditData", () => {
  test("drops credential-looking keys, keeps references", () => {
    const out = sanitizeAuditData({
      name: "ci",
      token: "chk_abcdefghijklmnop",
      agentTokenHash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      password: "hunter2hunter2",
      clientSecret: "s3cr3t",
      privateKey: "-----BEGIN PRIVATE KEY-----",
      kubeconfig: "apiVersion: v1",
      credentialsRef: "flux-system/registry-creds",
      connection_ref: "secret/prod-kube",
    });
    expect(out).toEqual({
      name: "ci",
      token: REDACTED,
      agentTokenHash: REDACTED,
      password: REDACTED,
      clientSecret: REDACTED,
      privateKey: REDACTED,
      kubeconfig: REDACTED,
      credentialsRef: "flux-system/registry-creds",
      connection_ref: "secret/prod-kube",
    });
  });

  test("values contents and ciphertext are never kept, at any depth", () => {
    const out = sanitizeAuditData({
      layer: { scope: "environment", values: { db: { password: "x" } }, valuesYaml: "replicas: 3" },
      secret: { ciphertext: "ENC[AES256_GCM,data:abc]" },
      doc: "apiVersion: v1\nkind: Secret\ndata:\n  a: ENC[AES256_GCM,data:Zm9v,iv:...]\nsops:\n  age: []\n",
      list: [{ stringData: { a: "b" } }],
    }) as Record<string, unknown>;
    expect(out.layer).toEqual({ scope: "environment", values: REDACTED, valuesYaml: REDACTED });
    expect(out.secret).toBe(REDACTED);
    expect(out.doc).toBe(REDACTED);
    expect(out.list).toEqual([{ stringData: REDACTED }]);
  });

  test("token-shaped strings are redacted whatever their key", () => {
    const out = sanitizeAuditData({
      note: "chagent_AbCdEfGhIjKlMnOpQrStUv",
      gh: "ghp_0123456789abcdefghijABCDEFGHIJ",
      age: "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ",
      jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      fine: "traefik 42.0.0 → 43.0.0",
    });
    expect(out).toEqual({ note: REDACTED, gh: REDACTED, age: REDACTED, jwt: REDACTED, fine: "traefik 42.0.0 → 43.0.0" });
  });

  test("bounded: long strings, wide arrays and deep objects are cut", () => {
    const out = sanitizeAuditData({ long: "x".repeat(2000), many: Array.from({ length: 80 }, (_, i) => i), deep: { a: { b: { c: { d: { e: { f: 1 } } } } } } }) as Record<string, unknown>;
    expect((out.long as string).length).toBeLessThan(510);
    expect((out.many as unknown[]).length).toBe(51);
    expect(JSON.stringify(out.deep)).toContain("[truncated]");
  });

  test("null in, null out", () => {
    expect(sanitizeAuditData(null)).toBeNull();
    expect(sanitizeAuditData(undefined)).toBeNull();
  });
});

describe("sanitizeAuditText", () => {
  test("redacts embedded tokens and caps length", () => {
    expect(sanitizeAuditText("Created token chk_abcdefghijklmnopqrst for CI")).toBe(`Created token ${REDACTED} for CI`);
    expect(sanitizeAuditText("y".repeat(50), 10)).toBe(`${"y".repeat(10)}…`);
  });
});
