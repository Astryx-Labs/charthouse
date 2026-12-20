/**
 * Provider-aware registry credentials: turn a registry connection into the
 * username/password the Docker/OCI token flow takes.
 *
 * Secrets are read through `readSecret(ref, key)`: the API reads files of a
 * mounted Kubernetes/SOPS secret (<OCI_SECRETS_DIR>/<ref>/<key>). Nothing here
 * touches the database, and nothing secret is logged or returned in errors.
 *
 * - username + password: generic, ghcr, chainguard, dockerhub, harbor, quay, acr
 * - gar: key.json (service account key, username `_json_key`) or access_token (`oauth2accesstoken`)
 * - ecr: access_key_id + secret_access_key (+ session_token) exchanged via
 *   GetAuthorizationToken (SigV4), cached until 5 minutes before expiry
 *
 * Every secret may also carry `hosts` and `orgs` (registry-binding.ts): the
 * registry hosts its credentials may be sent to (default: the provider's
 * well-known hosts; none for generic/harbor) and the organizations that may
 * use it (default: any). Both are checked before anything is read or exchanged.
 */
import { isRegistryProvider, parseEcrHost, ECR_REGION } from "@charthouse/core/registry";
import { signRequest } from "@charthouse/core/sigv4";

import { DomainError } from "./errors";
import { assertOrgAllowed, assertRegistryHost, parseBindingList, type CredentialBinding } from "./registry-binding";
import { MAX_RESPONSE_BYTES, TIMEOUT_MS, type RegistryConnection, type RegistryCredentials } from "./registry-client";

export type RegistryCredentialSourceDeps = {
  /** The value of `key` in the secret named `ref` (trimmed), or null when absent. */
  readSecret: (ref: string, key: string) => Promise<string | null>;
  fetch?: typeof fetch;
  now?: () => Date;
  /** An organization's slug (for `orgs` entries that name slugs rather than ids). */
  orgSlug?: (orgId: string) => Promise<string | null>;
};

export type RegistryCredentialSource = (conn: RegistryConnection) => Promise<RegistryCredentials>;

/** The secret's `hosts` and `orgs` keys. */
async function readBinding(readSecret: RegistryCredentialSourceDeps["readSecret"], ref: string): Promise<CredentialBinding> {
  const [hosts, orgs] = await Promise.all([readSecret(ref, "hosts"), readSecret(ref, "orgs")]);
  return { hosts: parseBindingList(hosts), orgs: parseBindingList(orgs) };
}

/**
 * Check a connection's credentialsRef without reading the credentials: the
 * organization may use the secret (NOT_FOUND otherwise) and the registry host
 * is one the secret allows (INVALID_CHART, on credentialsRef). For creating a
 * registry; the credential source repeats the check on every use.
 */
export function registryCredentialCheck(deps: Pick<RegistryCredentialSourceDeps, "readSecret" | "orgSlug">): (conn: RegistryConnection) => Promise<void> {
  return async (conn) => {
    const ref = conn.credentialsRef;
    if (!ref) return;
    const binding = await readBinding(deps.readSecret, ref);
    await assertOrgAllowed(ref, binding, conn.organizationId, deps.orgSlug);
    assertRegistryHost(ref, binding, conn.provider, conn.host, true);
  };
}

const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

const missing = (ref: string, keys: string) => new DomainError("SOURCE_UNREACHABLE", `Secret ${ref} has no ${keys}`);

/** The AWS region of an ECR connection: options.region, else the host. */
export function ecrRegion(conn: RegistryConnection): string {
  const fromOptions = typeof conn.options.region === "string" ? conn.options.region : null;
  const region = fromOptions ?? parseEcrHost(conn.host)?.region ?? null;
  if (!region || !ECR_REGION.test(region)) throw new DomainError("INVALID_CHART", `ECR registry ${conn.host}: set options.region (e.g. eu-west-1)`, { problems: [{ field: "options.region", message: "AWS region" }] });
  return region;
}

