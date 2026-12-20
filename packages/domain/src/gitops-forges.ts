/**
 * GitLab and Gitea/Forgejo writers for GitOps repos (see gitops.ts for the
 * rules every writer follows: charthouse/… branches only, never the base
 * branch; tokens from a mounted secret named by credentialsRef, never the
 * database; allow-listed API hosts with timeouts and response caps).
 *
 * - gitlab: gitlab.com or self-managed, REST API v4. One commit with every
 *   file through the Commits API (create/update actions), with `force` and
 *   `start_branch` so the charthouse/ branch is rebuilt on the base each time;
 *   then a merge request (an open one for the branch is reused).
 * - gitea: Gitea or Forgejo, REST API v1. One commit through the batch
 *   contents endpoint (`POST /repos/{owner}/{repo}/contents`, Gitea 1.20+),
 *   falling back to one commit per file on older servers; then a pull request
 *   (an open one for the branch is reused). Gitea's API can't force-move a
 *   branch, so the branch is recreated from the base when no PR is open on it,
 *   and committed on top of when one is (so the open PR isn't closed).
 */
import { DomainError } from "./errors";
import type { GitOpsDeps, GitopsRepo, ProposeInput, ProposeResult, PullState } from "./gitops";

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const READ_CONCURRENCY = 8;
/** Listing a directory (removals): at most this many files, this deep. */
const MAX_LISTED_FILES = 2000;
const MAX_LIST_DEPTH = 8;
type Call = <T>(method: string, path: string, body?: unknown, okStatuses?: number[], opts?: { raw?: boolean; headers?: Record<string, string> }) => Promise<{ status: number; data: T; etag: string | null }>;

/** https://host[:port]/a/b/c(.git) → host and the path segments (owner/…/repo). */
export function parseForgeUrl(url: string): { host: string; segments: string[] } | null {
  const m = /^https:\/\/([a-z0-9.-]+(?::\d+)?)\/((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url);
  if (!m) return null;
  const segments = m[2]!.split("/");
  if (segments.some((s) => s === "." || s === "..")) return null;
  return { host: m[1]!, segments };
}

function apiBase(repo: GitopsRepo, host: string, suffix: string): string {
  return (repo.apiUrl ?? `https://${host}${suffix}`).replace(/\/+$/, "");
}

function httpClient(label: string, base: string, headers: Record<string, string>, doFetch: typeof fetch): Call {
  return async function call<T>(method: string, path: string, body?: unknown, okStatuses: number[] = [], opts: { raw?: boolean; headers?: Record<string, string> } = {}) {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: { ...headers, Accept: "application/json", "Content-Type": "application/json", "User-Agent": "charthouse", ...opts.headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new DomainError("SOURCE_UNREACHABLE", `${label}: ${(err as Error).message}`);
    }
    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new DomainError("SOURCE_UNREACHABLE", `${label} response too large`);
    let data: T;
    if (opts.raw && res.ok) data = text as T;
    else {
      try {
        data = text ? (JSON.parse(text) as T) : (undefined as T);
      } catch {
        data = undefined as T;
      }
    }
    if (!res.ok && !okStatuses.includes(res.status)) {
      const d = data as { message?: unknown; error?: unknown } | undefined;
      const msg = typeof d?.message === "string" ? d.message : typeof d?.error === "string" ? d.error : d?.message ? JSON.stringify(d.message) : res.statusText;
      throw new DomainError("SOURCE_UNREACHABLE", `${label} ${method} ${path.split("?")[0]}: ${res.status} ${msg}`);
    }
    return { status: res.status, data, etag: res.headers.get("etag") };
  };
}

const conditional = (etag: string | null): { headers: Record<string, string> } => ({ headers: etag ? { "If-None-Match": etag } : {} });

async function tokenFor(repo: GitopsRepo, deps: GitOpsDeps): Promise<string> {
  const token = repo.credentialsRef ? await deps.resolveToken(repo.credentialsRef) : null;
  if (!token) throw new DomainError("SOURCE_UNREACHABLE", `No token for ${repo.name}: set credentialsRef to a secret that holds one`);
  return token;
}

/** Run `fn` over items with bounded concurrency. */
async function eachLimited<T>(items: T[], fn: (item: T) => Promise<void>) {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, worker));
}

