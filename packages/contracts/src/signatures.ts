/**
 * Contract for signature verification (docs/handbook/signatures.md):
 *
 * - the trust policy (Settings › Supply chain › Signatures): trusted signers (keyless OIDC issuer + identity, or a
 *   public key read from a Kubernetes secret the API mounts, by reference only) and, per environment, Off / Warn /
 *   Require for images, OCI charts and attestations (SBOM, SLSA provenance);
 * - each image's (and OCI chart's) verification result, verified by apps/scanner (cosign, offline against a mirrored
 *   Sigstore trust root) and cached per (digest, policy fingerprint);
 * - signature exceptions: per digest and environment, with a reason and an expiry, approved by an Approver or Admin
 *   who isn't the requester (listed with every other exception, kind "signature");
 * - in-cluster enforcement: an admission policy generated from the trust policy (Sigstore policy-controller
 *   ClusterImagePolicy or Kyverno ClusterPolicy), per environment, delivered per cluster through its driver.
 *
 * Merged into the main contract in ./index.ts.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  CONFLICT: { status: 409, message: "Conflict" },
  INVALID_CHART: { status: 422, message: "Invalid input", data: z.object({ problems: z.array(z.object({ field: z.string(), message: z.string() })) }) },
});

const ok = z.object({ ok: z.literal(true) });
const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/, "a sha256:<hex> digest");
const EnvName = z.string().min(1).max(63);
const DriverEnum = z.enum(["flux", "argocd", "helm", "managed"]);

// ---------------------------------------------------------------------------
// Trust policy

export const SignatureMode = z.enum(["off", "warn", "require"]);
export type SignatureMode = z.infer<typeof SignatureMode>;
export const AttestationType = z.enum(["sbom", "slsa"]);
export type AttestationType = z.infer<typeof AttestationType>;
export const SignerKind = z.enum(["keyless", "key"]);
export const TrustedFor = z.enum(["images", "charts", "both"]);
export type TrustedFor = z.infer<typeof TrustedFor>;

export const SignerInput = z.object({
  /** Absent: a new signer. */
  id: z.uuid().optional(),
  name: z.string().trim().min(1).max(63),
  kind: SignerKind,
  /** Keyless: the OIDC issuer (https://token.actions.githubusercontent.com, https://accounts.google.com, …). */
  issuer: z.string().trim().max(512).nullable().default(null),
  /** Keyless: the certificate identity (SAN): an email, a workflow URL, … */
  identity: z.string().trim().max(1024).nullable().default(null),
  /** Keyless: `identity` is matched exactly or as an anchored regular expression. */
  identityMatch: z.enum(["exact", "regexp"]).default("exact"),
  /**
   * Key: a reference to a Kubernetes secret holding the PUBLIC key, `<namespace>/<secret>` or `<namespace>/<secret>:<key>`
   * (default key `cosign.pub`). Only the reference is stored; the API reads the key from its mounted secrets per check.
   */
  keyRef: z.string().trim().max(320).nullable().default(null),
  trustedFor: TrustedFor,
});
export type SignerInput = z.infer<typeof SignerInput>;

export const TrustedSigner = SignerInput.required({ id: true }).extend({ updatedBy: z.string().nullable(), updatedAt: z.iso.datetime() });
export type TrustedSigner = z.infer<typeof TrustedSigner>;

export const EnvironmentRequirement = z.object({
  environment: EnvName,
  images: SignatureMode,
  /** Charts published to an OCI registry (other sources can't carry a cosign signature). */
  charts: SignatureMode,
  attestations: SignatureMode,
  /** Which attestations `attestations` asks for. */
  attestationTypes: z.array(AttestationType).max(2).default(["sbom", "slsa"]),
});
export type EnvironmentRequirement = z.infer<typeof EnvironmentRequirement>;

export const TrustPolicy = z.object({
  signers: z.array(TrustedSigner),
  /** Every environment of the pipeline, with its requirement (off everywhere when none was saved). */
  requirements: z.array(EnvironmentRequirement.extend({ updatedBy: z.string().nullable(), updatedAt: z.iso.datetime().nullable() })),
  /** sha256 over the signers and attestation types: verification results are cached per (digest, fingerprint). */
  fingerprint: z.string(),
  verifier: z.object({
    /** SCANNER_URL is set: verification can run. */
    configured: z.boolean(),
    /** When the scanner's mirrored Sigstore trust root (TUF) was last refreshed; null: never or unknown. */
    trustRootUpdatedAt: z.iso.datetime().nullable(),
  }),
  /** May the viewer change it (Admin / Owner: the settings capability), and why not. */
  canEdit: z.boolean(),
  editProblem: z.string().nullable(),
});
export type TrustPolicy = z.infer<typeof TrustPolicy>;

