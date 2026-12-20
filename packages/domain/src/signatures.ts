/**
 * Signature verification (docs/handbook/signatures.md; rules in packages/core/src/signatures.ts).
 *
 *   Trust policy     trusted signers (keyless issuer + identity, or a public key named by a Kubernetes secret
 *                    reference: the API reads the key from its mounted secrets per check, never stores it) and,
 *                    per environment, Off / Warn / Require for images, OCI charts and attestations.
 *   Verification     apps/scanner POST /verify (cosign, offline against the mirrored Sigstore trust root), with the
 *                    organization's registry credentials for the host (per request, never stored). Results are
 *                    cached per (organization, digest, policy fingerprint): a policy change makes them stale and
 *                    the signature-verify job checks again. Only the API calls the scanner.
 *   Rollout gate     at plan time and again before each wave: every image the version runs (and the chart, when
 *                    it's published to an OCI registry) against the requirement of each wave's environment. Warn
 *                    is a plan note; Require blocks the wave (and later waves in that environment), the same for
 *                    every delivery driver. GitOps PRs list the verified digests; helm / managed commands carry the
 *                    expected results for agents that re-verify (the Go agent). The hub's gate is authoritative.
 *   Exceptions       one digest through one environment, a reason and an expiry, approved by an Approver, Admin
 *                    or Owner who isn't the requester (exceptions table, kind "signature").
 *   Admission        an admission policy generated from the trust policy (Sigstore policy-controller or Kyverno),
 *                    per cluster: GitOps clusters get a PR (never a commit to main), helm / managed clusters a
 *                    signed apply-admission-policy command behind their own opt-in (the newer Go agent applies it).
 */
import { createHash } from "node:crypto";

import type { CommandSignatureExpectation, CommandSignatureTrust } from "@charthouse/core/commands";
import { isProductionEnvironment } from "@charthouse/core/exceptions";
import {
  admissionPath,
  admissionPolicy,
  appliesTo,
  ATTESTATION_TYPES,
  fingerprintInput,
  judge,
  judgeWaves,
  needsConfirmation,
  NOT_CHECKED,
  OFF_REQUIREMENT,
  parseKeyRef,
  signerProblems,
  STATUS_LABEL,
  toCheck,
  waveLines,
  type AdmissionEngine,
  type AdmissionMode,
  type Check,
  type JudgeItem,
  type Requirement,
  type SignatureException,
  type SignatureSubject,
  type Signer,
} from "@charthouse/core/signatures";
import { displayImage, parseImageRef } from "@charthouse/core/vulnerabilities";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or } from "drizzle-orm";

import { tryRecordAudit } from "./audit";
import { queueAdmissionCommand } from "./commands";
import { DomainError } from "./errors";
import { fluxIndexFiles } from "./flux-index";
import { getRepo, proposeChange, type GitOpsDeps } from "./gitops";
import { pausedOrgs } from "./org-jobs";
import { loadPipeline } from "./policies";
import type { RegistryClientDeps } from "./registry-client";
import { trustedRootDocument, verifySignature, type ScannerDeps, type VerifySignerInput } from "./scanner-client";
import { connectionFor, registryConnections } from "./scanning";
import { clusterInOrg, inVisibleFleet, rolloutByRef, sees, type OrgId, type Visible } from "./scope";

const { signatureSigners, signatureRequirements, signatureChecks, clusterAdmission, exceptions, exceptionEvents, clusters, observedReleaseImages, observedReleases, chartVersionImages, chartPublications, chartVersions, charts, rollouts, rolloutTargets, clusterDirectSettings, commandAudit, securityFeeds } = schema;

export const SIGNATURE_JOB = "signature-verify";

export type SignatureDeps = {
  scanner: ScannerDeps | null;
  registry: RegistryClientDeps;
  /** Read a key signer's PUBLIC key from the API's mounted secrets (`<namespace>/<secret>[:<key>]`); null when not mounted. */
  signatureKeys?: (keyRef: string) => Promise<string | null>;
};
export type Actor = { id: string; name: string };

const DAY = 24 * 3600_000;
/** A failed check (not_checked) is tried again by the job after this long. */
const RETRY_MS = 3600_000;
const PUBLIC_KEY = /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n?$/;
const SYSTEM = { kind: "automation" as const, label: "Charthouse" };

const problem = (field: string, message: string) => new DomainError("INVALID_CHART", message, { problems: [{ field, message }] });
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

// ---------------------------------------------------------------------------
// Trust policy

export type Policy = { signers: Signer[]; requirements: Requirement[]; fingerprint: string; environments: string[] };

const toSigner = (r: typeof signatureSigners.$inferSelect): Signer => ({ id: r.id, name: r.name, kind: r.kind, issuer: r.issuer, identity: r.identity, identityMatch: r.identityMatch, keyRef: r.keyRef, trustedFor: r.trustedFor });

/** Attestations are always verified (both types), so the fingerprint only moves with the signers. */
export const fingerprintOf = (signers: Signer[]) => createHash("sha256").update(fingerprintInput(signers, [...ATTESTATION_TYPES])).digest("hex");

export async function loadPolicy(db: Db, orgId: OrgId): Promise<Policy> {
  const [signerRows, reqRows, pipeline] = await Promise.all([
    db.select().from(signatureSigners).where(eq(signatureSigners.organizationId, orgId)).orderBy(signatureSigners.createdAt),
    db.select().from(signatureRequirements).where(eq(signatureRequirements.organizationId, orgId)),
    loadPipeline(db, orgId),
  ]);
  const signers = signerRows.map(toSigner);
  const requirements = reqRows.map((r) => ({ environment: r.environment, images: r.images, charts: r.charts, attestations: r.attestations, attestationTypes: r.attestationTypes }));
  const environments = [...new Set([...pipeline.map((s) => s.name), ...requirements.map((r) => r.environment)])];
  return { signers, requirements, fingerprint: fingerprintOf(signers), environments };
}

export async function trustPolicy(db: Db, orgId: OrgId, deps: { scanner: ScannerDeps | null } | null, edit: { allowed: boolean; reason: string | null }) {
  const [p, reqRows, signerRows, [root]] = await Promise.all([
    loadPolicy(db, orgId),
    db.select().from(signatureRequirements).where(eq(signatureRequirements.organizationId, orgId)),
    db.select().from(signatureSigners).where(eq(signatureSigners.organizationId, orgId)).orderBy(signatureSigners.createdAt),
    db.select().from(securityFeeds).where(eq(securityFeeds.name, "sigstore")),
  ]);
  return {
    signers: signerRows.map((r) => ({ ...toSigner(r), updatedBy: r.updatedBy, updatedAt: r.updatedAt.toISOString() })),
    requirements: p.environments.map((env) => {
      const row = reqRows.find((r) => r.environment === env);
      const req = p.requirements.find((r) => r.environment === env) ?? OFF_REQUIREMENT(env);
      return { ...req, updatedBy: row?.updatedBy ?? null, updatedAt: iso(row?.updatedAt) };
    }),
    fingerprint: p.fingerprint,
    verifier: { configured: !!deps?.scanner?.url && !!deps.scanner.token, trustRootUpdatedAt: root?.status === "ok" ? iso(root.refreshedAt) : null },
    canEdit: edit.allowed,
    editProblem: edit.reason,
  };
}

export type SignerInput = { id?: string; name: string; kind: "keyless" | "key"; issuer: string | null; identity: string | null; identityMatch: "exact" | "regexp"; keyRef: string | null; trustedFor: "images" | "charts" | "both" };