function sizeGuard() {
  let total = 0;
  return (text: string) => {
    total += text.length;
    if (total > MAX_TOTAL_BYTES) throw new DomainError("SOURCE_UNREACHABLE", "Files to compare are larger than 10 MiB");
  };
}

const enc = encodeURIComponent;

// ---------------------------------------------------------------------------
// GitLab

async function gitlabClient(repo: GitopsRepo, deps: GitOpsDeps) {
  const parsed = parseForgeUrl(repo.url);
  if (!parsed || parsed.segments.length < 2) throw new DomainError("INVALID_CHART", "Not a GitLab project URL", { problems: [] });
  const api = apiBase(repo, parsed.host, "/api/v4");
  const host = new URL(api).host;
  if (host !== "gitlab.com" && !(deps.gitlabApiHosts ?? []).includes(host)) {
    throw new DomainError("SOURCE_UNREACHABLE", `${host} isn't an allowed GitLab API host (GITOPS_GITLAB_API_HOSTS)`);
  }
  const token = await tokenFor(repo, deps);
  const call = httpClient("GitLab", `${api}/projects/${enc(parsed.segments.join("/"))}`, { "PRIVATE-TOKEN": token }, deps.fetch ?? fetch);
  return { call };
}

async function readGitlabWith(call: Call, ref: string, paths: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const guard = sizeGuard();
  await eachLimited(paths, async (path) => {
    const res = await call<string>("GET", `/repository/files/${enc(path)}/raw?ref=${enc(ref)}`, undefined, [404], { raw: true });
    if (res.status === 404) return void out.set(path, null);
    guard(res.data);
    out.set(path, res.data);
  });
  return out;
}

export async function readGitlab(repo: GitopsRepo, deps: GitOpsDeps, paths: string[]): Promise<Map<string, string | null>> {
  const { call } = await gitlabClient(repo, deps);
  return readGitlabWith(call, repo.baseBranch, paths);
}

export async function proposeGitlab(repo: GitopsRepo, deps: GitOpsDeps, input: ProposeInput): Promise<ProposeResult> {
  const { call } = await gitlabClient(repo, deps);
  // The commit starts from the base, so each file is a create or an update relative to it.
  const current = await readGitlabWith(
    call,
    repo.baseBranch,
    input.files.map((f) => f.path),
  );
  const actions: Record<string, string>[] = [
    ...input.files
      .filter((f) => current.get(f.path) !== f.content)
      .map((f) => ({ action: current.get(f.path) == null ? "create" : "update", file_path: f.path, content: f.content })),
    // Deletions: paths the base has (proposeChange checked), so "delete" always applies.
    ...(input.deletes ?? []).map((path) => ({ action: "delete", file_path: path })),
  ];
  if (!actions.length) return { branch: input.branch, commit: null, prUrl: null, changed: false };

  // force + start_branch: the charthouse/ branch is Charthouse's own, rebuilt on the base each time.
  const commit = await call<{ id: string }>("POST", "/repository/commits", {
    branch: input.branch,
    start_branch: repo.baseBranch,
    force: true,
    commit_message: `${input.title}\n\n${input.body}`,
    actions,
  });

  const open = await call<{ web_url: string }[]>("GET", `/merge_requests?state=opened&source_branch=${enc(input.branch)}&target_branch=${enc(repo.baseBranch)}`);
  if (open.data?.[0]) return { branch: input.branch, commit: commit.data.id, prUrl: open.data[0].web_url, changed: true };
  const mr = await call<{ web_url: string }>("POST", "/merge_requests", {
    source_branch: input.branch,
    target_branch: repo.baseBranch,
    title: input.title,
    description: input.body,
    remove_source_branch: true,
  });
  return { branch: input.branch, commit: commit.data.id, prUrl: mr.data.web_url, changed: true };
}