// ---------------------------------------------------------------------------
// Verification results

/**
 * verified: a trusted signer's signature verified; untrusted: signed, but no trusted signer matches; unsigned: no
 * signature found (neither OCI 1.1 referrers/bundles nor the legacy `sha256-<hex>.sig` tag); not_checked: not
 * verified yet, or the check failed (`error` says why).
 */
export const SignatureStatus = z.enum(["verified", "untrusted", "unsigned", "not_checked"]);
export type SignatureStatus = z.infer<typeof SignatureStatus>;

export const AttestationResult = z.object({
  type: AttestationType,
  /** Signed by a trusted signer and verified. */
  verified: z.boolean(),
  /** SLSA provenance: build level when the predicate says (1–3), source repository and builder. */
  slsaLevel: z.number().int().min(0).max(4).nullable().default(null),
  source: z.string().nullable().default(null),
  builder: z.string().nullable().default(null),
});
export type AttestationResult = z.infer<typeof AttestationResult>;

export const SignatureCheck = z.object({
  status: SignatureStatus,
  /** The trusted signer that verified it (verified only). */
  signer: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  /** Keyless: the certificate identity and issuer (verified, and untrusted when the signature could be read). */
  identity: z.string().nullable(),
  issuer: z.string().nullable(),
  /** Key signers: the key's reference (never the key). */
  keyRef: z.string().nullable(),
  /** The transparency-log (Rekor) entry of the verified signature. */
  rekor: z.object({ logIndex: z.number().int().nullable(), integratedAt: z.iso.datetime().nullable() }).nullable(),
  /** How the signature was found: OCI 1.1 referrers / Sigstore bundle, or the legacy `.sig` tag. */
  method: z.enum(["referrers", "tag"]).nullable(),
  attestations: z.array(AttestationResult),
  /** not_checked: why (scanner not configured, registry unreachable, …). */
  error: z.string().nullable(),
  checkedAt: z.iso.datetime().nullable(),
  /** Checked against an older trust policy: a re-check is queued. */
  stale: z.boolean(),
});
export type SignatureCheck = z.infer<typeof SignatureCheck>;

/** One image's verification with what policy says about it per environment it runs in. */
export const ImageSignature = z.object({
  digest: Digest,
  display: z.string(),
  check: SignatureCheck,
  environments: z.array(
    z.object({
      environment: z.string(),
      mode: SignatureMode,
      decision: z.enum(["pass", "warn", "block"]),
      reason: z.string(),
      /** The signature exception that lets it through (or waits for approval), if any. */
      exception: z.object({ id: z.uuid(), status: z.enum(["pending_approval", "active", "expires_soon"]), expiresAt: z.iso.datetime() }).nullable(),
    }),
  ),
});
export type ImageSignature = z.infer<typeof ImageSignature>;

/** What tightening an environment would block, before it's saved. */
export const RequirementPreview = z.object({
  environment: z.string(),
  /** Running images (and OCI charts) that would fail the new requirement, with where they run. */
  blocked: z.array(
    z.object({
      subject: z.enum(["image", "chart", "attestation"]),
      digest: z.string(),
      display: z.string(),
      status: SignatureStatus,
      reason: z.string(),
      releases: z.array(z.object({ clusterId: z.uuid(), cluster: z.string(), namespace: z.string(), name: z.string() })),
    }),
  ),
  /** Images and charts that would only warn. */
  warned: z.number().int(),
  /** Images not checked yet (they'd count as failing under Require until they are). */
  notChecked: z.number().int(),
  /** Exceptions that keep something through. */
  excepted: z.number().int(),
});
export type RequirementPreview = z.infer<typeof RequirementPreview>;

