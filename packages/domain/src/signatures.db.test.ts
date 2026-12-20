/**
 * Signature verification (signatures.ts): the trust policy (Admin edits, validation, references only), results
 * cached per (digest, policy fingerprint) and re-checked when the policy changes, the rollout gate per wave
 * environment (Warn notes, Require blocks), signature exceptions (never approved by the requester), the issue for
 * unverified images running where signatures are required, admission policies per driver, and that none of it
 * crosses organizations or the caller's visible clusters.
 *
 * The scanner is faked at its HTTP boundary (POST /verify): its answer depends on the digest.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { generateSigningKey, payloadProblem } from "@charthouse/core/commands";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { commandSigner, ingestCapabilities, leaseCommands } from "./commands";
import { listAllExceptions } from "./exceptions";
import { createRepo, setClusterRepo } from "./gitops";
import { deriveIssues } from "./issues";
import { createRollout, previewRollout } from "./rollouts";
import * as sig from "./signatures";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, cluster, org } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";

const D_GOOD = `sha256:${"a".repeat(64)}`;
const D_UNSIGNED = `sha256:${"b".repeat(64)}`;
const D_OTHER = `sha256:${"c".repeat(64)}`;
const GOOD = `ghcr.io/acme/good@${D_GOOD}`;
const UNSIGNED = `ghcr.io/acme/unsigned@${D_UNSIGNED}`;
const OTHER = `ghcr.io/acme/other@${D_OTHER}`;
const ISSUER = "https://token.actions.githubusercontent.com";
const IDENTITY = "https://github.com/acme/web/.github/workflows/release.yml@refs/heads/main";

let calls: { ref: string; signers: { id: string; kind: string; publicKey?: string | null }[]; auth?: unknown }[] = [];

/** The fake scanner: GOOD is signed by the acme workflow (verified for any keyless signer asked), OTHER by someone else, UNSIGNED not at all. */
const scannerFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as { ref: string; signers: { id: string; kind: string; identity?: string }[]; auth?: unknown };
  calls.push(body);
  const digest = body.ref.split("@")[1];
  const someone = { issuer: "https://accounts.google.com", identity: "someone@example.com" };
  const out =
    digest === D_GOOD
      ? { runs: body.signers.map((s) => ({ signerId: s.id, verified: s.kind === "keyless" && s.identity === IDENTITY, identity: IDENTITY, issuer: ISSUER, rekor: { logIndex: 42, integratedAt: "2026-12-01T10:00:00.000Z" }, method: "referrers", error: null })), discovered: { signed: true, identities: [{ issuer: ISSUER, identity: IDENTITY }], method: "referrers" }, attestations: [{ type: "slsa", verified: true, signerId: body.signers[0]?.id ?? null, slsaLevel: 3, source: "github.com/acme/web", builder: "https://github.com/slsa-framework" }] }
      : digest === D_OTHER
        ? { runs: body.signers.map((s) => ({ signerId: s.id, verified: false, identity: null, issuer: null, rekor: null, method: null, error: "no matching signatures" })), discovered: { signed: true, identities: [someone], method: "tag" }, attestations: [] }
        : { runs: body.signers.map((s) => ({ signerId: s.id, verified: false, identity: null, issuer: null, rekor: null, method: null, error: "no signatures found" })), discovered: { signed: false, identities: [], method: null }, attestations: [] };
  return new Response(JSON.stringify({ status: "ok", ...out }), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const deps: sig.SignatureDeps = {
  scanner: { url: "http://scanner.test", token: "t", fetch: scannerFetch },
  registry: { credentials: async () => ({ username: "robot", password: "pull-secret" }) } as unknown as sig.SignatureDeps["registry"],
  signatureKeys: async () => null,
};

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
}

