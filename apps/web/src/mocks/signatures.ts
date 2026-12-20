import "server-only";

import type { AdmissionCluster, Contract, Exception, ImageSignature, PlanSignatures, SignatureCheck, TrustPolicy } from "@charthouse/contracts";
import { admissionPolicy, admissionPath, type Requirement, type Signer } from "@charthouse/core/signatures";
import { ORPCError } from "@orpc/client";
import type { ContractRouterClient } from "@orpc/contract";

import * as f from "./fixtures";

/*
 * Signature verification in MOCK_API=1 mode: a sample trust policy (a GitHub Actions workflow and a release key),
 * results for the sample images (cilium verified, external-secrets unsigned, a sidecar signed by someone else, one
 * not checked yet), a blocked prod wave on R-0001, and admission policies per fixture cluster. Writes need the API.
 */

const needsApi = async (): Promise<never> => {
  throw new ORPCError("FORBIDDEN", { status: 403, message: "Signature verification needs the API (not available with MOCK_API=1)" });
};

const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const uid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

export const D_CILIUM = `sha256:${"c".repeat(64)}`;
export const D_ESO = `sha256:${"e".repeat(64)}`;
export const D_SIDECAR = `sha256:${"5".repeat(64)}`;
export const D_PENDING = `sha256:${"7".repeat(64)}`;

const ISSUER = "https://token.actions.githubusercontent.com";
const signers: (Signer & { updatedBy: string | null; updatedAt: string })[] = [
  { id: uid(0x5101), name: "Platform release workflow", kind: "keyless", issuer: ISSUER, identity: "^https://github\\.com/acme/[^/]+/\\.github/workflows/release\\.yml@refs/tags/v.+$", identityMatch: "regexp", keyRef: null, trustedFor: "both", updatedBy: "Sample Admin", updatedAt: at(-30) },
  { id: uid(0x5102), name: "Cilium release", kind: "keyless", issuer: ISSUER, identity: "https://github.com/cilium/cilium/.github/workflows/build-images-releases.yaml@refs/tags/v1.18.1", identityMatch: "exact", keyRef: null, trustedFor: "images", updatedBy: "Sample Admin", updatedAt: at(-21) },
  { id: uid(0x5103), name: "Vendor key", kind: "key", issuer: null, identity: null, identityMatch: "exact", keyRef: "charthouse/vendor-cosign", trustedFor: "charts", updatedBy: "Sample Admin", updatedAt: at(-12) },
];

const requirements: Requirement[] = [
  { environment: "dev", images: "off", charts: "off", attestations: "off", attestationTypes: ["sbom", "slsa"] },
  { environment: "staging", images: "warn", charts: "warn", attestations: "off", attestationTypes: ["sbom", "slsa"] },
  { environment: "prod", images: "require", charts: "require", attestations: "warn", attestationTypes: ["sbom", "slsa"] },
];

export const CHECKS: Record<string, SignatureCheck> = {
  [D_CILIUM]: {
    status: "verified",
    signer: { id: uid(0x5102), name: "Cilium release" },
    identity: "https://github.com/cilium/cilium/.github/workflows/build-images-releases.yaml@refs/tags/v1.18.1",
    issuer: ISSUER,
    keyRef: null,
    rekor: { logIndex: 152_884_301, integratedAt: at(-40) },
    method: "referrers",
    attestations: [
      { type: "sbom", verified: true, slsaLevel: null, source: null, builder: null },
      { type: "slsa", verified: true, slsaLevel: 3, source: "github.com/cilium/cilium", builder: "https://github.com/actions/runner/github-hosted" },
    ],
    error: null,
    checkedAt: at(-0.05),
    stale: false,
  },
  [D_ESO]: { status: "unsigned", signer: null, identity: null, issuer: null, keyRef: null, rekor: null, method: null, attestations: [], error: null, checkedAt: at(-0.05), stale: false },
  [D_SIDECAR]: { status: "untrusted", signer: null, identity: "someone@example.com", issuer: "https://accounts.google.com", keyRef: null, rekor: null, method: "tag", attestations: [], error: null, checkedAt: at(-0.2), stale: false },
  [D_PENDING]: { status: "not_checked", signer: null, identity: null, issuer: null, keyRef: null, rekor: null, method: null, attestations: [], error: "registry.example.com: 401 Unauthorized (no pull credentials for this host)", checkedAt: at(-0.5), stale: false },
};

export const checkFor = (digest: string | null | undefined): SignatureCheck | null => (digest ? (CHECKS[digest] ?? null) : null);

