/**
 * Signed commands for direct-driver clusters (helm, managed): the hub signs,
 * the spoke agent verifies, then executes. See AGENTS.md: explicit per-cluster
 * opt-in, an approved plan, Ed25519-signed single-use commands, an audit log.
 *
 * The envelope is signed as canonical JSON (keys sorted at every level, no
 * whitespace), so hub and agent hash the same bytes whatever order their JSON
 * libraries emit. The payload is bound twice: inside the signed bytes, and by
 * its sha256, which the agent recomputes.
 *
 * Pure functions: node:crypto (and YAML/SOPS parsing to check payloads), no
 * network, no state. The agent keeps the nonces it has seen and passes a
 * lookup in.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";

import { parseAllDocuments } from "yaml";

import { externalSecretName, SECRET_PATH, type AgentSecretsPayload } from "./secrets";
import { checkSecretDocument, SECRET_KEY } from "./sops";

export const COMMAND_KINDS = ["apply-crds", "helm-upgrade", "helm-rollback", "helm-uninstall", "migrate-storage", "apply-admission-policy"] as const;
export type CommandKind = (typeof COMMAND_KINDS)[number];

/** Commands live at most this long after they're issued. */
export const MAX_COMMAND_TTL_MS = 15 * 60 * 1000;
/** Clock skew tolerated on issuedAt (an envelope "from the future"). */
export const CLOCK_SKEW_MS = 2 * 60 * 1000;

export type ApplyCrdsPayload = { crds: { name: string; manifest: string }[] };
export type ChartRef = { ociRef: string; version: string } | { archivePath: string; sha256: string | null };
export type HelmUpgradePayload = {
  release: string;
  namespace: string;
  chart: ChartRef;
  /** The chart version being installed (also the --version for OCI refs). */
  version: string;
  valuesYaml: string;
  atomic: boolean;
  timeoutSeconds: number;
  /** Chart secrets the agent applies in the release namespace BEFORE helm runs; absent when the chart has none for this target. */
  secrets?: CommandSecrets;
  /**
   * For the Go agent: every image and chart digest this upgrade runs, with the verification result the hub expects
   * (core/signatures). The agent re-verifies before applying and refuses on a mismatch under Require. Only sent to
   * agents that report `signatures.verify`; the hub-side gate is authoritative.
   */
  signatures?: CommandSignatureExpectation[];
  /**
   * With `signatures`: what the agent verifies against, offline (the Sigstore trusted root and the trusted signers).
   * Inside the signed payload, so the command signature covers it; never key material (a key signer names the
   * in-cluster Secret holding its public key).
   */
  signatureTrust?: CommandSignatureTrust;
};
export type CommandSigner = {
  name: string;
  kind: "keyless" | "key";
  issuer: string | null;
  identity: string | null;
  identityMatch: "exact" | "regexp";
  keyRef: string | null;
  trustedFor: "images" | "charts" | "both";
};
export type CommandSignatureTrust = { trustedRoot: string | null; signers: CommandSigner[] };
export type CommandSignatureExpectation = {
  digest: string;
  ref: string;
  subject: "image" | "chart";
  expected: "verified" | "untrusted" | "unsigned" | "not_checked";
  signer: string | null;
  mode: "off" | "warn" | "require";
};
/**
 * apply-admission-policy (for the Go agent, with the cluster's "admission policies" opt-in): server-side apply one
 * generated signature policy (a Sigstore ClusterImagePolicy or a Kyverno ClusterPolicy, nothing else), or delete
 * it when `manifest` is null. The agent refuses any other kind or apiVersion.
 */
export type ApplyAdmissionPolicyPayload = { engine: "policy-controller" | "kyverno"; name: string; manifest: string | null };
/**
 * The secrets part of a helm-upgrade: references and ciphertext only, never a
 * plaintext value (the hub never has one). It is part of the payload, so the
 * signature and the payload digest cover it: the agent applies exactly what
 * the hub planned.
 *
 * - externalSecrets: ExternalSecret manifests (YAML), server-side applied
 *   as-is; ESO fetches the values from the secret manager.
 * - sopsSecrets: SOPS-encrypted v1 Secret manifests (stringData encrypted to
 *   age), decrypted in memory with the agent's age key (SOPS_AGE_KEY_FILE)
 *   and server-side applied; plaintext only ever goes to the Kubernetes API.
 * - values: values-mode keys, read from those Secrets once they exist and
 *   passed to helm on stdin (`--values -`), never written to disk.
 */