export function registryCredentialSource(deps: RegistryCredentialSourceDeps): RegistryCredentialSource {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const ecrCache = new Map<string, { creds: { username: string; password: string }; expires: number }>();

  async function userPass(ref: string) {
    const [username, password] = await Promise.all([deps.readSecret(ref, "username"), deps.readSecret(ref, "password")]);
    if (!username || !password) throw missing(ref, "username and password");
    return { username, password };
  }

  async function gar(ref: string) {
    const key = await deps.readSecret(ref, "key.json");
    if (key) {
      try {
        const parsed = JSON.parse(key) as { type?: string; client_email?: string };
        if (parsed.type !== "service_account" || !parsed.client_email) throw new Error("not a key");
      } catch {
        throw new DomainError("SOURCE_UNREACHABLE", `Secret ${ref}: key.json is not a service account key`);
      }
      return { username: "_json_key", password: key };
    }
    const token = await deps.readSecret(ref, "access_token");
    if (token) return { username: "oauth2accesstoken", password: token };
    throw missing(ref, "key.json or access_token");
  }

  async function ecr(conn: RegistryConnection, ref: string) {
    const region = ecrRegion(conn);
    const cacheKey = `${conn.host}|${ref}|${region}`;
    const cached = ecrCache.get(cacheKey);
    if (cached && cached.expires > now().getTime()) return cached.creds;

    const [accessKeyId, secretAccessKey, sessionToken] = await Promise.all([deps.readSecret(ref, "access_key_id"), deps.readSecret(ref, "secret_access_key"), deps.readSecret(ref, "session_token")]);
    if (!accessKeyId || !secretAccessKey) throw missing(ref, "access_key_id and secret_access_key");

    const url = `https://api.ecr.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}/`;
    const body = "{}";
    const headers = await signRequest(
      { method: "POST", url, headers: { "Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": "AmazonEC2ContainerRegistry_V20150921.GetAuthorizationToken" }, body },
      { accessKeyId, secretAccessKey, sessionToken: sessionToken ?? undefined },
      { region, service: "ecr", now: now() },
    );
    const res = await doFetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((err: Error) => {
      throw new DomainError("SOURCE_UNREACHABLE", `ECR GetAuthorizationToken (${region}): ${err.message}`);
    });
    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new DomainError("SOURCE_UNREACHABLE", "ECR response too large");
    if (!res.ok) {
      let detail = "";
      try {
        const err = JSON.parse(text) as { __type?: string; message?: string; Message?: string };
        detail = [err.__type?.split("#").pop(), err.message ?? err.Message].filter(Boolean).join(": ");
      } catch {
        // not JSON
      }
      throw new DomainError("SOURCE_UNREACHABLE", `ECR GetAuthorizationToken (${region}): ${res.status}${detail ? ` ${detail.slice(0, 300)}` : ""}`);
    }
    const data = (JSON.parse(text) as { authorizationData?: { authorizationToken?: string; expiresAt?: number | string }[] }).authorizationData?.[0];
    const decoded = data?.authorizationToken ? Buffer.from(data.authorizationToken, "base64").toString("utf8") : "";
    const sep = decoded.indexOf(":");
    if (sep < 1) throw new DomainError("SOURCE_UNREACHABLE", "ECR returned no authorization token");
    const creds = { username: decoded.slice(0, sep), password: decoded.slice(sep + 1) };
    // expiresAt is epoch seconds in the JSON protocol; tolerate an ISO string.
    const expiresAt = typeof data!.expiresAt === "number" ? data!.expiresAt * 1000 : data!.expiresAt ? Date.parse(data!.expiresAt) : now().getTime() + 12 * 3600 * 1000;
    ecrCache.set(cacheKey, { creds, expires: expiresAt - EXPIRY_MARGIN_MS });
    return creds;
  }

  return async (conn) => {
    const ref = conn.credentialsRef;
    if (!ref) return null;
    // Org and host binding first: nothing is read or exchanged for a host or organization the secret doesn't allow.
    const binding = await readBinding(deps.readSecret, ref);
    await assertOrgAllowed(ref, binding, conn.organizationId, deps.orgSlug);
    assertRegistryHost(ref, binding, conn.provider, conn.host);
    const provider = isRegistryProvider(conn.provider) ? conn.provider : "generic";
    const creds = provider === "gar" ? await gar(ref) : provider === "ecr" ? await ecr(conn, ref) : await userPass(ref);
    return { ...creds, hosts: binding.hosts };
  };
}