export const trustPolicyMock: TrustPolicy = {
  signers,
  requirements: requirements.map((r) => ({ ...r, updatedBy: r.environment === "dev" ? null : "Sample Admin", updatedAt: r.environment === "dev" ? null : at(-10) })),
  fingerprint: "9c1f…mock",
  verifier: { configured: true, trustRootUpdatedAt: at(-0.3) },
  canEdit: true,
  editProblem: null,
};

const SIGNATURE_EXCEPTION_ID = uid(0x5201);

function imageSignature(digest: string): ImageSignature {
  const check = CHECKS[digest];
  if (!check) throw new ORPCError("NOT_FOUND", { status: 404, message: "Image not found" });
  const display = digest === D_CILIUM ? "quay.io/cilium/cilium:v1.18.1" : digest === D_ESO ? "ghcr.io/acme/external-secrets:v1.1.0" : digest === D_SIDECAR ? "docker.io/sample/sidecar:2.4" : "registry.example.com/team/api:3.1";
  return {
    digest,
    display,
    check,
    environments: requirements
      .filter((r) => r.images !== "off")
      .map((r) => {
        const ok = check.status === "verified";
        const excepted = digest === D_ESO && r.environment === "prod";
        return {
          environment: r.environment,
          mode: r.images,
          decision: ok || excepted ? ("pass" as const) : r.images === "require" ? ("block" as const) : ("warn" as const),
          reason: ok ? `Verified: ${check.signer?.name}` : `${display} is ${check.status === "untrusted" ? "signed by no trusted signer" : check.status === "unsigned" ? "unsigned" : `not verified${check.error ? ` (${check.error})` : ""}`}`,
          exception: excepted ? { id: SIGNATURE_EXCEPTION_ID, status: "expires_soon" as const, expiresAt: at(9) } : null,
        };
      }),
  };
}

/** R-0001 (cert-manager): one verified image, one unsigned; prod requires signatures, so wave 2 is blocked. */
export const planSignaturesMock: PlanSignatures = {
  checkedAt: at(-0.02),
  items: [
    { subject: "image", ref: "quay.io/jetstack/cert-manager-controller:v1.21.3", digest: `sha256:${"1".repeat(64)}`, check: { ...CHECKS[D_CILIUM]!, signer: { id: uid(0x5101), name: "Platform release workflow" }, identity: "https://github.com/acme/cert-manager/.github/workflows/release.yml@refs/tags/v1.21.3" } },
    { subject: "image", ref: "quay.io/jetstack/cert-manager-startupapicheck:v1.21.3", digest: `sha256:${"2".repeat(64)}`, check: CHECKS[D_ESO]! },
  ],
  waves: [
    { n: 1, environment: "dev", mode: { images: "off", charts: "off", attestations: "off" }, decision: "pass", blocking: [], warnings: [], excepted: [] },
    { n: 1, environment: "staging", mode: { images: "warn", charts: "warn", attestations: "off" }, decision: "warn", blocking: [], warnings: ["quay.io/jetstack/cert-manager-startupapicheck:v1.21.3 is unsigned"], excepted: [] },
    { n: 2, environment: "prod", mode: { images: "require", charts: "require", attestations: "warn" }, decision: "block", blocking: ["quay.io/jetstack/cert-manager-startupapicheck:v1.21.3 is unsigned"], warnings: [], excepted: [] },
  ],
};

/** The shared Exceptions list's signature exception (sample). */
export const sampleSignatureException: Exception = {
  id: SIGNATURE_EXCEPTION_ID,
  kind: "signature",
  finding: "signature",
  title: "Signature requirement: ghcr.io/acme/external-secrets:v1.1.0",
  severity: "high",
  scope: "digest",
  covers: { label: "ghcr.io/acme/external-secrets:v1.1.0 · prod", chart: null, cluster: null, release: null, object: null, container: null, image: "ghcr.io/acme/external-secrets:v1.1.0", digest: D_ESO },
  reasonKind: "accepted_risk",
  reason: "Sample: upstream starts signing in v1.2; pinned by digest and mirrored meanwhile.",
  requestedBy: "Sample Operator",
  createdAt: at(-5),
  approvedBy: "Sample Approver",
  approvedAt: at(-4),
  soloOwner: false,
  secondApprover: true,
  environment: "prod",
  production: true,
  expiresAt: at(9),
  status: "expires_soon",
  matches: null,
  pendingRenewal: null,
  revokedAt: null,
  revokedBy: null,
  revokeNote: null,
};