/** Every file under each directory on the base branch (repository tree, recursive, paginated); none for a missing directory. */
export async function listGitlab(repo: GitopsRepo, deps: GitOpsDeps, dirs: string[]): Promise<string[]> {
  const { call } = await gitlabClient(repo, deps);
  const out: string[] = [];
  for (const dir of dirs) {
    for (let page = 1; ; page++) {
      const res = await call<{ path: string; type: string }[]>("GET", `/repository/tree?path=${enc(dir)}&ref=${enc(repo.baseBranch)}&recursive=true&per_page=100&page=${page}`, undefined, [404]);
      if (res.status === 404) break;
      const items = res.data ?? [];
      out.push(...items.filter((i) => i.type === "blob").map((i) => i.path));
      if (out.length > MAX_LISTED_FILES) throw new DomainError("CONFLICT", `More than ${MAX_LISTED_FILES} files under ${dirs.join(", ")}`);
      if (items.length < 100) break;
    }
  }
  return out;
}

/** A merge request's state (pull-requests.ts): opened, merged (merge or squash commit), closed/locked; head pipeline as checks. */
export async function gitlabPullState(repo: GitopsRepo, deps: GitOpsDeps, iid: number, etag: string | null): Promise<PullState> {
  const { call } = await gitlabClient(repo, deps);
  const res = await call<{ state: string; merge_commit_sha?: string | null; squash_commit_sha?: string | null; has_conflicts?: boolean; head_pipeline?: { status?: string } | null }>("GET", `/merge_requests/${iid}`, undefined, [304, 404], conditional(etag));
  if (res.status === 304) return { notModified: true };
  if (res.status === 404) return { notModified: false, state: "closed", mergeCommit: null, checks: null, etag: null, gone: true };
  const d = res.data;
  const state = d.state === "merged" ? "merged" : d.state === "opened" ? "open" : "closed";
  const pipeline = d.head_pipeline?.status;
  const checks = state !== "open" ? null : d.has_conflicts ? "conflict" : pipeline === "success" ? "passing" : pipeline === "failed" || pipeline === "canceled" ? "failing" : pipeline ? "pending" : null;
  return { notModified: false, state, mergeCommit: state === "merged" ? (d.merge_commit_sha ?? d.squash_commit_sha ?? null) : null, checks, etag: res.etag };
}

/** Merge a merge request (keep-current auto-merge): GitLab refuses unless it's mergeable (pipelines and approvals as the project requires). */
export async function mergeGitlab(repo: GitopsRepo, deps: GitOpsDeps, iid: number): Promise<{ mergeCommit: string | null }> {
  const { call } = await gitlabClient(repo, deps);
  const res = await call<{ merge_commit_sha?: string | null; squash_commit_sha?: string | null }>("PUT", `/merge_requests/${iid}/merge`, { should_remove_source_branch: true });
  return { mergeCommit: res.data?.merge_commit_sha ?? res.data?.squash_commit_sha ?? null };
}

export async function checkGitlab(repo: GitopsRepo, deps: GitOpsDeps): Promise<{ ok: boolean; message: string }> {
  const { call } = await gitlabClient(repo, deps);
  const p = await call<{ permissions?: { project_access?: { access_level: number } | null; group_access?: { access_level: number } | null } }>("GET", "");
  await call("GET", `/repository/branches/${enc(repo.baseBranch)}`);
  const levels = [p.data?.permissions?.project_access?.access_level, p.data?.permissions?.group_access?.access_level].filter((l): l is number => typeof l === "number");
  // 30 = Developer: can push non-protected branches and open merge requests.
  if (levels.length && Math.max(...levels) < 30) return { ok: false, message: "The token can read the project but not push branches (needs the Developer role or higher)" };
  return { ok: true, message: `Reached ${repo.url}, branch ${repo.baseBranch}` };
}

// ---------------------------------------------------------------------------
// Gitea / Forgejo