/** Add or change a trusted signer. Returns what was there before (for the audit entry). Key material is refused. */
export async function saveSigner(db: Db, orgId: OrgId, input: SignerInput, actor: Actor): Promise<{ id: string; before: Signer | null; after: Signer }> {
  const clean = { ...input, name: input.name.trim(), issuer: input.issuer?.trim() || null, identity: input.identity?.trim() || null, keyRef: input.keyRef?.trim() || null };
  if (clean.keyRef && /BEGIN|PRIVATE|PUBLIC KEY/.test(clean.keyRef)) throw problem("keyRef", "Give the secret's name, not the key: Charthouse stores references only");
  const problems = signerProblems(clean);
  if (problems.length) throw new DomainError("INVALID_CHART", problems[0]!.message, { problems });
  const existing = await db.select().from(signatureSigners).where(eq(signatureSigners.organizationId, orgId));
  if (existing.some((s) => s.name.toLowerCase() === clean.name.toLowerCase() && s.id !== clean.id)) throw new DomainError("CONFLICT", `A signer named ${clean.name} already exists`);
  const now = new Date();
  const values = { name: clean.name, kind: clean.kind, issuer: clean.kind === "keyless" ? clean.issuer : null, identity: clean.kind === "keyless" ? clean.identity : null, identityMatch: clean.identityMatch, keyRef: clean.kind === "key" ? clean.keyRef : null, trustedFor: clean.trustedFor, updatedBy: actor.name, updatedAt: now };
  if (clean.id) {
    const prev = existing.find((s) => s.id === clean.id);
    if (!prev) throw new DomainError("NOT_FOUND", "Signer not found");
    const [row] = await db.update(signatureSigners).set(values).where(and(eq(signatureSigners.id, clean.id), eq(signatureSigners.organizationId, orgId))).returning();
    return { id: row!.id, before: toSigner(prev), after: toSigner(row!) };
  }
  const [row] = await db.insert(signatureSigners).values({ organizationId: orgId, ...values }).returning();
  return { id: row!.id, before: null, after: toSigner(row!) };
}

export async function deleteSigner(db: Db, orgId: OrgId, id: string): Promise<Signer> {
  const [row] = await db.delete(signatureSigners).where(and(eq(signatureSigners.id, id), eq(signatureSigners.organizationId, orgId))).returning();
  if (!row) throw new DomainError("NOT_FOUND", "Signer not found");
  return toSigner(row);
}

export async function saveRequirement(db: Db, orgId: OrgId, input: Requirement & { confirmed?: boolean }, actor: Actor): Promise<{ before: Requirement | null; after: Requirement }> {
  const [prevRow] = await db.select().from(signatureRequirements).where(and(eq(signatureRequirements.organizationId, orgId), eq(signatureRequirements.environment, input.environment)));
  const prev = prevRow ? { environment: prevRow.environment, images: prevRow.images, charts: prevRow.charts, attestations: prevRow.attestations, attestationTypes: prevRow.attestationTypes } : null;
  const after: Requirement = { environment: input.environment, images: input.images, charts: input.charts, attestations: input.attestations, attestationTypes: [...new Set(input.attestationTypes)].length ? [...new Set(input.attestationTypes)] : ["sbom", "slsa"] };
  if (needsConfirmation(after, prev) && !input.confirmed) throw new DomainError("CONFLICT", `Tightening ${input.environment} to Require blocks what isn't verified: preview what it would block first, then confirm`);
  const now = new Date();
  await db
    .insert(signatureRequirements)
    .values({ organizationId: orgId, ...after, updatedBy: actor.name, updatedAt: now })
    .onConflictDoUpdate({ target: [signatureRequirements.organizationId, signatureRequirements.environment], set: { images: after.images, charts: after.charts, attestations: after.attestations, attestationTypes: after.attestationTypes, updatedBy: actor.name, updatedAt: now } });
  return { before: prev, after };
}

// ---------------------------------------------------------------------------
// Checks (the cache)

type CheckRow = typeof signatureChecks.$inferSelect;
export type CheckView = Check & { checkedAt: string | null; stale: boolean };

function toView(row: CheckRow | undefined, fingerprint: string): CheckView {
  if (!row) return { ...NOT_CHECKED(null), checkedAt: null, stale: false };
  return {
    status: row.status,
    signer: row.signerId && row.signerName ? { id: row.signerId, name: row.signerName } : null,
    identity: row.identity,
    issuer: row.issuer,
    keyRef: row.keyRef,
    rekor: row.rekor ?? null,
    method: row.method,
    attestations: row.attestations,
    error: row.error,
    checkedAt: row.checkedAt.toISOString(),
    stale: row.fingerprint !== fingerprint,
  };
}

/** The newest check of each digest: the current fingerprint's when there is one, else the newest (stale). */
export async function checksFor(db: Db, orgId: OrgId, digests: (string | null)[], fingerprint: string): Promise<Map<string, CheckView>> {
  const ds = [...new Set(digests.filter((d): d is string => !!d))];
  const out = new Map<string, CheckView>();
  if (!ds.length) return out;
  const rows = await db.select().from(signatureChecks).where(and(eq(signatureChecks.organizationId, orgId), inArray(signatureChecks.digest, ds))).orderBy(desc(signatureChecks.checkedAt));
  for (const d of ds) {
    const mine = rows.filter((r) => r.digest === d);
    const row = mine.find((r) => r.fingerprint === fingerprint) ?? mine[0];
    if (row) out.set(d, toView(row, fingerprint));
  }
  return out;
}

/** Signature results for display (security views, inventory): the newest per digest, stale flagged. */
export async function signaturesOf(db: Db, orgId: OrgId, digests: (string | null)[]): Promise<Map<string, CheckView>> {
  if (!digests.some(Boolean)) return new Map();
  const signers = (await db.select().from(signatureSigners).where(eq(signatureSigners.organizationId, orgId))).map(toSigner);
  return checksFor(db, orgId, digests, fingerprintOf(signers));
}

/** The old boolean (`signed`) from a result: signed by anyone (verified or untrusted), unsigned, or unknown. */
export const signedOf = (c: CheckView | undefined | null): boolean | null => (!c ? null : c.status === "verified" || c.status === "untrusted" ? true : c.status === "unsigned" ? false : null);

/** A stale result counts as not checked for decisions (it was judged against other signers). */
const forDecision = (c: CheckView | undefined): Check => (!c ? NOT_CHECKED("not verified yet") : c.stale ? NOT_CHECKED("the trust policy changed since it was checked; re-check pending") : c);

async function keyedSigners(deps: SignatureDeps, signers: Signer[]): Promise<VerifySignerInput[]> {
  const out: VerifySignerInput[] = [];
  for (const s of signers) {
    if (s.kind === "keyless") out.push({ id: s.id, kind: "keyless", issuer: s.issuer!, identity: s.identity!, identityMatch: s.identityMatch });
    else {
      let key: string | null = null;
      try {
        key = s.keyRef && deps.signatureKeys ? await deps.signatureKeys(s.keyRef) : null;
      } catch {
        key = null;
      }
      // Only a public key is ever passed on; anything else is treated as not mounted.
      const pem = key ? `${key.trim()}\n` : null;
      out.push({ id: s.id, kind: "key", publicKey: pem && PUBLIC_KEY.test(pem) ? pem : null });
    }
  }
  return out;
}

/** Verify one digest now and store the result (current fingerprint). `repository`: registry/repository the bytes are pulled from. */
export async function verifyDigest(db: Db, orgId: OrgId, deps: SignatureDeps, policy: Policy, item: { digest: string; subject: SignatureSubject; repository: string }, now = new Date()): Promise<CheckView> {
  const signers = policy.signers.filter((s) => appliesTo(s, item.subject));
  const ref = `${item.repository}@${item.digest}`;
  const parsed = parseImageRef(ref);
  let check: Check;
  if (!parsed?.digest) check = NOT_CHECKED(`${ref} isn't a valid reference`);
  else {
    let auth: { username: string; password: string } | null = null;
    try {
      auth = await deps.registry.credentials(connectionFor(parsed, await registryConnections(db, orgId)));
    } catch {
      // No usable credentials: anonymous (public images).
    }
    const out = await verifySignature(deps.scanner, { ref, subject: item.subject, signers: await keyedSigners(deps, signers), attestations: item.subject === "image" ? [...ATTESTATION_TYPES] : [], auth });
    check = toCheck(out, signers, item.subject);
  }
  const values = {
    subject: item.subject,
    repository: item.repository,
    status: check.status,
    signerId: check.signer?.id ?? null,
    signerName: check.signer?.name ?? null,
    identity: check.identity,
    issuer: check.issuer,
    keyRef: check.keyRef,
    method: check.method,
    rekor: check.rekor,
    attestations: check.attestations,
    error: check.error?.slice(0, 1000) ?? null,
    checkedAt: now,
  };
  const [row] = await db
    .insert(signatureChecks)
    .values({ organizationId: orgId, digest: item.digest, fingerprint: policy.fingerprint, ...values })
    .onConflictDoUpdate({ target: [signatureChecks.organizationId, signatureChecks.digest, signatureChecks.fingerprint], set: values })
    .returning();
  return toView(row, policy.fingerprint);
}