const ADMISSION: Record<string, Pick<AdmissionCluster, "engine" | "mode" | "detectedEngine" | "delivery">> = {
  [f.clusters[0]!.id]: { engine: "policy-controller", mode: "warn", detectedEngine: "policy-controller", delivery: { status: "proposed", ref: "infrastructure:charthouse/signature-policy/prod-use1-a-1a2b3c4d", prUrl: "https://github.com/acme/infrastructure/pull/88", note: "Proposed in a pull request; merging it deploys", at: at(-1), yamlSha256: "mock", outdated: false } },
  [f.clusters[1]!.id]: { engine: "kyverno", mode: "off", detectedEngine: "unknown", delivery: { status: "not_delivered", ref: null, prUrl: null, note: null, at: null, yamlSha256: null, outdated: false } },
  [f.clusters[2]!.id]: { engine: "policy-controller", mode: "off", detectedEngine: "unknown", delivery: { status: "not_delivered", ref: null, prUrl: null, note: null, at: null, yamlSha256: null, outdated: false } },
};

function admissionCluster(c: (typeof f.clusters)[number]): AdmissionCluster {
  const a = ADMISSION[c.id] ?? ADMISSION[f.clusters[2]!.id]!;
  const direct = c.driver === "helm" || c.driver === "managed";
  return {
    clusterId: c.id,
    name: c.name,
    environment: c.environment,
    driver: c.driver,
    ...a,
    optIn: direct ? { on: false, by: null, at: null } : null,
    agentSupports: direct ? null : null,
    problem: direct ? "Admission policies are off for this cluster: turn the opt-in on to let its agent apply them" : null,
  };
}

export function signaturesMock(): Pick<ContractRouterClient<Contract>, "signatures">["signatures"] {
  return {
    policy: async () => trustPolicyMock,
    saveSigner: needsApi,
    deleteSigner: needsApi,
    previewRequirement: async (input) => ({
      environment: input.environment,
      blocked:
        input.images === "require"
          ? [
              { subject: "image", digest: D_ESO, display: "ghcr.io/acme/external-secrets:v1.1.0", status: "unsigned", reason: "ghcr.io/acme/external-secrets:v1.1.0 is unsigned", releases: [{ clusterId: f.clusters[0]!.id, cluster: f.clusters[0]!.name, namespace: "external-secrets", name: "external-secrets" }] },
              { subject: "image", digest: D_SIDECAR, display: "docker.io/sample/sidecar:2.4", status: "untrusted", reason: "docker.io/sample/sidecar:2.4 is signed by no trusted signer", releases: [{ clusterId: f.clusters[0]!.id, cluster: f.clusters[0]!.name, namespace: "sample", name: "sample-app" }] },
            ]
          : [],
      warned: input.images === "warn" ? 2 : 0,
      notChecked: 1,
      excepted: input.environment === "prod" ? 1 : 0,
    }),
    saveRequirement: needsApi,
    image: async ({ digest }) => imageSignature(digest),
    recheck: async ({ digest }) => imageSignature(digest),
    requestException: needsApi,
    approveException: needsApi,
    revokeException: needsApi,
    recheckRollout: async () => planSignaturesMock,
    admissionOverview: async () => ({ clusters: f.clusters.map(admissionCluster), canEdit: true, editProblem: null }),
    admissionPreview: async ({ clusterId, engine, mode }) => {
      const c = f.clusters.find((x) => x.id === clusterId);
      if (!c) throw new ORPCError("NOT_FOUND", { status: 404, message: "Cluster not found" });
      const a = admissionCluster(c);
      const e = engine ?? a.engine;
      const m = mode ?? a.mode;
      const req = requirements.find((r) => r.environment === c.environment) ?? null;
      const out = admissionPolicy(e, m === "off" ? "warn" : m, c.environment, signers, req);
      return {
        environment: c.environment,
        engine: e,
        mode: m,
        yaml: out.yaml,
        path: c.driver === "helm" || c.driver === "managed" ? "(applied by the agent)" : admissionPath("", c.name, c.driver === "flux" ? "flux" : "argocd"),
        rejects:
          c.environment === "prod"
            ? [
                { digest: D_ESO, display: "ghcr.io/acme/external-secrets:v1.1.0", status: "unsigned" as const, releases: ["external-secrets/external-secrets"] },
                { digest: D_SIDECAR, display: "docker.io/sample/sidecar:2.4", status: "untrusted" as const, releases: ["sample/sample-app"] },
              ]
            : [],
        notes: [...out.notes, ...(m === "off" ? ["Admission is off for this cluster: this is what Warn or Enforce would deliver"] : []), "Signature exceptions don't reach the cluster: an enforcing engine rejects excepted images too"],
      };
    },
    admissionSet: needsApi,
    admissionDeliver: needsApi,
    admissionSetOptIn: needsApi,
  };
}