async function giteaClient(repo: GitopsRepo, deps: GitOpsDeps) {
  const parsed = parseForgeUrl(repo.url);
  if (!parsed || parsed.segments.length !== 2) throw new DomainError("INVALID_CHART", "Not a Gitea repo URL", { problems: [] });
  const api = apiBase(repo, parsed.host, "/api/v1");
  const host = new URL(api).host;
  if (!(deps.giteaApiHosts ?? []).includes(host)) {
    throw new DomainError("SOURCE_UNREACHABLE", `${host} isn't an allowed Gitea API host (GITOPS_GITEA_API_HOSTS)`);
  }
  const token = await tokenFor(repo, deps);
  const [owner, name] = parsed.segments as [string, string];
  const call = httpClient("Gitea", `${api}/repos/${enc(owner)}/${enc(name)}`, { Authorization: `token ${token}` }, deps.fetch ?? fetch);
  return { call };
}

type GiteaFile = { content: string; sha: string };

async function readGiteaWith(call: Call, ref: string, paths: string[]): Promise<Map<string, GiteaFile | null>> {
  const out = new Map<string, GiteaFile | null>();
  const guard = sizeGuard();
  await eachLimited(paths, async (path) => {
    const res = await call<{ type?: string; encoding?: string | null; content?: string | null; sha?: string }>("GET", `/contents/${path.split("/").map(enc).join("/")}?ref=${enc(ref)}`, undefined, [404]);
    if (res.status === 404 || res.data?.type !== "file" || !res.data.sha) return void out.set(path, null);
    const text = Buffer.from(res.data.content ?? "", res.data.encoding === "base64" ? "base64" : "utf8").toString("utf8");
    guard(text);
    out.set(path, { content: text, sha: res.data.sha });
  });
  return out;
}

export async function readGitea(repo: GitopsRepo, deps: GitOpsDeps, paths: string[]): Promise<Map<string, string | null>> {
  const { call } = await giteaClient(repo, deps);
  const files = await readGiteaWith(call, repo.baseBranch, paths);
  return new Map([...files].map(([p, f]) => [p, f?.content ?? null]));
}

type GiteaPull = { html_url: string; head?: { ref?: string }; base?: { ref?: string } };

async function openGiteaPull(call: Call, branch: string, base: string): Promise<GiteaPull | null> {
  for (let page = 1; page <= 10; page++) {
    const res = await call<GiteaPull[]>("GET", `/pulls?state=open&limit=50&page=${page}`);
    const list = res.data ?? [];
    const hit = list.find((p) => p.head?.ref === branch && p.base?.ref === base);
    if (hit) return hit;
    if (list.length < 50) break;
  }
  return null;
}

export async function proposeGitea(repo: GitopsRepo, deps: GitOpsDeps, input: ProposeInput): Promise<ProposeResult> {
  const { call } = await giteaClient(repo, deps);
  const deletes = input.deletes ?? [];
  const paths = [...input.files.map((f) => f.path), ...deletes];
  const onBase = await readGiteaWith(call, repo.baseBranch, paths);
  if (input.files.every((f) => onBase.get(f.path)?.content === f.content) && deletes.every((p) => !onBase.get(p))) return { branch: input.branch, commit: null, prUrl: null, changed: false };

  const branchPath = input.branch.split("/").map(enc).join("/");
  let exists = (await call("GET", `/branches/${branchPath}`, undefined, [404])).status !== 404;
  let pull = exists ? await openGiteaPull(call, input.branch, repo.baseBranch) : null;
  if (exists && !pull) {
    // No PR rides on it: drop the stale branch so it's recreated from the base.
    await call("DELETE", `/branches/${branchPath}`, undefined, [404]);
    exists = false;
  }

  // Changes relative to what the commit starts from: the base for a new branch, the branch itself otherwise.
  const from = exists ? await readGiteaWith(call, input.branch, paths) : onBase;
  const ops: { operation: "create" | "update" | "delete"; path: string; content?: string; sha?: string }[] = [
    ...input.files
      .filter((f) => from.get(f.path)?.content !== f.content)
      .map((f) => {
        const cur = from.get(f.path);
        return { operation: cur ? ("update" as const) : ("create" as const), path: f.path, content: Buffer.from(f.content).toString("base64"), ...(cur ? { sha: cur.sha } : {}) };
      }),
    // Deletions of what the commit's starting point still has (an open PR's branch may already lack them).
    ...deletes.flatMap((path) => {
      const cur = from.get(path);
      return cur ? [{ operation: "delete" as const, path, sha: cur.sha }] : [];
    }),
  ];
  const message = `${input.title}\n\n${input.body}`;
  const target: Record<string, string> = exists ? { branch: input.branch } : { branch: repo.baseBranch, new_branch: input.branch };

  let commit: string | null = null;
  if (ops.length) {
    const batch = await call<{ commit?: { sha?: string } }>("POST", "/contents", { ...target, message, files: ops }, [404, 405]);
    if (batch.status === 404 || batch.status === 405) {
      // Gitea before 1.20: one commit per file. The first creates the branch when needed.
      let t: Record<string, string> = target;
      for (const op of ops) {
        const path = `/contents/${op.path.split("/").map(enc).join("/")}`;
        const body = { ...t, message, ...(op.content !== undefined ? { content: op.content } : {}), ...(op.sha ? { sha: op.sha } : {}) };
        const res = await call<{ commit?: { sha?: string } }>(op.operation === "create" ? "POST" : op.operation === "delete" ? "DELETE" : "PUT", path, body);
        commit = res.data?.commit?.sha ?? commit;
        t = { branch: input.branch };
      }
    } else commit = batch.data?.commit?.sha ?? null;
  }

  pull ??= await openGiteaPull(call, input.branch, repo.baseBranch);
  if (pull) return { branch: input.branch, commit, prUrl: pull.html_url, changed: true };
  const pr = await call<{ html_url: string }>("POST", "/pulls", { head: input.branch, base: repo.baseBranch, title: input.title, body: input.body });
  return { branch: input.branch, commit, prUrl: pr.data.html_url, changed: true };
}

