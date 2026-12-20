/**
 * Signature verification rules (docs/handbook/signatures.md). Pure and client-safe: no crypto, no network.
 *
 * - Trusted signers: keyless (an OIDC issuer and a certificate identity, exact or an anchored regular expression)
 *   or a public key named by a Kubernetes secret reference (never the key itself), trusted for images, charts or both.
 * - What the scanner's cosign runs returned (one result per trusted signer, plus what it could discover about any
 *   signature at all) becomes one status: verified (+ the signer), untrusted (signed, but by nobody trusted),
 *   unsigned, or not_checked (+ why).
 * - Per environment, Off / Warn / Require for images, OCI charts and attestations; a rollout wave is judged against
 *   its environment, minus signature exceptions (one digest, one environment, approved, unexpired).
 * - The policy fingerprint input: results are cached per (digest, fingerprint), so any change to the signers or
 *   the attestation types asked for invalidates them.
 * - The admission policy (Sigstore policy-controller ClusterImagePolicy, or Kyverno ClusterPolicy verifyImages)
 *   generated from the same signers, and what it would reject among the images a cluster runs.
 */
import { stringify } from "yaml";

export type SignatureMode = "off" | "warn" | "require";
export type AttestationType = "sbom" | "slsa";
export type TrustedFor = "images" | "charts" | "both";
export type SignatureSubject = "image" | "chart";
export type SignatureStatus = "verified" | "untrusted" | "unsigned" | "not_checked";

export const SIGNATURE_MODES: readonly SignatureMode[] = ["off", "warn", "require"];
export const ATTESTATION_TYPES: readonly AttestationType[] = ["sbom", "slsa"];
export const MODE_LABEL: Record<SignatureMode, string> = { off: "Off", warn: "Warn", require: "Require" };
export const STATUS_LABEL: Record<SignatureStatus, string> = { verified: "Verified", untrusted: "Untrusted signer", unsigned: "Unsigned", not_checked: "Not checked" };
export const ATTESTATION_LABEL: Record<AttestationType, string> = { sbom: "SBOM", slsa: "SLSA provenance" };

export type Signer = {
  id: string;
  name: string;
  kind: "keyless" | "key";
  issuer: string | null;
  identity: string | null;
  identityMatch: "exact" | "regexp";
  keyRef: string | null;
  trustedFor: TrustedFor;
};

export type Requirement = { environment: string; images: SignatureMode; charts: SignatureMode; attestations: SignatureMode; attestationTypes: AttestationType[] };

export const OFF_REQUIREMENT = (environment: string): Requirement => ({ environment, images: "off", charts: "off", attestations: "off", attestationTypes: ["sbom", "slsa"] });

// ---------------------------------------------------------------------------
// Signers

