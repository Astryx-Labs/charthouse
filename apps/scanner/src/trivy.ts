/**
 * Trivy runs, sandboxed as far as a process can be from inside its container:
 *
 * - a private directory (mkdtemp, 0700) per scan holds Trivy's cache (pulled layers), HOME and TMPDIR, and
 *   is removed afterwards; the vulnerability DB is linked in read-only from the mirror (`<db>/current/db`),
 *   so scans never download or modify it (`--skip-db-update`, `--skip-java-db-update`);
 * - a minimal environment: PATH, HOME, TMPDIR inside that directory, and registry credentials (when the API
 *   passes them for a private registry) as TRIVY_USERNAME / TRIVY_PASSWORD for that one process only.
 *   Nothing else is inherited (no proxies, no cloud credentials, no docker config);
 * - fixed arguments: the image is always pinned by digest and validated, so it can't be a flag;
 * - its own process group, killed on timeout, on output past the cap, and after it exits.
 *
 * DB updates download into a fresh directory and switch `<db>/current` over atomically, so scans that are
 * running keep the DB they started with.
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type RunLimits = { trivyBin: string; timeoutMs: number; maxOutputBytes: number; /** The tool's name in messages (default trivy; cosign runs through here too). */ label?: string };
export type RunOutcome =
  | { ok: true; stdout: string; durationMs: number }
  | { ok: false; failure: "trivy" | "timeout" | "output_limit" | "spawn"; message: string; durationMs: number };

const MAX_STDERR_BYTES = 16 * 1024;

/** The environment Trivy runs with: nothing inherited but PATH. Exported for tests. */
export function trivyEnv(dir: string, auth?: { username: string; password: string } | null): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: dir,
    TMPDIR: join(dir, "tmp"),
    TRIVY_NO_PROGRESS: "true",
    TRIVY_DISABLE_VEX_NOTICE: "true",
    ...(auth ? { TRIVY_USERNAME: auth.username, TRIVY_PASSWORD: auth.password } : {}),
  };
}

const COMMON = (cache: string) => ["--skip-db-update", "--skip-java-db-update", "--cache-dir", cache, "--quiet"];
const insecure = (image: string) => (/^(localhost|127\.0\.0\.1)(:\d+)?\//.test(image) ? ["--insecure"] : []);

/** argv for the vulnerability scan of an image. Exported for tests. */
export const vulnArgs = (image: string, cache: string, timeoutS: number) => ["image", "--format", "json", "--scanners", "vuln", ...COMMON(cache), "--timeout", `${timeoutS}s`, ...insecure(image), image];
/** argv for the CycloneDX SBOM of the same image (its layers are already in the scan's cache). */
export const sbomArgs = (image: string, cache: string, timeoutS: number) => ["image", "--format", "cyclonedx", "--scanners", "vuln", ...COMMON(cache), "--timeout", `${timeoutS}s`, ...insecure(image), image];
/** argv for matching a stored SBOM against the current DB (no image pull). */
export const sbomScanArgs = (path: string, cache: string, timeoutS: number) => ["sbom", "--format", "json", "--scanners", "vuln", ...COMMON(cache), "--timeout", `${timeoutS}s`, path];
/** argv for refreshing the DB mirror. */
export const dbUpdateArgs = (cache: string, repository: string | null) => ["image", "--download-db-only", "--cache-dir", cache, "--quiet", "--no-progress", ...(repository ? ["--db-repository", repository] : [])];

function killGroup(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** One Trivy process in its own group, with a deadline and an output cap. Secrets in `hide` are scrubbed from errors. */
export function runTrivy(args: string[], opts: RunLimits & { cwd: string; env: Record<string, string>; deadline: number; hide?: string[] }): Promise<RunOutcome> {
  const started = performance.now();
  const tool = opts.label ?? "trivy";
  const elapsed = () => Math.round(performance.now() - started);
  return new Promise<RunOutcome>((resolve) => {
    let child;
    try {
      child = spawn(opts.trivyBin, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ ok: false, failure: "spawn", message: `${tool} could not start: ${(err as Error).message}`, durationMs: elapsed() });
      return;
    }
    const out: Buffer[] = [];
    let outBytes = 0;
    const err: Buffer[] = [];
    let errBytes = 0;
    let verdict: "timeout" | "output_limit" | null = null;
    const stop = (why: "timeout" | "output_limit") => {
      if (verdict) return;
      verdict = why;
      killGroup(child.pid);
    };
    const timer = setTimeout(() => stop("timeout"), Math.max(1, opts.deadline - Date.now()));
    child.stdout!.on("data", (chunk: Buffer) => {
      if (verdict) return;
      outBytes += chunk.byteLength;
      if (outBytes > opts.maxOutputBytes) return stop("output_limit");
      out.push(chunk);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      if (errBytes >= MAX_STDERR_BYTES) return;
      err.push(chunk.subarray(0, MAX_STDERR_BYTES - errBytes));
      errBytes += Math.min(chunk.byteLength, MAX_STDERR_BYTES - errBytes);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, failure: "spawn", message: `${tool} could not start: ${e.message}`, durationMs: elapsed() });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      killGroup(child.pid);
      let stderr = Buffer.concat(err).toString("utf8").replaceAll(opts.cwd, "<scan>");
      for (const h of opts.hide ?? []) if (h) stderr = stderr.replaceAll(h, "<redacted>");
      stderr = stderr.trim().slice(-2000);
      if (verdict === "timeout") return resolve({ ok: false, failure: "timeout", message: `${tool} took longer than ${Math.round(opts.timeoutMs / 1000)}s and was stopped`, durationMs: elapsed() });
      if (verdict === "output_limit") return resolve({ ok: false, failure: "output_limit", message: `${tool} wrote more than ${opts.maxOutputBytes} bytes and was stopped`, durationMs: elapsed() });
      if (code !== 0) return resolve({ ok: false, failure: "trivy", message: stderr || `${tool} exited with ${code ?? signal}`, durationMs: elapsed() });
      resolve({ ok: true, stdout: Buffer.concat(out).toString("utf8"), durationMs: elapsed() });
    });
  });
}