export type CommandSecrets = {
  externalSecrets: { name: string; manifest: string }[];
  sopsSecrets: { name: string; scope: string; document: string }[];
  values: { secret: string; key: string; targetPath: string }[];
};
/** revision 0: the release's previous revision (helm rollback's default). */
export type HelmRollbackPayload = { release: string; namespace: string; revision: number; timeoutSeconds: number };
/**
 * helm uninstall of one release (a remove rollout). The agent always waits
 * (--wait, with this timeout) and never skips hooks; the payload has no flag
 * field, so nothing else can be added. Helm leaves CRDs alone, and PVCs
 * created from StatefulSet volumeClaimTemplates aren't part of the release.
 */
export type HelmUninstallPayload = { release: string; namespace: string; timeoutSeconds: number };
/**
 * A storage-version migration of one CRD (any driver, with the cluster's
 * "Storage-version migrations" opt-in): list every object of the CRD
 * (paginated) and rewrite each with a no-op update at `storageVersion`, so the
 * API server re-encodes it in the current storage version; then, only when
 * every object succeeded, patch the CRD's status.storedVersions to
 * [storageVersion]. Never deletes or changes an object's content.
 *
 * - dropVersions: what the hub expects to trim. The agent refuses when the
 *   live CRD's storage version isn't `storageVersion` or it stores a version
 *   that isn't listed here (the plan is stale).
 * - resumeAfter: continue after this object key ("namespace/name", or "name"
 *   for cluster-scoped CRDs): keys up to it were rewritten by an earlier run.
 * - budgetSeconds: stop (and report how far it got) after this long; the hub
 *   then queues a continuation.
 * - ratePerSecond: at most this many writes per second.
 * - dryRun: only count the objects; nothing is written.
 */
export type MigrateStoragePayload = {
  crd: string;
  group: string;
  resource: string;
  scope: "Namespaced" | "Cluster";
  storageVersion: string;
  dropVersions: string[];
  resumeAfter: string | null;
  budgetSeconds: number;
  ratePerSecond: number;
  dryRun: boolean;
};
export type CommandPayload = ApplyCrdsPayload | HelmUpgradePayload | HelmRollbackPayload | HelmUninstallPayload | MigrateStoragePayload | ApplyAdmissionPolicyPayload;

export type CommandEnvelope = {
  id: string;
  clusterId: string;
  organizationId: string;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
  kind: CommandKind;
  payload: CommandPayload;
  payloadSha256: string;
};

/** What travels: the envelope, its signature (base64) and the signing key's id. */
export type SignedCommand = { envelope: CommandEnvelope; signature: string; keyId: string };

// ---------------------------------------------------------------------------
// Canonical JSON