/** `<namespace>/<secret>` or `<namespace>/<secret>:<key>` (Kubernetes names; key as in a Secret's data). */
const KEY_REF = /^([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)\/([a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?)(:[-._a-zA-Z0-9]{1,253})?$/;

export function parseKeyRef(ref: string): { namespace: string; name: string; key: string } | null {
  const m = KEY_REF.exec(ref.trim());
  if (!m) return null;
  const key = m[5]?.slice(1) ?? "cosign.pub";
  if (/^\.+$/.test(key)) return null;
  return { namespace: m[1]!, name: m[3]!, key };
}

export const appliesTo = (s: Pick<Signer, "trustedFor">, subject: SignatureSubject) => s.trustedFor === "both" || s.trustedFor === (subject === "image" ? "images" : "charts");

/** Problems with a signer as entered, by field. */
export function signerProblems(s: Omit<Signer, "id">): { field: string; message: string }[] {
  const out: { field: string; message: string }[] = [];
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/.test(s.name)) out.push({ field: "name", message: "Letters, digits, spaces, dots, dashes and underscores, up to 63" });
  if (s.kind === "keyless") {
    if (!s.issuer) out.push({ field: "issuer", message: "Keyless signers need the OIDC issuer" });
    else if (!/^https:\/\/[^\s/]+(\/\S*)?$/.test(s.issuer)) out.push({ field: "issuer", message: "The issuer is an https:// URL" });
    if (!s.identity) out.push({ field: "identity", message: "Keyless signers need the certificate identity" });
    else if (s.identityMatch === "regexp") {
      const problem = regexpProblem(s.identity);
      if (problem) out.push({ field: "identity", message: problem });
    }
    if (s.keyRef) out.push({ field: "keyRef", message: "Keyless signers have no key" });
  } else {
    if (!s.keyRef) out.push({ field: "keyRef", message: "Key signers need the secret that holds the public key" });
    else if (!parseKeyRef(s.keyRef)) out.push({ field: "keyRef", message: "Use <namespace>/<secret> or <namespace>/<secret>:<key> (the public key, never a private one)" });
    if (s.issuer || s.identity) out.push({ field: "identity", message: "Key signers have no issuer or identity" });
  }
  return out;
}

function regexpProblem(re: string): string | null {
  if (re === ".*" || re === "^.*$" || re === ".+" || re === "^.+$") return "That matches every identity: name the workflow, repository or person";
  try {
    new RegExp(re);
    return null;
  } catch (err) {
    return `Not a regular expression: ${(err as Error).message}`;
  }
}

/** Does a keyless identity match the signer (anchored when it's a regular expression, as cosign does)? */
export function identityMatches(s: Pick<Signer, "kind" | "issuer" | "identity" | "identityMatch">, seen: { issuer: string | null; identity: string | null }): boolean {
  if (s.kind !== "keyless" || !s.issuer || !s.identity || !seen.issuer || !seen.identity) return false;
  if (s.issuer !== seen.issuer) return false;
  if (s.identityMatch === "exact") return s.identity === seen.identity;
  try {
    return new RegExp(`^(?:${s.identity.replace(/^\^/, "").replace(/\$$/, "")})$`).test(seen.identity);
  } catch {
    return false;
  }
}

/** What the fingerprint hashes: the signers (what they trust, never their names) and the attestation types asked for, canonical. */
export function fingerprintInput(signers: Signer[], attestationTypes: AttestationType[]): string {
  const rows = signers
    .map((s) => [s.id, s.kind, s.issuer ?? "", s.identity ?? "", s.identityMatch, s.keyRef ?? "", s.trustedFor].join("\u0001"))
    .sort();
  return JSON.stringify({ v: 1, signers: rows, attestations: [...new Set(attestationTypes)].sort() });
}

// ---------------------------------------------------------------------------
// Results

/** One cosign run against one trusted signer, as the scanner reports it. */
export type SignerRun = {
  signerId: string;
  verified: boolean;
  identity: string | null;
  issuer: string | null;
  rekor: { logIndex: number | null; integratedAt: string | null } | null;
  method: "referrers" | "tag" | null;
  error: string | null;
};

/** What the scanner returns for one digest. */
export type VerifyOutput =
  | {
      status: "ok";
      runs: SignerRun[];
      /** Any signature found at all (referrers or `.sig` tag), and the keyless identities on it when they could be read. null: couldn't tell. */
      discovered: { signed: boolean | null; identities: { issuer: string | null; identity: string | null }[]; method: "referrers" | "tag" | null };
      attestations: { type: AttestationType; verified: boolean; signerId: string | null; slsaLevel: number | null; source: string | null; builder: string | null }[];
    }
  | { status: "failed"; error: string };

export type Check = {
  status: SignatureStatus;
  signer: { id: string; name: string } | null;
  identity: string | null;
  issuer: string | null;
  keyRef: string | null;
  rekor: { logIndex: number | null; integratedAt: string | null } | null;
  method: "referrers" | "tag" | null;
  attestations: { type: AttestationType; verified: boolean; slsaLevel: number | null; source: string | null; builder: string | null }[];
  error: string | null;
};

export const NOT_CHECKED = (error: string | null): Check => ({ status: "not_checked", signer: null, identity: null, issuer: null, keyRef: null, rekor: null, method: null, attestations: [], error });

/** The scanner's runs as one status. The first trusted signer (in policy order) that verified wins. */
export function toCheck(out: VerifyOutput, signers: Signer[], subject: SignatureSubject): Check {
  if (out.status === "failed") return NOT_CHECKED(out.error);
  const trusted = signers.filter((s) => appliesTo(s, subject));
  const attestations = out.attestations.map((a) => ({ type: a.type, verified: a.verified && (a.signerId === null || trusted.some((s) => s.id === a.signerId)), slsaLevel: a.slsaLevel, source: a.source, builder: a.builder }));
  for (const s of trusted) {
    const run = out.runs.find((r) => r.signerId === s.id && r.verified);
    if (!run) continue;
    // A keyless run must carry an identity the signer accepts (cosign checked it; this guards a confused scanner).
    if (s.kind === "keyless" && run.identity && !identityMatches(s, run)) continue;
    return { status: "verified", signer: { id: s.id, name: s.name }, identity: run.identity, issuer: run.issuer, keyRef: s.kind === "key" ? s.keyRef : null, rekor: run.rekor, method: run.method ?? out.discovered.method, attestations, error: null };
  }
  const seen = out.discovered.identities[0] ?? null;
  if (out.discovered.signed === true || out.runs.some((r) => r.identity)) {
    const id = seen ?? out.runs.find((r) => r.identity) ?? null;
    return { status: "untrusted", signer: null, identity: id?.identity ?? null, issuer: id?.issuer ?? null, keyRef: null, rekor: null, method: out.discovered.method, attestations, error: null };
  }
  if (out.discovered.signed === false) return { ...NOT_CHECKED(null), status: "unsigned", attestations };
  const firstError = out.runs.find((r) => r.error)?.error ?? "couldn't tell whether it's signed";
  return NOT_CHECKED(firstError);
}

/** The older `signed` field, for clients that still read it: signed at all (whoever signed it). */
export function legacySigned(status: SignatureStatus | null | undefined): boolean | null {
  if (status === "verified" || status === "untrusted") return true;
  if (status === "unsigned") return false;
  return null;
}

// ---------------------------------------------------------------------------
// Policy decisions

export type Decision = "pass" | "warn" | "block";
export type SignatureException = { id: string; digest: string; environment: string; state: "pending" | "active" | "revoked"; expiresAt: Date };

/** An exception in force for this digest in this environment (approved, unexpired, unrevoked). */
export function exceptionFor<E extends SignatureException>(exceptions: readonly E[], digest: string | null, environment: string | null, now: Date): E | null {
  if (!digest || !environment) return null;
  return exceptions.find((e) => e.digest === digest && e.environment === environment && e.state === "active" && e.expiresAt.getTime() > now.getTime()) ?? null;
}

export type JudgeItem = { subject: SignatureSubject; ref: string; digest: string | null; check: Check };

/**
 * One item against one environment's requirement: what fails (signature, then attestations), and whether that
 * warns or blocks. An exception turns a block or warning into a pass (and says so).
 */
export function judge(item: JudgeItem, req: Requirement, exceptions: readonly SignatureException[], now: Date): { decision: Decision; reasons: string[]; exceptionId: string | null } {
  const mode = item.subject === "image" ? req.images : req.charts;
  const reasons: { mode: SignatureMode; text: string }[] = [];
  const what = `${item.subject === "chart" ? "chart " : ""}${item.ref}`;
  if (mode !== "off" && item.check.status !== "verified") {
    const why =
      item.check.status === "untrusted"
        ? `signed${item.check.identity ? ` by ${item.check.identity}` : ""}, but by no trusted signer`
        : item.check.status === "unsigned"
          ? "unsigned"
          : `signature not checked${item.check.error ? ` (${item.check.error})` : ""}`;
    reasons.push({ mode, text: `${what}: ${why}` });
  }
  // Attestations are asked of images (the build), not of chart packages.
  if (item.subject === "image" && req.attestations !== "off") {
    const missing = req.attestationTypes.filter((t) => !item.check.attestations.some((a) => a.type === t && a.verified));
    if (missing.length) reasons.push({ mode: req.attestations, text: `${what}: no verified ${missing.map((t) => ATTESTATION_LABEL[t]).join(" or ")} attestation` });
  }
  if (!reasons.length) return { decision: "pass", reasons: [], exceptionId: null };
  const ex = exceptionFor(exceptions, item.digest, req.environment, now);
  if (ex) return { decision: "pass", reasons: reasons.map((r) => `${r.text} (exception until ${ex.expiresAt.toISOString().slice(0, 10)})`), exceptionId: ex.id };
  return { decision: reasons.some((r) => r.mode === "require") ? "block" : "warn", reasons: reasons.map((r) => r.text), exceptionId: null };
}

export type WaveVerdict = {
  n: number;
  environment: string | null;
  mode: { images: SignatureMode; charts: SignatureMode; attestations: SignatureMode };
  decision: Decision;
  blocking: string[];
  warnings: string[];
  excepted: { digest: string; exceptionId: string }[];
};

/**
 * Every wave against its environment's requirement. A wave with clusters in several environments takes the
 * strictest outcome. Require blocks that wave, and every later wave in the same environment is judged the same
 * way (so it's blocked too). Clusters with no environment have no requirement.
 */
export function judgeWaves(waves: { n: number; environments: (string | null)[] }[], items: JudgeItem[], requirements: Requirement[], exceptions: readonly SignatureException[], now: Date): WaveVerdict[] {
  const reqOf = (env: string | null) => (env ? (requirements.find((r) => r.environment === env) ?? OFF_REQUIREMENT(env)) : null);
  const out: WaveVerdict[] = [];
  for (const w of waves) {
    const envs = [...new Set(w.environments)];
    for (const env of envs.length ? envs : [null]) {
      const req = reqOf(env);
      const v: WaveVerdict = { n: w.n, environment: env, mode: { images: req?.images ?? "off", charts: req?.charts ?? "off", attestations: req?.attestations ?? "off" }, decision: "pass", blocking: [], warnings: [], excepted: [] };
      if (req) {
        for (const item of items) {
          const j = judge(item, req, exceptions, now);
          if (j.exceptionId && item.digest) v.excepted.push({ digest: item.digest, exceptionId: j.exceptionId });
          if (j.decision === "block") v.blocking.push(...j.reasons);
          else if (j.decision === "warn") v.warnings.push(...j.reasons);
        }
      }
      v.decision = v.blocking.length ? "block" : v.warnings.length ? "warn" : "pass";
      out.push(v);
    }
  }
  return out;
}

/** The plan's block and note lines from the wave verdicts (like freezes and promotion policy: "wave N: …"). */
export function waveLines(verdicts: WaveVerdict[], max = 5): { blocked: string[]; warnings: string[] } {
  const blocked: string[] = [];
  const warnings: string[] = [];
  const seenWarn = new Set<string>();
  for (const v of verdicts) {
    const where = `wave ${v.n}${v.environment ? ` (${v.environment})` : ""}`;
    for (const b of v.blocking.slice(0, max)) blocked.push(`${where}: signature policy requires it: ${b}`);
    if (v.blocking.length > max) blocked.push(`${where}: signature policy: ${v.blocking.length - max} more`);
    for (const w of v.warnings) {
      const line = `signatures (${v.environment ?? "no environment"}): ${w}`;
      if (!seenWarn.has(line)) warnings.push(line);
      seenWarn.add(line);
    }
  }
  return { blocked, warnings };
}

/** Is a requirement stricter than another anywhere (a mode moved towards Require, or more attestation types)? */
export function tightens(next: Requirement, prev: Requirement | null): boolean {
  const rank = (m: SignatureMode) => SIGNATURE_MODES.indexOf(m);
  const p = prev ?? OFF_REQUIREMENT(next.environment);
  if (rank(next.images) > rank(p.images) || rank(next.charts) > rank(p.charts) || rank(next.attestations) > rank(p.attestations)) return true;
  return next.attestations !== "off" && next.attestationTypes.some((t) => !p.attestationTypes.includes(t));
}

/** Tightening to Require on anything needs the preview first. */
export const needsConfirmation = (next: Requirement, prev: Requirement | null) =>
  tightens(next, prev) && ((next.images === "require" && prev?.images !== "require") || (next.charts === "require" && prev?.charts !== "require") || (next.attestations === "require" && (prev?.attestations !== "require" || next.attestationTypes.some((t) => !prev.attestationTypes.includes(t)))));

// ---------------------------------------------------------------------------
// Admission policies (in-cluster enforcement)

export type AdmissionEngine = "policy-controller" | "kyverno";
export type AdmissionMode = "off" | "warn" | "enforce";

export const ADMISSION_ENGINE_LABEL: Record<AdmissionEngine, string> = { "policy-controller": "Sigstore policy-controller", kyverno: "Kyverno" };

const policyName = (environment: string | null) => `charthouse-signatures-${(environment ?? "default").toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "default"}`;

/**
 * Where the GitOps proposal writes it: in the cluster's directory. Flux: a `<name>.flux.yaml` entry the cluster's
 * index (kustomization.yaml) lists, so the bootstrap Kustomization applies it; Argo CD: a plain file in the same
 * directory, for the Application that syncs it.
 */
export const admissionPath = (prefix: string, cluster: string, driver: "flux" | "argocd") =>
  [prefix.replace(/^\/+|\/+$/g, ""), "clusters", cluster, `charthouse-signature-policy${driver === "flux" ? ".flux" : ""}.yaml`].filter(Boolean).join("/");

const REKOR_URL = "https://rekor.sigstore.dev";

/**
 * The admission policy for one environment: images only (charts are verified before delivery), every trusted image
 * signer as an authority (any one is enough), the attestation types asked for when attestations are required.
 * Key signers reference the same Kubernetes secret the hub reads; it must exist in the cluster too. Empty when the
 * environment doesn't require or warn on images, or when no signer is trusted for images.
 */
export function admissionPolicy(engine: AdmissionEngine, mode: AdmissionMode, environment: string | null, signers: Signer[], req: Requirement | null): { yaml: string; notes: string[] } {
  const imageSigners = signers.filter((s) => appliesTo(s, "image"));
  const notes: string[] = [];
  if (mode === "off") return { yaml: "", notes: ["Admission is off for this cluster: nothing is generated"] };
  if (!imageSigners.length) return { yaml: "", notes: ["No signer is trusted for images: add one in Settings › Supply chain › Signatures"] };
  if (req && req.images === "off") notes.push(`${environment ?? "This environment"} doesn't ask for image signatures at rollout time; the admission policy still checks them in the cluster`);
  const attest = req && req.attestations !== "off" ? req.attestationTypes : [];
  const name = policyName(environment);
  const labels = { "app.kubernetes.io/managed-by": "charthouse", "charthouse.dev/environment": (environment ?? "none").slice(0, 63) };
  if (engine === "policy-controller") {
    const authorities = imageSigners.map((s) =>
      s.kind === "keyless"
        ? {
            name: s.name.toLowerCase().replace(/[^a-z0-9-]/g, "-"),
            keyless: { url: "https://fulcio.sigstore.dev", identities: [s.identityMatch === "regexp" ? { issuer: s.issuer, subjectRegExp: s.identity } : { issuer: s.issuer, subject: s.identity }] },
            ctlog: { url: REKOR_URL },
            ...(attest.length ? { attestations: attest.map((t) => ({ name: t, predicateType: t === "slsa" ? "https://slsa.dev/provenance/v1" : "https://cyclonedx.org/bom" })) } : {}),
          }
        : {
            name: s.name.toLowerCase().replace(/[^a-z0-9-]/g, "-"),
            key: { secretRef: { name: parseKeyRef(s.keyRef ?? "")?.name ?? "" } },
            ...(attest.length ? { attestations: attest.map((t) => ({ name: t, predicateType: t === "slsa" ? "https://slsa.dev/provenance/v1" : "https://cyclonedx.org/bom" })) } : {}),
          },
    );
    if (imageSigners.some((s) => s.kind === "key")) notes.push("policy-controller reads key secrets from its own namespace (cosign-system): copy the public key secret there");
    const doc = { apiVersion: "policy.sigstore.dev/v1beta1", kind: "ClusterImagePolicy", metadata: { name, labels }, spec: { mode: mode === "enforce" ? "enforce" : "warn", images: [{ glob: "**" }], authorities } };
    notes.push("policy-controller only checks namespaces labelled policy.sigstore.dev/include=true");
    return { yaml: `# Generated by Charthouse from the trust policy. Edits are overwritten on the next delivery.\n${stringify(doc)}`, notes };
  }
  const attestors = [
    {
      count: 1,
      entries: imageSigners.map((s) =>
        s.kind === "keyless"
          ? { keyless: { ...(s.identityMatch === "regexp" ? { subjectRegExp: s.identity } : { subject: s.identity }), issuer: s.issuer, rekor: { url: REKOR_URL } } }
          : { keys: { secret: { name: parseKeyRef(s.keyRef ?? "")?.name ?? "", namespace: parseKeyRef(s.keyRef ?? "")?.namespace ?? "" }, rekor: { ignoreTlog: false, url: REKOR_URL } } },
      ),
    },
  ];
  const doc = {
    apiVersion: "kyverno.io/v1",
    kind: "ClusterPolicy",
    metadata: { name, labels, annotations: { "policies.kyverno.io/title": `Charthouse signature policy (${environment ?? "no environment"})` } },
    spec: {
      validationFailureAction: mode === "enforce" ? "Enforce" : "Audit",
      background: false,
      webhookTimeoutSeconds: 30,
      rules: [
        {
          name: "verify-signatures",
          match: { any: [{ resources: { kinds: ["Pod"] } }] },
          verifyImages: [
            {
              imageReferences: ["*"],
              mutateDigest: false,
              verifyDigest: true,
              required: true,
              attestors,
              ...(attest.length ? { attestations: attest.map((t) => ({ type: t === "slsa" ? "https://slsa.dev/provenance/v1" : "https://cyclonedx.org/bom", attestors })) } : {}),
            },
          ],
        },
      ],
    },
  };
  return { yaml: `# Generated by Charthouse from the trust policy. Edits are overwritten on the next delivery.\n${stringify(doc)}`, notes };
}

/** What an enforcing admission policy would reject: running images that aren't verified (exceptions don't reach the cluster). */
export function admissionRejects<T extends { digest: string | null; check: Pick<Check, "status"> | null }>(images: T[]): T[] {
  return images.filter((i) => !i.check || i.check.status !== "verified");
}
