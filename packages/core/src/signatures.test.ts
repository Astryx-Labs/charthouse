import { describe, expect, test } from "bun:test";

import { parse } from "yaml";

import {
  admissionPath,
  admissionPolicy,
  admissionRejects,
  exceptionFor,
  fingerprintInput,
  identityMatches,
  judge,
  judgeWaves,
  legacySigned,
  needsConfirmation,
  NOT_CHECKED,
  OFF_REQUIREMENT,
  parseKeyRef,
  signerProblems,
  tightens,
  toCheck,
  waveLines,
  type Check,
  type Requirement,
  type Signer,
  type VerifyOutput,
} from "./signatures";

const gha: Signer = { id: "11111111-1111-4111-8111-111111111111", name: "release workflow", kind: "keyless", issuer: "https://token.actions.githubusercontent.com", identity: "https://github.com/acme/.+/.github/workflows/release.yml@refs/tags/v.*", identityMatch: "regexp", keyRef: null, trustedFor: "both" };
const key: Signer = { id: "22222222-2222-4222-8222-222222222222", name: "vendor key", kind: "key", issuer: null, identity: null, identityMatch: "exact", keyRef: "charthouse/vendor-cosign:cosign.pub", trustedFor: "images" };
const chartsOnly: Signer = { ...gha, id: "33333333-3333-4333-8333-333333333333", name: "charts", trustedFor: "charts" };

const verified: Check = { status: "verified", signer: { id: gha.id, name: gha.name }, identity: "x", issuer: gha.issuer, keyRef: null, rekor: null, method: "referrers", attestations: [{ type: "sbom", verified: true, slsaLevel: null, source: null, builder: null }], error: null };
const unsigned: Check = { ...NOT_CHECKED(null), status: "unsigned" };
const D1 = `sha256:${"a".repeat(64)}`;
const D2 = `sha256:${"b".repeat(64)}`;
const now = new Date("2026-12-11T12:00:00Z");
const req = (environment: string, images: Requirement["images"], extra: Partial<Requirement> = {}): Requirement => ({ ...OFF_REQUIREMENT(environment), images, ...extra });

describe("signers", () => {
  test("key references", () => {
    expect(parseKeyRef("charthouse/vendor-cosign")).toEqual({ namespace: "charthouse", name: "vendor-cosign", key: "cosign.pub" });
    expect(parseKeyRef("ns/sec:pub.key")).toEqual({ namespace: "ns", name: "sec", key: "pub.key" });
    expect(parseKeyRef("-----BEGIN PUBLIC KEY-----")).toBeNull();
    expect(parseKeyRef("just-a-name")).toBeNull();
  });

  test("problems", () => {
    expect(signerProblems(gha)).toEqual([]);
    expect(signerProblems(key)).toEqual([]);
    expect(signerProblems({ ...gha, issuer: "http://insecure" }).map((p) => p.field)).toEqual(["issuer"]);
    expect(signerProblems({ ...gha, identity: ".*" })[0]!.message).toMatch(/every identity/);
    expect(signerProblems({ ...gha, identity: "(" })[0]!.message).toMatch(/regular expression/);
    expect(signerProblems({ ...key, keyRef: "-----BEGIN PUBLIC KEY-----" })[0]!.field).toBe("keyRef");
    expect(signerProblems({ ...key, identity: "me@acme.dev" }).map((p) => p.field)).toEqual(["identity"]);
  });

  test("identity matching is anchored and checks the issuer", () => {
    expect(identityMatches(gha, { issuer: gha.issuer, identity: "https://github.com/acme/api/.github/workflows/release.yml@refs/tags/v1.2.0" })).toBe(true);
    expect(identityMatches(gha, { issuer: gha.issuer, identity: "https://github.com/evil/api/.github/workflows/release.yml@refs/tags/v1" })).toBe(false);
    expect(identityMatches(gha, { issuer: "https://accounts.google.com", identity: "https://github.com/acme/api/.github/workflows/release.yml@refs/tags/v1" })).toBe(false);
    const exact = { ...gha, identityMatch: "exact" as const, identity: "me@acme.dev" };
    expect(identityMatches(exact, { issuer: gha.issuer, identity: "me@acme.dev" })).toBe(true);
    expect(identityMatches(exact, { issuer: gha.issuer, identity: "me@acme.dev.evil" })).toBe(false);
  });

  test("fingerprint input changes with what is trusted, not names or order", () => {
    const a = fingerprintInput([gha, key], ["sbom"]);
    expect(fingerprintInput([key, gha], ["sbom"])).toBe(a);
    expect(fingerprintInput([{ ...gha, name: "renamed" }, key], ["sbom"])).toBe(a);
    expect(fingerprintInput([{ ...gha, identity: "other" }, key], ["sbom"])).not.toBe(a);
    expect(fingerprintInput([gha, key], ["sbom", "slsa"])).not.toBe(a);
    expect(fingerprintInput([gha], ["sbom"])).not.toBe(a);
  });
});

