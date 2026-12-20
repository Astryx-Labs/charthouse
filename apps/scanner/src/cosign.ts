/**
 * Signature verification with cosign, sandboxed like the Trivy runs (trivy.ts): a private 0700 directory per request
 * (HOME, TMPDIR, the public keys passed for this request, cosign's docker config for private registries), a minimal
 * environment, fixed arguments (the reference is validated and pinned by digest, so it can't be a flag), its own
 * process group, a wall-clock deadline and an output cap. Everything is removed afterwards.
 *
 * Offline: every run uses the Sigstore trust root mirrored by `POST /db/update` (`cosign initialize` into
 * `<db>/sigstore/current`, TUF_ROOT) and `--offline`, so the transparency-log entry is checked from the bundle the
 * signature carries; the only egress is to the registry (the image's signatures, attestations and referrers).
 *
 * Both discovery methods: OCI 1.1 referrers / Sigstore bundles (`--new-bundle-format`) and the legacy
 * `sha256-<hex>.sig` tag. Per trusted signer, the bundle form is tried first, then the tag form; the first that
 * verifies wins. Then, when no trusted signer verified, a discovery run accepts any Fulcio identity (to tell
 * "untrusted signer" from "unsigned" and say who signed it), and `cosign tree` tells whether anything is attached.
 */
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AttestationType, SignerRun, VerifyOutput } from "@charthouse/core/signatures";

import { runTrivy, type RunOutcome } from "./trivy";

export type VerifySigner = {
  id: string;
  kind: "keyless" | "key";
  issuer?: string | null;
  identity?: string | null;
  identityMatch?: "exact" | "regexp";
  /** Key signers: the PUBLIC key (PEM), read by the API from its mounted secret for this one request. */
  publicKey?: string | null;
};

export type CosignLimits = { cosignBin: string; timeoutMs: number; maxOutputBytes: number };

/** The environment cosign runs with: nothing inherited but PATH. Exported for tests. */
export function cosignEnv(dir: string, tufRoot: string | null): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: dir,
    TMPDIR: join(dir, "tmp"),
    DOCKER_CONFIG: join(dir, "docker"),
    COSIGN_YES: "true",
    SIGSTORE_NO_CACHE: "false",
    ...(tufRoot ? { TUF_ROOT: tufRoot } : {}),
  };
}

const insecure = (ref: string) => (/^(localhost|127\.0\.0\.1)(:\d+)?\//.test(ref) ? ["--allow-insecure-registry", "--allow-http-registry"] : []);

/** argv for verifying one signer, in one discovery form. Exported for tests. */
export function verifyArgs(ref: string, s: VerifySigner, keyPath: string | null, bundle: boolean): string[] {
  const who =
    s.kind === "key"
      ? ["--key", keyPath!]
      : [s.identityMatch === "regexp" ? "--certificate-identity-regexp" : "--certificate-identity", s.identity!, "--certificate-oidc-issuer", s.issuer!];
  return ["verify", "--offline", "--output", "json", `--new-bundle-format=${bundle}`, ...insecure(ref), ...who, ref];
}

/** Any Fulcio identity (discovery only: never a verdict of its own). */
export const discoverArgs = (ref: string, bundle: boolean) => ["verify", "--offline", "--output", "json", `--new-bundle-format=${bundle}`, ...insecure(ref), "--certificate-identity-regexp", ".+", "--certificate-oidc-issuer-regexp", ".+", ref];
export const treeArgs = (ref: string) => ["tree", ...insecure(ref), ref];
const PREDICATE: Record<AttestationType, string> = { slsa: "slsaprovenance1", sbom: "cyclonedx" };
export function attestationArgs(ref: string, s: VerifySigner, keyPath: string | null, type: AttestationType): string[] {
  const who =
    s.kind === "key"
      ? ["--key", keyPath!]
      : [s.identityMatch === "regexp" ? "--certificate-identity-regexp" : "--certificate-identity", s.identity!, "--certificate-oidc-issuer", s.issuer!];
  return ["verify-attestation", "--offline", "--output", "json", "--type", PREDICATE[type], ...insecure(ref), ...who, ref];
}
export const initializeArgs = (mirror: string | null, root: string | null) => ["initialize", ...(mirror ? ["--mirror", mirror] : []), ...(root ? ["--root", root] : [])];

type Parsed = { identity: string | null; issuer: string | null; logIndex: number | null; integratedAt: string | null };

/** `cosign verify --output json`: one JSON array (older versions: one object per line). The first entry's identity and Rekor entry. */
export function parseVerifyOutput(stdout: string): Parsed | null {
  const entries: Record<string, unknown>[] = [];
  const text = stdout.trim();
  if (!text) return null;
  try {
    const v = JSON.parse(text) as unknown;
    if (Array.isArray(v)) entries.push(...(v as Record<string, unknown>[]));
    else if (v && typeof v === "object") entries.push(v as Record<string, unknown>);
  } catch {
    for (const line of text.split("\n")) {
      try {
        entries.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Not JSON: skip.
      }
    }
  }
  const e = entries[0];
  if (!e) return null;
  const optional = (e.optional ?? {}) as Record<string, unknown>;
  const bundle = (optional.Bundle ?? {}) as { Payload?: { logIndex?: unknown; integratedTime?: unknown } };
  const logIndex = typeof bundle.Payload?.logIndex === "number" ? bundle.Payload.logIndex : null;
  const t = typeof bundle.Payload?.integratedTime === "number" ? bundle.Payload.integratedTime : null;
  const str = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 1024) : null);
  return { identity: str(optional.Subject), issuer: str(optional.Issuer), logIndex, integratedAt: t ? new Date(t * 1000).toISOString() : null };
}

