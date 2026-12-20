import { z } from "zod";

/** Limits and settings. Defaults are what deploy/charthouse/scanner.yaml runs with. */
const Env = z.object({
  PORT: z.coerce.number().int().positive().default(8091),
  HOST: z.string().default("0.0.0.0"),
  /** Shared with the API (a mounted secret). Every request but /health needs `Authorization: Bearer <token>`. */
  SCANNER_TOKEN: z.string().min(32, "SCANNER_TOKEN must be at least 32 characters"),
  /** The trivy binary. Tests point this at a fake; it is never downloaded by Charthouse. */
  TRIVY_BIN: z.string().default("trivy"),
  /** Where the mirrored Trivy DB lives (a PVC or emptyDir): `POST /db/update` refreshes it, scans only read it. */
  SCANNER_DB_DIR: z.string().default("/var/lib/charthouse-scanner"),
  /** Air-gapped installs: an internal OCI copy of the Trivy DB (passed as --db-repository). */
  TRIVY_DB_REPOSITORY: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/).optional(),
  /** Private per-scan directories (layers pulled for one scan, removed afterwards). */
  SCAN_TMP_DIR: z.string().default("/tmp"),
  /** Wall-clock limit per scan (both Trivy runs); the process group is killed past it. */
  SCAN_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  /** Wall-clock limit for a DB download. */
  DB_UPDATE_TIMEOUT_MS: z.coerce.number().int().positive().default(900_000),
  /** Trivy's stdout past this is a failed scan (and the process group is killed). */
  SCAN_MAX_OUTPUT_BYTES: z.coerce.number().int().positive().default(32 * 1024 * 1024),
  /** How much of the CycloneDX SBOM is returned; larger ones are dropped (findings still come back). */
  SCAN_MAX_SBOM_BYTES: z.coerce.number().int().positive().default(8 * 1024 * 1024),
  /** Trivy processes at once; more requests wait in a queue of SCAN_QUEUE, past which they're refused (503). */
  SCAN_CONCURRENCY: z.coerce.number().int().positive().default(2),
  SCAN_QUEUE: z.coerce.number().int().min(0).default(16),
  /** The cosign binary (signature verification, POST /verify). Tests point this at a fake; never downloaded at runtime. */
  COSIGN_BIN: z.string().default("cosign"),
  /** Where `cosign initialize` mirrors the Sigstore TUF trust root from (default: the public Sigstore TUF CDN); an internal mirror for air-gapped installs. */
  SIGSTORE_TUF_MIRROR: z.url().optional(),
  /** The TUF root.json to start from (with a private mirror); default: the one cosign embeds. */
  SIGSTORE_TUF_ROOT: z.string().optional(),
  /** Wall-clock limit per verification (every cosign run for one digest). */
  VERIFY_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
});

export type ScannerConfig = {
  token: string;
  trivyBin: string;
  dbDir: string;
  dbRepository: string | null;
  tmpDir: string;
  timeoutMs: number;
  dbTimeoutMs: number;
  maxOutputBytes: number;
  maxSbomBytes: number;
  concurrency: number;
  queue: number;
  cosignBin?: string;
  tufMirror?: string | null;
  tufRootFile?: string | null;
  verifyTimeoutMs?: number;
};

export function loadConfig(source: Record<string, string | undefined> = process.env): ScannerConfig & { port: number; host: string } {
  const parsed = Env.safeParse(source);
  if (!parsed.success) throw new Error(`Invalid environment:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  const e = parsed.data;
  return {
    port: e.PORT,
    host: e.HOST,
    token: e.SCANNER_TOKEN,
    trivyBin: e.TRIVY_BIN,
    dbDir: e.SCANNER_DB_DIR,
    dbRepository: e.TRIVY_DB_REPOSITORY ?? null,
    tmpDir: e.SCAN_TMP_DIR,
    timeoutMs: e.SCAN_TIMEOUT_MS,
    dbTimeoutMs: e.DB_UPDATE_TIMEOUT_MS,
    maxOutputBytes: e.SCAN_MAX_OUTPUT_BYTES,
    maxSbomBytes: e.SCAN_MAX_SBOM_BYTES,
    concurrency: e.SCAN_CONCURRENCY,
    queue: e.SCAN_QUEUE,
    cosignBin: e.COSIGN_BIN,
    tufMirror: e.SIGSTORE_TUF_MIRROR ?? null,
    tufRootFile: e.SIGSTORE_TUF_ROOT ?? null,
    verifyTimeoutMs: e.VERIFY_TIMEOUT_MS,
  };
}