/** A rollout plan's signature section: every image (and OCI chart) the version runs, judged per wave environment. */
export const PlanSignatures = z.object({
  /** When verification last ran for this plan. */
  checkedAt: z.iso.datetime().nullable(),
  items: z.array(
    z.object({
      subject: z.enum(["image", "chart"]),
      ref: z.string(),
      digest: z.string().nullable(),
      check: SignatureCheck,
    }),
  ),
  waves: z.array(
    z.object({
      n: z.number().int(),
      environment: z.string().nullable(),
      mode: z.object({ images: SignatureMode, charts: SignatureMode, attestations: SignatureMode }),
      decision: z.enum(["pass", "warn", "block"]),
      blocking: z.array(z.string()),
      warnings: z.array(z.string()),
      excepted: z.array(z.object({ digest: z.string(), exceptionId: z.uuid() })),
    }),
  ),
});
export type PlanSignatures = z.infer<typeof PlanSignatures>;

/**
 * What a helm-upgrade command carries for the Go agent to re-verify before it applies (only sent to agents that
 * report `signatures.verify`): each digest with the result the hub expects. The hub-side gate is authoritative now.
 */
export const CommandSignatureExpectation = z.object({
  digest: Digest,
  ref: z.string().max(512),
  subject: z.enum(["image", "chart"]),
  expected: SignatureStatus,
  signer: z.string().nullable(),
  mode: SignatureMode,
});
export type CommandSignatureExpectation = z.infer<typeof CommandSignatureExpectation>;

/**
 * A trusted signer as the agent needs it to re-verify: the expectation's `signer` names one of these. Never key
 * material: a key signer names the in-cluster Secret holding its PUBLIC key, which the agent reads itself.
 */
export const CommandSigner = z.object({
  name: z.string().max(63),
  kind: SignerKind,
  issuer: z.string().max(512).nullable(),
  identity: z.string().max(1024).nullable(),
  identityMatch: z.enum(["exact", "regexp"]),
  keyRef: z.string().max(320).nullable(),
  trustedFor: TrustedFor,
});
export type CommandSigner = z.infer<typeof CommandSigner>;

/**
 * What a helm-upgrade carries next to `signatures` so the agent can verify offline, inside the signed payload: the
 * Sigstore trusted root (trusted_root.json from the scanner's mirrored TUF repository; null when the hub has none
 * yet) and the trusted signers. The agent never fetches either from Sigstore.
 */
export const CommandSignatureTrust = z.object({
  trustedRoot: z.string().max(256 * 1024).nullable(),
  signers: z.array(CommandSigner).max(50),
});
export type CommandSignatureTrust = z.infer<typeof CommandSignatureTrust>;

// ---------------------------------------------------------------------------
// In-cluster enforcement (admission policies)

export const AdmissionEngine = z.enum(["policy-controller", "kyverno"]);
export type AdmissionEngine = z.infer<typeof AdmissionEngine>;
export const AdmissionMode = z.enum(["off", "warn", "enforce"]);
export type AdmissionMode = z.infer<typeof AdmissionMode>;

/** For the Go agent: admission engines it found in the cluster (by their CRDs). Optional on AgentReport. */
export const AgentAdmissionEngines = z.object({
  engines: z.array(z.object({ name: AdmissionEngine, version: z.string().max(64).nullable() })).max(4),
});
export type AgentAdmissionEngines = z.infer<typeof AgentAdmissionEngines>;

export const AdmissionDelivery = z.object({
  status: z.enum(["not_delivered", "proposed", "queued", "applied", "held", "failed"]),
  ref: z.string().nullable(),
  prUrl: z.string().nullable(),
  note: z.string().nullable(),
  at: z.iso.datetime().nullable(),
  /** sha256 of the YAML delivered: differs from the current one when the trust policy changed since. */
  yamlSha256: z.string().nullable(),
  outdated: z.boolean(),
});

export const AdmissionCluster = z.object({
  clusterId: z.uuid(),
  name: z.string(),
  environment: z.string().nullable(),
  driver: DriverEnum,
  /** What the agent reports (Go agent); unknown from older agents. */
  detectedEngine: z.enum(["policy-controller", "kyverno", "both", "none", "unknown"]),
  engine: AdmissionEngine,
  mode: AdmissionMode,
  delivery: AdmissionDelivery,
  /** helm / managed: the per-cluster "admission policies" opt-in (signed command kind apply-admission-policy). */
  optIn: z.object({ on: z.boolean(), by: z.string().nullable(), at: z.string().nullable() }).nullable(),
  /** helm / managed: the agent applies admission policies (reported by the newer Go agent); null: unknown. */
  agentSupports: z.boolean().nullable(),
  /** helm / managed without the newer agent, no repo for GitOps, …: why delivery can't happen now. */
  problem: z.string().nullable(),
});
export type AdmissionCluster = z.infer<typeof AdmissionCluster>;