describe("results", () => {
  const ok = (over: Partial<Extract<VerifyOutput, { status: "ok" }>>): VerifyOutput => ({ status: "ok", runs: [], discovered: { signed: null, identities: [], method: null }, attestations: [], ...over });

  test("verified by the first trusted signer that verified", () => {
    const c = toCheck(ok({ runs: [{ signerId: key.id, verified: true, identity: null, issuer: null, rekor: { logIndex: 7, integratedAt: "2026-12-01T00:00:00.000Z" }, method: "tag", error: null }], discovered: { signed: true, identities: [], method: "tag" } }), [gha, key], "image");
    expect(c.status).toBe("verified");
    expect(c.signer).toEqual({ id: key.id, name: key.name });
    expect(c.keyRef).toBe(key.keyRef);
    expect(c.rekor?.logIndex).toBe(7);
  });

  test("a signer not trusted for the subject doesn't count", () => {
    const out = ok({ runs: [{ signerId: key.id, verified: true, identity: null, issuer: null, rekor: null, method: "tag", error: null }], discovered: { signed: true, identities: [], method: "tag" } });
    expect(toCheck(out, [gha, key], "chart").status).toBe("untrusted");
  });

  test("a keyless run with an identity the signer doesn't accept isn't verified", () => {
    const out = ok({ runs: [{ signerId: gha.id, verified: true, identity: "https://github.com/evil/x/.github/workflows/release.yml@refs/tags/v1", issuer: gha.issuer, rekor: null, method: "referrers", error: null }], discovered: { signed: true, identities: [], method: "referrers" } });
    expect(toCheck(out, [gha], "image").status).toBe("untrusted");
  });

  test("untrusted, unsigned, not checked", () => {
    const signedBySomeone = ok({ discovered: { signed: true, identities: [{ issuer: "https://accounts.google.com", identity: "dev@example.com" }], method: "referrers" } });
    expect(toCheck(signedBySomeone, [gha], "image")).toMatchObject({ status: "untrusted", identity: "dev@example.com" });
    expect(toCheck(ok({ discovered: { signed: false, identities: [], method: null } }), [gha], "image").status).toBe("unsigned");
    expect(toCheck(ok({ runs: [{ signerId: gha.id, verified: false, identity: null, issuer: null, rekor: null, method: null, error: "registry unreachable" }] }), [gha], "image")).toMatchObject({ status: "not_checked", error: "registry unreachable" });
    expect(toCheck({ status: "failed", error: "timeout" }, [gha], "image")).toMatchObject({ status: "not_checked", error: "timeout" });
  });

  test("attestations count only when signed by a trusted signer", () => {
    const out = ok({ discovered: { signed: false, identities: [], method: null }, attestations: [{ type: "slsa", verified: true, signerId: "someone-else", slsaLevel: 3, source: "github.com/acme/api", builder: null }] });
    expect(toCheck(out, [gha], "image").attestations[0]!.verified).toBe(false);
  });

  test("legacy signed mapping", () => {
    expect(legacySigned("verified")).toBe(true);
    expect(legacySigned("untrusted")).toBe(true);
    expect(legacySigned("unsigned")).toBe(false);
    expect(legacySigned("not_checked")).toBeNull();
    expect(legacySigned(null)).toBeNull();
  });
});

