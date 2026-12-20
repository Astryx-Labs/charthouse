/**
 * GitOps repositories and the writers that propose changes to them.
 *
 * A push to a GitOps repo's base branch is a deploy, so Charthouse only ever
 * writes `charthouse/…` branches and opens pull requests; it refuses to push
 * the base branch. Tokens come from a Kubernetes/SOPS secret named by the
 * repo's `credentialsRef` (resolved by the caller), never from the database.
 *
 * Writers:
 * - github: GitHub or GitHub Enterprise via the REST Git Data API (one commit
 *   with every file, then a PR). Only allow-listed API hosts are called, with
 *   timeouts and response caps.
 * - gitlab, gitea: GitLab (gitlab.com or self-managed) and Gitea/Forgejo, in
 *   gitops-forges.ts: one commit with every file, then a merge/pull request.
 * - local: a bare repository on disk, through the git CLI (no shell). For
 *   development and tests; only under the configured root.
 */
import { createSign } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, ne, sql } from "drizzle-orm";

import { DomainError } from "./errors";
import type { GithubAppCredentials, GithubAppSource } from "./github-app";
import { checkGitea, checkGitlab, giteaPullState, gitlabPullState, mergeGitea, mergeGitlab, listGitea, listGitlab, parseForgeUrl, proposeGitea, proposeGitlab, readGitea, readGitlab } from "./gitops-forges";
import { clusterInOrg, repoInOrg, type OrgId } from "./scope";

const { gitopsRepos, clusters } = schema;

export type GitopsRepo = typeof gitopsRepos.$inferSelect;

export type GitOpsDeps = {
  /** The token in the secret named `ref`, or null when there isn't one. */
  resolveToken: (ref: string) => Promise<string | null>;
  /** GitHub API hosts that may be called (api.github.com is always allowed). */
  githubApiHosts?: string[];
  /** GitLab API hosts that may be called (gitlab.com is always allowed). */
  gitlabApiHosts?: string[];
  /** Gitea/Forgejo API hosts that may be called (none by default). */
  giteaApiHosts?: string[];
  /** Root directory local repos must live under; null disables the local provider. */
  localRoot: string | null;
  /**
   * Charthouse's GitHub App, for repos with auth "app": fixed credentials, or a
   * resolver per organization (github-app.ts: App ID from env or the org's
   * settings, key re-read from the mounted secret when it changes).
   */
  githubApp?: GithubAppCredentials | ((orgId: OrgId) => Promise<GithubAppCredentials | null>);
  /** Where the App's ID and key come from, for status and live checks (github-app.ts). */
  githubAppSource?: GithubAppSource;
  /** The web app's public origin (PUBLIC_URL), for the GitHub App manifest flow. */
  publicUrl?: string;
  fetch?: typeof fetch;
};

export type FileChange = { path: string; content: string };
export type ProposeResult = { branch: string; commit: string | null; prUrl: string | null; changed: boolean };
/**
 * One proposal: files to write and paths to delete, in one commit on `branch`.
 * `deletes` are file paths (a removal lists a directory's files with
 * listBaseFiles first); proposeChange drops the ones the base branch doesn't
 * have, so every writer only ever deletes files that exist.
 */
export type ProposeInput = { branch: string; files: FileChange[]; deletes?: string[]; title: string; body: string };

const MAX_FILES = 2000;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const SECRET_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const SEGMENT = /^[A-Za-z0-9_@+=-][A-Za-z0-9._@+=-]*$/;

/** Repo-relative paths only: no absolute paths, no `.`/`..`, nothing under .git. */
export function assertSafePath(path: string) {
  const parts = path.split("/");
  if (!path || path.length > 512 || parts.some((p) => !SEGMENT.test(p) || p === "." || p === "..") || parts[0] === ".git" || parts[0] === ".github") {
    throw new DomainError("INVALID_CHART", `Refusing to write ${JSON.stringify(path)}: not a plain repo-relative path`, { problems: [] });
  }
}

export function assertProposalBranch(branch: string, base: string) {
  if (!/^charthouse\/[a-z0-9][-a-z0-9/.]*$/.test(branch) || branch.includes("..") || branch === base) {
    throw new DomainError("CONFLICT", `Charthouse only writes charthouse/… branches, never ${base}`);
  }
}

function checkFiles(files: FileChange[], deletes: string[] = []) {
  if (!files.length && !deletes.length) throw new DomainError("CONFLICT", "Nothing to write");
  if (files.length + deletes.length > MAX_FILES) throw new DomainError("CONFLICT", `Too many files in one change (${files.length + deletes.length})`);
  const seen = new Set<string>();
  let total = 0;
  for (const f of files) {
    assertSafePath(f.path);
    if (seen.has(f.path)) throw new DomainError("CONFLICT", `${f.path} written twice in one change`);
    seen.add(f.path);
    total += Buffer.byteLength(f.content);
  }
  for (const p of deletes) {
    assertSafePath(p);
    if (seen.has(p)) throw new DomainError("CONFLICT", `${p} written and deleted in one change`);
    seen.add(p);
  }
  if (total > MAX_TOTAL_BYTES) throw new DomainError("CONFLICT", "Change is larger than 10 MiB");
}