/** Every file under each directory on the base branch (contents API, walked); none for a missing directory. */
export async function listGitea(repo: GitopsRepo, deps: GitOpsDeps, dirs: string[]): Promise<string[]> {
  const { call } = await giteaClient(repo, deps);
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    const res = await call<{ type: string; path: string }[] | { type: string }>("GET", `/contents/${dir.split("/").map(enc).join("/")}?ref=${enc(repo.baseBranch)}`, undefined, [404]);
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

/** A pull request's state on Gitea/Forgejo (pull-requests.ts); `mergeable: false` while open is a conflict. Checks aren't read (a second call). */
export async function giteaPullState(repo: GitopsRepo, deps: GitOpsDeps, index: number, etag: string | null): Promise<PullState> {
  const { call } = await giteaClient(repo, deps);
  const res = await call<{ state: string; merged?: boolean; merge_commit_sha?: string | null; mergeable?: boolean }>("GET", `/pulls/${index}`, undefined, [304, 404], conditional(etag));
  if (res.status === 304) return { notModified: true };
  if (res.status === 404) return { notModified: false, state: "closed", mergeCommit: null, checks: null, etag: null, gone: true };
  const d = res.data;
  const state = d.merged ? "merged" : d.state === "open" ? "open" : "closed";
  return { notModified: false, state, mergeCommit: d.merged ? (d.merge_commit_sha ?? null) : null, checks: state === "open" && d.mergeable === false ? "conflict" : null, etag: res.etag };
}

/** Merge a pull request on Gitea/Forgejo (branch protection's required checks still apply on the forge). */
export async function mergeGitea(repo: GitopsRepo, deps: GitOpsDeps, index: number): Promise<{ mergeCommit: string | null }> {
  const { call } = await giteaClient(repo, deps);
  await call("POST", `/pulls/${index}/merge`, { Do: "merge", delete_branch_after_merge: true });
  return { mergeCommit: null };
}

export async function checkGitea(repo: GitopsRepo, deps: GitOpsDeps): Promise<{ ok: boolean; message: string }> {
  const { call } = await giteaClient(repo, deps);
  const r = await call<{ permissions?: { push?: boolean } }>("GET", "");
  await call("GET", `/branches/${repo.baseBranch.split("/").map(enc).join("/")}`);
  if (r.data?.permissions && !r.data.permissions.push) return { ok: false, message: "The token can read the repo but not push branches" };
  return { ok: true, message: `Reached ${repo.url}, branch ${repo.baseBranch}` };
}
