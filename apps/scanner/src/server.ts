/**
 * HTTP surface of the scanner (called only by the API, over the cluster network):
 *
 *   GET  /health      liveness (and whether a DB is mirrored)
 *   POST /scan        Authorization: Bearer <SCANNER_TOKEN>
 *                     { image: "<registry>/<repository>@sha256:<digest>", auth?: { username, password } }
 *                     or { sbom: "<CycloneDX JSON>" } (re-match a stored SBOM against the current DB, no pull)
 *                  →  { status: "ok", findings[], truncated, os, sbom, db: { updatedAt }, durationMs }
 *                     { status: "failed", failure: "trivy" | "timeout" | "output_limit" | "spawn" | "invalid_output", error, durationMs }
 *   POST /verify      Authorization: Bearer <SCANNER_TOKEN>
 *                     { ref: "<registry>/<repository>@sha256:<digest>", subject: "image" | "chart",
 *                       signers: [{ id, kind: "keyless", issuer, identity, identityMatch } | { id, kind: "key", publicKey }],
 *                       attestations: ["sbom" | "slsa"], auth?: { username, password } }
 *                  →  core/signatures VerifyOutput + durationMs (cosign, offline, against the mirrored Sigstore trust root)
 *   POST /db/update   refresh the Trivy DB mirror (`trivy image --download-db-only`) and the Sigstore trust root
 *                     (`cosign initialize`), one at a time
 *   GET  /db/status   the mirrored DB's metadata
 *
 * Registry credentials arrive per request, are handed to that one Trivy process as environment variables,
 * and are never logged, returned or written to disk. An image that fails to scan is a 200 with `failure`;
 * protocol problems are 4xx, a full queue or a missing DB is 503.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

import { parseImageRef, parseTrivyReport, type Finding } from "@charthouse/core/vulnerabilities";
import { z } from "zod";

import type { ScannerConfig } from "./config";
import { currentTrustRoot, readTrustedRoot, updateTrustRoot, verify as runVerify } from "./cosign";
import { currentDb, dbMeta, rm, runTrivy, sbomArgs, sbomScanArgs, scanDir, trivyEnv, updateDb, vulnArgs, writeFile, type RunOutcome } from "./trivy";

const PINNED = /^[a-z0-9.-]+(:\d{1,5})?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/;

export const ScanRequest = z
  .object({
    image: z.string().max(512).regex(PINNED, "image must be <registry>/<repository>@sha256:<digest>").optional(),
    sbom: z.string().optional(),
    auth: z.object({ username: z.string().min(1).max(512), password: z.string().min(1).max(8192) }).optional(),
    /** Also return a CycloneDX SBOM (image scans only; default true). */
    withSbom: z.boolean().default(true),
  })
  .refine((r) => !!r.image !== !!r.sbom, "send exactly one of image or sbom");

const PUBLIC_KEY = /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n?$/;
export const VerifyRequest = z.object({
  ref: z.string().max(512).regex(PINNED, "ref must be <registry>/<repository>@sha256:<digest>"),
  subject: z.enum(["image", "chart"]),
  signers: z
    .array(
      z.discriminatedUnion("kind", [
        z.object({
          id: z.uuid(),
          kind: z.literal("keyless"),
          issuer: z.string().regex(/^https:\/\/[^\s]+$/).max(512),
          identity: z.string().min(1).max(1024),
          identityMatch: z.enum(["exact", "regexp"]).default("exact"),
        }),
        // Public keys only: a private key is refused outright.
        z.object({ id: z.uuid(), kind: z.literal("key"), publicKey: z.string().max(8192).regex(PUBLIC_KEY, "a PEM public key").nullable() }),
      ]),
    )
    .max(20),
  attestations: z.array(z.enum(["sbom", "slsa"])).max(2).default([]),
  auth: z.object({ username: z.string().min(1).max(512), password: z.string().min(1).max(8192) }).optional(),
});

export type ScanResponse =
  | { status: "ok"; findings: Finding[]; truncated: boolean; os: string | null; sbom: string | null; sbomTruncated: boolean; db: { updatedAt: string | null }; durationMs: number }
  | { status: "failed"; failure: "trivy" | "timeout" | "output_limit" | "spawn" | "invalid_output"; error: string; durationMs: number };