async function setup(db: Db) {
  const o = await org(db, { members: [{ name: "Mia", role: "member" }, { name: "Ada", role: "admin" }] });
  const b = await org(db);
  const chart = await authoredChart(db, o.id, "web", [{}, { values: { replicaCount: 2 } }]);
  const staging = await cluster(db, o.id, { name: "staging-1", environment: "staging" }, [{ chart: "web", version: "0.1.0", images: [{ image: GOOD, digest: D_GOOD }] }]);
  const prod = await cluster(db, o.id, { name: "prod-1", environment: "prod" }, [{ chart: "web", version: "0.1.0", images: [{ image: GOOD, digest: D_GOOD }, { image: UNSIGNED, digest: D_UNSIGNED }] }]);
  await cluster(db, b.id, { name: "b-prod", environment: "prod" }, [{ chart: "web", version: "0.1.0", images: [{ image: OTHER, digest: D_OTHER }] }]);
  // 0.2.0 runs the signed image and the unsigned one.
  await db.insert(schema.chartVersionImages).values([
    { chartVersionId: chart.versions[1]!.id, ref: "ghcr.io/acme/good:2.0", registry: "ghcr.io", repository: "acme/good", tag: "2.0", digest: D_GOOD, status: "scanned" },
    { chartVersionId: chart.versions[1]!.id, ref: "ghcr.io/acme/unsigned:2.0", registry: "ghcr.io", repository: "acme/unsigned", tag: "2.0", digest: D_UNSIGNED, status: "scanned" },
  ]);
  const ada = o.members[1]!;
  const signer = await sig.saveSigner(db, o.id, { name: "acme release workflow", kind: "keyless", issuer: ISSUER, identity: IDENTITY, identityMatch: "exact", keyRef: null, trustedFor: "both" }, ada);
  return { o, b, chart, staging, prod, ada, mia: o.members[0]!, signerId: signer.id };
}