/** JSON with object keys sorted at every level and no whitespace. Refuses values JSON can't round-trip. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new Error("canonicalJson: only plain objects");
      const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
    }
    default:
      throw new Error(`canonicalJson: unsupported ${typeof value}`);
  }
}

export const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
export const payloadDigest = (payload: unknown) => sha256Hex(canonicalJson(payload));

// ---------------------------------------------------------------------------
// Keys

/** A public key as base64 SPKI DER (one line: fits an env var or a Secret key). */
export function publicKeyToBase64(key: KeyObject): string {
  return key.export({ type: "spki", format: "der" }).toString("base64");
}
export function publicKeyFromBase64(b64: string): KeyObject {
  const key = createPublicKey({ key: Buffer.from(b64.trim(), "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Not an Ed25519 public key");
  return key;
}
export function privateKeyFromPem(pem: string): KeyObject {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Not an Ed25519 private key");
  return key;
}
/** First 16 hex chars of sha256(SPKI DER): names the key in envelopes and the UI. */
export function keyId(publicKey: KeyObject): string {
  return sha256Hex(publicKey.export({ type: "spki", format: "der" })).slice(0, 16);
}
/** A fresh Ed25519 key pair (dev keys, tests). */
export function generateSigningKey(): { privateKeyPem: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicKey };
}

// ---------------------------------------------------------------------------
// Sign / verify

export function buildEnvelope(input: Omit<CommandEnvelope, "payloadSha256">): CommandEnvelope {
  return { ...input, payloadSha256: payloadDigest(input.payload) };
}

export function signEnvelope(envelope: CommandEnvelope, privateKey: KeyObject): SignedCommand {
  const publicKey = createPublicKey(privateKey);
  const signature = sign(null, Buffer.from(canonicalJson(envelope)), privateKey).toString("base64");
  return { envelope, signature, keyId: keyId(publicKey) };
}

export type VerifyOptions = {
  publicKey: KeyObject;
  /** The agent's own identity (from its token, as the hub returned it). */
  clusterId: string;
  organizationId: string;
  now?: Date;
  /** True when this command id or nonce was already executed or seen. */
  seen?: (id: string, nonce: string) => boolean;
};

export type VerifyResult = { ok: true; envelope: CommandEnvelope } | { ok: false; reason: string };

/**
 * Everything the agent checks before it runs a command, in order: shape,
 * signature over the canonical bytes, payload digest, cluster and
 * organization, lifetime, single use, and the payload's own rules.
 */
export function verifyCommand(signed: unknown, opts: VerifyOptions): VerifyResult {
  const s = signed as Partial<SignedCommand> | null;
  const e = s?.envelope as Partial<CommandEnvelope> | undefined;
  if (!s || typeof s.signature !== "string" || !e || typeof e !== "object") return { ok: false, reason: "malformed command" };
  for (const k of ["id", "clusterId", "organizationId", "issuedAt", "expiresAt", "nonce", "kind", "payloadSha256"] as const) {
    if (typeof e[k] !== "string" || !e[k]) return { ok: false, reason: `malformed command: ${k}` };
  }
  let good = false;
  try {
    good = verify(null, Buffer.from(canonicalJson(e)), opts.publicKey, Buffer.from(s.signature, "base64"));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, reason: "bad signature" };
  const env = e as CommandEnvelope;
  if (payloadDigest(env.payload) !== env.payloadSha256) return { ok: false, reason: "payload digest mismatch" };
  if (env.clusterId !== opts.clusterId) return { ok: false, reason: "command is for another cluster" };
  if (env.organizationId !== opts.organizationId) return { ok: false, reason: "command is for another organization" };
  const now = (opts.now ?? new Date()).getTime();
  const issued = Date.parse(env.issuedAt);
  const expires = Date.parse(env.expiresAt);
  if (!Number.isFinite(issued) || !Number.isFinite(expires)) return { ok: false, reason: "malformed command: timestamps" };
  if (expires - issued > MAX_COMMAND_TTL_MS || expires <= issued) return { ok: false, reason: "command lifetime over 15 minutes" };
  if (issued - now > CLOCK_SKEW_MS) return { ok: false, reason: "command issued in the future" };
  if (now >= expires) return { ok: false, reason: "command expired" };
  if (opts.seen?.(env.id, env.nonce)) return { ok: false, reason: "command replayed (id or nonce already seen)" };
  if (!(COMMAND_KINDS as readonly string[]).includes(env.kind)) return { ok: false, reason: `unknown command kind ${env.kind}` };
  const problem = payloadProblem(env.kind, env.payload);
  if (problem) return { ok: false, reason: problem };
  return { ok: true, envelope: env };
}

// ---------------------------------------------------------------------------
// Payload rules (hub before queuing, agent before running)

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const RELEASE = /^[a-z0-9]([-a-z0-9]{0,51}[a-z0-9])?$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const OCI_REF = /^oci:\/\/([a-z0-9.-]+|\[::1\])(:\d{1,5})?(\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/;
const CRD_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const SHA256 = /^[0-9a-f]{64}$/;
export const MAX_TIMEOUT_SECONDS = 600;
export const MAX_VALUES_BYTES = 512 * 1024;
export const MAX_CRDS_BYTES = 4 * 1024 * 1024;
export const MAX_SECRETS_BYTES = 1024 * 1024;
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
/** A CRD version name (DNS-1035 label: v1, v1beta2). */
const CRD_VERSION = /^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/;
/** An object key the migration resumes after: "namespace/name" or "name". */
const OBJECT_KEY = /^([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\/)?[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
export const MAX_MIGRATION_BUDGET_SECONDS = 600;
export const MAX_MIGRATION_RATE = 100;

/** The archive download path for a command: the only URL an agent fetches a chart from. */
export const archivePathFor = (commandId: string) => `/api/agent/commands/${commandId}/archive`;

/** Why a payload can't run, or null. Anything not listed for its kind is refused. */
export function payloadProblem(kind: CommandKind, payload: unknown): string | null {
  const p = payload as Record<string, unknown> | null;
  if (!p || typeof p !== "object" || Array.isArray(p)) return "payload must be an object";
  const keys = (allowed: string[]) => Object.keys(p).find((k) => !allowed.includes(k));
  if (kind === "apply-crds") {
    const extra = keys(["crds"]);
    if (extra) return `unexpected field ${extra}`;
    if (!Array.isArray(p.crds) || !p.crds.length || p.crds.length > 200) return "crds: 1 to 200 manifests";
    let bytes = 0;
    for (const c of p.crds as { name?: unknown; manifest?: unknown }[]) {
      if (typeof c?.name !== "string" || !CRD_NAME.test(c.name)) return "crds: invalid name";
      if (typeof c.manifest !== "string" || !c.manifest.trim()) return `crds: ${c.name} has no manifest`;
      bytes += c.manifest.length;
    }
    if (bytes > MAX_CRDS_BYTES) return "crds: over 4 MiB";
    return null;
  }
  if (kind === "migrate-storage") return migrateStorageProblem(p, keys);
  if (kind === "apply-admission-policy") return admissionPolicyProblem(p, keys);
  const common = (allowed: string[]) => {
    const extra = keys(allowed);
    if (extra) return `unexpected field ${extra}`;
    if (typeof p.release !== "string" || !RELEASE.test(p.release)) return "release: invalid name";
    if (typeof p.namespace !== "string" || !DNS_LABEL.test(p.namespace)) return "namespace: invalid name";
    if (typeof p.timeoutSeconds !== "number" || !Number.isInteger(p.timeoutSeconds) || p.timeoutSeconds < 30 || p.timeoutSeconds > MAX_TIMEOUT_SECONDS) return "timeoutSeconds: 30 to 600";
    return null;
  };
  if (kind === "helm-uninstall") return common(["release", "namespace", "timeoutSeconds"]);
  if (kind === "helm-rollback") {
    const bad = common(["release", "namespace", "revision", "timeoutSeconds"]);
    if (bad) return bad;
    if (typeof p.revision !== "number" || !Number.isInteger(p.revision) || p.revision < 0) return "revision: a non-negative integer";
    return null;
  }
  if (kind === "helm-upgrade") {
    const bad = common(["release", "namespace", "chart", "version", "valuesYaml", "atomic", "timeoutSeconds", "secrets", "signatures", "signatureTrust"]);
    if (bad) return bad;
    if (p.signatures !== undefined) {
      const sig = signaturesProblem(p.signatures);
      if (sig) return `signatures: ${sig}`;
    }
    if (p.signatureTrust !== undefined) {
      if (p.signatures === undefined) return "signatureTrust: only with signatures";
      const t = signatureTrustProblem(p.signatureTrust);
      if (t) return `signatureTrust: ${t}`;
    }
    if (typeof p.version !== "string" || !VERSION.test(p.version)) return "version: invalid";
    if (p.secrets !== undefined) {
      const s = secretsProblem(p.secrets, p.namespace as string);
      if (s) return `secrets: ${s}`;
    }
    if (typeof p.valuesYaml !== "string" || p.valuesYaml.length > MAX_VALUES_BYTES) return "valuesYaml: a string up to 512 KiB";
    if (typeof p.atomic !== "boolean") return "atomic: boolean";
    const chart = p.chart as Record<string, unknown> | null;
    if (!chart || typeof chart !== "object") return "chart: missing";
    if ("ociRef" in chart) {
      if (Object.keys(chart).some((k) => k !== "ociRef" && k !== "version")) return "chart: unexpected field";
      if (typeof chart.ociRef !== "string" || !OCI_REF.test(chart.ociRef)) return "chart.ociRef: oci://host/path/chart";
      if (chart.version !== p.version) return "chart.version must equal version";
      return null;
    }
    if ("archivePath" in chart) {
      if (Object.keys(chart).some((k) => k !== "archivePath" && k !== "sha256")) return "chart: unexpected field";
      if (typeof chart.archivePath !== "string" || !/^\/api\/agent\/commands\/[0-9a-f-]{36}\/archive$/.test(chart.archivePath)) return "chart.archivePath: not the hub's archive endpoint";
      if (chart.sha256 !== null && (typeof chart.sha256 !== "string" || !SHA256.test(chart.sha256))) return "chart.sha256: hex sha256 or null";
      return null;
    }
    return "chart: ociRef or archivePath";
  }
  return `unknown command kind ${kind as string}`;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const EXPECTED = ["verified", "untrusted", "unsigned", "not_checked"];
const MODES = ["off", "warn", "require"];

function signaturesProblem(v: unknown): string | null {
  if (!Array.isArray(v) || v.length > 200) return "up to 200 entries";
  for (const e of v as Record<string, unknown>[]) {
    if (!e || typeof e !== "object") return "entries are objects";
    const extra = Object.keys(e).find((k) => !["digest", "ref", "subject", "expected", "signer", "mode"].includes(k));
    if (extra) return `unexpected field ${extra}`;
    if (typeof e.digest !== "string" || !DIGEST.test(e.digest)) return "digest: sha256:<hex>";
    if (typeof e.ref !== "string" || e.ref.length > 512) return "ref: up to 512 characters";
    if (e.subject !== "image" && e.subject !== "chart") return "subject: image or chart";
    if (!EXPECTED.includes(e.expected as string)) return "expected: a signature status";
    if (e.signer !== null && (typeof e.signer !== "string" || e.signer.length > 63)) return "signer: a name or null";
    if (!MODES.includes(e.mode as string)) return "mode: off, warn or require";
  }
  return null;
}

export const MAX_TRUSTED_ROOT_BYTES = 256 * 1024;
const KEY_REF = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\/[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?(:[-._a-zA-Z0-9]{1,253})?$/;

function signatureTrustProblem(v: unknown): string | null {
  const t = v as Record<string, unknown> | null;
  if (!t || typeof t !== "object" || Array.isArray(t)) return "an object";
  const extra = Object.keys(t).find((k) => k !== "trustedRoot" && k !== "signers");
  if (extra) return `unexpected field ${extra}`;
  if (t.trustedRoot !== null && (typeof t.trustedRoot !== "string" || !t.trustedRoot.trim() || t.trustedRoot.length > MAX_TRUSTED_ROOT_BYTES)) return "trustedRoot: trusted_root.json up to 256 KiB, or null";
  if (!Array.isArray(t.signers) || t.signers.length > 50) return "signers: up to 50";
  for (const s of t.signers as Record<string, unknown>[]) {
    if (!s || typeof s !== "object" || Array.isArray(s)) return "signers: objects";
    const x = Object.keys(s).find((k) => !["name", "kind", "issuer", "identity", "identityMatch", "keyRef", "trustedFor"].includes(k));
    if (x) return `signers: unexpected field ${x}`;
    if (typeof s.name !== "string" || !s.name || s.name.length > 63) return "signers: name up to 63 characters";
    if (s.identityMatch !== "exact" && s.identityMatch !== "regexp") return "signers: identityMatch exact or regexp";
    if (s.trustedFor !== "images" && s.trustedFor !== "charts" && s.trustedFor !== "both") return "signers: trustedFor images, charts or both";
    if (s.kind === "keyless") {
      if (typeof s.issuer !== "string" || !/^https:\/\/\S+$/.test(s.issuer) || s.issuer.length > 512) return `signers: ${s.name} needs an https issuer`;
      if (typeof s.identity !== "string" || !s.identity || s.identity.length > 1024) return `signers: ${s.name} needs an identity`;
      if (s.keyRef !== null) return `signers: ${s.name} is keyless and has no keyRef`;
    } else if (s.kind === "key") {
      if (typeof s.keyRef !== "string" || !KEY_REF.test(s.keyRef)) return `signers: ${s.name} needs keyRef <namespace>/<secret>[:<key>]`;
      if (s.issuer !== null || s.identity !== null) return `signers: ${s.name} is a key signer and has no issuer or identity`;
    } else return "signers: kind keyless or key";
  }
  return null;
}

const ADMISSION_KINDS: Record<string, { apiVersion: string; kind: string }> = {
  "policy-controller": { apiVersion: "policy.sigstore.dev/v1beta1", kind: "ClusterImagePolicy" },
  kyverno: { apiVersion: "kyverno.io/v1", kind: "ClusterPolicy" },
};
export const MAX_ADMISSION_POLICY_BYTES = 256 * 1024;

function admissionPolicyProblem(p: Record<string, unknown>, keys: (allowed: string[]) => string | undefined): string | null {
  const extra = keys(["engine", "name", "manifest"]);
  if (extra) return `unexpected field ${extra}`;
  const want = ADMISSION_KINDS[p.engine as string];
  if (!want) return "engine: policy-controller or kyverno";
  if (typeof p.name !== "string" || !CRD_NAME.test(p.name) || !p.name.startsWith("charthouse-")) return "name: a charthouse-… object name";
  if (p.manifest === null) return null;
  if (typeof p.manifest !== "string" || !p.manifest.trim() || p.manifest.length > MAX_ADMISSION_POLICY_BYTES) return "manifest: a YAML document up to 256 KiB, or null to delete";
  const docs = parseAllDocuments(p.manifest).filter((d) => d.contents !== null);
  if (docs.length !== 1 || docs[0]!.errors.length) return "manifest: exactly one YAML document";
  const obj = docs[0]!.toJS() as { apiVersion?: unknown; kind?: unknown; metadata?: { name?: unknown } } | null;
  if (obj?.apiVersion !== want.apiVersion || obj.kind !== want.kind) return `manifest: must be a ${want.kind} (${want.apiVersion})`;
  if (obj.metadata?.name !== p.name) return "manifest: metadata.name must equal name";
  return null;
}

function migrateStorageProblem(p: Record<string, unknown>, keys: (allowed: string[]) => string | undefined): string | null {
  const extra = keys(["crd", "group", "resource", "scope", "storageVersion", "dropVersions", "resumeAfter", "budgetSeconds", "ratePerSecond", "dryRun"]);
  if (extra) return `unexpected field ${extra}`;
  if (typeof p.group !== "string" || !p.group.includes(".") || !DNS_SUBDOMAIN.test(p.group)) return "group: a DNS subdomain with a dot (CRDs never use the core group)";
  if (typeof p.resource !== "string" || !DNS_LABEL.test(p.resource)) return "resource: a plural resource name";
  if (typeof p.crd !== "string" || !CRD_NAME.test(p.crd) || p.crd !== `${p.resource}.${p.group}`) return "crd: must be <resource>.<group>";
  if (p.scope !== "Namespaced" && p.scope !== "Cluster") return "scope: Namespaced or Cluster";
  if (typeof p.storageVersion !== "string" || !CRD_VERSION.test(p.storageVersion)) return "storageVersion: a CRD version name";
  if (!Array.isArray(p.dropVersions) || !p.dropVersions.length || p.dropVersions.length > 20) return "dropVersions: 1 to 20 versions";
  for (const v of p.dropVersions) if (typeof v !== "string" || !CRD_VERSION.test(v)) return "dropVersions: CRD version names";
  if (new Set(p.dropVersions).size !== p.dropVersions.length) return "dropVersions: listed twice";
  if (p.dropVersions.includes(p.storageVersion)) return "dropVersions can't include the storage version";
  if (p.resumeAfter !== null && (typeof p.resumeAfter !== "string" || !OBJECT_KEY.test(p.resumeAfter))) return "resumeAfter: an object key (namespace/name) or null";
  if (typeof p.resumeAfter === "string" && (p.scope === "Cluster") === p.resumeAfter.includes("/")) return "resumeAfter: namespace/name for namespaced CRDs, name for cluster-scoped ones";
  if (typeof p.budgetSeconds !== "number" || !Number.isInteger(p.budgetSeconds) || p.budgetSeconds < 30 || p.budgetSeconds > MAX_MIGRATION_BUDGET_SECONDS) return "budgetSeconds: 30 to 600";
  if (typeof p.ratePerSecond !== "number" || !Number.isInteger(p.ratePerSecond) || p.ratePerSecond < 1 || p.ratePerSecond > MAX_MIGRATION_RATE) return "ratePerSecond: 1 to 100";
  if (typeof p.dryRun !== "boolean") return "dryRun: boolean";
  return null;
}

/** The key a migration orders and resumes by: "namespace/name", or "name" for cluster-scoped objects. */
export const objectKey = (meta: { namespace?: string | null; name: string }) => (meta.namespace ? `${meta.namespace}/${meta.name}` : meta.name);

/**
 * Why a helm-upgrade's secrets part can't run, or null. Everything must be in
 * the release namespace; SOPS documents must be ciphertext the hub would
 * accept (checkSecretDocument: no plaintext value anywhere); values may only
 * come from Secrets this very command creates.
 */
export function secretsProblem(secrets: unknown, namespace: string): string | null {
  const s = secrets as Record<string, unknown> | null;
  if (!s || typeof s !== "object" || Array.isArray(s)) return "must be an object";
  const extra = Object.keys(s).find((k) => !["externalSecrets", "sopsSecrets", "values"].includes(k));
  if (extra) return `unexpected field ${extra}`;
  const { externalSecrets, sopsSecrets, values } = s as Partial<Record<keyof CommandSecrets, unknown>>;
  if (!Array.isArray(externalSecrets) || externalSecrets.length > 10) return "externalSecrets: a list of up to 10";
  if (!Array.isArray(sopsSecrets) || sopsSecrets.length > 20) return "sopsSecrets: a list of up to 20";
  if (!Array.isArray(values) || values.length > 100) return "values: a list of up to 100";
  if (!externalSecrets.length && !sopsSecrets.length) return "nothing to apply";
  let bytes = 0;
  const created = new Set<string>();
  const names = new Set<string>();
  for (const e of externalSecrets as Record<string, unknown>[]) {
    if (!e || typeof e !== "object" || Object.keys(e).some((k) => k !== "name" && k !== "manifest")) return "externalSecrets: { name, manifest } only";
    if (typeof e.name !== "string" || !DNS_SUBDOMAIN.test(e.name)) return "externalSecrets: invalid name";
    if (typeof e.manifest !== "string" || !e.manifest.trim()) return `externalSecrets: ${e.name} has no manifest`;
    bytes += e.manifest.length;
    if (bytes > MAX_SECRETS_BYTES) return "over 1 MiB";
    const obj = singleDocument(e.manifest);
    if (!obj) return `externalSecrets: ${e.name} must be exactly one YAML document`;
    const meta = (obj.metadata ?? {}) as Record<string, unknown>;
    if (typeof obj.apiVersion !== "string" || !/^external-secrets\.io\/v1(beta1)?$/.test(obj.apiVersion) || obj.kind !== "ExternalSecret") return `externalSecrets: ${e.name} isn't an ExternalSecret`;
    if (meta.name !== e.name) return `externalSecrets: ${e.name}: metadata.name is ${String(meta.name)}`;
    if (meta.namespace !== namespace) return `externalSecrets: ${e.name} isn't in the release namespace ${namespace}`;
    if (names.has(`es/${e.name}`)) return `externalSecrets: ${e.name} listed twice`;
    names.add(`es/${e.name}`);
    const target = ((obj.spec as Record<string, unknown> | undefined)?.target ?? {}) as Record<string, unknown>;
    created.add(typeof target.name === "string" ? target.name : e.name);
  }
  for (const d of sopsSecrets as Record<string, unknown>[]) {
    if (!d || typeof d !== "object" || Object.keys(d).some((k) => !["name", "scope", "document"].includes(k))) return "sopsSecrets: { name, scope, document } only";
    if (typeof d.name !== "string" || !DNS_SUBDOMAIN.test(d.name)) return "sopsSecrets: invalid name";
    if (typeof d.scope !== "string" || d.scope.length > 200) return `sopsSecrets: ${d.name}: invalid scope label`;
    if (typeof d.document !== "string") return `sopsSecrets: ${d.name} has no document`;
    bytes += d.document.length;
    if (bytes > MAX_SECRETS_BYTES) return "over 1 MiB";
    const check = checkSecretDocument(d.document);
    if (!check.ok) return `sopsSecrets: ${d.name} isn't an accepted SOPS Secret (${check.problems.slice(0, 2).join("; ")})`;
    if (check.name !== d.name) return `sopsSecrets: ${d.name}: metadata.name is ${String(check.name)}`;
    if (check.namespace !== namespace) return `sopsSecrets: ${d.name} isn't in the release namespace ${namespace}`;
    if (names.has(`s/${d.name}`)) return `sopsSecrets: ${d.name} listed twice`;
    names.add(`s/${d.name}`);
    created.add(d.name);
  }
  for (const v of values as Record<string, unknown>[]) {
    if (!v || typeof v !== "object" || Object.keys(v).some((k) => !["secret", "key", "targetPath"].includes(k))) return "values: { secret, key, targetPath } only";
    if (typeof v.secret !== "string" || !created.has(v.secret)) return `values: ${String(v.secret)} isn't a Secret this command creates`;
    if (typeof v.key !== "string" || !SECRET_KEY.test(v.key)) return "values: invalid key";
    if (typeof v.targetPath !== "string" || !SECRET_PATH.test(v.targetPath)) return "values: invalid target path";
  }
  return null;
}

function singleDocument(yaml: string): Record<string, unknown> | null {
  try {
    const docs = parseAllDocuments(yaml);
    if (!Array.isArray(docs) || docs.some((d) => d.errors.length)) return null;
    const objs = docs.map((d) => d.toJS() as unknown).filter((d) => d !== null && d !== undefined);
    if (objs.length !== 1) return null;
    const o = objs[0];
    return o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The secrets part of a helm-upgrade from a target's secrets plan (core/secrets planSecrets → agent); undefined when nothing goes through the agent. */
export function commandSecrets(agent: AgentSecretsPayload | null, release: { name: string }): CommandSecrets | undefined {
  if (!agent || (!agent.externalSecret && !agent.sopsSecrets.length)) return undefined;
  return {
    externalSecrets: agent.externalSecret ? [{ name: externalSecretName(release.name), manifest: agent.externalSecret }] : [],
    sopsSecrets: agent.sopsSecrets.map((d) => ({ name: d.targetSecret.name, scope: d.scope, document: d.sopsDocument })),
    values: agent.values.map((v) => ({ secret: v.secret, key: v.key, targetPath: v.targetPath })),
  };
}

// ---------------------------------------------------------------------------
// Output

/** Output kept from a command: the last bytes of stdout/stderr. */
export const OUTPUT_TAIL_BYTES = 4096;

const SECRET_LINE = /((?:password|passwd|secret|token|apikey|api_key|api-key|authorization|bearer|private[_-]?key|client[_-]?secret)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi;

/**
 * The tail of a command's output with likely secrets masked: key: value pairs
 * whose key looks like a credential, bearer tokens, PEM blocks, and any of
 * `literals` (the agent's own token).
 */
export function outputTail(text: string, literals: (string | undefined)[] = [], max = OUTPUT_TAIL_BYTES): string {
  let out = text;
  for (const l of literals) if (l && l.length >= 8) out = out.split(l).join("[redacted]");
  out = out
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer [redacted]")
    .replace(SECRET_LINE, (_m, k: string) => `${k}[redacted]`);
  if (out.length <= max) return out;
  return `…${out.slice(out.length - max + 1)}`;
}

// ---------------------------------------------------------------------------
// CRD field ownership

/**
 * Field managers Charthouse may take CRD fields over from. Helm installs CRDs
 * from crds/ once and never touches them again, so its ownership is stale by
 * design: adopting those fields can't fight anything. Any other manager (an
 * operator, a GitOps controller, a person with kubectl) is a real conflict.
 */
export const ADOPTABLE_CRD_MANAGERS = new Set(["helm"]);

/** The managers named in a server-side apply 409 ("conflict with \"helm\": .spec.versions"). */
export function conflictManagers(message: string): string[] {
  return [...new Set([...message.matchAll(/conflict with "([^"]+)"/g)].map((m) => m[1]!))];
}

/** Retry with force only when every conflicting manager is adoptable (and at least one was named). */
export function adoptableConflict(message: string): { adopt: boolean; managers: string[] } {
  const managers = conflictManagers(message);
  return { adopt: managers.length > 0 && managers.every((m) => ADOPTABLE_CRD_MANAGERS.has(m)), managers };
}