/** Bounds on listing a directory of the base branch (removals). */
export const MAX_LISTED_FILES = MAX_FILES;
const MAX_LIST_DEPTH = 8;

// ---------------------------------------------------------------------------
// Repos

function parseGithubUrl(url: string): { host: string; owner: string; repo: string } | null {
  const m = /^https:\/\/([a-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url);
  return m ? { host: m[1]!, owner: m[2]!, repo: m[3]! } : null;
}

export type GitopsProvider = "github" | "gitlab" | "gitea" | "local";

export type RepoInput = { name: string; provider: GitopsProvider; url: string; apiUrl?: string; baseBranch?: string; pathPrefix?: string; auth?: "app" | "token"; credentialsRef?: string };

function validateRepo(input: RepoInput) {
  const problem = (field: string, message: string) => new DomainError("INVALID_CHART", message, { problems: [{ field, message }] });
  if (!/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(input.name)) throw problem("name", "Name: lowercase letters, digits and dashes");
  if (input.provider === "github") {
    if (!parseGithubUrl(input.url)) throw problem("url", "GitHub repo URL: https://github.com/<owner>/<repo>");
    if (input.apiUrl && !/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._/-]*)?$/.test(input.apiUrl)) throw problem("apiUrl", "API URL must be https");
  } else if (input.provider === "gitlab" || input.provider === "gitea") {
    const parsed = parseForgeUrl(input.url);
    if (input.provider === "gitlab" && !parsed) throw problem("url", "GitLab project URL: https://gitlab.com/<group>/<project> (subgroups allowed)");
    if (input.provider === "gitea" && parsed?.segments.length !== 2) throw problem("url", "Gitea repo URL: https://gitea.example.com/<owner>/<repo>");
    if (input.apiUrl && !/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._/-]*)?$/.test(input.apiUrl)) throw problem("apiUrl", "API URL must be https");
    if (input.auth === "app") throw problem("auth", "The GitHub App only works for GitHub repos: use a token from a secret");
  } else if (!input.url.startsWith("file:///")) throw problem("url", "Local repos are file:///absolute/path.git");
  if (input.baseBranch && !/^[A-Za-z0-9._/-]{1,100}$/.test(input.baseBranch)) throw problem("baseBranch", "Invalid branch name");
  if (input.baseBranch?.startsWith("charthouse/")) throw problem("baseBranch", "The base branch can't be a charthouse/ branch");
  if (input.pathPrefix) {
    const p = input.pathPrefix.replace(/^\/+|\/+$/g, "");
    if (p) assertSafePath(p);
  }
  if (input.credentialsRef && !SECRET_NAME.test(input.credentialsRef)) throw problem("credentialsRef", "Credentials: the name of a Kubernetes secret, not the token itself");
  if (input.provider === "github" && input.auth !== "app" && !input.credentialsRef) throw problem("credentialsRef", "Token auth needs the name of the secret holding the token (or use the GitHub App)");
  if ((input.provider === "gitlab" || input.provider === "gitea") && !input.credentialsRef) throw problem("credentialsRef", "The name of the secret holding the access token");
}

export async function listRepos(db: Db, orgId: OrgId) {
  const rows = await db
    .select({ r: gitopsRepos, clusters: sql<number>`(select count(*)::int from "clusters" c where c."gitops_repo_id" = "gitops_repos"."id")` })
    .from(gitopsRepos)
    .where(eq(gitopsRepos.organizationId, orgId))
    .orderBy(asc(gitopsRepos.name));
  return rows.map(({ r, clusters }) => ({
    id: r.id,
    name: r.name,
    provider: r.provider,
    url: r.url,
    apiUrl: r.apiUrl,
    baseBranch: r.baseBranch,
    pathPrefix: r.pathPrefix,
    auth: r.auth,
    credentialsRef: r.credentialsRef,
    clusters,
    createdAt: r.createdAt.toISOString(),
  }));
}

/** A GitHub repo's identity for comparing URLs: host, owner and repo, case-insensitive (GitHub's are). */
export function githubRepoKey(url: string): string | null {
  const p = parseGithubUrl(url);
  return p ? `${p.host}/${p.owner}/${p.repo}`.toLowerCase() : null;
}

export const GITHUB_APP_REPO_TAKEN = "Another organization in this Charthouse already connected this repo through the GitHub App. The App's installation tokens are bound to the organization that connected the repo first; use a token (credentialsRef) or a separate GitHub App for this organization.";

