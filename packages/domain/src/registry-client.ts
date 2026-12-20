/**
 * OCI distribution client shared by chart publishing (oci.ts) and image
 * watches: the registry token handshake, tag listing, digest resolution.
 *
 * Credentials come from a `RegistryCredentialSource`: given a registry
 * connection, it returns username/password for the Docker/OCI token flow (or
 * null for anonymous). Providers differ only there: a static token from a
 * secret (GHCR, Chainguard, Docker Hub, Harbor, Quay, ACR service principal),
 * a service-account key (GAR, `_json_key`), or an exchange (ECR's
 * GetAuthorizationToken). See registry-auth.ts.
 *
 * HTTPS only, except a registry on localhost (development). Every request
 * times out and responses are size-capped. The default fetch is safeFetch
 * (safe-fetch.ts): registry, token realm and redirect hosts must resolve to
 * public addresses unless allow-listed (CHARTHOUSE_FETCH_ALLOW_PRIVATE), and
 * localhost is reachable only outside production.
 *
 * Credentials only go where their secret allows (registry-binding.ts): Basic
 * to the registry host, or to a token realm on the registry host / the
 * provider's token service / a host the secret lists. Redirects are followed
 * here, not by fetch, and an Authorization header never follows a hop to
 * another origin.
 */
import { DomainError } from "./errors";
import { safeFetch } from "./safe-fetch";
import { realmHostAllowed, registryHostAllowed } from "./registry-binding";

export const TIMEOUT_MS = 30_000;
export const MAX_RESPONSE_BYTES = 1024 * 1024;
export const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "host.docker.internal"]);

/**
 * Username/password for the Docker/OCI token flow (null: anonymous). `hosts`
 * is the secret's allowed-hosts list (null or absent: the provider's
 * well-known hosts); the client checks it before sending anything.
 */
export type RegistryCredentials = { username: string; password: string; hosts?: readonly string[] | null } | null;

/** A registry connection as the client needs it. */
export type RegistryConnection = {
  host: string;
  plainHttp: boolean;
  provider: string;
  credentialsRef: string | null;
  options: Record<string, unknown>;
  /** The organization the registry row belongs to (for a secret's `orgs` key). */
  organizationId?: string | null;
};

export type RegistryClientDeps = {
  /** Credentials for a connection (null: anonymous). */
  credentials: (conn: RegistryConnection) => Promise<RegistryCredentials>;
  fetch?: typeof fetch;
};

export type Client = {
  base: string;
  /** `redirect: "manual"` returns 3xx responses to the caller (oci-import.ts follows them itself, https only, with a cap). */
  call: (method: string, path: string, init?: { body?: Uint8Array | string; headers?: Record<string, string>; absolute?: string; redirect?: "follow" | "manual" }) => Promise<Response>;
};

export const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const MAX_REDIRECTS = 5;

export type GuardedInit = { method?: string; headers?: Record<string, string>; body?: Uint8Array | string; auth?: string | null; redirect?: "follow" | "manual" };

/**
 * fetch with redirects followed here (at most MAX_REDIRECTS): http(s) only,
 * no downgrade to plain HTTP (except a localhost registry staying on its own
 * origin), and `auth` sent only while the request is on the origin of `url`.
 * With `redirect: "manual"` the first response is returned as is.
 */
