import { readFile } from "node:fs/promises";
import { join } from "node:path";

const SECRET_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const SECRET_KEY = /^[A-Za-z0-9._-]{1,253}$/;

/** Secret values are small (a service account key is ~2.5 KiB; a CA bundle a few KiB). */
const MAX_SECRET_BYTES = 64 * 1024;

const envName = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "_");

export type SecretReaderOptions = {
  /** Environment fallback prefix: <PREFIX>_<KEY>_<REF>. */
  envPrefix?: string;
  /** Read the environment fallback at all (source secrets: development only). */
  allowEnv?: boolean;
};

/**
 * Read one key of a registry secret: <dir>/<ref>/<key> from a mounted
 * Kubernetes/SOPS secret, or OCI_<KEY>_<REF> (upper case, non-alphanumerics
 * as _; e.g. OCI_KEY_JSON_GAR_PULL) for local development. Never from the
 * database. Feeds registryCredentialSource and registryCredentialCheck
 * (@charthouse/domain), which also read the optional `hosts` and `orgs` keys
 * binding the secret to registry hosts and organizations.
 *
 * The same reader serves chart source secrets (private Helm repos, Git source
 * tokens: <SOURCE_SECRETS_DIR>/<ref>/<key>, SOURCE_<KEY>_<REF> outside
 * production), checked by packages/domain/src/source-credentials.ts.
 */
export function registrySecretReader(dir: string, env: Record<string, string | undefined> = process.env, opts: SecretReaderOptions = {}) {
  const prefix = opts.envPrefix ?? "OCI";
  const allowEnv = opts.allowEnv ?? true;
  return async (ref: string, key: string): Promise<string | null> => {
    if (!SECRET_NAME.test(ref) || ref.includes("..") || !SECRET_KEY.test(key) || key.includes("..")) return null;
    try {
      const text = await readFile(join(dir, ref, key), "utf8");
      if (text.length <= MAX_SECRET_BYTES && text.trim()) return text.trim();
    } catch {
      // not mounted: try the environment
    }
    if (!allowEnv) return null;
    return env[`${prefix}_${envName(key)}_${envName(ref)}`]?.trim() || null;
  };
}

/** Chart source secrets (private Helm repos, Git tokens): <dir>/<ref>/<key>; SOURCE_<KEY>_<REF> only outside production. */
export function sourceSecretReader(dir: string, env: Record<string, string | undefined> = process.env) {
  return registrySecretReader(dir, env, { envPrefix: "SOURCE", allowEnv: env.NODE_ENV !== "production" });
}