/**
 * GitHub App repos are bound to the organization that connected them first. One App can serve every
 * organization (GITHUB_APP_ID), and GitHub would mint a token for any repo the App is installed on, so
 * without this, another organization could add the same repo and push to it with the App's rights.
 * Throws CONFLICT when a different organization has this repo with App auth.
 */
export async function assertGithubAppRepoFree(db: Db, orgId: OrgId, url: string): Promise<void> {
  const key = githubRepoKey(url);
  if (!key) return;
  const others = await db
    .select({ url: gitopsRepos.url })
    .from(gitopsRepos)
    .where(and(ne(gitopsRepos.organizationId, orgId), eq(gitopsRepos.provider, "github"), eq(gitopsRepos.auth, "app")));
  if (others.some((r) => githubRepoKey(r.url) === key)) throw new DomainError("CONFLICT", GITHUB_APP_REPO_TAKEN);
  // Git chart sources read through the same App (git-source.ts), so they bind the repo too.
  const sources = await db
    .select({ url: schema.chartSources.url })
    .from(schema.chartSources)
    .where(and(ne(schema.chartSources.organizationId, orgId), eq(schema.chartSources.kind, "git"), sql`${schema.chartSources.options}->>'auth' = 'app'`));
  if (sources.some((r) => r.url && githubRepoKey(r.url) === key)) throw new DomainError("CONFLICT", GITHUB_APP_REPO_TAKEN);
}

export async function createRepo(db: Db, orgId: OrgId, input: RepoInput) {
  validateRepo(input);
  const [dupe] = await db
    .select({ id: gitopsRepos.id })
    .from(gitopsRepos)
    .where(and(eq(gitopsRepos.organizationId, orgId), eq(gitopsRepos.name, input.name)));
  if (dupe) throw new DomainError("CONFLICT", `A repo named ${input.name} already exists`);
  if (input.provider === "github" && input.auth === "app") await assertGithubAppRepoFree(db, orgId, input.url);
  const [row] = await db
    .insert(gitopsRepos)
    .values({
      organizationId: orgId,
      name: input.name,
      provider: input.provider,
      url: input.url,
      apiUrl: input.apiUrl || null,
      baseBranch: input.baseBranch || "main",
      pathPrefix: (input.pathPrefix ?? "").replace(/^\/+|\/+$/g, ""),
      auth: input.provider === "github" && input.auth === "app" ? "app" : "token",
      credentialsRef: input.auth === "app" ? null : input.credentialsRef || null,
    })
    .returning({ id: gitopsRepos.id });
  return { id: row!.id };
}

export async function deleteRepo(db: Db, orgId: OrgId, id: string) {
  const rows = await db
    .delete(gitopsRepos)
    .where(and(eq(gitopsRepos.id, id), eq(gitopsRepos.organizationId, orgId)))
    .returning({ id: gitopsRepos.id });
  if (!rows.length) throw new DomainError("NOT_FOUND", "GitOps repo not found");
}

/** Connect a cluster to a repo of the same organization (or disconnect it with null). */
export async function setClusterRepo(db: Db, orgId: OrgId, clusterId: string, repoId: string | null) {
  const c = await clusterInOrg(db, orgId, clusterId);
  if (repoId && c.driver !== "flux" && c.driver !== "argocd") throw new DomainError("CONFLICT", `A ${c.driver} cluster doesn't deliver through Git`);
  if (repoId) await repoInOrg(db, orgId, repoId);
  await db
    .update(clusters)
    .set({ gitopsRepoId: repoId })
    .where(and(eq(clusters.id, clusterId), eq(clusters.organizationId, orgId)));
}

export async function getRepo(db: Db, orgId: OrgId, id: string): Promise<GitopsRepo> {
  return repoInOrg(db, orgId, id);
}

// ---------------------------------------------------------------------------
// GitHub

// GitHub App: a JWT signed with the App's key (10 minutes), exchanged for an
// installation token scoped to one repo with only the permissions Charthouse
// needs. Tokens live an hour; they're cached in memory until 5 minutes before.

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export const NO_GITHUB_APP = "No GitHub App configured for this organization yet: save its App ID (Setup or Settings → GitOps repos) and mount its private key at GITHUB_APP_PRIVATE_KEY_FILE";

/** The App credentials that apply to an organization, or null while the App ID or key is missing. */
export async function resolveGithubApp(deps: GitOpsDeps, orgId: OrgId): Promise<GithubAppCredentials | null> {
  if (!deps.githubApp) return null;
  return typeof deps.githubApp === "function" ? deps.githubApp(orgId) : deps.githubApp;
}