export async function fetchGuarded(doFetch: typeof fetch, url: string | URL, init: GuardedInit, what: string): Promise<Response> {
  let current = new URL(url);
  if (current.protocol !== "https:" && current.protocol !== "http:") throw new DomainError("SOURCE_UNREACHABLE", `${what}: only http(s) URLs`);
  const authOrigin = current.origin;
  let method = init.method ?? "GET";
  let body = init.body;
  for (let hop = 0; ; hop++) {
    const sameOrigin = current.origin === authOrigin;
    let res: Response;
    try {
      res = await doFetch(current.toString(), {
        method,
        headers: { "User-Agent": "charthouse", ...(init.auth && sameOrigin ? { Authorization: init.auth } : {}), ...init.headers },
        body: body as BodyInit | undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new DomainError("SOURCE_UNREACHABLE", `${what}: ${(err as Error).message}`);
    }
    if (init.redirect === "manual" || !REDIRECT_STATUSES.has(res.status)) return res;
    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) throw new DomainError("SOURCE_UNREACHABLE", `${what}: more than ${MAX_REDIRECTS} redirects`);
    const location = res.headers.get("location");
    if (!location) throw new DomainError("SOURCE_UNREACHABLE", `${what}: redirect without a location`);
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new DomainError("SOURCE_UNREACHABLE", `${what}: invalid redirect location`);
    }
    if (next.protocol !== "https:" && next.protocol !== "http:") throw new DomainError("SOURCE_UNREACHABLE", `${what}: redirect to a non-HTTP URL; refusing`);
    if (next.protocol === "http:" && !(next.origin === authOrigin && LOCAL_HOSTS.has(next.hostname))) throw new DomainError("SOURCE_UNREACHABLE", `${what}: redirect to a non-HTTPS URL; refusing`);
    // 303, and 301/302 after a POST, continue as a GET without a body (as fetch does).
    if ((res.status === 303 && method !== "HEAD") || ((res.status === 301 || res.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
    }
    current = next;
  }
}

const basicOf = (creds: NonNullable<RegistryCredentials>) => `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString("base64")}`;

/** Refuse to send these credentials to the registry host unless their secret allows it (checked again at every use). */
export function assertCredentialHost(reg: { host: string; provider?: string }, creds: NonNullable<RegistryCredentials>): void {
  if (!registryHostAllowed(reg.host, creds.hosts, reg.provider ?? "generic")) {
    throw new DomainError("SOURCE_UNREACHABLE", `Registry ${reg.host}: these credentials aren't allowed for this host (see the secret's hosts key); refusing to send them`);
  }
}

/**
 * The token realm of a Bearer challenge, checked: https (http only for a
 * localhost realm of a localhost registry), and when credentials will be sent,
 * a host they're allowed for (the registry, the provider's token service, or
 * the secret's hosts).
 */
export function checkedRealm(reg: { host: string; plainHttp: boolean; provider?: string }, challenge: string, creds: RegistryCredentials): { realm: URL; service: string | null } {
  const params = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
  if (!params.realm || !/^https?:\/\//.test(params.realm)) throw new DomainError("SOURCE_UNREACHABLE", `Registry ${reg.host}: unsupported auth challenge`);
  let realm: URL;
  try {
    realm = new URL(params.realm);
  } catch {
    throw new DomainError("SOURCE_UNREACHABLE", `Registry ${reg.host}: unsupported auth challenge`);
  }
  if (realm.protocol !== "https:" && !(reg.plainHttp && LOCAL_HOSTS.has(realm.hostname))) throw new DomainError("SOURCE_UNREACHABLE", "Registry token realm must be https");
  if (creds) {
    assertCredentialHost(reg, creds);
    if (!realmHostAllowed(realm.host, reg.host, creds.hosts, reg.provider ?? "generic")) {
      throw new DomainError("SOURCE_UNREACHABLE", `Registry ${reg.host} sent its token request to ${realm.host}, which these credentials aren't allowed for; refusing to send them (list it in the secret's hosts key if it is the registry's token service)`);
    }
  }
  return { realm, service: params.service ?? null };
}

/** A client for one repository on a registry, with the scope it needs. */
export function client(reg: { host: string; plainHttp: boolean; provider?: string }, repository: string, creds: RegistryCredentials, doFetch: typeof fetch, scope: "pull" | "pull,push" = "pull,push"): Client {
  const base = `${reg.plainHttp ? "http" : "https"}://${reg.host}`;
  const baseOrigin = new URL(base).origin;
  let auth: string | null = null;

  async function send(method: string, url: string, init: { body?: Uint8Array | string; headers?: Record<string, string>; redirect?: "follow" | "manual" }) {
    // The registry's Authorization only ever goes to its own origin.
    const sameOrigin = new URL(url).origin === baseOrigin;
    return fetchGuarded(doFetch, url, { method, headers: init.headers, body: init.body, auth: sameOrigin ? auth : null, redirect: init.redirect ?? "follow" }, `Registry ${reg.host}`);
  }

  /** Docker/OCI token auth: follow the 401 challenge once (Bearer via the realm, or Basic). */
  async function authenticate(challenge: string) {
    const kind = challenge.split(" ")[0]!.toLowerCase();
    if (kind === "basic") {
      if (!creds) throw new DomainError("SOURCE_UNREACHABLE", `Registry ${reg.host} needs credentials: set credentialsRef`);
      assertCredentialHost(reg, creds);
      auth = basicOf(creds);
      return;
    }
    const { realm, service } = checkedRealm(reg, challenge, creds);
    if (service) realm.searchParams.set("service", service);
    realm.searchParams.set("scope", `repository:${repository}:${scope}`);
    const res = await fetchGuarded(doFetch, realm, { auth: creds ? basicOf(creds) : null }, "Registry token service");
    const text = await res.text();
    if (!res.ok || text.length > MAX_RESPONSE_BYTES) throw new DomainError("SOURCE_UNREACHABLE", `Registry token service: ${res.status}${creds ? "" : " (no credentials configured)"}`);
    const body = JSON.parse(text) as { token?: string; access_token?: string };
    const token = body.token ?? body.access_token;
    if (!token) throw new DomainError("SOURCE_UNREACHABLE", "Registry token service returned no token");
    auth = `Bearer ${token}`;
  }

  return {
    base,
    async call(method, path, init = {}) {
      const url = init.absolute ?? `${base}${path}`;
      let res = await send(method, url, init);
      if (res.status === 401 && !auth) {
        await authenticate(res.headers.get("www-authenticate") ?? "");
        res = await send(method, url, init);
      }
      return res;
    },
  };
}

async function readCapped(res: Response, cap = MAX_RESPONSE_BYTES): Promise<string> {
  const text = await res.text();
  if (text.length > cap) throw new DomainError("SOURCE_UNREACHABLE", "Registry response too large");
  return text;
}

/**
 * Read a response body, stopping as soon as it passes `cap` bytes (a declared
 * Content-Length over the cap is refused before reading). `tooLarge` is the
 * error to throw.
 */
export async function readBytesCapped(res: Response, cap: number, tooLarge: () => Error): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof DomainError) throw err;
    throw new DomainError("SOURCE_UNREACHABLE", `Reading the registry response: ${(err as Error).message}`);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export function denied(res: Response, what: string): never {
  if (res.status === 401 || res.status === 403) throw new DomainError("SOURCE_UNREACHABLE", `${what}: not allowed (${res.status}). Check the registry credentials and their pull rights.`);
  if (res.status === 404) throw new DomainError("NOT_FOUND", `${what}: not found`);
  throw new DomainError("SOURCE_UNREACHABLE", `${what}: ${res.status}`);
}

/** Repository paths are lowercase OCI names: a/b/c with [a-z0-9._-] segments. */
export function assertRepository(repository: string) {
  if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(repository) || repository.length > 255) {
    throw new DomainError("INVALID_CHART", `Not an image repository path: ${repository}`, { problems: [{ field: "repository", message: "lowercase a/b/c" }] });
  }
}

/** Every tag of a repository (paginated with `n`/`last`; capped at 10,000). */
export async function listTags(conn: RegistryConnection, deps: RegistryClientDeps, repository: string): Promise<string[]> {
  assertRepository(repository);
  const c = client(conn, repository, await deps.credentials(conn), deps.fetch ?? safeFetch, "pull");
  const tags: string[] = [];
  let last: string | null = null;
  for (let page = 0; page < 100; page++) {
    const q = new URLSearchParams({ n: "1000", ...(last ? { last } : {}) });
    const res = await c.call("GET", `/v2/${repository}/tags/list?${q}`);
    if (!res.ok) denied(res, `Listing tags of ${conn.host}/${repository}`);
    const body = JSON.parse(await readCapped(res, 4 * MAX_RESPONSE_BYTES)) as { tags?: string[] | null };
    const batch = body.tags ?? [];
    tags.push(...batch);
    const link = res.headers.get("link");
    if (!link || batch.length === 0 || tags.length >= 10_000) break;
    last = batch[batch.length - 1]!;
  }
  return [...new Set(tags)];
}

/** The digest a tag points at now (the index digest for multi-arch images: what you'd pin). Null when the tag doesn't exist. */
export async function resolveDigest(conn: RegistryConnection, deps: RegistryClientDeps, repository: string, tag: string): Promise<string | null> {
  assertRepository(repository);
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(tag)) throw new DomainError("INVALID_CHART", `Not an image tag: ${tag}`, { problems: [{ field: "tag", message: "invalid tag" }] });
  const c = client(conn, repository, await deps.credentials(conn), deps.fetch ?? safeFetch, "pull");
  let res = await c.call("HEAD", `/v2/${repository}/manifests/${tag}`, { headers: { Accept: MANIFEST_ACCEPT } });
  if (res.status === 404) return null;
  if (res.ok && res.headers.get("docker-content-digest")) return res.headers.get("docker-content-digest");
  // Some registries omit the digest header on HEAD: GET and hash the body.
  res = await c.call("GET", `/v2/${repository}/manifests/${tag}`, { headers: { Accept: MANIFEST_ACCEPT } });
  if (res.status === 404) return null;
  if (!res.ok) denied(res, `Resolving ${conn.host}/${repository}:${tag}`);
  const header = res.headers.get("docker-content-digest");
  if (header) return header;
  const bytes = new Uint8Array(await res.arrayBuffer());
  const { createHash } = await import("node:crypto");
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Can we reach the registry and authenticate? Pings /v2/ and, when a repository is given, lists its tags. */
export async function ping(conn: RegistryConnection, deps: RegistryClientDeps, repository?: string): Promise<{ ok: boolean; message: string }> {
  try {
    if (repository) {
      const tags = await listTags(conn, deps, repository);
      return { ok: true, message: `Reached ${conn.host}/${repository}: ${tags.length} tags` };
    }
    const c = client(conn, "", await deps.credentials(conn), deps.fetch ?? safeFetch, "pull");
    const res = await c.call("GET", "/v2/");
    return res.ok || res.status === 401 ? { ok: true, message: `Reached ${conn.host}${res.status === 401 ? " (credentials are checked per repository)" : ""}` } : { ok: false, message: `${conn.host}: ${res.status}` };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}