describe.skipIf(!hasTestDb)("signature verification (database, fake scanner)", () => {
  beforeEach(async () => {
    await resetDb(await testDb());
    calls = [];
  });

  test("trust policy: validation, references only, tightening needs the preview's confirmation, scoped to the org", async () => {
    const db = await testDb();
    const { o, b, ada, signerId } = await setup(db);
    expect(await code(sig.saveSigner(db, o.id, { name: "http issuer", kind: "keyless", issuer: "http://issuer.test", identity: "x", identityMatch: "exact", keyRef: null, trustedFor: "images" }, ada))).toBe("INVALID_CHART");
    expect(await code(sig.saveSigner(db, o.id, { name: "anything", kind: "keyless", issuer: ISSUER, identity: ".*", identityMatch: "regexp", keyRef: null, trustedFor: "images" }, ada))).toBe("INVALID_CHART");
    // Key material is refused: only a secret reference is stored.
    expect(await code(sig.saveSigner(db, o.id, { name: "pasted", kind: "key", issuer: null, identity: null, identityMatch: "exact", keyRef: "-----BEGIN PUBLIC KEY-----", trustedFor: "images" }, ada))).toBe("INVALID_CHART");
    const key = await sig.saveSigner(db, o.id, { name: "release key", kind: "key", issuer: null, identity: null, identityMatch: "exact", keyRef: "charthouse/release-key", trustedFor: "charts" }, ada);
    expect(key.after).toMatchObject({ keyRef: "charthouse/release-key", issuer: null });
    expect(await code(sig.saveSigner(db, o.id, { name: "Release Key", kind: "key", issuer: null, identity: null, identityMatch: "exact", keyRef: "charthouse/other", trustedFor: "charts" }, ada))).toBe("CONFLICT");
    // Another organization's signer is NOT_FOUND.
    expect(await code(sig.deleteSigner(db, b.id, signerId))).toBe("NOT_FOUND");
    expect(await code(sig.saveSigner(db, b.id, { id: signerId, name: "x", kind: "keyless", issuer: ISSUER, identity: IDENTITY, identityMatch: "exact", keyRef: null, trustedFor: "both" }, ada))).toBe("NOT_FOUND");

    const req = { environment: "prod", images: "require" as const, charts: "off" as const, attestations: "off" as const, attestationTypes: ["sbom" as const, "slsa" as const] };
    expect(await code(sig.saveRequirement(db, o.id, req, ada))).toBe("CONFLICT");
    await sig.saveRequirement(db, o.id, { ...req, confirmed: true }, ada);
    const policy = await sig.trustPolicy(db, o.id, deps, { allowed: true, reason: null });
    expect(policy.signers.map((s) => s.name)).toEqual(["acme release workflow", "release key"]);
    expect(policy.requirements.find((r) => r.environment === "prod")).toMatchObject({ images: "require", updatedBy: ada.name });
    expect(policy.requirements.find((r) => r.environment === "staging")).toMatchObject({ images: "off", updatedBy: null });
    expect(policy.verifier.configured).toBe(true);
    // Loosening needs no confirmation.
    await sig.saveRequirement(db, o.id, { ...req, images: "warn" }, ada);
    expect((await sig.trustPolicy(db, b.id, null, { allowed: false, reason: "no" })).signers).toEqual([]);
  });

  test("verification: cached per digest and policy fingerprint, re-checked when the policy changes; registry credentials per request", async () => {
    const db = await testDb();
    const { o, ada, signerId } = await setup(db);
    const first = await sig.verifyTick(db, deps, 10);
    expect(first.verified).toBeGreaterThanOrEqual(2);
    const seen = calls.map((c) => c.ref.split("@")[1]);
    expect(seen).toContain(D_GOOD);
    expect(seen).toContain(D_UNSIGNED);
    expect(calls[0]!.auth).toEqual({ username: "robot", password: "pull-secret" });
    // Nothing new to do with the same policy.
    await sig.verifyTick(db, deps, 10);
    expect(calls.filter((c) => c.ref.endsWith(D_GOOD)).length).toBe(1);

    const good = await sig.imageSignature(db, o.id, D_GOOD);
    expect(good.check).toMatchObject({ status: "verified", signer: { id: signerId, name: "acme release workflow" }, identity: IDENTITY, issuer: ISSUER, rekor: { logIndex: 42 }, method: "referrers", stale: false });
    expect(good.check.attestations[0]).toMatchObject({ type: "slsa", verified: true, slsaLevel: 3, source: "github.com/acme/web" });
    expect((await sig.imageSignature(db, o.id, D_UNSIGNED)).check.status).toBe("unsigned");

    // A policy change: earlier results are stale (shown, but judged as not checked) until the job re-checks them.
    await sig.saveSigner(db, o.id, { name: "second", kind: "keyless", issuer: ISSUER, identity: "https://github.com/acme/other/.github/workflows/x.yml@refs/heads/main", identityMatch: "exact", keyRef: null, trustedFor: "images" }, ada);
    expect((await sig.imageSignature(db, o.id, D_GOOD)).check.stale).toBe(true);
    const before = calls.length;
    await sig.verifyTick(db, deps, 10);
    expect(calls.length).toBeGreaterThan(before);
    expect((await sig.imageSignature(db, o.id, D_GOOD)).check).toMatchObject({ status: "verified", stale: false });
  });

  test("an image is NOT_FOUND across organizations and outside the caller's clusters", async () => {
    const db = await testDb();
    const { o, b, staging } = await setup(db);
    await sig.verifyTick(db, deps, 10);
    expect(await code(sig.imageSignature(db, b.id, D_UNSIGNED))).toBe("NOT_FOUND");
    expect(await code(sig.recheck(db, o.id, deps, D_OTHER))).toBe("NOT_FOUND");
    // Only staging visible: UNSIGNED runs on prod only, but 0.2.0 ships it, so the catalog still knows it…
    expect((await sig.imageSignature(db, o.id, D_UNSIGNED, new Set([staging.id]))).digest).toBe(D_UNSIGNED);
    // …while a digest that only runs on an invisible cluster is NOT_FOUND.
    await cluster(db, o.id, { name: "prod-2", environment: "prod" }, [{ chart: "x", version: "1.0.0", images: [{ image: "ghcr.io/acme/secret@sha256:" + "d".repeat(64), digest: `sha256:${"d".repeat(64)}` }] }]);
    expect(await code(sig.imageSignature(db, o.id, `sha256:${"d".repeat(64)}`, new Set([staging.id])))).toBe("NOT_FOUND");
    // Preview over visible clusters only.
    await sig.saveRequirement(db, o.id, { environment: "prod", images: "require", charts: "off", attestations: "off", attestationTypes: ["sbom", "slsa"], confirmed: true }, { id: "x", name: "x" });
    const all = await sig.previewRequirement(db, o.id, { environment: "prod", images: "require", charts: "off", attestations: "off", attestationTypes: ["sbom", "slsa"] });
    expect(all.blocked.map((x) => x.digest).sort()).toEqual([D_UNSIGNED, `sha256:${"d".repeat(64)}`].sort());
    expect(all.blocked.find((x) => x.digest === D_UNSIGNED)).toMatchObject({ status: "unsigned", releases: [{ cluster: "prod-1" }] });
    const scoped = await sig.previewRequirement(db, o.id, { environment: "prod", images: "require", charts: "off", attestations: "off", attestationTypes: ["sbom", "slsa"] }, new Set([staging.id]));
    expect(scoped.blocked).toEqual([]);
  });

  test("rollout gate: Warn notes, Require blocks the wave in that environment; an approved exception lets the digest through", async () => {
    const db = await testDb();
    const { o, chart, ada, mia } = await setup(db);
    await sig.verifyVersion(db, o.id, deps, chart.versions[1]!.id);
    await sig.saveRequirement(db, o.id, { environment: "staging", images: "warn", charts: "off", attestations: "off", attestationTypes: ["sbom", "slsa"] }, ada);
    await sig.saveRequirement(db, o.id, { environment: "prod", images: "require", charts: "off", attestations: "off", attestationTypes: ["sbom", "slsa"], confirmed: true }, ada);
    const input = { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["staging", "prod"], waves: "by-environment" as const } };
    const plan = await previewRollout(db, o.id, input as never);
    expect(plan.signatures?.items.map((i) => [i.digest, i.check.status])).toEqual([
      [D_GOOD, "verified"],
      [D_UNSIGNED, "unsigned"],
    ]);
    const prodWave = plan.signatures!.waves.find((w) => w.environment === "prod")!;
    expect(prodWave.decision).toBe("block");
    expect(plan.signatures!.waves.find((w) => w.environment === "staging")!.decision).toBe("warn");
    expect(plan.blockedBy.some((b) => /\(prod\): signature policy requires it/.test(b) && b.includes("ghcr.io/acme/unsigned"))).toBe(true);
    expect(plan.notes.some((n) => n.startsWith("signatures (staging)"))).toBe(true);
    expect(await code(createRollout(db, o.id, input as never, ada))).toBe("CONFLICT");

    // An exception: asked by Mia, never approved by Mia, approved by Ada.
    const ex = await sig.requestException(db, o.id, { digest: D_UNSIGNED, environment: "prod", reason: "vendor image, signature expected next release", days: 7 }, mia);
    expect(await code(sig.approveException(db, o.id, ex.id, mia))).toBe("FORBIDDEN");
    expect(await code(sig.approveException(db, o.id, ex.id, ada, { viaToken: true }))).toBe("FORBIDDEN");
    // Pending: still blocked.
    expect((await previewRollout(db, o.id, input as never)).blockedBy.some((b) => b.includes("signature policy"))).toBe(true);
    await sig.approveException(db, o.id, ex.id, ada);
    const after = await previewRollout(db, o.id, input as never);
    expect(after.blockedBy.filter((b) => b.includes("signature policy"))).toEqual([]);
    expect(after.signatures!.waves.find((w) => w.environment === "prod")!.excepted).toEqual([{ digest: D_UNSIGNED, exceptionId: ex.id }]);
    const { ref } = await createRollout(db, o.id, input as never, ada);
    expect(ref).toBeTruthy();

    // The shared Exceptions list shows it; another org can't touch it.
    const list = await listAllExceptions(db, o.id, { kind: "signature" });
    expect(list.items.map((i) => [i.kind, i.status, i.environment])).toEqual([["signature", "expires_soon", "prod"]]);
    expect(list.totals.signature).toBe(1);
    expect((await listAllExceptions(db, o.id, { kind: "misconfiguration" })).items).toEqual([]);
    const other = await org(db);
    expect(await code(sig.approveException(db, other.id, ex.id, other.owner))).toBe("NOT_FOUND");
    expect(await code(sig.revokeException(db, other.id, ex.id, "nope", other.owner))).toBe("NOT_FOUND");
    expect(await code(sig.exceptionTarget(db, other.id, ex.id))).toBe("NOT_FOUND");

    // Revoked: the gate blocks again.
    await sig.revokeException(db, o.id, ex.id, "signed build available", ada);
    expect((await previewRollout(db, o.id, input as never)).blockedBy.some((b) => b.includes("signature policy"))).toBe(true);
  });

  test("issues: an unverified image running in a Require environment, until excepted", async () => {
    const db = await testDb();
    const { o, ada, mia } = await setup(db);
    await sig.verifyTick(db, deps, 10);
    expect((await deriveIssues(db, o.id)).filter((i) => i.kind === "unsigned_image")).toEqual([]);
    await sig.saveRequirement(db, o.id, { environment: "prod", images: "require", charts: "off", attestations: "off", attestationTypes: ["sbom", "slsa"], confirmed: true }, ada);
    const issues = (await deriveIssues(db, o.id)).filter((i) => i.kind === "unsigned_image");
    expect(issues.map((i) => i.facts)).toEqual([{ kind: "unsigned_image", production: true, status: "unsigned" }]);
    expect(issues[0]!.title).toContain("runs unsigned on prod-1");
    const ex = await sig.requestException(db, o.id, { digest: D_UNSIGNED, environment: "prod", reason: "vendor image, signature expected next release", days: 7 }, mia);
    await sig.approveException(db, o.id, ex.id, ada);
    expect((await deriveIssues(db, o.id)).filter((i) => i.kind === "unsigned_image")).toEqual([]);
  });

  describe("admission policies", () => {
    let gitRepo: LocalGitRepo;
    afterEach(async () => gitRepo?.cleanup());

    test("GitOps clusters get a PR on a branch (never main); helm needs the opt-in and the newer agent; Enforce needs confirmation", async () => {
      const db = await testDb();
      gitRepo = await localGitRepo();
      const { o, prod, ada } = await setup(db);
      await sig.verifyTick(db, deps, 10);
      await sig.saveRequirement(db, o.id, { environment: "prod", images: "require", charts: "off", attestations: "off", attestationTypes: ["sbom", "slsa"], confirmed: true }, ada);
      const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
      await setClusterRepo(db, o.id, prod.id, repo.id);

      const preview = await sig.admissionPreview(db, o.id, { clusterId: prod.id, engine: "policy-controller", mode: "enforce" });
      expect(preview.yaml).toContain("kind: ClusterImagePolicy");
      expect(preview.yaml).toContain(IDENTITY);
      expect(preview.rejects.map((r) => [r.digest, r.status])).toEqual([[D_UNSIGNED, "unsigned"]]);
      expect(await code(sig.setAdmission(db, o.id, { clusterId: prod.id, engine: "policy-controller", mode: "enforce" }, ada))).toBe("CONFLICT");
      await sig.setAdmission(db, o.id, { clusterId: prod.id, engine: "policy-controller", mode: "enforce", confirmed: true }, ada);
      const out = await sig.deliverAdmission(db, o.id, gitRepo.deps, prod.id, ada);
      expect(out.view.delivery.status).toBe("proposed");
      const branch = out.view.delivery.ref!.split(":")[1]!;
      expect(branch.startsWith("charthouse/signature-policy/")).toBe(true);
      expect(await gitRepo.show(branch, "clusters/prod-1/charthouse-signature-policy.flux.yaml")).toContain("ClusterImagePolicy");
      expect(await gitRepo.show(branch, "clusters/prod-1/kustomization.yaml")).toContain("charthouse-signature-policy.flux.yaml");
      expect(await gitRepo.show("main", "clusters/prod-1/charthouse-signature-policy.flux.yaml")).toBeNull();
      expect(await code(sig.setAdmissionOptIn(db, o.id, prod.id, true, ada))).toBe("CONFLICT");

      // A helm cluster: opt-in first; without the newer agent it's held; with it, a signed command the hub validates.
      const helm = await cluster(db, o.id, { name: "prod-helm", environment: "prod", driver: "helm" }, [{ chart: "web", version: "0.1.0", images: [{ image: UNSIGNED, digest: D_UNSIGNED }] }]);
      await sig.setAdmission(db, o.id, { clusterId: helm.id, engine: "kyverno", mode: "warn" }, ada);
      expect(await code(sig.deliverAdmission(db, o.id, gitRepo.deps, helm.id, ada))).toBe("CONFLICT");
      const opted = await sig.setAdmissionOptIn(db, o.id, helm.id, true, ada);
      expect(opted.view).toMatchObject({ optIn: { on: true }, agentSupports: null });
      expect(opted.view.problem).toMatch(/newer agent/);
      expect((await sig.deliverAdmission(db, o.id, gitRepo.deps, helm.id, ada)).view.delivery.status).toBe("held");
      await ingestCapabilities(db, helm.id, { commandsEnabled: true, helm: { available: true, version: "3.17.0" }, applyCrds: null, releases: { allNamespaces: true, namespaces: {} }, admissionPolicies: { apply: true } });
      const queued = await sig.deliverAdmission(db, o.id, gitRepo.deps, helm.id, ada);
      expect(queued.view.delivery.status).toBe("queued");
      const [cmd] = await db.select().from(schema.agentCommands).where(eq(schema.agentCommands.clusterId, helm.id));
      expect(cmd!.kind).toBe("apply-admission-policy");
      expect(payloadProblem("apply-admission-policy", cmd!.payload)).toBeNull();
      const lease = await leaseCommands(db, { clusterId: helm.id, organizationId: o.id }, commandSigner(generateSigningKey().privateKeyPem), blobs);
      expect(lease.commands.map((c) => c.envelope.kind)).toEqual(["apply-admission-policy"]);

      // Overview: scoped to visible clusters, another org's cluster is NOT_FOUND.
      const overview = await sig.admissionOverview(db, o.id, { allowed: true, reason: null }, new Set([prod.id]));
      expect(overview.clusters.map((c) => c.name)).toEqual(["prod-1"]);
      const other = await org(db);
      expect(await code(sig.admissionPreview(db, other.id, { clusterId: prod.id }))).toBe("NOT_FOUND");
      expect(await code(sig.setAdmission(db, o.id, { clusterId: prod.id, engine: "kyverno", mode: "warn" }, ada, new Set([helm.id])))).toBe("NOT_FOUND");
    });
  });
});