export function appJwt(appId: string, privateKey: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60; // GitHub allows for clock drift this way
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat, exp: iat + 9 * 60, iss: appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${head}.${body}`);
  return `${head}.${body}.${b64url(signer.sign(privateKey))}`;
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();
export const clearInstallationTokenCache = () => tokenCache.clear();

/** Cache key for an installation token: which App, for which organization, on which API, for which repo. */
export const installationTokenKey = (orgId: OrgId, appId: string, api: string, repo: { owner: string; repo: string }) => `${orgId}|${appId}|${api}|${repo.owner}/${repo.repo}`.toLowerCase();

const WRITE_PERMISSIONS = { contents: "write", pull_requests: "write", metadata: "read" };
/** What a Git chart source needs: read the repo's contents, nothing else. */
export const READ_PERMISSIONS = { contents: "read", metadata: "read" };

/**
 * An installation token scoped to one repo. GitOps writers ask for write access (branch + PR); Git chart
 * sources (git-source.ts) pass READ_PERMISSIONS. Cached per permission set too.
 */
export async function installationToken(orgId: OrgId, app: { appId: string; privateKey: string }, api: string, repo: { owner: string; repo: string }, doFetch: typeof fetch, permissions: Record<string, string> = WRITE_PERMISSIONS): Promise<string> {
  // Per organization and App: one organization's cached token is never handed to another, and a changed App ID
  // (or a per-organization App) never reuses another App's token.
  const key = `${installationTokenKey(orgId, app.appId, api, repo)}${permissions === WRITE_PERMISSIONS ? "" : `|${JSON.stringify(permissions)}`}`;
  const hit = tokenCache.get(key);
  if (hit && hit.expiresAt - 5 * 60_000 > Date.now()) return hit.token;

  let jwt: string;
  try {
    jwt = appJwt(app.appId, app.privateKey);
  } catch {
    throw new DomainError("SOURCE_UNREACHABLE", "The GitHub App private key can't be used (expected a PEM RSA key)");
  }
  const call = async <T>(method: string, url: string, body?: unknown): Promise<T> => {
    let res: Response;
    try {
      res = await doFetch(url, {
        method,
        headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json", "User-Agent": "charthouse" },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new DomainError("SOURCE_UNREACHABLE", `GitHub: ${(err as Error).message}`);
    }
    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new DomainError("SOURCE_UNREACHABLE", "GitHub response too large");
    if (res.status === 404 && url.endsWith("/installation")) throw new DomainError("SOURCE_UNREACHABLE", `The GitHub App isn't installed on ${repo.owner}/${repo.repo}: install it on this repo first`);
    if (!res.ok) throw new DomainError("SOURCE_UNREACHABLE", `GitHub App ${method} ${new URL(url).pathname}: ${res.status} ${(JSON.parse(text || "{}") as { message?: string }).message ?? res.statusText}`);
    return JSON.parse(text) as T;
  };
  const installation = await call<{ id: number }>("GET", `${api}/repos/${repo.owner}/${repo.repo}/installation`);
  const minted = await call<{ token: string; expires_at: string }>("POST", `${api}/app/installations/${installation.id}/access_tokens`, {
    repositories: [repo.repo],
    permissions,
  });
  tokenCache.set(key, { token: minted.token, expiresAt: new Date(minted.expires_at).getTime() });
  return minted.token;
}

async function githubClient(repo: GitopsRepo, deps: GitOpsDeps) {
  const parsed = parseGithubUrl(repo.url);
  if (!parsed) throw new DomainError("INVALID_CHART", "Not a GitHub repo URL", { problems: [] });
  const api = (repo.apiUrl ?? (parsed.host === "github.com" ? "https://api.github.com" : `https://${parsed.host}/api/v3`)).replace(/\/+$/, "");
  const host = new URL(api).host;
  if (host !== "api.github.com" && !(deps.githubApiHosts ?? []).includes(host)) {
    throw new DomainError("SOURCE_UNREACHABLE", `${host} isn't an allowed GitHub API host (GITOPS_GITHUB_API_HOSTS)`);
  }
  const doFetch = deps.fetch ?? fetch;
  const base = `${api}/repos/${parsed.owner}/${parsed.repo}`;
  let token: string | null;
  if (repo.auth === "app") {
    const app = await resolveGithubApp(deps, repo.organizationId);
    if (!app) throw new DomainError("SOURCE_UNREACHABLE", NO_GITHUB_APP);
    token = await installationToken(repo.organizationId, app, api, parsed, doFetch);
  } else {
    token = repo.credentialsRef ? await deps.resolveToken(repo.credentialsRef) : null;
    if (!token) throw new DomainError("SOURCE_UNREACHABLE", `No token for ${repo.name}: set credentialsRef to a secret that holds one`);
  }

  async function call<T>(method: string, path: string, body?: unknown, okStatuses: number[] = [], opts: { headers?: Record<string, string> } = {}): Promise<{ status: number; data: T; etag: string | null }> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json", "User-Agent": "charthouse", ...opts.headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new DomainError("SOURCE_UNREACHABLE", `GitHub: ${(err as Error).message}`);
    }
    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new DomainError("SOURCE_UNREACHABLE", "GitHub response too large");
    const data = text ? (JSON.parse(text) as T) : (undefined as T);
    if (!res.ok && !okStatuses.includes(res.status)) {
      const msg = (data as { message?: string } | undefined)?.message ?? res.statusText;
      throw new DomainError("SOURCE_UNREACHABLE", `GitHub ${method} ${path.split("?")[0]}: ${res.status} ${msg}`);
    }
    return { status: res.status, data, etag: res.headers.get("etag") };
  }
  return { call, owner: parsed.owner };
}

