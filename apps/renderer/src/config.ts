import { z } from "zod";

/** Limits and settings. Defaults are what deploy/charthouse/renderer.yaml runs with. */
const Env = z.object({
  PORT: z.coerce.number().int().positive().default(8090),
  HOST: z.string().default("0.0.0.0"),
  /** Shared with the API (a mounted secret). Every /render needs `Authorization: Bearer <token>`. */
  RENDERER_TOKEN: z.string().min(32, "RENDERER_TOKEN must be at least 32 characters"),
  /** The helm binary. Tests point this at a fake. */
  HELM_BIN: z.string().default("helm"),
  /** Where private per-render directories are made: the pod's tmpfs (emptyDir, medium Memory). */
  RENDER_TMP_DIR: z.string().default("/tmp"),
  /** Wall-clock limit per render; the process group is killed past it. */
  RENDER_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  /** helm's stdout past this is a failed render (and the process group is killed). */
  RENDER_MAX_OUTPUT_BYTES: z.coerce.number().int().positive().default(16 * 1024 * 1024),
  /** How much of the rendered YAML is returned (manifests are always listed in full). */
  RENDER_MAX_YAML_BYTES: z.coerce.number().int().positive().default(2 * 1024 * 1024),
  /** The packaged chart, as uploaded (matches the API's archive import cap). */
  RENDER_MAX_ARCHIVE_BYTES: z.coerce.number().int().positive().default(20 * 1024 * 1024),
  RENDER_MAX_VALUES_BYTES: z.coerce.number().int().positive().default(1024 * 1024),
  /** helm processes at once; more requests wait in a queue of RENDER_QUEUE, past which they're refused (503). */
  RENDER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  RENDER_QUEUE: z.coerce.number().int().min(0).default(16),
});

export type RendererConfig = {
  token: string;
  helmBin: string;
  tmpDir: string;
  timeoutMs: number;
  maxOutputBytes: number;
  maxYamlBytes: number;
  maxArchiveBytes: number;
  maxValuesBytes: number;
  concurrency: number;
  queue: number;
};

export function loadConfig(source: Record<string, string | undefined> = process.env): RendererConfig & { port: number; host: string } {
  const parsed = Env.safeParse(source);
  if (!parsed.success) throw new Error(`Invalid environment:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  const e = parsed.data;
  return {
    port: e.PORT,
    host: e.HOST,
    token: e.RENDERER_TOKEN,
    helmBin: e.HELM_BIN,
    tmpDir: e.RENDER_TMP_DIR,
    timeoutMs: e.RENDER_TIMEOUT_MS,
    maxOutputBytes: e.RENDER_MAX_OUTPUT_BYTES,
    maxYamlBytes: e.RENDER_MAX_YAML_BYTES,
    maxArchiveBytes: e.RENDER_MAX_ARCHIVE_BYTES,
    maxValuesBytes: e.RENDER_MAX_VALUES_BYTES,
    concurrency: e.RENDER_CONCURRENCY,
    queue: e.RENDER_QUEUE,
  };
}
