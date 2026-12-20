/**
 * One `helm template` (or `helm lint`) run, sandboxed as far as a process can be from inside its container:
 *
 * - a private directory (mkdtemp, 0700) holds the .tgz and values.yaml (0600), and is removed afterwards;
 *   the chart is never extracted by us (helm reads the archive itself);
 * - a minimal environment: PATH, HOME and helm's config/cache/data dirs inside that directory, so no repo
 *   config, registry credentials, plugins or kubeconfig are found; no proxy variables;
 * - fixed arguments (helmArgs): no --dependency-update, no repo or registry access, CRDs and tests skipped; helm
 *   template has no cluster, so `lookup` returns nothing;
 * - its own process group, killed on timeout, on output past the cap, and after it exits (stray children).
 *
 * The container adds the rest: no network egress, read-only root FS, tmpfs /tmp, CPU and memory limits.
 */
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type HelmInput = {
  /** template (default): render manifests. lint: `helm lint` the packaged chart with these values. */
  command?: "template" | "lint";
  archive: Uint8Array;
  release: { name: string; namespace: string };
  valuesYaml: string;
  capabilities: { kubeVersion?: string; apiVersions: string[] };
};

export type HelmLimits = { helmBin: string; tmpDir: string; timeoutMs: number; maxOutputBytes: number };

export type HelmOutcome =
  /** For lint, exit 1 with findings is still ok (stdout holds them); `exitCode` says which. */
  | { ok: true; stdout: string; durationMs: number; exitCode?: number; stderr?: string }
  | { ok: false; failure: "helm" | "timeout" | "output_limit" | "spawn"; message: string; durationMs: number };

const MAX_STDERR_BYTES = 16 * 1024;

/** The exact argv (after the binary). Exported for tests. */
export function helmArgs(input: HelmInput, paths: { chart: string; values: string }): string[] {
  if (input.command === "lint") {
    // No --with-subcharts (vendored subcharts are linted as part of rendering anyway), no --strict: warnings are reported, not failures.
    const lint = ["lint", paths.chart, "--namespace", input.release.namespace, "--values", paths.values];
    if (input.capabilities.kubeVersion) lint.push("--kube-version", input.capabilities.kubeVersion);
    return lint;
  }
  const args = ["template", input.release.name, paths.chart, "--namespace", input.release.namespace, "--values", paths.values, "--include-crds=false", "--skip-tests"];
  if (input.capabilities.kubeVersion) args.push("--kube-version", input.capabilities.kubeVersion);
  for (const v of input.capabilities.apiVersions) args.push("--api-versions", v);
  return args;
}

/** The environment helm runs with: nothing inherited but PATH. Exported for tests. */
export function helmEnv(dir: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: dir,
    HELM_CACHE_HOME: join(dir, ".cache"),
    HELM_CONFIG_HOME: join(dir, ".config"),
    HELM_DATA_HOME: join(dir, ".data"),
    HELM_PLUGINS: join(dir, ".plugins"),
    HELM_REPOSITORY_CONFIG: join(dir, ".config", "repositories.yaml"),
    HELM_REPOSITORY_CACHE: join(dir, ".cache", "repository"),
    HELM_REGISTRY_CONFIG: join(dir, ".config", "registry.json"),
    KUBECONFIG: join(dir, ".kube", "config"),
  };
}

function killGroup(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

export async function runHelm(input: HelmInput, limits: HelmLimits): Promise<HelmOutcome> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const dir = await mkdtemp(join(limits.tmpDir, "render-"));
  try {
    await chmod(dir, 0o700);
    const chart = join(dir, "chart.tgz");
    const values = join(dir, "values.yaml");
    await writeFile(chart, input.archive, { mode: 0o600 });
    await writeFile(values, input.valuesYaml, { mode: 0o600 });

    return await new Promise<HelmOutcome>((resolve) => {
      let child;
      try {
        child = spawn(limits.helmBin, helmArgs(input, { chart, values }), { cwd: dir, env: helmEnv(dir), detached: true, stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        resolve({ ok: false, failure: "spawn", message: `helm could not start: ${(err as Error).message}`, durationMs: elapsed() });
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
      const timer = setTimeout(() => stop("timeout"), limits.timeoutMs);

      child.stdout!.on("data", (chunk: Buffer) => {
        if (verdict) return;
        outBytes += chunk.byteLength;
        if (outBytes > limits.maxOutputBytes) return stop("output_limit");
        out.push(chunk);
      });
      child.stderr!.on("data", (chunk: Buffer) => {
        if (errBytes >= MAX_STDERR_BYTES) return;
        err.push(chunk.subarray(0, MAX_STDERR_BYTES - errBytes));
        errBytes += Math.min(chunk.byteLength, MAX_STDERR_BYTES - errBytes);
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        resolve({ ok: false, failure: "spawn", message: `helm could not start: ${e.message}`, durationMs: elapsed() });
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        // Anything helm left running in its group goes too.
        killGroup(child.pid);
        const stderr = Buffer.concat(err).toString("utf8").replaceAll(dir, "<render>").trim();
        const name = `helm ${input.command ?? "template"}`;
        if (verdict === "timeout") return resolve({ ok: false, failure: "timeout", message: `${name} took longer than ${Math.round(limits.timeoutMs / 1000)}s and was stopped`, durationMs: elapsed() });
        if (verdict === "output_limit") return resolve({ ok: false, failure: "output_limit", message: `${name} wrote more than ${limits.maxOutputBytes} bytes and was stopped`, durationMs: elapsed() });
        // helm lint exits 1 when it found errors: those are findings (on stdout), not a failed run.
        if (input.command === "lint" && code === 1 && /^\[ERROR\]/m.test(Buffer.concat(out).toString("utf8"))) {
          return resolve({ ok: true, stdout: Buffer.concat(out).toString("utf8").replaceAll(dir, "<render>"), stderr, durationMs: elapsed(), exitCode: 1 });
        }
        if (code !== 0) return resolve({ ok: false, failure: "helm", message: stderr || `helm exited with ${code ?? signal}`, durationMs: elapsed() });
        const stdout = Buffer.concat(out).toString("utf8");
        resolve({ ok: true, stdout: input.command === "lint" ? stdout.replaceAll(dir, "<render>") : stdout, stderr, durationMs: elapsed(), exitCode: 0 });
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