/**
 * A pull request's state on GitHub (pull-requests.ts polls it). With `etag`, a 304 comes back as
 * `notModified` (GitHub doesn't count conditional requests that return 304 against the rate limit).
 * Checks come from `mergeable_state` in the same response: clean (passing), unstable (failing),
 * dirty (conflict); anything else while open is pending. Reading needs nothing beyond the
 * pull_requests permission Charthouse already has.
 */
async function githubPullState(repo: GitopsRepo, deps: GitOpsDeps, number: number, etag: string | null): Promise<PullState> {
  const { call } = await githubClient(repo, deps);
  const res = await call<{ state: string; merged?: boolean; merged_at?: string | null; merge_commit_sha?: string | null; mergeable_state?: string }>("GET", `/pulls/${number}`, undefined, [304, 404], {
    headers: etag ? { "If-None-Match": etag } : {},
  });
  if (res.status === 304) return { notModified: true };
  if (res.status === 404) return { notModified: false, state: "closed", mergeCommit: null, checks: null, etag: null, gone: true };
  const d = res.data;
  const merged = !!d.merged || !!d.merged_at;
  const state = merged ? "merged" : d.state === "open" ? "open" : "closed";
  const checks = state !== "open" ? null : d.mergeable_state === "clean" ? "passing" : d.mergeable_state === "unstable" ? "failing" : d.mergeable_state === "dirty" ? "conflict" : "pending";
  return { notModified: false, state, mergeCommit: merged ? (d.merge_commit_sha ?? null) : null, checks, etag: res.etag };
}

/** A pull/merge request's state as one forge reports it, or "not modified" since `etag`. `gone`: the forge doesn't have it any more. */
export type PullState =
  | { notModified: true }
  | { notModified: false; state: "open" | "merged" | "closed"; mergeCommit: string | null; checks: "passing" | "failing" | "pending" | "conflict" | null; etag: string | null; gone?: boolean };

