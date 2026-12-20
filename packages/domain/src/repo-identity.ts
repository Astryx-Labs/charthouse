/**
 * Is a Git URL the same repository as a GitOps repo Charthouse writes to?
 *
 * URLs are compared normalised first (core gitRepoKey: case, `.git`, trailing
 * slashes, credentials, ports, https vs ssh). A repository that was renamed
 * or transferred keeps answering at its old URL (the forge redirects it), so
 * two different URLs on the repo's own forge host are then resolved to their
 * canonical names through the forge API:
 *
 * - github: GET /repos/{owner}/{repo} (a renamed repo answers 301 to
 *   /repositories/{id}, followed on the same API host) → full_name
 * - gitlab: GET /projects/{path} (GitLab follows its redirect routes) →
 *   path_with_namespace
 * - gitea: GET /repos/{owner}/{repo} (redirects followed on the same host) →
 *   full_name
 *
 * With the repo's own credentials (GitHub App installation token, read-only,
 * or the token in the secret named by credentialsRef), only through the
 * allow-listed API hosts the writers use, with a timeout and a response cap.
 * Successful resolutions are cached per process for 10 minutes, per
 * organization (another organization's credentials may see other things).
 */
import { gitRepoKey, gitRepoParts } from "@charthouse/core/adoption";

import { DomainError } from "./errors";
import { installationToken, NO_GITHUB_APP, READ_PERMISSIONS, resolveGithubApp, type GitOpsDeps, type GitopsRepo } from "./gitops";
import { parseForgeUrl } from "./gitops-forges";

const TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;
export const CANONICAL_TTL_MS = 10 * 60_000;

type Forge = "github" | "gitlab" | "gitea";
const FORGE_LABEL: Record<Forge, string> = { github: "GitHub", gitlab: "GitLab", gitea: "Gitea" };

export type RepoMatch =
  /** Same repository: the URLs agree once normalised, or the forge says both are one repo (`redirect`). */
  | { same: true; redirect: { from: string; to: string; forge: string; stale: "url" | "repo" } | null }
  /** Different repositories (or different hosts: nothing to ask). `canonical` when the forge was asked. */
  | { same: false; canonical: { url: string; repo: string } | null }
  /** Different URLs, and the forge couldn't be asked (no access, network): can't tell. */
  | { same: "unknown"; forge: string; error: string }
  /** The URL is missing: can't tell. */
  | { same: null };

type Canonical = { id: string | null; name: string };
const cache = new Map<string, { value: Canonical; expiresAt: number }>();
export const clearRepoIdentityCache = () => cache.clear();

/** Does `url` name the repository `repo` is (allowing for renames and transfers the forge redirects)? */
export async function matchGitopsRepo(repo: GitopsRepo, deps: GitOpsDeps, url: string | null | undefined): Promise<RepoMatch> {
  const a = gitRepoKey(url);
  const b = gitRepoKey(repo.url);
  if (!a || !b) return { same: null };
  if (a === b) return { same: true, redirect: null };
  const x = gitRepoParts(url);
  const y = gitRepoParts(repo.url);
  if (!x || !y || x.host !== y.host || (repo.provider !== "github" && repo.provider !== "gitlab" && repo.provider !== "gitea")) return { same: false, canonical: null };
  const forge: Forge = repo.provider;
  let left: Canonical;
  let right: Canonical;
  try {
    const resolve = await resolver(repo, deps, forge);
    [left, right] = await Promise.all([resolve(x.path), resolve(y.path)]);
  } catch (err) {
    return { same: "unknown", forge: FORGE_LABEL[forge], error: (err as Error).message };
  }
  const same = left.id && right.id ? left.id === right.id : left.name.toLowerCase() === right.name.toLowerCase();
  if (!same) return { same: false, canonical: { url: left.name, repo: right.name } };
  // Which side uses the old name: usually the URL (Flux's GitRepository), else Charthouse's own repo URL.
  const stale = x.path === left.name.toLowerCase() ? "repo" : "url";
  return { same: true, redirect: { from: stale === "url" ? x.path : y.path, to: left.name, forge: FORGE_LABEL[forge], stale } };
}

