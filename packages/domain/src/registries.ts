/**
 * Browsing a stored registry: check access, list a repository's tags newest
 * first, resolve a tag's digest. Credentials come through OciDeps (the
 * provider-aware source in registry-auth.ts); nothing is stored.
 */
import { sortTagsDesc } from "@charthouse/core/registry";
import type { Db } from "@charthouse/db";

import { ociCredentials, registryConnection, type OciDeps } from "./oci";
import { assertCredentialHost, checkedRealm, fetchGuarded, listTags, MAX_RESPONSE_BYTES, ping, resolveDigest, type RegistryClientDeps, type RegistryConnection } from "./registry-client";
import { safeFetch } from "./safe-fetch";
import { registryInOrg, type OrgId } from "./scope";

/** At most this many tags are returned (newest first). */
export const TAG_LIMIT = 200;

async function load(db: Db, orgId: OrgId, deps: OciDeps, id: string) {
  const row = await registryInOrg(db, orgId, id);
  const conn = registryConnection(row);
  const clientDeps: RegistryClientDeps = { credentials: ociCredentials(deps), fetch: deps.fetch };
  return { conn, clientDeps };
}

/** The repository path on the registry host (e.g. acme/api), without slashes around it. */
const qualify = (conn: { provider: string }, repository: string) => {
  const repo = repository.replace(/^\/+|\/+$/g, "");
  // Docker Hub official images live under library/.
  return conn.provider === "dockerhub" && repo && !repo.includes("/") ? `library/${repo}` : repo;
};

/**
 * Reach /v2/ and, when credentials are configured, prove the registry accepts
 * them: Basic auth on /v2/, or a token from the challenge's realm with no
 * repository scope (token services authenticate before they scope).
 */
export async function checkAccess(conn: RegistryConnection, deps: RegistryClientDeps): Promise<{ ok: boolean; message: string }> {
  const doFetch = deps.fetch ?? safeFetch;
  // Redirects are followed by fetchGuarded: Authorization never follows a hop to another origin.
  const get = (url: string | URL, auth?: string) => fetchGuarded(doFetch, url, { auth: auth ?? null }, conn.host);
  try {
    const creds = await deps.credentials(conn);
    const base = `${conn.plainHttp ? "http" : "https"}://${conn.host}`;
    const res = await get(`${base}/v2/`);
    if (res.ok) return { ok: true, message: `Reached ${conn.host} (no authentication required)` };
    if (res.status !== 401) return { ok: false, message: `${conn.host}: ${res.status}` };
    if (!creds) return { ok: true, message: `Reached ${conn.host}; no credentials configured, so only anonymous pulls will work (checked per repository)` };
    const basic = `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString("base64")}`;
    const challenge = res.headers.get("www-authenticate") ?? "";
    if (challenge.toLowerCase().startsWith("basic")) {
      assertCredentialHost(conn, creds);
      const again = await get(`${base}/v2/`, basic);
      return again.ok ? { ok: true, message: `Reached ${conn.host}: credentials accepted` } : { ok: false, message: `${conn.host} refused the credentials (${again.status})` };
    }
    // Throws (caught below) for a realm on a host the credentials aren't allowed for.
    const { realm, service } = checkedRealm(conn, challenge, creds);
    if (service) realm.searchParams.set("service", service);
    const token = await get(realm, basic);
    const text = await token.text();
    if (!token.ok || text.length > MAX_RESPONSE_BYTES) return { ok: false, message: `${conn.host} refused the credentials (token service: ${token.status})` };
    return { ok: true, message: `Reached ${conn.host}: credentials accepted (pull rights are checked per repository)` };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}

/** Can Charthouse reach the registry with its credentials? With a repository, lists its tags too. */
export async function checkRegistry(db: Db, orgId: OrgId, deps: OciDeps, input: { id: string; repository?: string }) {
  const { conn, clientDeps } = await load(db, orgId, deps, input.id);
  return input.repository?.trim() ? ping(conn, clientDeps, qualify(conn, input.repository)) : checkAccess(conn, clientDeps);
}

/** Tags of a repository, newest first (SemVer where possible), capped at TAG_LIMIT. */
export async function registryTags(db: Db, orgId: OrgId, deps: OciDeps, input: { id: string; repository: string }) {
  const { conn, clientDeps } = await load(db, orgId, deps, input.id);
  const repository = qualify(conn, input.repository);
  const all = sortTagsDesc(await listTags(conn, clientDeps, repository));
  return { repository, tags: all.slice(0, TAG_LIMIT), total: all.length, truncated: all.length > TAG_LIMIT };
}

/** The digest a tag points at now (null when the tag doesn't exist). */
export async function resolveRegistryTag(db: Db, orgId: OrgId, deps: OciDeps, input: { id: string; repository: string; tag: string }) {
  const { conn, clientDeps } = await load(db, orgId, deps, input.id);
  const repository = qualify(conn, input.repository);
  return { repository, tag: input.tag, digest: await resolveDigest(conn, clientDeps, repository, input.tag) };
}
