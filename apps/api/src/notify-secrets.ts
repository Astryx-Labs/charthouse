import { readFile } from "node:fs/promises";
import { join } from "node:path";

const SECRET_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/**
 * Resolve a notification channel's secretRef: `url` (the Slack or webhook URL,
 * itself a credential) and optional `secret` (the HMAC key for generic
 * webhooks) from a Kubernetes/SOPS secret mounted at <dir>/<ref>/. Outside
 * production NOTIFY_URL_<REF> / NOTIFY_SECRET_<REF> (upper case,
 * non-alphanumerics as _) also work. Never from the database.
 */
export function notifySecretResolver(dir: string, opts: { env?: Record<string, string | undefined>; allowEnv?: boolean } = {}) {
  const env = opts.env ?? process.env;
  return async (ref: string): Promise<{ url: string; secret: string | null } | null> => {
    if (!SECRET_NAME.test(ref) || ref.includes("..")) return null;
    const read = async (key: "url" | "secret") => {
      try {
        const v = (await readFile(join(dir, ref, key), "utf8")).trim();
        if (v) return v;
      } catch {
        // not mounted
      }
      return opts.allowEnv ? env[`NOTIFY_${key.toUpperCase()}_${ref.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`]?.trim() || null : null;
    };
    const [url, secret] = await Promise.all([read("url"), read("secret")]);
    return url ? { url, secret } : null;
  };
}