/** A function that resolves a repository path on the repo's forge to its canonical name (cached). */
async function resolver(repo: GitopsRepo, deps: GitOpsDeps, forge: Forge): Promise<(path: string) => Promise<Canonical>> {
  const parsed = parseForgeUrl(repo.url);
  if (!parsed) throw new DomainError("INVALID_CHART", `${repo.url} isn't an https forge URL`, { problems: [] });
  const doFetch = deps.fetch ?? fetch;
  const api = apiBase(repo, parsed.host, forge);
  const apiHost = new URL(api).host;
  if (forge === "github" && apiHost !== "api.github.com" && !(deps.githubApiHosts ?? []).includes(apiHost)) throw new DomainError("SOURCE_UNREACHABLE", `${apiHost} isn't an allowed GitHub API host (GITOPS_GITHUB_API_HOSTS)`);
  if (forge === "gitlab" && apiHost !== "gitlab.com" && !(deps.gitlabApiHosts ?? []).includes(apiHost)) throw new DomainError("SOURCE_UNREACHABLE", `${apiHost} isn't an allowed GitLab API host (GITOPS_GITLAB_API_HOSTS)`);
  if (forge === "gitea" && !(deps.giteaApiHosts ?? []).includes(apiHost)) throw new DomainError("SOURCE_UNREACHABLE", `${apiHost} isn't an allowed Gitea API host (GITOPS_GITEA_API_HOSTS)`);

  let headers: Record<string, string> | null = null;
  const auth = async (): Promise<Record<string, string>> => {
    if (headers) return headers;
    if (forge === "github" && repo.auth === "app") {
      const app = await resolveGithubApp(deps, repo.organizationId);
      if (!app) throw new DomainError("SOURCE_UNREACHABLE", NO_GITHUB_APP);
      const [owner, name] = parsed.segments as [string, string];
      const token = await installationToken(repo.organizationId, app, api, { owner, repo: name.replace(/\.git$/, "") }, doFetch, READ_PERMISSIONS);
      headers = { Authorization: `Bearer ${token}` };
    } else {
      const token = repo.credentialsRef ? await deps.resolveToken(repo.credentialsRef) : null;
      if (!token) throw new DomainError("SOURCE_UNREACHABLE", `No token for ${repo.name}: set credentialsRef to a secret that holds one`);
      headers = forge === "github" ? { Authorization: `Bearer ${token}` } : forge === "gitlab" ? { "PRIVATE-TOKEN": token } : { Authorization: `token ${token}` };
    }
    return headers;
  };

  return async (path: string) => {
    const key = `${repo.organizationId}|${api}|${path}`.toLowerCase();
    const hit = cache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.value;
    const segments = path.split("/");
    if (segments.some((s) => !/^[a-z0-9_.-]+$/i.test(s) || s === "." || s === "..")) throw new DomainError("SOURCE_UNREACHABLE", `${path} isn't a repository path Charthouse can look up`);
    if (forge !== "gitlab" && segments.length !== 2) throw new DomainError("SOURCE_UNREACHABLE", `${path} isn't an owner/repo path`);
    const url = forge === "gitlab" ? `${api}/projects/${encodeURIComponent(path)}` : `${api}/repos/${segments.map(encodeURIComponent).join("/")}`;
    const data = await getJson<{ id?: unknown; full_name?: unknown; path_with_namespace?: unknown }>(FORGE_LABEL[forge], url, api, { ...(await auth()), ...(forge === "github" ? { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } : { Accept: "application/json" }) }, doFetch);
    const name = forge === "gitlab" ? data.path_with_namespace : data.full_name;
    if (typeof name !== "string" || !name.includes("/")) throw new DomainError("SOURCE_UNREACHABLE", `${FORGE_LABEL[forge]} didn't say which repository ${path} is`);
    const value: Canonical = { id: typeof data.id === "number" || typeof data.id === "string" ? String(data.id) : null, name };
    cache.set(key, { value, expiresAt: Date.now() + CANONICAL_TTL_MS });
    return value;
  };
}

function apiBase(repo: GitopsRepo, host: string, forge: Forge): string {
  const fallback = forge === "github" ? (host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`) : forge === "gitlab" ? `https://${host}/api/v4` : `https://${host}/api/v1`;
  return (repo.apiUrl ?? fallback).replace(/\/+$/, "");
}

/** GET JSON, following redirects only within the API's own origin. */
async function getJson<T>(label: string, url: string, api: string, headers: Record<string, string>, doFetch: typeof fetch): Promise<T> {
  const origin = new URL(api).origin;
  let target = url;
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await doFetch(target, { method: "GET", headers: { ...headers, "User-Agent": "charthouse" }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      throw new DomainError("SOURCE_UNREACHABLE", `${label}: ${(err as Error).message}`);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      const location = res.headers.get("location");
      const next = location ? new URL(location, target) : null;
      if (!next || next.origin !== origin) throw new DomainError("SOURCE_UNREACHABLE", `${label} redirected ${new URL(target).pathname} outside its API`);
      if (hop >= MAX_REDIRECTS) throw new DomainError("SOURCE_UNREACHABLE", `${label}: too many redirects for ${new URL(url).pathname}`);
      target = next.toString();
      continue;
    }
    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new DomainError("SOURCE_UNREACHABLE", `${label} response too large`);
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (!res.ok) {
      const msg = (data as { message?: unknown } | undefined)?.message;
      throw new DomainError("SOURCE_UNREACHABLE", `${label} GET ${new URL(url).pathname}: ${res.status} ${typeof msg === "string" ? msg : res.statusText}`);
    }
    return (data ?? {}) as T;
  }
}