/** Where the organization pulls a digest from: running images, chart images, OCI chart publications. NOT_FOUND when it knows none. */
export async function subjectOf(db: Db, orgId: OrgId, digest: string, visible?: Visible): Promise<{ subject: SignatureSubject; repository: string; display: string }> {
  const [running] = await db
    .select({ registry: observedReleaseImages.registry, repository: observedReleaseImages.repository, tag: observedReleaseImages.tag, clusterId: observedReleaseImages.clusterId })
    .from(observedReleaseImages)
    .innerJoin(clusters, eq(clusters.id, observedReleaseImages.clusterId))
    .where(and(inVisibleFleet(orgId, visible), eq(observedReleaseImages.digest, digest), isNotNull(observedReleaseImages.repository), isNotNull(observedReleaseImages.registry)))
    .limit(1);
  if (running) return { subject: "image", repository: `${running.registry}/${running.repository}`, display: displayImage({ registry: running.registry!, repository: running.repository!, tag: running.tag, digest }) };
  const [chartImage] = await db
    .select({ registry: chartVersionImages.registry, repository: chartVersionImages.repository, tag: chartVersionImages.tag })
    .from(chartVersionImages)
    .innerJoin(chartVersions, eq(chartVersions.id, chartVersionImages.chartVersionId))
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(charts.organizationId, orgId), eq(chartVersionImages.digest, digest), ne(chartVersionImages.registry, "")))
    .limit(1);
  if (chartImage) return { subject: "image", repository: `${chartImage.registry}/${chartImage.repository}`, display: displayImage({ registry: chartImage.registry, repository: chartImage.repository, tag: chartImage.tag, digest }) };
  const [pub] = await db
    .select({ ref: chartPublications.ref })
    .from(chartPublications)
    .innerJoin(chartVersions, eq(chartVersions.id, chartPublications.chartVersionId))
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(charts.organizationId, orgId), eq(chartPublications.digest, digest)))
    .limit(1);
  if (pub) return { subject: "chart", repository: ociRepository(pub.ref), display: pub.ref };
  throw new DomainError("NOT_FOUND", "Image not found");
}

/** oci://host/path/chart:tag → host/path/chart */
const ociRepository = (ref: string) => ref.replace(/^oci:\/\//, "").replace(/:[^/:@]+$/, "");

/**
 * The signature-verify job: digests the organization runs or plans (running images, chart images, OCI chart
 * publications) without a result for the current trust policy, or whose check failed over an hour ago, a few per
 * run. Organizations without a trusted signer are checked too: the result then says signed (by no trusted signer)
 * or unsigned, which replaces the old `.sig` tag lookup.
 */
export async function verifyTick(db: Db, deps: SignatureDeps, perTick = 5, now = new Date()): Promise<{ verified: number; failed: number }> {
  if (!deps.scanner) return { verified: 0, failed: 0 };
  const paused = await pausedOrgs(db, SIGNATURE_JOB);
  const orgs = [...new Set((await db.selectDistinct({ orgId: clusters.organizationId }).from(clusters).where(isNull(clusters.deregisteredAt))).map((r) => r.orgId))].filter((o) => !paused.has(o));
  let verified = 0;
  let failed = 0;
  for (const orgId of orgs) {
    if (verified + failed >= perTick) break;
    const policy = await loadPolicy(db, orgId);
    const todo = await dueItems(db, orgId, policy.fingerprint, perTick - verified - failed, now);
    for (const item of todo) {
      const c = await verifyDigest(db, orgId, deps, policy, item, now);
      if (c.status === "not_checked") failed++;
      else verified++;
    }
  }
  return { verified, failed };
}

async function dueItems(db: Db, orgId: OrgId, fingerprint: string, limit: number, now: Date) {
  if (limit <= 0) return [];
  const [running, chartImgs, pubs] = await Promise.all([
    db
      .selectDistinct({ digest: observedReleaseImages.digest, registry: observedReleaseImages.registry, repository: observedReleaseImages.repository })
      .from(observedReleaseImages)
      .innerJoin(clusters, eq(clusters.id, observedReleaseImages.clusterId))
      .where(and(eq(clusters.organizationId, orgId), isNull(clusters.deregisteredAt), isNotNull(observedReleaseImages.digest), isNotNull(observedReleaseImages.repository), isNotNull(observedReleaseImages.registry))),
    db
      .selectDistinct({ digest: chartVersionImages.digest, registry: chartVersionImages.registry, repository: chartVersionImages.repository })
      .from(chartVersionImages)
      .innerJoin(chartVersions, eq(chartVersions.id, chartVersionImages.chartVersionId))
      .innerJoin(charts, eq(charts.id, chartVersions.chartId))
      .where(and(eq(charts.organizationId, orgId), isNotNull(chartVersionImages.digest), ne(chartVersionImages.registry, ""), inArray(chartVersions.status, ["published", "deprecated"]))),
    db
      .selectDistinct({ digest: chartPublications.digest, ref: chartPublications.ref })
      .from(chartPublications)
      .innerJoin(chartVersions, eq(chartVersions.id, chartPublications.chartVersionId))
      .innerJoin(charts, eq(charts.id, chartVersions.chartId))
      .where(eq(charts.organizationId, orgId)),
  ]);
  const items = new Map<string, { digest: string; subject: SignatureSubject; repository: string }>();
  for (const r of running) items.set(r.digest!, { digest: r.digest!, subject: "image", repository: `${r.registry}/${r.repository}` });
  for (const r of chartImgs) if (!items.has(r.digest!)) items.set(r.digest!, { digest: r.digest!, subject: "image", repository: `${r.registry}/${r.repository}` });
  for (const r of pubs) if (!items.has(r.digest)) items.set(r.digest, { digest: r.digest, subject: "chart", repository: ociRepository(r.ref) });
  if (!items.size) return [];
  const done = await db
    .select({ digest: signatureChecks.digest })
    .from(signatureChecks)
    .where(and(eq(signatureChecks.organizationId, orgId), eq(signatureChecks.fingerprint, fingerprint), inArray(signatureChecks.digest, [...items.keys()]), or(ne(signatureChecks.status, "not_checked"), gt(signatureChecks.checkedAt, new Date(now.getTime() - RETRY_MS)))));
  const skip = new Set(done.map((d) => d.digest));
  return [...items.values()].filter((i) => !skip.has(i.digest)).slice(0, limit);
}

// ---------------------------------------------------------------------------
// One image, and re-checks

export async function imageSignature(db: Db, orgId: OrgId, digest: string, visible?: Visible, now = new Date()) {
  const subject = await subjectOf(db, orgId, digest, visible);
  const policy = await loadPolicy(db, orgId);
  const check = (await checksFor(db, orgId, [digest], policy.fingerprint)).get(digest) ?? { ...NOT_CHECKED(null), checkedAt: null, stale: false };
  const runsIn = await db
    .selectDistinct({ environment: clusters.environment })
    .from(observedReleaseImages)
    .innerJoin(clusters, eq(clusters.id, observedReleaseImages.clusterId))
    .where(and(inVisibleFleet(orgId, visible), eq(observedReleaseImages.digest, digest)));
  const envs = [...new Set([...runsIn.map((r) => r.environment).filter((e): e is string => !!e), ...policy.requirements.filter((r) => r.images !== "off" || r.charts !== "off" || r.attestations !== "off").map((r) => r.environment)])];
  const exRows = await signatureExceptionRows(db, orgId);
  const active = exRows.map(coreException);
  return {
    digest,
    display: subject.display,
    check: { ...check, checkedAt: check.checkedAt, stale: check.stale },
    environments: envs.map((environment) => {
      const req = policy.requirements.find((r) => r.environment === environment) ?? OFF_REQUIREMENT(environment);
      const j = judge({ subject: subject.subject, ref: subject.display, digest, check: forDecision(check) }, req, active, now);
      const ex = exRows.find((e) => e.digest === digest && e.environment === environment && e.state !== "revoked" && e.expiresAt.getTime() > now.getTime());
      const exStatus = ex ? (ex.state === "pending" ? ("pending_approval" as const) : ex.expiresAt.getTime() - now.getTime() <= 14 * DAY ? ("expires_soon" as const) : ("active" as const)) : null;
      return {
        environment,
        mode: subject.subject === "image" ? req.images : req.charts,
        decision: j.decision,
        reason: j.reasons.join("; ") || (req.images === "off" && subject.subject === "image" ? "Not required here" : `${STATUS_LABEL[check.status]}`),
        exception: ex && exStatus ? { id: ex.id, status: exStatus, expiresAt: ex.expiresAt.toISOString() } : null,
      };
    }),
  };
}

/** Verify again now (Re-check now). */
export async function recheck(db: Db, orgId: OrgId, deps: SignatureDeps | null, digest: string, visible?: Visible) {
  const subject = await subjectOf(db, orgId, digest, visible);
  if (!deps?.scanner) throw new DomainError("CONFLICT", "Signature verification isn't configured: the scanner (SCANNER_URL, SCANNER_TOKEN) runs it");
  await verifyDigest(db, orgId, deps, await loadPolicy(db, orgId), { digest, subject: subject.subject, repository: subject.repository });
  return imageSignature(db, orgId, digest, visible);
}

/** Clusters running a digest (for the access check on Re-check and exceptions). */
export async function clustersRunning(db: Db, orgId: OrgId, digest: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ id: clusters.id })
    .from(observedReleaseImages)
    .innerJoin(clusters, eq(clusters.id, observedReleaseImages.clusterId))
    .where(and(eq(clusters.organizationId, orgId), isNull(clusters.deregisteredAt), eq(observedReleaseImages.digest, digest)));
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------------------
// What a requirement would block (preview before tightening)

