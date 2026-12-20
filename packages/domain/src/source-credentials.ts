/**
 * Credentials for private chart sources: Helm repositories (Basic auth or a
 * bearer token, optionally a private CA) and Git sources (a forge access
 * token, or Charthouse's GitHub App).
 *
 * Like registry credentials (registry-auth.ts), they live in a mounted
 * Kubernetes/SOPS secret named by the source's `credentialsRef`, read through
 * `readSecret(ref, key)` (the API reads <SOURCE_SECRETS_DIR>/<ref>/<key>);
 * the database stores the name only. Keys:
 *
 * - `username` + `password`: HTTP Basic (Helm repos), or
 * - `token`: `Authorization: Bearer <token>` for a Helm repo; the forge
 *   access token for a Git source (GitHub, GitLab, Gitea)
 * - `ca.crt` (optional, Helm repos): a PEM bundle trusted for the repo's host
 * - `hosts` (required): the hosts the credentials may be sent to, as in
 *   registry-binding.ts (exact `charts.example.com[:port]` or `*.example.com`).
 *   A source secret without one is never used: unlike registries there are no
 *   well-known hosts to default to.
 * - `orgs` (optional): organization ids or slugs allowed to use the secret;
 *   any other organization gets NOT_FOUND, as if it didn't exist.
 *
 * Both bindings are checked when a source is imported from and on every
 * sync, before a credential is read. Then the credential goes only to the
 * source's own host (helm-repo.ts, git-source.ts): never to another host a
 * redirect or an index's chart URL points at, and never over plain http
 * (except localhost outside production).
 */
import { DomainError } from "./errors";
import { assertOrgAllowed, hostMatches, parseBindingList } from "./registry-binding";
import type { GithubAppCredentials } from "./github-app";
import type { FetchLike } from "./helm-repo";
import type { OrgId } from "./scope";

export type SourceDeps = {
  /** The value of `key` in the source secret named `ref` (trimmed), or null when absent. Unset: source credentials aren't configured. */
  readSecret?: (ref: string, key: string) => Promise<string | null>;
  /** An organization's slug (for `orgs` entries that name slugs). */
  orgSlug?: (orgId: string) => Promise<string | null>;
  /** Forge API hosts Git sources may use besides github.com and gitlab.com (the GitOps allow-lists: GITOPS_*_API_HOSTS). */
  githubApiHosts?: string[];
  gitlabApiHosts?: string[];
  giteaApiHosts?: string[];
  /** Charthouse's GitHub App, for Git sources with auth "app" (contents: read installation tokens). */
  githubApp?: GithubAppCredentials | ((orgId: OrgId) => Promise<GithubAppCredentials | null>);
  /** The guarded fetch (tests inject one). */
  fetch?: FetchLike;
};

/** What helm-repo.ts sends, and only to `host`. */
export type RepoAuth = { ref: string; host: string; authorization: string | null; ca: string | null };

const problem = (message: string) => new DomainError("INVALID_CHART", message, { problems: [{ field: "credentialsRef", message }] });

/** A secret name as Kubernetes allows (the reader refuses anything else too). */
export const SOURCE_SECRET_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/**
 * The secret may be used by this organization (NOT_FOUND otherwise) and for
 * this host (its `hosts` key lists it). Returns nothing; throws INVALID_CHART
 * on credentialsRef for a host the secret doesn't allow.
 */
export async function assertSourceSecretBinding(deps: SourceDeps, orgId: OrgId, ref: string, host: string): Promise<void> {
  if (!SOURCE_SECRET_NAME.test(ref) || ref.includes("..")) throw problem(`${ref} isn't a valid secret name (lowercase letters, digits, - and .)`);
  if (!deps.readSecret) throw problem("Source credentials aren't configured on this server (SOURCE_SECRETS_DIR)");
  const [hostsText, orgsText] = await Promise.all([deps.readSecret(ref, "hosts"), deps.readSecret(ref, "orgs")]);
  await assertOrgAllowed(ref, { orgs: parseBindingList(orgsText) }, orgId, deps.orgSlug);
  const hosts = parseBindingList(hostsText);
  if (!hosts) throw problem(`Secret ${ref} has no hosts key, so it isn't used for any source. Add a hosts key listing the hosts its credentials may be sent to (e.g. ${host}).`);
  if (!hosts.some((p) => hostMatches(host, p))) {
    throw problem(`Secret ${ref} may not be sent to ${host}: its hosts key allows ${hosts.length ? hosts.join(", ") : "no hosts"}. Add ${host} to the secret's hosts key if it belongs there.`);
  }
}

/** The credentials for a Helm repo source, after the org/host binding. */
export async function helmRepoAuth(deps: SourceDeps, orgId: OrgId, ref: string, repoUrl: string): Promise<RepoAuth> {
  let host: string;
  try {
    host = new URL(repoUrl).host;
  } catch {
    throw new DomainError("SOURCE_UNREACHABLE", "Repository URL is not a valid URL");
  }
  await assertSourceSecretBinding(deps, orgId, ref, host);
  const read = deps.readSecret!;
  const [token, username, password, ca] = await Promise.all([read(ref, "token"), read(ref, "username"), read(ref, "password"), read(ref, "ca.crt")]);
  let authorization: string | null = null;
  if (token) authorization = `Bearer ${token}`;
  else if (username && password) authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  if (!authorization && !ca) throw problem(`Secret ${ref} has neither username and password nor token (nor ca.crt)`);
  return { ref, host, authorization, ca: ca && /-----BEGIN CERTIFICATE-----/.test(ca) ? ca : null };
}

/** A Git source's forge token from its secret, after the org/host binding (`host`: the repo's host). */
export async function gitSourceToken(deps: SourceDeps, orgId: OrgId, ref: string, host: string): Promise<string> {
  await assertSourceSecretBinding(deps, orgId, ref, host);
  const token = await deps.readSecret!(ref, "token");
  if (!token) throw problem(`Secret ${ref} has no token`);
  return token;
}