/** The PR/MR number in a forge's web URL: GitHub …/pull/12, GitLab …/-/merge_requests/12, Gitea …/pulls/12. */
export function pullNumber(url: string): number | null {
  const m = /\/(?:pull|pulls|merge_requests)\/(\d{1,9})\/?(?:[?#].*)?$/.exec(url);
  return m ? Number(m[1]) : null;
}

/** Read one pull request's state from the repo's forge (GitHub, GitLab, Gitea). Local repos have no PRs. */
export async function pullState(repo: GitopsRepo, deps: GitOpsDeps, prUrl: string, etag: string | null): Promise<PullState> {
  const n = pullNumber(prUrl);
  if (n === null) throw new DomainError("CONFLICT", `Can't tell the pull request number from ${prUrl}`);
  switch (repo.provider) {
    case "github":
      return githubPullState(repo, deps, n, etag);
    case "gitlab":
      return gitlabPullState(repo, deps, n, etag);
    case "gitea":
      return giteaPullState(repo, deps, n, etag);
    default:
      throw new DomainError("CONFLICT", "Local repos have no pull requests");
  }
}

/**
 * Merge one pull request Charthouse opened (keep-current auto-merge only, when the environment allows it and the
 * forge reports the required checks passing), with the repo's own credentials (GitHub App installation token or
 * the token in its secret). The forge's branch protection still decides: a refusal throws.
 */
export async function mergePull(repo: GitopsRepo, deps: GitOpsDeps, prUrl: string): Promise<{ mergeCommit: string | null }> {
  const n = pullNumber(prUrl);
  if (n === null) throw new DomainError("CONFLICT", `Can't tell the pull request number from ${prUrl}`);
  switch (repo.provider) {
    case "github": {
      const { call } = await githubClient(repo, deps);
      const res = await call<{ sha?: string; merged?: boolean }>("PUT", `/pulls/${n}/merge`, { merge_method: "merge" });
      return { mergeCommit: res.data?.sha ?? null };
    }
    case "gitlab":
      return mergeGitlab(repo, deps, n);
    case "gitea":
      return mergeGitea(repo, deps, n);
    default:
      throw new DomainError("CONFLICT", "Local repos have no pull requests");
  }
}

async function proposeGithub(repo: GitopsRepo, deps: GitOpsDeps, input: ProposeInput): Promise<ProposeResult> {
  const { call, owner } = await githubClient(repo, deps);
  const enc = encodeURIComponent;
  const baseRef = await call<{ object: { sha: string } }>("GET", `/git/ref/heads/${repo.baseBranch.split("/").map(enc).join("/")}`);
  const baseSha = baseRef.data.object.sha;
  const baseCommit = await call<{ tree: { sha: string } }>("GET", `/git/commits/${baseSha}`);
  const tree = await call<{ sha: string }>("POST", "/git/trees", {
    base_tree: baseCommit.data.tree.sha,
    tree: [
      ...input.files.map((f) => ({ path: f.path, mode: "100644", type: "blob", content: f.content })),
      // sha null removes the path from the base tree (only paths the base has: proposeChange checked).
      ...(input.deletes ?? []).map((path) => ({ path, mode: "100644", type: "blob", sha: null })),
    ],
  });
  if (tree.data.sha === baseCommit.data.tree.sha) return { branch: input.branch, commit: null, prUrl: null, changed: false };
  const commit = await call<{ sha: string }>("POST", "/git/commits", {
    message: `${input.title}\n\n${input.body}`,
    tree: tree.data.sha,
    parents: [baseSha],
  });
  const branchPath = input.branch.split("/").map(enc).join("/");
  const existing = await call<unknown>("GET", `/git/ref/heads/${branchPath}`, undefined, [404]);
  if (existing.status === 404) await call("POST", "/git/refs", { ref: `refs/heads/${input.branch}`, sha: commit.data.sha });
  // The branch is Charthouse's own, rebuilt on the base each time.
  else await call("PATCH", `/git/refs/heads/${branchPath}`, { sha: commit.data.sha, force: true });

  const open = await call<{ html_url: string }[]>("GET", `/pulls?state=open&head=${enc(`${owner}:${input.branch}`)}`);
  if (open.data[0]) return { branch: input.branch, commit: commit.data.sha, prUrl: open.data[0].html_url, changed: true };
  const pr = await call<{ html_url: string }>("POST", "/pulls", { title: input.title, head: input.branch, base: repo.baseBranch, body: input.body });
  return { branch: input.branch, commit: commit.data.sha, prUrl: pr.data.html_url, changed: true };
}

// ---------------------------------------------------------------------------
// Local (development)

async function localPath(repo: GitopsRepo, deps: GitOpsDeps): Promise<string> {
  if (!deps.localRoot) throw new DomainError("SOURCE_UNREACHABLE", "Local GitOps repos are off (set GITOPS_LOCAL_ROOT for development)");
  let path: string;
  let root: string;
  try {
    path = await realpath(fileURLToPath(repo.url));
    root = await realpath(deps.localRoot);
  } catch {
    throw new DomainError("SOURCE_UNREACHABLE", `${repo.url} doesn't exist`);
  }
  if (path !== root && !path.startsWith(root + sep)) throw new DomainError("SOURCE_UNREACHABLE", `${repo.url} is outside GITOPS_LOCAL_ROOT`);
  return path;
}

async function git(args: string[], cwd?: string, opts: { raw?: boolean } = {}): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.file.allow=always", ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", HOME: tmpdir() },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new DomainError("SOURCE_UNREACHABLE", `git ${args[0]}: ${err.trim().split("\n").at(-1) ?? code}`);
  return opts.raw ? out : out.trim();
}

async function proposeLocal(repo: GitopsRepo, deps: GitOpsDeps, input: ProposeInput): Promise<ProposeResult> {
  const remote = await localPath(repo, deps);
  const work = await mkdtemp(join(tmpdir(), "charthouse-gitops-"));
  try {
    await git(["clone", "--quiet", "--single-branch", "--branch", repo.baseBranch, remote, work]);
    await git(["checkout", "--quiet", "-b", input.branch], work);
    for (const f of input.files) {
      const target = join(work, ...f.path.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, f.content);
    }
    // git rm: the paths are tracked files on the base (proposeChange checked); `--` keeps them from being read as options.
    if (input.deletes?.length) await git(["rm", "--quiet", "--", ...input.deletes], work);
    await git(["add", "-A"], work);
    const status = await git(["status", "--porcelain"], work);
    if (!status) return { branch: input.branch, commit: null, prUrl: null, changed: false };
    await git(["-c", "user.name=Charthouse", "-c", "user.email=charthouse@localhost", "commit", "--quiet", "-m", `${input.title}\n\n${input.body}`], work);
    await git(["push", "--quiet", "--force", "origin", `HEAD:refs/heads/${input.branch}`], work);
    return { branch: input.branch, commit: await git(["rev-parse", "HEAD"], work), prUrl: null, changed: true };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Reading the base branch (hand-edit detection)

const READ_CONCURRENCY = 8;

async function readGithub(repo: GitopsRepo, deps: GitOpsDeps, paths: string[]): Promise<Map<string, string | null>> {
  const { call } = await githubClient(repo, deps);
  const enc = encodeURIComponent;
  const ref = enc(repo.baseBranch);
  const out = new Map<string, string | null>();
  const queue = [...paths];
  let total = 0;
  const worker = async () => {
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      const res = await call<{ type?: string; encoding?: string; content?: string; sha?: string }>("GET", `/contents/${path.split("/").map(enc).join("/")}?ref=${ref}`, undefined, [404]);
      if (res.status === 404 || res.data?.type !== "file") {
        out.set(path, null);
        continue;
      }
      let b64 = res.data.encoding === "base64" ? res.data.content : undefined;
      // Files over 1 MB come back without content: read the blob instead.
      if (b64 === undefined && res.data.sha) b64 = (await call<{ content: string; encoding: string }>("GET", `/git/blobs/${enc(res.data.sha)}`)).data.content;
      const text = Buffer.from(b64 ?? "", "base64").toString("utf8");
      total += text.length;
      if (total > MAX_TOTAL_BYTES) throw new DomainError("SOURCE_UNREACHABLE", "Files to compare are larger than 10 MiB");
      out.set(path, text);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, paths.length) }, worker));
  return out;
}