/** `cosign tree`: is anything signed attached (signatures, attestations or bundles)? null: couldn't tell. */
export function parseTree(stdout: string): { signed: boolean; method: "referrers" | "tag" | null } {
  const bundle = /application\/vnd\.dev\.sigstore\.bundle|Sigstore bundles?|referrers/i.test(stdout);
  const tag = /Signatures for an image tag|\.sig\b|sha256-[0-9a-f]{64}\.sig/i.test(stdout);
  return { signed: bundle || tag, method: bundle ? "referrers" : tag ? "tag" : null };
}

/** An in-toto statement's SLSA facts (v1 and v0.2): build level from known builders, source repository, builder id. */
export function parseProvenance(stdout: string): { slsaLevel: number | null; source: string | null; builder: string | null } {
  const out = { slsaLevel: null as number | null, source: null as string | null, builder: null as string | null };
  for (const line of stdout.trim().split("\n")) {
    try {
      const env = JSON.parse(line) as { payload?: string };
      if (!env.payload) continue;
      const st = JSON.parse(Buffer.from(env.payload, "base64").toString("utf8")) as { predicate?: Record<string, any> };
      const p = st.predicate ?? {};
      const builder: unknown = p.runDetails?.builder?.id ?? p.builder?.id;
      const source: unknown = p.buildDefinition?.externalParameters?.workflow?.repository ?? p.invocation?.configSource?.uri ?? p.buildDefinition?.resolvedDependencies?.[0]?.uri;
      out.builder = typeof builder === "string" ? builder.slice(0, 512) : out.builder;
      out.source = typeof source === "string" ? source.replace(/^git\+/, "").slice(0, 512) : out.source;
      // The SLSA GitHub generator and GitHub's own attestations are Build L3 builders; other builders: not claimed.
      if (out.builder && /github\.com\/slsa-framework\/slsa-github-generator|github\.com\/actions\/runner|\.github\/workflows\/.*@/.test(out.builder)) out.slsaLevel = 3;
      return out;
    } catch {
      // Not an envelope line.
    }
  }
  return out;
}

const shortError = (o: Extract<RunOutcome, { ok: false }>) => o.message.split("\n").filter(Boolean).slice(-1)[0]?.slice(0, 300) ?? o.failure;

/** Is this a "no signature / doesn't verify" answer (a verdict), or a failure to ask (registry, network, timeout)? */
export function isVerdict(o: Extract<RunOutcome, { ok: false }>): boolean {
  if (o.failure !== "trivy") return false;
  return /no matching signatures|no signatures found|none of the expected identities matched|signature not found|expected identity|no matching attestations|invalid signature|certificate identity|error verifying bundle|no bundle/i.test(o.message);
}