type RunningUse = { digest: string; display: string; clusterId: string; cluster: string; environment: string | null; namespace: string; name: string };

async function runningUses(db: Db, orgId: OrgId, filter: { environment?: string; clusterId?: string }, visible?: Visible): Promise<RunningUse[]> {
  const rows = await db
    .select({ i: observedReleaseImages, cluster: clusters.name, environment: clusters.environment })
    .from(observedReleaseImages)
    .innerJoin(clusters, eq(clusters.id, observedReleaseImages.clusterId))
    .where(and(inVisibleFleet(orgId, visible), isNotNull(observedReleaseImages.digest), filter.environment ? eq(clusters.environment, filter.environment) : undefined, filter.clusterId ? eq(clusters.id, filter.clusterId) : undefined));
  return rows.map(({ i, cluster, environment }) => ({
    digest: i.digest!,
    display: i.registry && i.repository ? displayImage({ registry: i.registry, repository: i.repository, tag: i.tag, digest: i.digest }) : i.image,
    clusterId: i.clusterId,
    cluster,
    environment,
    namespace: i.namespace,
    name: i.name,
  }));
}

/** OCI charts the releases in an environment run (their catalog version's publications). */
async function runningCharts(db: Db, orgId: OrgId, environment: string, visible?: Visible) {
  const rels = await db
    .select({ clusterId: observedReleases.clusterId, cluster: clusters.name, namespace: observedReleases.namespace, name: observedReleases.name, chart: observedReleases.chart, version: observedReleases.version })
    .from(observedReleases)
    .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
    .where(and(inVisibleFleet(orgId, visible), eq(clusters.environment, environment)));
  if (!rels.length) return [];
  const pubs = await db
    .select({ chart: charts.name, version: chartVersions.version, digest: chartPublications.digest, ref: chartPublications.ref })
    .from(chartPublications)
    .innerJoin(chartVersions, eq(chartVersions.id, chartPublications.chartVersionId))
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(charts.organizationId, orgId), inArray(charts.name, [...new Set(rels.map((r) => r.chart))])));
  const out: RunningUse[] = [];
  for (const r of rels) for (const p of pubs.filter((x) => x.chart === r.chart && x.version === r.version.replace(/^v/, ""))) out.push({ digest: p.digest, display: p.ref, clusterId: r.clusterId, cluster: r.cluster, environment, namespace: r.namespace, name: r.name });
  return out;
}

export async function previewRequirement(db: Db, orgId: OrgId, req: Requirement, visible?: Visible, now = new Date()) {
  const policy = await loadPolicy(db, orgId);
  const images = await runningUses(db, orgId, { environment: req.environment }, visible);
  const chartUses = req.charts !== "off" ? await runningCharts(db, orgId, req.environment, visible) : [];
  const checks = await checksFor(db, orgId, [...images, ...chartUses].map((u) => u.digest), policy.fingerprint);
  const exceptionsNow = (await signatureExceptionRows(db, orgId)).map(coreException);
  const blocked = new Map<string, { subject: "image" | "chart" | "attestation"; digest: string; display: string; status: Check["status"]; reason: string; releases: { clusterId: string; cluster: string; namespace: string; name: string }[] }>();
  let warned = 0;
  let notChecked = 0;
  let excepted = 0;
  const seen = new Set<string>();
  for (const [subject, uses] of [["image", images], ["chart", chartUses]] as const) {
    for (const u of uses) {
      const c = forDecision(checks.get(u.digest));
      const j = judge({ subject, ref: u.display, digest: u.digest, check: c }, req, exceptionsNow, now);
      const first = !seen.has(u.digest);
      seen.add(u.digest);
      if (first && c.status === "not_checked") notChecked++;
      if (first && j.exceptionId) excepted++;
      if (j.decision === "warn" && first) warned++;
      if (j.decision !== "block") continue;
      const b = blocked.get(u.digest) ?? { subject: c.status === "verified" ? ("attestation" as const) : subject, digest: u.digest, display: u.display, status: c.status, reason: j.reasons.join("; "), releases: [] };
      if (!b.releases.some((r) => r.clusterId === u.clusterId && r.namespace === u.namespace && r.name === u.name)) b.releases.push({ clusterId: u.clusterId, cluster: u.cluster, namespace: u.namespace, name: u.name });
      blocked.set(u.digest, b);
    }
  }
  return { environment: req.environment, blocked: [...blocked.values()], warned, notChecked, excepted };
}

// ---------------------------------------------------------------------------
// Exceptions (kind "signature" in the exceptions table)

type ExRow = typeof exceptions.$inferSelect;

async function signatureExceptionRows(db: Db, orgId: OrgId): Promise<ExRow[]> {
  return db.select().from(exceptions).where(and(eq(exceptions.organizationId, orgId), eq(exceptions.kind, "signature"))).orderBy(desc(exceptions.createdAt));
}

const coreException = (e: ExRow): SignatureException => ({ id: e.id, digest: e.digest ?? "", environment: e.environment ?? "", state: e.state, expiresAt: e.expiresAt });

/** Exceptions in force (approved, unexpired) for the gate. */
export async function activeSignatureExceptions(db: Db, orgId: OrgId, now = new Date()): Promise<SignatureException[]> {
  const rows = await db.select().from(exceptions).where(and(eq(exceptions.organizationId, orgId), eq(exceptions.kind, "signature"), eq(exceptions.state, "active"), gt(exceptions.expiresAt, now)));
  return rows.map(coreException);
}