describe("judging", () => {
  const image = (check: Check, digest = D1) => ({ subject: "image" as const, ref: "ghcr.io/acme/api:1.0", digest, check });

  test("off, warn, require", () => {
    expect(judge(image(unsigned), req("dev", "off"), [], now).decision).toBe("pass");
    expect(judge(image(unsigned), req("staging", "warn"), [], now).decision).toBe("warn");
    const j = judge(image(unsigned), req("prod", "require"), [], now);
    expect(j.decision).toBe("block");
    expect(j.reasons[0]).toMatch(/unsigned/);
    expect(judge(image(verified), req("prod", "require"), [], now).decision).toBe("pass");
  });

  test("attestations: missing types under their own mode", () => {
    const r = req("prod", "require", { attestations: "warn", attestationTypes: ["sbom", "slsa"] });
    const j = judge(image(verified), r, [], now);
    expect(j.decision).toBe("warn");
    expect(j.reasons[0]).toMatch(/SLSA provenance/);
    expect(judge(image(verified), { ...r, attestationTypes: ["sbom"] }, [], now).decision).toBe("pass");
    // Charts aren't asked for attestations.
    expect(judge({ ...image(verified), subject: "chart" }, { ...r, charts: "require", attestations: "require" }, [], now).decision).toBe("pass");
  });

  test("exceptions: same digest, same environment, approved, unexpired", () => {
    const ex = { id: "e1", digest: D1, environment: "prod", state: "active" as const, expiresAt: new Date("2026-12-20T00:00:00Z") };
    expect(judge(image(unsigned), req("prod", "require"), [ex], now)).toMatchObject({ decision: "pass", exceptionId: "e1" });
    expect(judge(image(unsigned, D2), req("prod", "require"), [ex], now).decision).toBe("block");
    expect(judge(image(unsigned), req("staging", "require"), [ex], now).decision).toBe("block");
    expect(judge(image(unsigned), req("prod", "require"), [{ ...ex, state: "pending" }], now).decision).toBe("block");
    expect(judge(image(unsigned), req("prod", "require"), [{ ...ex, expiresAt: new Date("2026-12-01T00:00:00Z") }], now).decision).toBe("block");
    expect(exceptionFor([ex], null, "prod", now)).toBeNull();
  });

  test("waves: each against its environment; later waves of a Require environment stay blocked", () => {
    const waves = [
      { n: 1, environments: ["dev"] },
      { n: 2, environments: ["staging"] },
      { n: 3, environments: ["prod"] },
      { n: 4, environments: ["prod", "dev"] },
      { n: 5, environments: [null] },
    ];
    const v = judgeWaves(waves, [image(unsigned)], [req("staging", "warn"), req("prod", "require")], [], now);
    expect(v.map((x) => `${x.n}:${x.environment}:${x.decision}`)).toEqual(["1:dev:pass", "2:staging:warn", "3:prod:block", "4:prod:block", "4:dev:pass", "5:null:pass"]);
    const lines = waveLines(v);
    expect(lines.blocked).toHaveLength(2);
    expect(lines.blocked[0]).toMatch(/^wave 3 \(prod\): signature policy requires it: ghcr.io\/acme\/api:1.0: unsigned$/);
    expect(lines.warnings).toEqual(["signatures (staging): ghcr.io/acme/api:1.0: unsigned"]);
  });

  test("tightening and confirmation", () => {
    expect(tightens(req("prod", "require"), null)).toBe(true);
    expect(tightens(req("prod", "warn"), req("prod", "require"))).toBe(false);
    expect(needsConfirmation(req("prod", "require"), req("prod", "warn"))).toBe(true);
    expect(needsConfirmation(req("prod", "warn"), null)).toBe(false);
    expect(needsConfirmation(req("prod", "require"), req("prod", "require"))).toBe(false);
    const a = req("prod", "off", { attestations: "require", attestationTypes: ["sbom"] });
    expect(needsConfirmation({ ...a, attestationTypes: ["sbom", "slsa"] }, a)).toBe(true);
  });
});

describe("admission policies", () => {
  test("policy-controller ClusterImagePolicy", () => {
    const { yaml, notes } = admissionPolicy("policy-controller", "enforce", "prod", [gha, key, chartsOnly], req("prod", "require", { attestations: "require", attestationTypes: ["slsa"] }));
    const doc = parse(yaml.replace(/^#.*\n/, ""));
    expect(doc.kind).toBe("ClusterImagePolicy");
    expect(doc.spec.mode).toBe("enforce");
    expect(doc.spec.authorities).toHaveLength(2);
    expect(doc.spec.authorities[0].keyless.identities[0]).toEqual({ issuer: gha.issuer, subjectRegExp: gha.identity });
    expect(doc.spec.authorities[1].key.secretRef.name).toBe("vendor-cosign");
    expect(doc.spec.authorities[0].attestations[0].predicateType).toBe("https://slsa.dev/provenance/v1");
    expect(notes.join(" ")).toMatch(/cosign-system/);
    expect(yaml).not.toMatch(/BEGIN PUBLIC KEY/);
  });

  test("Kyverno ClusterPolicy", () => {
    const { yaml } = admissionPolicy("kyverno", "warn", "staging", [gha, key], req("staging", "warn"));
    const doc = parse(yaml.replace(/^#.*\n/, ""));
    expect(doc.kind).toBe("ClusterPolicy");
    expect(doc.spec.validationFailureAction).toBe("Audit");
    const entries = doc.spec.rules[0].verifyImages[0].attestors[0].entries;
    expect(entries[0].keyless.subjectRegExp).toBe(gha.identity);
    expect(entries[1].keys.secret).toEqual({ name: "vendor-cosign", namespace: "charthouse" });
  });

  test("nothing to generate", () => {
    expect(admissionPolicy("kyverno", "off", "prod", [gha], null).yaml).toBe("");
    expect(admissionPolicy("kyverno", "enforce", "prod", [chartsOnly], null).yaml).toBe("");
  });

  test("path and rejects", () => {
    expect(admissionPath("/fleet/", "prod-eu-1", "flux")).toBe("fleet/clusters/prod-eu-1/charthouse-signature-policy.flux.yaml");
    expect(admissionPath("", "c", "argocd")).toBe("clusters/c/charthouse-signature-policy.yaml");
    const rejects = admissionRejects([
      { digest: D1, check: verified },
      { digest: D2, check: unsigned },
      { digest: null, check: null },
    ]);
    expect(rejects.map((r) => r.digest)).toEqual([D2, null]);
  });
});