export type VerifyInput = { ref: string; subject: "image" | "chart"; signers: VerifySigner[]; attestations: AttestationType[]; auth?: { username: string; password: string } | null };

/** One verification, in a private directory removed afterwards. Never throws for a cosign problem. */
export async function verify(input: VerifyInput, cfg: CosignLimits & { tmpDir: string; tufRoot: string | null; deadline: number }, run: typeof runTrivy = runTrivy): Promise<VerifyOutput> {
  const dir = await mkdtemp(join(cfg.tmpDir, "verify-"));
  // The docker config cosign reads carries base64(user:password): scrubbed from errors too.
  const hide = input.auth ? [input.auth.password, input.auth.username, Buffer.from(`${input.auth.username}:${input.auth.password}`).toString("base64")] : [];
  try {
    await mkdir(join(dir, "tmp"), { recursive: true, mode: 0o700 });
    await mkdir(join(dir, "docker"), { recursive: true, mode: 0o700 });
    await mkdir(join(dir, "keys"), { recursive: true, mode: 0o700 });
    if (input.auth) {
      // cosign has no per-process credential variables: a docker config for this one request.
      const host = input.ref.split("/")[0]!;
      const auth = Buffer.from(`${input.auth.username}:${input.auth.password}`).toString("base64");
      await writeFile(join(dir, "docker", "config.json"), JSON.stringify({ auths: { [host]: { auth } } }), { mode: 0o600 });
    }
    const env = cosignEnv(dir, cfg.tufRoot);
    const opts = { trivyBin: cfg.cosignBin, label: "cosign", timeoutMs: cfg.timeoutMs, maxOutputBytes: cfg.maxOutputBytes, cwd: dir, env, deadline: cfg.deadline, hide };
    const keyPaths = new Map<string, string>();
    for (const [i, s] of input.signers.entries()) {
      if (s.kind !== "key" || !s.publicKey) continue;
      const path = join(dir, "keys", `key-${i}.pub`);
      await writeFile(path, s.publicKey, { mode: 0o600 });
      keyPaths.set(s.id, path);
    }

    const runs: SignerRun[] = [];
    let unreachable: string | null = null;
    for (const s of input.signers) {
      if (s.kind === "key" && !keyPaths.has(s.id)) {
        runs.push({ signerId: s.id, verified: false, identity: null, issuer: null, rekor: null, method: null, error: "the public key wasn't passed (its secret isn't mounted on the API)" });
        continue;
      }
      let result: SignerRun = { signerId: s.id, verified: false, identity: null, issuer: null, rekor: null, method: null, error: null };
      for (const bundle of [true, false]) {
        const out = await run(verifyArgs(input.ref, s, keyPaths.get(s.id) ?? null, bundle), opts);
        if (out.ok) {
          const p = parseVerifyOutput(out.stdout);
          result = { signerId: s.id, verified: true, identity: p?.identity ?? null, issuer: p?.issuer ?? null, rekor: p ? { logIndex: p.logIndex, integratedAt: p.integratedAt } : null, method: bundle ? "referrers" : "tag", error: null };
          break;
        }
        if (!isVerdict(out)) {
          result.error = shortError(out);
          unreachable ??= result.error;
        }
        if (out.failure === "timeout") break;
      }
      runs.push(result);
      if (result.verified) break;
    }

    const verifiedBy = runs.find((r) => r.verified);
    let discovered: Extract<VerifyOutput, { status: "ok" }>["discovered"] = { signed: verifiedBy ? true : null, identities: [], method: verifiedBy?.method ?? null };
    if (!verifiedBy) {
      for (const bundle of [true, false]) {
        const out = await run(discoverArgs(input.ref, bundle), opts);
        if (out.ok) {
          const p = parseVerifyOutput(out.stdout);
          discovered = { signed: true, identities: p ? [{ identity: p.identity, issuer: p.issuer }] : [], method: bundle ? "referrers" : "tag" };
          break;
        }
      }
      if (discovered.signed === null) {
        const tree = await run(treeArgs(input.ref), opts);
        if (tree.ok) {
          const t = parseTree(tree.stdout);
          discovered = { signed: t.signed, identities: [], method: t.method };
        } else if (!unreachable) unreachable = shortError(tree);
      }
    }
    if (discovered.signed === null && unreachable) return { status: "failed", error: unreachable };

    const attestations: Extract<VerifyOutput, { status: "ok" }>["attestations"] = [];
    if (input.subject === "image") {
      for (const type of input.attestations) {
        let found: (typeof attestations)[number] = { type, verified: false, signerId: null, slsaLevel: null, source: null, builder: null };
        for (const s of input.signers) {
          if (s.kind === "key" && !keyPaths.has(s.id)) continue;
          const out = await run(attestationArgs(input.ref, s, keyPaths.get(s.id) ?? null, type), opts);
          if (!out.ok) continue;
          found = { type, verified: true, signerId: s.id, ...(type === "slsa" ? parseProvenance(out.stdout) : { slsaLevel: null, source: null, builder: null }) };
          break;
        }
        attestations.push(found);
      }
    }
    return { status: "ok", runs, discovered, attestations };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The Sigstore trust root mirror (TUF), refreshed with the DB

/** The mirrored trust root verifications use; null before the first refresh. */
export async function currentTrustRoot(dbDir: string): Promise<string | null> {
  try {
    return await realpath(join(dbDir, "sigstore", "current"));
  } catch {
    return null;
  }
}

/** Signed commands carry the trusted root inline (core/commands MAX_TRUSTED_ROOT_BYTES). */
const MAX_TRUSTED_ROOT_BYTES = 256 * 1024;

/**
 * The mirrored `trusted_root.json` (cosign 3 caches it under `<TUF_ROOT>/<mirror>/targets/`), for the API to hand to
 * the agent inside signed helm-upgrade commands (it re-verifies offline). Public data; null when there is none (a
 * mirror without trusted_root.json) or it isn't a Sigstore trusted root. Looks at most 4 levels deep.
 */
export async function readTrustedRoot(dbDir: string): Promise<string | null> {
  const root = await currentTrustRoot(dbDir);
  if (!root) return null;
  let best: { path: string; mtime: number } | null = null;
  const walk = async (dir: string, depth: number) => {
    if (depth > 4) return;
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, e.name);
      if (e.isDirectory()) await walk(path, depth + 1);
      else if (e.isFile() && e.name.endsWith("trusted_root.json")) {
        const st = await stat(path);
        if (st.size <= MAX_TRUSTED_ROOT_BYTES && (!best || st.mtimeMs > best.mtime)) best = { path, mtime: st.mtimeMs };
      }
    }
  };
  await walk(root, 0);
  const found = best as { path: string; mtime: number } | null;
  if (!found) return null;
  const text = await readFile(found.path, "utf8");
  try {
    const doc = JSON.parse(text) as { mediaType?: unknown };
    return typeof doc.mediaType === "string" && doc.mediaType.startsWith("application/vnd.dev.sigstore.trustedroot") ? text : null;
  } catch {
    return null;
  }
}