/** The environment an exception is for (access checks); NOT_FOUND outside the organization. */
export async function exceptionTarget(db: Db, orgId: OrgId, id: string): Promise<{ environment: string; digest: string }> {
  const [r] = await db.select().from(exceptions).where(and(eq(exceptions.id, id), eq(exceptions.organizationId, orgId), eq(exceptions.kind, "signature")));
  if (!r) throw new DomainError("NOT_FOUND", "Exception not found");
  return { environment: r.environment ?? "", digest: r.digest ?? "" };
}

export async function requestException(db: Db, orgId: OrgId, input: { digest: string; environment: string; reason: string; days: number }, actor: Actor, visible?: Visible, now = new Date()) {
  const subject = await subjectOf(db, orgId, input.digest, visible);
  const policy = await loadPolicy(db, orgId);
  if (!policy.environments.includes(input.environment)) throw problem("environment", `No environment named ${input.environment}`);
  if (input.reason.trim().length < 20) throw problem("reason", "Say why in at least 20 characters");
  const days = Math.min(Math.max(Math.round(input.days), 1), 90);
  const open = (await signatureExceptionRows(db, orgId)).find((e) => e.digest === input.digest && e.environment === input.environment && e.state !== "revoked" && e.expiresAt.getTime() > now.getTime());
  if (open) throw new DomainError("CONFLICT", open.state === "pending" ? "An exception for this digest in that environment is already waiting for approval" : "This digest already has an exception in that environment: revoke it first");
  const expiresAt = new Date(now.getTime() + days * DAY);
  const [row] = await db
    .insert(exceptions)
    .values({
      organizationId: orgId,
      kind: "signature",
      rule: "signature",
      severity: "high",
      scope: "digest",
      chart: subject.display.slice(0, 500),
      digest: input.digest,
      image: subject.display.slice(0, 500),
      reasonKind: "accepted_risk",
      reason: input.reason.trim(),
      environment: input.environment,
      production: isProductionEnvironment(input.environment),
      secondApprover: true,
      state: "pending",
      expiresAt,
      requestedBy: actor.id,
      requestedByName: actor.name,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  await db.insert(exceptionEvents).values({ exceptionId: row!.id, kind: "accepted", actorId: actor.id, actorName: actor.name, note: `Requested a signature exception: ${input.reason.trim()}`, expiresAt, at: now });
  return { id: row!.id, display: subject.display, expiresAt };
}

/** Approve: never the requester, never through an API token (exceptions loosen the gate, like approvals). */
export async function approveException(db: Db, orgId: OrgId, id: string, actor: Actor, opts: { viaToken?: boolean } = {}, now = new Date()) {
  const [r] = await db.select().from(exceptions).where(and(eq(exceptions.id, id), eq(exceptions.organizationId, orgId), eq(exceptions.kind, "signature")));
  if (!r) throw new DomainError("NOT_FOUND", "Exception not found");
  if (opts.viaToken) throw new DomainError("FORBIDDEN", "API tokens never approve exceptions: approve it signed in");
  if (r.state !== "pending") throw new DomainError("CONFLICT", r.state === "active" ? "It's already approved" : "It was revoked");
  if (r.expiresAt.getTime() <= now.getTime()) throw new DomainError("CONFLICT", "It expired before anyone approved it: ask again");
  if (r.requestedBy === actor.id) throw new DomainError("FORBIDDEN", "You asked for this exception: someone else (an Approver, Admin or Owner) has to approve it");
  const [row] = await db.update(exceptions).set({ state: "active", approvedBy: actor.id, approvedByName: actor.name, approvedAt: now, updatedAt: now }).where(and(eq(exceptions.id, id), eq(exceptions.state, "pending"))).returning();
  if (!row) throw new DomainError("CONFLICT", "It changed meanwhile");
  await db.insert(exceptionEvents).values({ exceptionId: id, kind: "approved", actorId: actor.id, actorName: actor.name, expiresAt: row.expiresAt, at: now });
  return row;
}

export async function revokeException(db: Db, orgId: OrgId, id: string, note: string, actor: Actor, now = new Date()) {
  const [r] = await db.select().from(exceptions).where(and(eq(exceptions.id, id), eq(exceptions.organizationId, orgId), eq(exceptions.kind, "signature")));
  if (!r) throw new DomainError("NOT_FOUND", "Exception not found");
  if (r.state === "revoked") throw new DomainError("CONFLICT", "It's already revoked");
  const [row] = await db.update(exceptions).set({ state: "revoked", revokedAt: now, revokedByName: actor.name, revokeNote: note, updatedAt: now }).where(eq(exceptions.id, id)).returning();
  await db.insert(exceptionEvents).values({ exceptionId: id, kind: "revoked", actorId: actor.id, actorName: actor.name, note, at: now });
  return row!;
}

/** Signature exceptions in the shared Exceptions list shape (exceptions.ts listAllExceptions). */
export async function signatureExceptionViews(db: Db, orgId: OrgId, now = new Date()) {
  const rows = await signatureExceptionRows(db, orgId);
  // Record each expiry once (history + audit), like acceptances.
  const due = rows.filter((r) => r.state !== "revoked" && r.expiresAt.getTime() <= now.getTime() && !r.expiryRecordedAt);
  for (const d of due) {
    const [won] = await db.update(exceptions).set({ expiryRecordedAt: now }).where(and(eq(exceptions.id, d.id), isNull(exceptions.expiryRecordedAt))).returning({ id: exceptions.id });
    if (!won) continue;
    await db.insert(exceptionEvents).values({ exceptionId: d.id, kind: "expired", actorName: SYSTEM.label, expiresAt: d.expiresAt, at: d.expiresAt });
    await tryRecordAudit(db, orgId, { actor: SYSTEM, action: "signature.exception.expired", resourceType: "exception", resourceId: d.id, resourceLabel: `${d.image} · ${d.environment}`, summary: `Signature exception for ${d.image} in ${d.environment} expired: the requirement applies again`, environment: d.environment });
  }
  return rows.map((r) => {
    const expired = r.expiresAt.getTime() <= now.getTime();
    const status = r.state === "revoked" ? ("revoked" as const) : expired ? ("expired" as const) : r.state === "pending" ? ("pending_approval" as const) : r.expiresAt.getTime() - now.getTime() <= 14 * DAY ? ("expires_soon" as const) : ("active" as const);
    return {
      id: r.id,
      kind: "signature" as const,
      finding: "signature",
      title: `Signature requirement: ${r.image ?? r.digest}`,
      severity: "high" as const,
      scope: "digest" as const,
      covers: { label: `${r.image ?? ""} · ${r.environment}`, chart: null, cluster: null, release: null, object: null, container: null, image: r.image, digest: r.digest },
      reasonKind: r.reasonKind,
      reason: r.reason,
      requestedBy: r.requestedByName,
      createdAt: r.createdAt.toISOString(),
      approvedBy: r.approvedByName,
      approvedAt: iso(r.approvedAt),
      soloOwner: false,
      secondApprover: true,
      environment: r.environment,
      production: r.production,
      expiresAt: r.expiresAt.toISOString(),
      status,
      matches: null,
      pendingRenewal: null,
      revokedAt: iso(r.revokedAt),
      revokedBy: r.revokedByName,
      revokeNote: r.revokeNote,
    };
  });
}

// ---------------------------------------------------------------------------
// The rollout gate

type PlanLike = { kind?: string; toVersion: { id: string }; targets: { clusterId: string; environment: string | null; wave: number }[]; waves: { n: number; clusterIds: string[] }[] };

/** Every image a version runs (its chart images, pinned to digests) and its OCI publications. */
export async function versionItems(db: Db, orgId: OrgId, chartVersionId: string): Promise<(JudgeItem & { repository: string | null })[]> {
  const [imgs, pubs] = await Promise.all([
    db
      .select({ ref: chartVersionImages.ref, registry: chartVersionImages.registry, repository: chartVersionImages.repository, digest: chartVersionImages.digest, usedBy: chartVersionImages.usedBy })
      .from(chartVersionImages)
      .innerJoin(chartVersions, eq(chartVersions.id, chartVersionImages.chartVersionId))
      .innerJoin(charts, eq(charts.id, chartVersions.chartId))
      .where(and(eq(charts.organizationId, orgId), eq(chartVersionImages.chartVersionId, chartVersionId))),
    db
      .select({ ref: chartPublications.ref, digest: chartPublications.digest })
      .from(chartPublications)
      .innerJoin(chartVersions, eq(chartVersions.id, chartPublications.chartVersionId))
      .innerJoin(charts, eq(charts.id, chartVersions.chartId))
      .where(and(eq(charts.organizationId, orgId), eq(chartPublications.chartVersionId, chartVersionId))),
  ]);
  return [
    ...imgs.map((i) => ({ subject: "image" as const, ref: i.ref, digest: i.digest, repository: i.registry ? `${i.registry}/${i.repository}` : null, check: NOT_CHECKED(i.digest ? null : "no digest resolved for it (see the version's Security tab)") })),
    ...pubs.map((p) => ({ subject: "chart" as const, ref: p.ref, digest: p.digest, repository: ociRepository(p.ref), check: NOT_CHECKED(null) })),
  ];
}

/** Verify what a version runs that has no result for the current policy (all of it with `force`), at most `limit`. */
export async function verifyVersion(db: Db, orgId: OrgId, deps: SignatureDeps | null | undefined, chartVersionId: string, opts: { force?: boolean; limit?: number } = {}) {
  if (!deps?.scanner) return 0;
  const policy = await loadPolicy(db, orgId);
  const items = (await versionItems(db, orgId, chartVersionId)).filter((i) => i.digest && i.repository);
  const have = opts.force ? new Map<string, CheckView>() : await checksFor(db, orgId, items.map((i) => i.digest), policy.fingerprint);
  let n = 0;
  for (const i of items) {
    if (n >= (opts.limit ?? 20)) break;
    const c = have.get(i.digest!);
    if (c && !c.stale && c.status !== "not_checked") continue;
    await verifyDigest(db, orgId, deps, policy, { digest: i.digest!, subject: i.subject, repository: i.repository! });
    n++;
  }
  return n;
}

/** The plan's signature section and what it blocks / warns, from cached results. Removals and adoptions bring no images. */
export async function planSignatures(db: Db, orgId: OrgId, plan: PlanLike, now = new Date()) {
  if (plan.kind === "remove" || plan.kind === "adopt") return { section: null, blocked: [] as string[], warnings: [] as string[] };
  const policy = await loadPolicy(db, orgId);
  const items = await versionItems(db, orgId, plan.toVersion.id);
  const checks = await checksFor(db, orgId, items.map((i) => i.digest), policy.fingerprint);
  const judged = items.map((i) => ({ ...i, check: i.digest ? forDecision(checks.get(i.digest)) : i.check }));
  const envOf = new Map(plan.targets.map((t) => [t.clusterId, t.environment]));
  const waves = plan.waves.map((w) => ({ n: w.n, environments: w.clusterIds.map((id) => envOf.get(id) ?? null) }));
  const verdicts = judgeWaves(waves, judged, policy.requirements, await activeSignatureExceptions(db, orgId, now), now);
  const lines = waveLines(verdicts);
  const section = {
    checkedAt: now.toISOString(),
    items: items.map((i) => {
      const c = i.digest ? checks.get(i.digest) : undefined;
      return { subject: i.subject, ref: i.ref, digest: i.digest, check: c ?? { ...i.check, checkedAt: null, stale: false } };
    }),
    waves: verdicts,
  };
  return { section, blocked: lines.blocked, warnings: lines.warnings };
}

/** Before a wave is delivered: the same gate against today's results and exceptions (they change after planning). */
export async function signatureWaveBlocks(db: Db, r: typeof rollouts.$inferSelect, wave: number, now = new Date()): Promise<string[]> {
  if (r.kind === "remove" || r.kind === "adopt") return [];
  const rows = await db
    .select({ clusterId: rolloutTargets.clusterId, environment: clusters.environment, wave: rolloutTargets.wave })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(and(eq(rolloutTargets.rolloutId, r.id), eq(rolloutTargets.wave, wave)));
  const out = await planSignatures(db, r.organizationId, { kind: r.kind, toVersion: { id: r.toVersionId }, targets: rows, waves: [{ n: wave, clusterIds: rows.map((x) => x.clusterId) }] }, now);
  return out.blocked;
}

/** "Re-check signatures" on a rollout: verify everything again, re-judge every wave, keep it on the plan. */
export async function recheckRollout(db: Db, orgId: OrgId, deps: SignatureDeps | null | undefined, ref: string, visible?: Visible) {
  const r = await rolloutByRef(db, orgId, ref);
  const rows = await db
    .select({ clusterId: rolloutTargets.clusterId, environment: clusters.environment, wave: rolloutTargets.wave })
    .from(rolloutTargets)
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(eq(rolloutTargets.rolloutId, r.id));
  if (visible && !rows.some((x) => sees(visible, x.clusterId))) throw new DomainError("NOT_FOUND", "Rollout not found");
  await verifyVersion(db, orgId, deps, r.toVersionId, { force: true, limit: 50 });
  const waves = [...new Set(rows.map((x) => x.wave))].sort((a, b) => a - b).map((n) => ({ n, clusterIds: rows.filter((x) => x.wave === n).map((x) => x.clusterId) }));
  const out = await planSignatures(db, orgId, { kind: r.kind, toVersion: { id: r.toVersionId }, targets: rows, waves });
  const empty = { checkedAt: new Date().toISOString(), items: [], waves: [] };
  await db.update(rollouts).set({ plan: { ...(r.plan as Record<string, unknown>), signatures: out.section } }).where(eq(rollouts.id, r.id));
  return out.section ?? empty;
}

export type PlanSignaturesSection = NonNullable<Awaited<ReturnType<typeof planSignatures>>["section"]>;
type PlanSection = PlanSignaturesSection;

/** Lines for a GitOps PR body: the digests verified (or let through) before it was proposed. */
export function prBodyLines(section: PlanSection | null | undefined, environments: (string | null)[]): string[] {
  if (!section?.items.length) return [];
  const verdicts = section.waves.filter((w) => environments.includes(w.environment));
  const excepted = new Set(verdicts.flatMap((w) => w.excepted.map((e) => e.digest)));
  return [
    "",
    "Signatures (checked by Charthouse before proposing; the trust policy is in Settings › Supply chain › Signatures):",
    ...section.items.map((i) => `- ${i.subject === "chart" ? "chart " : ""}${i.ref}${i.digest ? `@${i.digest}` : ""}: ${STATUS_LABEL[i.check.status]}${i.check.signer ? ` (${i.check.signer.name})` : ""}${i.digest && excepted.has(i.digest) ? " · let through by a signature exception" : ""}`),
  ];
}

/**
 * For the Go agent: what each digest should verify as, with the cluster's environment's mode (helm-upgrade
 * `signatures`), and what it verifies against offline (`signatureTrust`: the mirrored Sigstore trusted root and the
 * trusted signers, by reference only; a key signer names its in-cluster Secret, never the key).
 */
export async function commandExpectations(db: Db, orgId: OrgId, section: PlanSection | null | undefined, environment: string | null): Promise<{ signatures: CommandSignatureExpectation[]; signatureTrust: CommandSignatureTrust | null }> {
  if (!section?.items.length) return { signatures: [], signatureTrust: null };
  const policy = await loadPolicy(db, orgId);
  const req = environment ? (policy.requirements.find((r) => r.environment === environment) ?? OFF_REQUIREMENT(environment)) : null;
  const signatures = section.items
    .filter((i) => i.digest)
    .slice(0, 200)
    .map((i) => ({ digest: i.digest!, ref: i.ref.slice(0, 512), subject: i.subject, expected: i.check.status, signer: i.check.signer?.name.slice(0, 63) ?? null, mode: req ? (i.subject === "image" ? req.images : req.charts) : ("off" as const) }));
  if (!signatures.length) return { signatures, signatureTrust: null };
  const [root] = await db.select({ document: securityFeeds.document }).from(securityFeeds).where(eq(securityFeeds.name, "sigstore"));
  const signers = policy.signers.slice(0, 50).map((s) => ({ name: s.name, kind: s.kind, issuer: s.issuer, identity: s.identity, identityMatch: s.identityMatch, keyRef: s.keyRef, trustedFor: s.trustedFor }));
  return { signatures, signatureTrust: { trustedRoot: trustedRootDocument(root?.document ?? null), signers } };
}

// ---------------------------------------------------------------------------
// Issues: unverified images running where signatures are required

/** Per cluster in a Require environment: running images not verified and not excepted (issue kind unsigned_image). */
export async function unverifiedRunning(db: Db, orgId: OrgId, now = new Date()) {
  const policy = await loadPolicy(db, orgId);
  const required = policy.requirements.filter((r) => r.images === "require").map((r) => r.environment);
  if (!required.length) return [];
  const uses = (await runningUses(db, orgId, {})).filter((u) => u.environment && required.includes(u.environment));
  const checks = await checksFor(db, orgId, uses.map((u) => u.digest), policy.fingerprint);
  const ex = await activeSignatureExceptions(db, orgId, now);
  const out = new Map<string, { digest: string; display: string; environment: string; clusterId: string; status: "untrusted" | "unsigned" | "not_checked"; error: string | null; releases: string[] }>();
  for (const u of uses) {
    const c = forDecision(checks.get(u.digest));
    if (c.status === "verified") continue;
    if (ex.some((e) => e.digest === u.digest && e.environment === u.environment)) continue;
    const key = `${u.digest}\u0000${u.clusterId}`;
    const row = out.get(key) ?? { digest: u.digest, display: u.display, environment: u.environment!, clusterId: u.clusterId, status: c.status, error: c.error, releases: [] };
    if (!row.releases.includes(`${u.namespace}/${u.name}`)) row.releases.push(`${u.namespace}/${u.name}`);
    out.set(key, row);
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// Admission policies

type AdmissionRow = typeof clusterAdmission.$inferSelect;
const isDirect = (d: string) => d === "helm" || d === "managed";

function detectedOf(row: AdmissionRow | undefined): "policy-controller" | "kyverno" | "both" | "none" | "unknown" {
  if (!row?.detected) return "unknown";
  const names = new Set(row.detected.map((d) => d.name));
  if (names.has("policy-controller") && names.has("kyverno")) return "both";
  return names.has("policy-controller") ? "policy-controller" : names.has("kyverno") ? "kyverno" : "none";
}

async function generate(db: Db, orgId: OrgId, c: { environment: string | null }, engine: AdmissionEngine, mode: AdmissionMode) {
  const policy = await loadPolicy(db, orgId);
  const req = c.environment ? (policy.requirements.find((r) => r.environment === c.environment) ?? null) : null;
  return admissionPolicy(engine, mode, c.environment, policy.signers, req);
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const policyObjectName = (environment: string | null) => `charthouse-signatures-${(environment ?? "default").toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "default"}`;

async function clusterView(db: Db, orgId: OrgId, c: typeof clusters.$inferSelect) {
  const [[row], [direct]] = await Promise.all([db.select().from(clusterAdmission).where(eq(clusterAdmission.clusterId, c.id)), db.select().from(clusterDirectSettings).where(eq(clusterDirectSettings.clusterId, c.id))]);
  const engine = row?.engine ?? "policy-controller";
  const mode = row?.mode ?? "off";
  const current = mode === "off" ? "" : (await generate(db, orgId, c, engine, mode)).yaml;
  const agentSupports = isDirect(c.driver) ? (direct?.agentRights ? !!direct.agentRights.admissionPolicies?.apply : null) : null;
  const problem = isDirect(c.driver)
    ? !direct?.admissionPolicies
      ? "Admission policies are off for this cluster: turn the opt-in on to let its agent apply them"
      : agentSupports !== true
        ? "Needs the newer agent: this cluster's agent doesn't apply admission policies yet"
        : null
    : !c.gitopsRepoId
      ? "No GitOps repo connected: connect one on the cluster page"
      : null;
  return {
    clusterId: c.id,
    name: c.name,
    environment: c.environment,
    driver: c.driver,
    detectedEngine: detectedOf(row),
    engine,
    mode,
    delivery: {
      status: row?.deliveryStatus ?? "not_delivered",
      ref: row?.deliveryRef ?? null,
      prUrl: row?.prUrl ?? null,
      note: row?.deliveryNote ?? null,
      at: iso(row?.deliveredAt),
      yamlSha256: row?.yamlSha256 ?? null,
      outdated: !!row?.yamlSha256 && row.yamlSha256 !== sha(current),
    },
    optIn: isDirect(c.driver) ? { on: !!direct?.admissionPolicies, by: direct?.admissionPoliciesBy ?? null, at: iso(direct?.admissionPoliciesAt) } : null,
    agentSupports,
    problem,
  };
}

export async function admissionOverview(db: Db, orgId: OrgId, edit: { allowed: boolean; reason: string | null }, visible?: Visible) {
  const rows = await db.select().from(clusters).where(inVisibleFleet(orgId, visible)).orderBy(clusters.name);
  return { clusters: await Promise.all(rows.map((c) => clusterView(db, orgId, c))), canEdit: edit.allowed, editProblem: edit.reason };
}

export async function admissionPreview(db: Db, orgId: OrgId, input: { clusterId: string; engine?: AdmissionEngine; mode?: AdmissionMode }, visible?: Visible) {
  const c = await clusterInOrg(db, orgId, input.clusterId, visible);
  const [row] = await db.select().from(clusterAdmission).where(eq(clusterAdmission.clusterId, c.id));
  const engine = input.engine ?? row?.engine ?? "policy-controller";
  const mode = input.mode ?? row?.mode ?? "off";
  const { yaml, notes } = await generate(db, orgId, c, engine, mode === "off" ? "warn" : mode);
  const policy = await loadPolicy(db, orgId);
  const uses = await runningUses(db, orgId, { clusterId: c.id });
  const checks = await checksFor(db, orgId, uses.map((u) => u.digest), policy.fingerprint);
  const byDigest = new Map<string, { digest: string | null; display: string; status: Check["status"]; releases: string[] }>();
  for (const u of uses) {
    const st = forDecision(checks.get(u.digest)).status;
    if (st === "verified") continue;
    const r = byDigest.get(u.digest) ?? { digest: u.digest, display: u.display, status: st, releases: [] };
    if (!r.releases.includes(`${u.namespace}/${u.name}`)) r.releases.push(`${u.namespace}/${u.name}`);
    byDigest.set(u.digest, r);
  }
  return {
    environment: c.environment,
    engine,
    mode,
    yaml,
    path: isDirect(c.driver) ? `(applied by the agent: ${policyObjectName(c.environment)})` : admissionPath((c.gitopsRepoId ? (await getRepo(db, orgId, c.gitopsRepoId)).pathPrefix : ""), c.name, c.driver === "flux" ? "flux" : "argocd"),
    rejects: [...byDigest.values()],
    notes: [...notes, ...(mode === "off" ? ["Admission is off for this cluster: this is what Warn or Enforce would deliver"] : []), "Signature exceptions don't reach the cluster: an enforcing engine rejects excepted images too"],
  };
}

export async function setAdmission(db: Db, orgId: OrgId, input: { clusterId: string; engine: AdmissionEngine; mode: AdmissionMode; confirmed?: boolean }, actor: Actor, visible?: Visible) {
  const c = await clusterInOrg(db, orgId, input.clusterId, visible);
  const [prev] = await db.select().from(clusterAdmission).where(eq(clusterAdmission.clusterId, c.id));
  if (input.mode === "enforce" && prev?.mode !== "enforce" && !input.confirmed) throw new DomainError("CONFLICT", `Switching ${c.name} to Enforce rejects pods with unverified images: preview what it would reject first, then confirm`);
  const now = new Date();
  await db
    .insert(clusterAdmission)
    .values({ clusterId: c.id, engine: input.engine, mode: input.mode, updatedBy: actor.name, updatedAt: now })
    .onConflictDoUpdate({ target: clusterAdmission.clusterId, set: { engine: input.engine, mode: input.mode, updatedBy: actor.name, updatedAt: now } });
  return { before: prev ? { engine: prev.engine, mode: prev.mode } : null, cluster: c, view: await clusterView(db, orgId, c) };
}

/** helm / managed: the per-cluster "admission policies" opt-in (recorded in the cluster's command audit trail too). */
export async function setAdmissionOptIn(db: Db, orgId: OrgId, clusterId: string, on: boolean, actor: Actor, visible?: Visible) {
  const c = await clusterInOrg(db, orgId, clusterId, visible);
  if (!isDirect(c.driver)) throw new DomainError("CONFLICT", `${c.name} delivers through ${c.driver === "flux" ? "Flux" : "Argo CD"}: its admission policy goes through a pull request, there's no opt-in to turn on`);
  const now = new Date();
  await db
    .insert(clusterDirectSettings)
    .values({ clusterId: c.id, admissionPolicies: on, admissionPoliciesBy: actor.name, admissionPoliciesAt: now })
    .onConflictDoUpdate({ target: clusterDirectSettings.clusterId, set: { admissionPolicies: on, admissionPoliciesBy: actor.name, admissionPoliciesAt: now } });
  await db.insert(commandAudit).values({ organizationId: orgId, clusterId: c.id, actor: actor.name, action: on ? "opt_in" : "opt_out", message: `${on ? "Turned on" : "Turned off"} admission policies (the agent applies the generated signature policy: a cluster-scoped ClusterImagePolicy or Kyverno ClusterPolicy) for ${c.name}` });
  return { cluster: c, view: await clusterView(db, orgId, c) };
}

/** Deliver the current policy: a PR (flux, argocd; never a commit to main), or a signed command (helm, managed, opted in, newer agent). */
export async function deliverAdmission(db: Db, orgId: OrgId, deps: GitOpsDeps, clusterId: string, actor: Actor, visible?: Visible) {
  const c = await clusterInOrg(db, orgId, clusterId, visible);
  const [row] = await db.select().from(clusterAdmission).where(eq(clusterAdmission.clusterId, c.id));
  const engine = row?.engine ?? "policy-controller";
  const mode = row?.mode ?? "off";
  const { yaml } = mode === "off" ? { yaml: "" } : await generate(db, orgId, c, engine, mode);
  if (mode !== "off" && !yaml) throw new DomainError("CONFLICT", "Nothing to deliver: no signer is trusted for images (Settings › Supply chain › Signatures)");
  const now = new Date();
  const set = async (v: Partial<typeof clusterAdmission.$inferInsert>) => {
    await db
      .insert(clusterAdmission)
      .values({ clusterId: c.id, engine, mode, ...v, deliveredAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: clusterAdmission.clusterId, set: { ...v, deliveredAt: now, updatedAt: now } });
  };
  const name = policyObjectName(c.environment);
  if (isDirect(c.driver)) {
    const [direct] = await db.select().from(clusterDirectSettings).where(eq(clusterDirectSettings.clusterId, c.id));
    if (!direct?.admissionPolicies) throw new DomainError("CONFLICT", `Admission policies are off for ${c.name}: turn the opt-in on first`);
    if (!direct.agentRights?.admissionPolicies?.apply) {
      await set({ deliveryStatus: "held", deliveryRef: null, prUrl: null, deliveryNote: `Needs the newer agent: ${c.name}'s agent doesn't report that it applies admission policies. Upgrade the agent, then deliver again.` });
      return { cluster: c, view: await clusterView(db, orgId, c), summary: "held: needs the newer agent" };
    }
    const id = await queueAdmissionCommand(db, { orgId, clusterId: c.id, actor: actor.name, payload: { engine, name, manifest: yaml || null }, summary: `${yaml ? "apply" : "delete"} admission policy ${name} (${engine}, ${mode})` });
    await set({ deliveryStatus: "queued", deliveryRef: `command:${id}`, prUrl: null, commandId: id, yamlSha256: sha(yaml), deliveryNote: `Queued for ${c.name}'s agent (signed apply-admission-policy)` });
    return { cluster: c, view: await clusterView(db, orgId, c), summary: `queued command ${id}` };
  }
  if (!c.gitopsRepoId) throw new DomainError("CONFLICT", `No GitOps repo connected to ${c.name}: connect one on the cluster page`);
  const repo = await getRepo(db, orgId, c.gitopsRepoId);
  const path = admissionPath(repo.pathPrefix, c.name, c.driver === "flux" ? "flux" : "argocd");
  const branch = `charthouse/signature-policy/${c.name.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-${sha(`${yaml}${now.toISOString()}`).slice(0, 8)}`;
  const files = yaml ? [{ path, content: yaml }] : [];
  const index = c.driver === "flux" && files.length ? await fluxIndexFiles(db, repo, deps, files) : [];
  const title = `Signature admission policy for ${c.name} (${mode === "off" ? "remove" : `${engine}, ${mode}`})`;
  const body = [
    `Charthouse: the ${engine === "kyverno" ? "Kyverno ClusterPolicy" : "Sigstore policy-controller ClusterImagePolicy"} generated from the trust policy for ${c.name} (${c.environment ?? "no environment"}), mode ${mode}.`,
    "",
    mode === "enforce" ? "Enforce: once merged, the engine rejects pods whose images aren't signed by a trusted signer (signature exceptions don't apply in the cluster)." : mode === "warn" ? "Warn: the engine reports unverified images, nothing is rejected." : "Off: removes the policy file.",
    "The admission engine must already be installed in the cluster.",
    "",
    "Merging this deploys it.",
  ].join("\n");
  try {
    const out = await proposeChange(repo, deps, { branch, files: [...files, ...index], deletes: yaml ? [] : [path], title, body });
    await set({ deliveryStatus: "proposed", deliveryRef: `${repo.name}:${branch}`, prUrl: out.prUrl, commandId: null, yamlSha256: sha(yaml), deliveryNote: out.prUrl ? "Proposed in a pull request; merging it deploys" : `Pushed ${branch} to ${repo.name}; merging it into ${repo.baseBranch} deploys` });
    return { cluster: c, view: await clusterView(db, orgId, c), summary: out.prUrl ?? `${repo.name} ${branch}` };
  } catch (err) {
    await set({ deliveryStatus: "failed", deliveryNote: `Couldn't propose to ${repo.name}: ${(err as Error).message}`.slice(0, 1000) });
    throw err;
  }
}

/** The agent's report of installed admission engines (Go agent; optional on AgentReport). */
export async function recordAdmissionEngines(db: Db, clusterId: string, reported: { engines: { name: "policy-controller" | "kyverno"; version: string | null }[] }, now = new Date()) {
  const detected = reported.engines.slice(0, 4).map((e) => ({ name: e.name, version: e.version?.slice(0, 64) ?? null }));
  await db
    .insert(clusterAdmission)
    .values({ clusterId, detected, detectedAt: now })
    .onConflictDoUpdate({ target: clusterAdmission.clusterId, set: { detected, detectedAt: now } });
}

/** Older not_checked results are kept a while for the panels; prune those far past (housekeeping for the job). */
export async function pruneChecks(db: Db, olderThanDays = 90, now = new Date()) {
  await db.delete(signatureChecks).where(lt(signatureChecks.checkedAt, new Date(now.getTime() - olderThanDays * DAY)));
}

export { parseKeyRef };
