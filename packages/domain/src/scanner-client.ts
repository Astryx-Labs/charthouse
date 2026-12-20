/**
 * Client of the image scanner (apps/scanner), like render.ts is of the renderer. The API never runs Trivy
 * itself: it sends one image pinned by digest (plus pull credentials for a private registry, read from the
 * secret its credentialsRef names, per request and never stored) and gets findings and an SBOM back.
 *
 * With no SCANNER_URL every call returns `not_configured`; nothing here throws for a scanner problem.
 */
import type { AttestationType, VerifyOutput } from "@charthouse/core/signatures";
import type { Finding } from "@charthouse/core/vulnerabilities";

export type ScannerDeps = {
  /** SCANNER_URL (e.g. http://charthouse-scanner:8091); null: scanning is off. */
  url: string | null;
  /** SCANNER_TOKEN, from a mounted secret. */
  token: string | null;
  fetch?: typeof fetch;
  /** Per scan request, above the scanner's own limit. Default 6 min. */
  timeoutMs?: number;
};

export const SCANNER_NOT_CONFIGURED = "Image scanning is not configured (set SCANNER_URL and SCANNER_TOKEN on the API)";
/** Responses past this are refused (findings are capped by the scanner; the SBOM by SCAN_MAX_SBOM_BYTES). */
const MAX_RESPONSE_BYTES = 48 * 1024 * 1024;

export const scannerConfigured = (deps: ScannerDeps | null | undefined): deps is ScannerDeps & { url: string; token: string } => !!deps?.url && !!deps.token;

export type ScanResult =
  | { status: "ok"; findings: Finding[]; truncated: boolean; os: string | null; sbom: string | null; dbUpdatedAt: string | null }
  | { status: "failed"; reason: "image" | "unavailable"; error: string }
  | { status: "not_configured"; message: string };

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_RESPONSE_BYTES) throw new Error("scanner response too large");
  const text = await res.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new Error("scanner response too large");
  return JSON.parse(text) as Record<string, unknown>;
}