/** `cosign initialize` into a new generation, then switch `current` over (running verifications keep theirs). */
export async function updateTrustRoot(cfg: CosignLimits & { dbDir: string; mirror: string | null; rootFile: string | null }): Promise<RunOutcome> {
  const base = join(cfg.dbDir, "sigstore");
  await mkdir(base, { recursive: true });
  const gen = await mkdtemp(join(base, "gen-"));
  await mkdir(join(gen, "tmp"), { recursive: true });
  const env = { ...cosignEnv(gen, gen), TUF_ROOT: gen };
  const out = await runTrivy(initializeArgs(cfg.mirror, cfg.rootFile), { trivyBin: cfg.cosignBin, label: "cosign", timeoutMs: cfg.timeoutMs, maxOutputBytes: cfg.maxOutputBytes, cwd: gen, env, deadline: Date.now() + cfg.timeoutMs });
  if (!out.ok) {
    await rm(gen, { recursive: true, force: true });
    return out;
  }
  const previous = await realpath(join(base, "current")).catch(() => null);
  const link = join(base, `current.${process.pid}.${Date.now()}`);
  await symlink(gen, link);
  await rename(link, join(base, "current"));
  for (const name of await readdir(base)) {
    const path = join(base, name);
    if (name.startsWith("gen-") && path !== gen && path !== previous) await rm(path, { recursive: true, force: true });
  }
  return out;
}