async function readLocal(repo: GitopsRepo, deps: GitOpsDeps, paths: string[]): Promise<Map<string, string | null>> {
  const remote = await localPath(repo, deps);
  const ref = `refs/heads/${repo.baseBranch}`;
  const out = new Map<string, string | null>(paths.map((p) => [p, null]));
  // Which paths exist on the base branch (git show fails on a missing one, which is indistinguishable from other errors).
  const listed = await git(["--git-dir", remote, "ls-tree", "-r", "--name-only", "-z", ref, "--", ...paths], undefined, { raw: true });
  const existing = new Set(listed.split("\0").filter(Boolean));
  for (const path of paths) {
    if (existing.has(path)) out.set(path, await git(["--git-dir", remote, "cat-file", "blob", `${ref}:${path}`], undefined, { raw: true }));
  }
  return out;
}

async function listGithub(repo: GitopsRepo, deps: GitOpsDeps, dirs: string[]): Promise<string[]> {
  const { call } = await githubClient(repo, deps);
  const enc = encodeURIComponent;
  const ref = enc(repo.baseBranch);
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    const res = await call<{ type: string; path: string }[] | { type: string }>("GET", `/contents/${dir.split("/").map(enc).join("/")}?ref=${ref}`, undefined, [404]);
    if (res.status === 404 || !Array.isArray(res.data)) return;
    for (const e of res.data) {
      if (e.type === "file") out.push(e.path);
      else if (e.type === "dir") {
        if (depth >= MAX_LIST_DEPTH) throw new DomainError("CONFLICT", `${dir} is nested deeper than ${MAX_LIST_DEPTH} levels`);
        await walk(e.path, depth + 1);
      }
      if (out.length > MAX_LISTED_FILES) throw new DomainError("CONFLICT", `More than ${MAX_LISTED_FILES} files under ${dirs.join(", ")}`);
    }
  };
  for (const d of dirs) await walk(d, 1);
  return out;
}

async function listLocal(repo: GitopsRepo, deps: GitOpsDeps, dirs: string[]): Promise<string[]> {
  const remote = await localPath(repo, deps);
  const listed = await git(["--git-dir", remote, "ls-tree", "-r", "--name-only", "-z", `refs/heads/${repo.baseBranch}`, "--", ...dirs.map((d) => `${d}/`)], undefined, { raw: true });
  const out = listed.split("\0").filter(Boolean);
  if (out.length > MAX_LISTED_FILES) throw new DomainError("CONFLICT", `More than ${MAX_LISTED_FILES} files under ${dirs.join(", ")}`);
  return out;
}

/**
 * Every file under each directory on the repo's base branch (recursively);
 * none for a directory that isn't there. Read-only; the same path checks as
 * writes, bounded in depth and count. Removals use it to delete a directory.
 */
export async function listBaseFiles(repo: GitopsRepo, deps: GitOpsDeps, dirs: string[]): Promise<string[]> {
  const clean = [...new Set(dirs.map((d) => d.replace(/\/+$/, "")))];
  if (!clean.length) return [];
  for (const d of clean) assertSafePath(d);
  let files: string[];
  switch (repo.provider) {
    case "github":
      files = await listGithub(repo, deps, clean);
      break;
    case "gitlab":
      files = await listGitlab(repo, deps, clean);
      break;
    case "gitea":
      files = await listGitea(repo, deps, clean);
      break;
    default:
      files = await listLocal(repo, deps, clean);
  }
  // Only what's really under the asked directories, each once.
  return [...new Set(files.filter((f) => clean.some((d) => f.startsWith(`${d}/`))))].sort();
}

/**
 * The current content of each path on the repo's base branch, or null where
 * the path doesn't exist. Read-only; the same safety checks as writes.
 */