/** A small FIFO limiter: `concurrency` at once, `queue` waiting, the rest refused. */
export class Limiter {
  private running = 0;
  private waiting: (() => void)[] = [];
  constructor(
    private readonly concurrency: number,
    private readonly queue: number,
  ) {}
  get stats() {
    return { running: this.running, waiting: this.waiting.length };
  }
  /** null: refused (queue full). */
  async run<T>(fn: () => Promise<T>): Promise<T | null> {
    if (this.running >= this.concurrency) {
      if (this.waiting.length >= this.queue) return null;
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }
}

const digest = (s: string) => createHash("sha256").update(s).digest();
function tokenMatches(header: string | null, token: string): boolean {
  const given = header?.match(/^Bearer (.+)$/)?.[1];
  if (!given) return false;
  return timingSafeEqual(digest(given), digest(token));
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const failed = (o: Extract<RunOutcome, { ok: false }>, durationMs: number): ScanResponse => ({ status: "failed", failure: o.failure, error: o.message, durationMs });

export type ScannerDeps = { run?: typeof runTrivy; update?: typeof updateDb; updateRoot?: typeof updateTrustRoot };

export function createScanner(config: ScannerConfig, deps: ScannerDeps = {}) {
  const limiter = new Limiter(config.concurrency, config.queue);
  const run = deps.run ?? runTrivy;
  const update = deps.update ?? updateDb;
  const updateRoot = deps.updateRoot ?? updateTrustRoot;
  const maxBody = config.maxSbomBytes + 64 * 1024;
  let updating: Promise<RunOutcome> | null = null;

  async function scan(body: z.infer<typeof ScanRequest>, db: string): Promise<ScanResponse> {
    const started = Date.now();
    const deadline = started + config.timeoutMs;
    const timeoutS = Math.ceil(config.timeoutMs / 1000);
    const { dir, cache } = await scanDir(config.tmpDir, db);
    const limits = { trivyBin: config.trivyBin, timeoutMs: config.timeoutMs, maxOutputBytes: config.maxOutputBytes };
    const hide = body.auth ? [body.auth.password, body.auth.username] : [];
    try {
      const env = trivyEnv(dir, body.auth);
      let target: string;
      let args: string[];
      if (body.sbom) {
        target = join(dir, "sbom.cdx.json");
        await writeFile(target, body.sbom, { mode: 0o600 });
        args = sbomScanArgs(target, cache, timeoutS);
      } else {
        target = body.image!;
        args = vulnArgs(target, cache, timeoutS);
      }
      const vuln = await run(args, { ...limits, cwd: dir, env, deadline, hide });
      if (!vuln.ok) return failed(vuln, Date.now() - started);
      let parsed;
      try {
        parsed = parseTrivyReport(vuln.stdout);
      } catch (err) {
        return { status: "failed", failure: "invalid_output", error: `trivy output isn't a report: ${(err as Error).message}`.slice(0, 500), durationMs: Date.now() - started };
      }
      // The SBOM reuses the layers this scan already pulled (same cache): no second pull.
      let sbom: string | null = null;
      let sbomTruncated = false;
      if (body.image && body.withSbom) {
        const out = await run(sbomArgs(target, cache, timeoutS), { ...limits, cwd: dir, env, deadline, hide });
        if (out.ok) {
          if (Buffer.byteLength(out.stdout) > config.maxSbomBytes) sbomTruncated = true;
          else sbom = out.stdout;
        }
      }
      const meta = await dbMeta(config.dbDir);
      return { status: "ok", findings: parsed.findings, truncated: parsed.truncated, os: parsed.os, sbom, sbomTruncated, db: { updatedAt: meta?.updatedAt ?? null }, durationMs: Date.now() - started };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function handleScan(req: Request): Promise<Response> {
    const length = Number(req.headers.get("content-length") ?? "0");
    if (length > maxBody) return json({ error: "Request too large" }, 413);
    let raw: string;
    try {
      raw = await req.text();
    } catch {
      return json({ error: "Unreadable body" }, 400);
    }
    if (raw.length > maxBody) return json({ error: "Request too large" }, 413);
    let body: z.infer<typeof ScanRequest>;
    try {
      const parsed = ScanRequest.safeParse(JSON.parse(raw));
      if (!parsed.success) return json({ error: "Invalid request", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).slice(0, 10) }, 400);
      body = parsed.data;
    } catch {
      return json({ error: "Body must be JSON" }, 400);
    }
    if (body.image && !parseImageRef(body.image)?.digest) return json({ error: "image must be pinned by digest" }, 400);
    if (body.sbom && Buffer.byteLength(body.sbom) > config.maxSbomBytes) return json({ error: `SBOM is larger than ${config.maxSbomBytes} bytes` }, 413);
    if (body.sbom) {
      try {
        const doc = JSON.parse(body.sbom) as { bomFormat?: unknown };
        if (doc?.bomFormat !== "CycloneDX") throw new Error();
      } catch {
        return json({ error: "sbom must be a CycloneDX JSON document" }, 400);
      }
    }
    const db = await currentDb(config.dbDir);
    if (!db) return json({ error: "No vulnerability DB mirrored yet: POST /db/update first" }, 503);
    const out = await limiter.run(() => scan(body, db));
    if (!out) return json({ error: "Scanner busy, try again" }, 503);
    return json(out);
  }

  async function handleVerify(req: Request): Promise<Response> {
    const length = Number(req.headers.get("content-length") ?? "0");
    if (length > 256 * 1024) return json({ error: "Request too large" }, 413);
    let raw: string;
    try {
      raw = await req.text();
    } catch {
      return json({ error: "Unreadable body" }, 400);
    }
    if (raw.length > 256 * 1024) return json({ error: "Request too large" }, 413);
    let body: z.infer<typeof VerifyRequest>;
    try {
      const parsed = VerifyRequest.safeParse(JSON.parse(raw));
      if (!parsed.success) return json({ error: "Invalid request", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).slice(0, 10) }, 400);
      body = parsed.data;
    } catch {
      return json({ error: "Body must be JSON" }, 400);
    }
    if (!parseImageRef(body.ref)?.digest) return json({ error: "ref must be pinned by digest" }, 400);
    const tufRoot = await currentTrustRoot(config.dbDir);
    if (!tufRoot) return json({ error: "No Sigstore trust root mirrored yet: POST /db/update first" }, 503);
    const started = Date.now();
    const timeoutMs = config.verifyTimeoutMs ?? 120_000;
    const out = await limiter.run(() =>
      runVerify(
        { ref: body.ref, subject: body.subject, signers: body.signers, attestations: body.attestations, auth: body.auth ?? null },
        { cosignBin: config.cosignBin ?? "cosign", timeoutMs, maxOutputBytes: Math.min(config.maxOutputBytes, 4 * 1024 * 1024), tmpDir: config.tmpDir, tufRoot, deadline: started + timeoutMs },
        run,
      ),
    );
    if (!out) return json({ error: "Scanner busy, try again" }, 503);
    return json({ ...out, durationMs: Date.now() - started });
  }

  async function handleDbUpdate(): Promise<Response> {
    // One download at a time; a second caller waits for the same one.
    updating ??= update({ trivyBin: config.trivyBin, timeoutMs: config.dbTimeoutMs, dbTimeoutMs: config.dbTimeoutMs, maxOutputBytes: config.maxOutputBytes, dbDir: config.dbDir, dbRepository: config.dbRepository }).finally(() => {
      updating = null;
    });
    const out = await updating;
    // The Sigstore trust root rides along; its failure doesn't fail the DB update (verifications keep the last root).
    const root = await updateRoot({ cosignBin: config.cosignBin ?? "cosign", timeoutMs: config.dbTimeoutMs, maxOutputBytes: config.maxOutputBytes, dbDir: config.dbDir, mirror: config.tufMirror ?? null, rootFile: config.tufRootFile ?? null }).catch((err: Error) => ({ ok: false as const, failure: "spawn" as const, message: err.message, durationMs: 0 }));
    // The trusted root goes back to the API: signed helm-upgrade commands carry it for the agent's offline re-verification.
    const trustRoot = root.ok ? { ok: true, updatedAt: new Date().toISOString(), trustedRoot: await readTrustedRoot(config.dbDir).catch(() => null) } : { ok: false, error: root.message.slice(0, 500) };
    if (!out.ok) return json({ ok: false, failure: out.failure, error: out.message, durationMs: out.durationMs, trustRoot });
    return json({ ok: true, db: await dbMeta(config.dbDir), durationMs: out.durationMs, trustRoot });
  }

  return {
    limiter,
    maxBody,
    async fetch(req: Request): Promise<Response> {
      const { pathname } = new URL(req.url);
      if (pathname === "/health" && req.method === "GET") return json({ status: "ok", db: !!(await currentDb(config.dbDir)), trustRoot: !!(await currentTrustRoot(config.dbDir)), ...limiter.stats });
      const routes: Record<string, { method: string; handle: () => Promise<Response> }> = {
        "/scan": { method: "POST", handle: () => handleScan(req) },
        "/verify": { method: "POST", handle: () => handleVerify(req) },
        "/db/update": { method: "POST", handle: handleDbUpdate },
        "/db/status": { method: "GET", handle: async () => json({ db: await dbMeta(config.dbDir) }) },
      };
      const route = routes[pathname];
      if (!route) return json({ error: "Not found" }, 404);
      if (!tokenMatches(req.headers.get("authorization"), config.token)) return json({ error: "Missing or wrong scanner token" }, 401);
      if (req.method !== route.method) return json({ error: "Method not allowed" }, 405);
      return route.handle();
    },
  };
}
