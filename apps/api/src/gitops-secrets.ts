import { readFile } from "node:fs/promises";
import { join } from "node:path";

const SECRET_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/**
 * Resolve a GitOps repo's credentialsRef to its token. The token lives in a
 * Kubernetes/SOPS secret mounted at <dir>/<ref>/token; for local development
 * GITOPS_TOKEN_<REF> (upper case, non-alphanumerics as _) also works. Never
 * from the database.
 */
export function tokenResolver(dir: string, env: Record<string, string | undefined> = process.env) {
  return async (ref: string): Promise<string | null> => {
    if (!SECRET_NAME.test(ref) || ref.includes("..")) return null;
    try {
      const token = (await readFile(join(dir, ref, "token"), "utf8")).trim();
      if (token) return token;
    } catch {
      // not mounted: try the environment
    }
    return env[`GITOPS_TOKEN_${ref.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`]?.trim() || null;
  };
}

/**
 * Registry push credentials for a credentialsRef: <dir>/<ref>/username and
 * <dir>/<ref>/password from a mounted secret, or OCI_USERNAME_<REF> /
 * OCI_PASSWORD_<REF> for local development. Never from the database.
 */
export function registryCredentialResolver(dir: string, env: Record<string, string | undefined> = process.env) {
  return async (ref: string): Promise<{ username: string; password: string } | null> => {
    if (!SECRET_NAME.test(ref) || ref.includes("..")) return null;
    const read = async (key: string) => {
      try {
        return (await readFile(join(dir, ref, key), "utf8")).trim();
      } catch {
        return env[`OCI_${key.toUpperCase()}_${ref.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`]?.trim() ?? "";
      }
    };
    const [username, password] = await Promise.all([read("username"), read("password")]);
    return username && password ? { username, password } : null;
  };
}