export async function readBaseFiles(repo: GitopsRepo, deps: GitOpsDeps, paths: string[]): Promise<Map<string, string | null>> {
  if (!paths.length) return new Map();
  if (paths.length > MAX_FILES) throw new DomainError("CONFLICT", `Too many files to compare (${paths.length})`);
  for (const p of paths) assertSafePath(p);
  switch (repo.provider) {
    case "github":
      return readGithub(repo, deps, paths);
    case "gitlab":
      return readGitlab(repo, deps, paths);
    case "gitea":
      return readGitea(repo, deps, paths);
    default:
      return readLocal(repo, deps, paths);
  }
}

// ---------------------------------------------------------------------------

/**
 * Propose files (and deletions) on a charthouse/… branch of the repo, and open
 * a PR where the provider has them. Deletions the base branch doesn't have are
 * dropped first; with nothing left to write or delete, nothing is proposed.
 */
export async function proposeChange(repo: GitopsRepo, deps: GitOpsDeps, input: ProposeInput): Promise<ProposeResult> {
  assertProposalBranch(input.branch, repo.baseBranch);
  checkFiles(input.files, input.deletes);
  if (input.deletes?.length) {
    const present = await readBaseFiles(repo, deps, input.deletes);
    const deletes = input.deletes.filter((p) => present.get(p) != null);
    if (!input.files.length && !deletes.length) return { branch: input.branch, commit: null, prUrl: null, changed: false };
    input = { ...input, deletes };
  }
  switch (repo.provider) {
    case "github":
      return proposeGithub(repo, deps, input);
    case "gitlab":
      return proposeGitlab(repo, deps, input);
    case "gitea":
      return proposeGitea(repo, deps, input);
    default:
      return proposeLocal(repo, deps, input);
  }
}

/**
 * Why a GitHub token can't push, from `GET /repos/{owner}/{repo}`, or null.
 * `permissions.push` is the authenticated user's collaborator role, so it only
 * means something for a token. For the App it is always false (an
 * installation is not a collaborator); its write access is proven instead by
 * the token mint, which asks for contents:write and which GitHub refuses when
 * the installation doesn't grant it.
 */
export function githubPushRefusal(auth: GitopsRepo["auth"], permissions: { push?: boolean } | undefined): string | null {
  if (auth === "app") return null;
  return permissions && !permissions.push ? "The token can read the repo but not push branches" : null;
}

/** Can Charthouse reach the repo and its base branch with the configured credentials? */
export async function checkRepo(db: Db, orgId: OrgId, deps: GitOpsDeps, id: string): Promise<{ ok: boolean; message: string }> {
  const repo = await getRepo(db, orgId, id);
  try {
    if (repo.provider === "github") {
      const { call } = await githubClient(repo, deps);
      const r = await call<{ permissions?: { push?: boolean } }>("GET", "");
      await call("GET", `/git/ref/heads/${repo.baseBranch.split("/").map(encodeURIComponent).join("/")}`);
      const refusal = githubPushRefusal(repo.auth, r.data.permissions);
      if (refusal) return { ok: false, message: refusal };
      return { ok: true, message: `Reached ${repo.url}, branch ${repo.baseBranch}` };
    }
    if (repo.provider === "gitlab") return await checkGitlab(repo, deps);
    if (repo.provider === "gitea") return await checkGitea(repo, deps);
    const path = await localPath(repo, deps);
    const heads = await git(["ls-remote", "--heads", path, repo.baseBranch]);
    if (!heads) return { ok: false, message: `Branch ${repo.baseBranch} not found` };
    return { ok: true, message: `Reached ${repo.url}, branch ${repo.baseBranch}` };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}

/**
 * The GitHub App's write test: mint an installation token for one repo, asking
 * for contents:write and pull_requests:write. GitHub refuses the mint when the
 * App isn't installed there or the installation doesn't grant write, so a
 * successful mint is the proof (a collaborator `push` flag means nothing for
 * an App; see githubPushRefusal). The repo need not be connected yet.
 */
export async function checkGithubAppMint(db: Db, orgId: OrgId, deps: GitOpsDeps, input: { url: string; apiUrl?: string | null }): Promise<{ ok: boolean; message: string }> {
  const parsed = parseGithubUrl(input.url);
  if (!parsed) return { ok: false, message: "GitHub repo URL: https://github.com/<owner>/<repo>" };
  try {
    await assertGithubAppRepoFree(db, orgId, input.url);
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
  const now = new Date();
  const repo: GitopsRepo = { id: "00000000-0000-0000-0000-000000000000", organizationId: orgId, name: "check", provider: "github", url: input.url, apiUrl: input.apiUrl ?? null, baseBranch: "main", pathPrefix: "", auth: "app", credentialsRef: null, createdAt: now, updatedAt: now };
  try {
    await githubClient(repo, deps);
    return { ok: true, message: `Minted a token for ${parsed.owner}/${parsed.repo} with contents: write` };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}