async function post(deps: ScannerDeps & { url: string; token: string }, path: string, body: unknown, timeoutMs: number): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await (deps.fetch ?? fetch)(`${deps.url.replace(/\/$/, "")}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${deps.token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let json: Record<string, unknown> = {};
  try {
    json = await readJson(res);
  } catch {
    // Handled by the caller from the status.
  }
  return { status: res.status, json };
}

function toResult(status: number, json: Record<string, unknown>): ScanResult {
  if (status !== 200) return { status: "failed", reason: "unavailable", error: `scanner answered ${status}${typeof json.error === "string" ? `: ${json.error.slice(0, 300)}` : ""}` };
  if (json.status !== "ok") return { status: "failed", reason: json.failure === "trivy" || json.failure === "invalid_output" ? "image" : "unavailable", error: String(json.error ?? "scan failed").slice(0, 2000) };
  return {
    status: "ok",
    findings: Array.isArray(json.findings) ? (json.findings as Finding[]) : [],
    truncated: !!json.truncated,
    os: typeof json.os === "string" ? json.os : null,
    sbom: typeof json.sbom === "string" ? json.sbom : null,
    dbUpdatedAt: typeof (json.db as { updatedAt?: unknown } | undefined)?.updatedAt === "string" ? ((json.db as { updatedAt: string }).updatedAt) : null,
  };
}

/** Scan one image, `<registry>/<repository>@sha256:…`. `auth` goes to that one scan only. Never throws. */
export async function scanImage(deps: ScannerDeps | null | undefined, input: { image: string; auth: { username: string; password: string } | null }): Promise<ScanResult> {
  if (!scannerConfigured(deps)) return { status: "not_configured", message: SCANNER_NOT_CONFIGURED };
  try {
    const { status, json } = await post(deps, "/scan", { image: input.image, ...(input.auth ? { auth: { username: input.auth.username, password: input.auth.password } } : {}) }, deps.timeoutMs ?? 360_000);
    return toResult(status, json);
  } catch (err) {
    return { status: "failed", reason: "unavailable", error: `scanner unreachable: ${(err as Error).message}` };
  }
}

/** Re-match a stored SBOM against the scanner's current DB (no image pull). Never throws. */
export async function scanSbom(deps: ScannerDeps | null | undefined, sbom: string): Promise<ScanResult> {
  if (!scannerConfigured(deps)) return { status: "not_configured", message: SCANNER_NOT_CONFIGURED };
  try {
    const { status, json } = await post(deps, "/scan", { sbom }, deps.timeoutMs ?? 360_000);
    return toResult(status, json);
  } catch (err) {
    return { status: "failed", reason: "unavailable", error: `scanner unreachable: ${(err as Error).message}` };
  }
}

/** trustedRoot: the mirrored trusted_root.json (public), for signed commands (the agent verifies offline); null from older scanners. */
export type TrustRootOutcome = { ok: true; updatedAt: string | null; trustedRoot: string | null } | { ok: false; error: string } | null;
/** The trusted root a command may carry (core/commands MAX_TRUSTED_ROOT_BYTES). */
const MAX_TRUSTED_ROOT = 256 * 1024;

/** A trusted_root.json the agent can use, or null (not a Sigstore trusted root, or too large). */
export function trustedRootDocument(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim() || v.length > MAX_TRUSTED_ROOT) return null;
  try {
    const doc = JSON.parse(v) as { mediaType?: unknown };
    return typeof doc?.mediaType === "string" && doc.mediaType.startsWith("application/vnd.dev.sigstore.trustedroot") ? v : null;
  } catch {
    return null;
  }
}

/** Ask the scanner to refresh its Trivy DB mirror (and, with it, the Sigstore trust root signature checks use). */
export async function updateScannerDb(deps: ScannerDeps | null | undefined): Promise<({ ok: true; updatedAt: string | null } | { ok: false; error: string }) & { trustRoot?: TrustRootOutcome }> {
  if (!scannerConfigured(deps)) return { ok: false, error: SCANNER_NOT_CONFIGURED };
  try {
    const { status, json } = await post(deps, "/db/update", {}, 20 * 60_000);
    const tr = json.trustRoot as { ok?: unknown; updatedAt?: unknown; error?: unknown; trustedRoot?: unknown } | undefined;
    const trustRoot: TrustRootOutcome = tr ? (tr.ok === true ? { ok: true, updatedAt: typeof tr.updatedAt === "string" ? tr.updatedAt : null, trustedRoot: trustedRootDocument(tr.trustedRoot) } : { ok: false, error: String(tr.error ?? "failed").slice(0, 500) }) : null;
    if (status !== 200 || json.ok !== true) return { ok: false, error: `scanner DB update failed: ${String(json.error ?? status).slice(0, 500)}`, trustRoot };
    const db = json.db as { updatedAt?: unknown } | null;
    return { ok: true, updatedAt: typeof db?.updatedAt === "string" ? db.updatedAt : null, trustRoot };
  } catch (err) {
    return { ok: false, error: `scanner unreachable: ${(err as Error).message}` };
  }
}

export type VerifySignerInput =
  | { id: string; kind: "keyless"; issuer: string; identity: string; identityMatch: "exact" | "regexp" }
  | { id: string; kind: "key"; publicKey: string | null };

/**
 * Verify one image or OCI chart (pinned by digest) against the trusted signers (keys passed per request, read by the
 * API from its mounted secrets, never stored). Never throws: a scanner problem is a failed output (not checked).
 */
export async function verifySignature(
  deps: ScannerDeps | null | undefined,
  input: { ref: string; subject: "image" | "chart"; signers: VerifySignerInput[]; attestations: AttestationType[]; auth: { username: string; password: string } | null },
): Promise<VerifyOutput> {
  if (!scannerConfigured(deps)) return { status: "failed", error: SCANNER_NOT_CONFIGURED };
  try {
    const { status, json } = await post(deps, "/verify", { ref: input.ref, subject: input.subject, signers: input.signers, attestations: input.attestations, ...(input.auth ? { auth: input.auth } : {}) }, deps.timeoutMs ?? 180_000);
    if (status !== 200) return { status: "failed", error: `scanner answered ${status}${typeof json.error === "string" ? `: ${json.error.slice(0, 300)}` : ""}` };
    if (json.status !== "ok") return { status: "failed", error: String(json.error ?? "verification failed").slice(0, 1000) };
    return { status: "ok", runs: Array.isArray(json.runs) ? (json.runs as Extract<VerifyOutput, { status: "ok" }>["runs"]) : [], discovered: (json.discovered as Extract<VerifyOutput, { status: "ok" }>["discovered"]) ?? { signed: null, identities: [], method: null }, attestations: Array.isArray(json.attestations) ? (json.attestations as Extract<VerifyOutput, { status: "ok" }>["attestations"]) : [] };
  } catch (err) {
    return { status: "failed", error: `scanner unreachable: ${(err as Error).message}` };
  }
}