export const AdmissionOverview = z.object({
  clusters: z.array(AdmissionCluster),
  canEdit: z.boolean(),
  editProblem: z.string().nullable(),
});
export type AdmissionOverview = z.infer<typeof AdmissionOverview>;

export const AdmissionPreview = z.object({
  environment: z.string().nullable(),
  engine: AdmissionEngine,
  mode: AdmissionMode,
  /** The generated policy; empty when the environment requires nothing. */
  yaml: z.string(),
  path: z.string(),
  /** What the engine would reject now on this cluster (Enforce), from the current inventory against the policy. */
  rejects: z.array(z.object({ digest: z.string().nullable(), display: z.string(), status: SignatureStatus, releases: z.array(z.string()) })),
  notes: z.array(z.string()),
});
export type AdmissionPreview = z.infer<typeof AdmissionPreview>;

// ---------------------------------------------------------------------------
// Procedures

export const signaturesContract = {
  signatures: {
    /** The trust policy: signers, per-environment requirements, the fingerprint and the verifier's state. */
    policy: base.input(z.object({}).default({})).output(TrustPolicy),
    /** Add or change a trusted signer (Admin / Owner; audited). */
    saveSigner: base.input(SignerInput).output(z.object({ id: z.uuid() })),
    deleteSigner: base.input(z.object({ id: z.uuid() })).output(ok),
    /** What saving this requirement would block now (no change). */
    previewRequirement: base.input(EnvironmentRequirement).output(RequirementPreview),
    /** Set an environment's requirement (Admin / Owner; audited). Tightening to Require is refused unless `confirmed` (after the preview). */
    saveRequirement: base.input(EnvironmentRequirement.extend({ confirmed: z.boolean().default(false) })).output(ok),
    /** One image's (or OCI chart's) verification and what each environment's policy says about it. */
    image: base.input(z.object({ digest: Digest })).output(ImageSignature),
    /** Verify again now, against the current trust policy (security decisions on a cluster that runs it, or settings). */
    recheck: base.input(z.object({ digest: Digest })).output(ImageSignature),
    /** Ask to let one digest through one environment's requirement, with a reason and an expiry (pending until approved). */
    requestException: base
      .input(z.object({ digest: Digest, environment: EnvName, reason: z.string().trim().min(20).max(2000), days: z.number().int().min(1).max(90).default(14) }))
      .output(z.object({ id: z.uuid() })),
    /** Approve a pending signature exception (Approver / Admin / Owner on that environment; never the requester). */
    approveException: base.input(z.object({ id: z.uuid() })).output(ok),
    revokeException: base.input(z.object({ id: z.uuid(), note: z.string().trim().min(3).max(500) })).output(ok),
    /** Re-verify every image of a rollout and re-judge its waves (the plan's "Re-check signatures"). */
    recheckRollout: base.input(z.object({ ref: z.string().min(1).max(16) })).output(PlanSignatures),
    /** Per cluster: driver, detected engine, mode, delivery status. */
    admissionOverview: base.input(z.object({}).default({})).output(AdmissionOverview),
    /** The generated policy for a cluster (its environment), and what Enforce would reject there now. */
    admissionPreview: base.input(z.object({ clusterId: z.uuid(), engine: AdmissionEngine.optional(), mode: AdmissionMode.optional() })).output(AdmissionPreview),
    /** Set a cluster's engine and mode (Admin / Owner; audited). Switching to Enforce is refused unless `confirmed` (after the preview). */
    admissionSet: base.input(z.object({ clusterId: z.uuid(), engine: AdmissionEngine, mode: AdmissionMode, confirmed: z.boolean().default(false) })).output(AdmissionCluster),
    /** Deliver the current policy: a PR to the GitOps repo (flux, argocd), or a signed command (helm, managed, with the opt-in). */
    admissionDeliver: base.input(z.object({ clusterId: z.uuid() })).output(AdmissionCluster),
    /** helm / managed: the per-cluster opt-in for applying admission policies through the agent (cluster capability; audited). */
    admissionSetOptIn: base.input(z.object({ clusterId: z.uuid(), on: z.boolean() })).output(AdmissionCluster),
  },
};