// ---------------------------------------------------------------------------
// The DB mirror

export type DbMeta = { updatedAt: string | null; downloadedAt: string | null; nextUpdate: string | null };

/** The DB the scans use now (resolved, so a concurrent update can't swap it mid-scan); null before the first update. */
export async function currentDb(dbDir: string): Promise<string | null> {
  try {
    return await realpath(join(dbDir, "current", "db"));
  } catch {
    return null;
  }
}

export async function dbMeta(dbDir: string): Promise<DbMeta | null> {
  const db = await currentDb(dbDir);
  if (!db) return null;
  try {
    const m = JSON.parse(await readFile(join(db, "metadata.json"), "utf8")) as { UpdatedAt?: string; DownloadedAt?: string; NextUpdate?: string };
    return { updatedAt: m.UpdatedAt ?? null, downloadedAt: m.DownloadedAt ?? null, nextUpdate: m.NextUpdate ?? null };
  } catch {
    return { updatedAt: null, downloadedAt: null, nextUpdate: null };
  }
}

/** Download the DB into a new generation directory, then point `current` at it; older generations (but the previous one) go. */
export async function updateDb(cfg: RunLimits & { dbDir: string; dbRepository: string | null; dbTimeoutMs: number }): Promise<RunOutcome> {
  await mkdir(cfg.dbDir, { recursive: true });
  const gen = await mkdtemp(join(cfg.dbDir, "gen-"));
  await mkdir(join(gen, "tmp"), { recursive: true });
  const out = await runTrivy(dbUpdateArgs(gen, cfg.dbRepository), { ...cfg, timeoutMs: cfg.dbTimeoutMs, cwd: gen, env: trivyEnv(gen), deadline: Date.now() + cfg.dbTimeoutMs });
  if (!out.ok) {
    await rm(gen, { recursive: true, force: true });
    return out;
  }
  const previous = await realpath(join(cfg.dbDir, "current")).catch(() => null);
  const link = join(cfg.dbDir, `current.${process.pid}.${Date.now()}`);
  await symlink(gen, link);
  await rename(link, join(cfg.dbDir, "current"));
  for (const name of await readdir(cfg.dbDir)) {
    const path = join(cfg.dbDir, name);
    if (name.startsWith("gen-") && path !== gen && path !== previous) await rm(path, { recursive: true, force: true });
  }
  return out;
}

/** A private directory for one scan: cache with the current DB linked in, HOME, TMPDIR. */
export async function scanDir(tmpDir: string, db: string): Promise<{ dir: string; cache: string }> {
  const dir = await mkdtemp(join(tmpDir, "scan-"));
  await chmod(dir, 0o700);
  const cache = join(dir, "cache");
  await mkdir(cache, { recursive: true });
  await mkdir(join(dir, "tmp"), { recursive: true });
  await symlink(db, join(cache, "db"));
  return { dir, cache };
}

export { rm, writeFile };
