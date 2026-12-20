/**
 * Mirror writer: replace the whole content of a `charthouse/…` branch with a
 * set of files, as one commit on top of that branch's previous head (or a
 * root commit), force-updating the ref. No pull request: the branch is a
 * mirror, never merged. An unchanged tree makes no commit.
 *
 * Same rules as the GitOps writers (gitops.ts): only `charthouse/…` branches,
 * never the base branch; plain repo-relative paths; size caps; tokens from
 * the secret named by credentialsRef (or the GitHub App), never the database.
 *
 * INTEGRATION NOTE: gitops.ts doesn't expose a no-PR push or its GitHub
 * client, so this file re-implements the GitHub calls (token and App auth via
 * the exported appJwt) and the local git CLI. Once gitops.ts exports a
 * `pushMirror(repo, deps, { branch, files, message })` per provider (GitHub,
 * GitLab, Gitea, local), pushMirror here should delegate to it.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { DomainError } from "./errors";
import { appJwt, assertProposalBranch, NO_GITHUB_APP, resolveGithubApp, type FileChange, type GitOpsDeps, type GitopsRepo } from "./gitops";

export type MirrorResult = { branch: string; commit: string | null; changed: boolean; files: number };

const MAX_FILES = 5000;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
// Like gitops.assertSafePath, but dotfiles (.helmignore) are fine; `.`, `..` and .git aren't.
const SEGMENT = /^[A-Za-z0-9_@+=.-]+$/;

export function assertMirrorPath(path: string) {
  const parts = path.split("/");
  if (!path || path.length > 512 || parts.some((p) => !SEGMENT.test(p) || p === "." || p === "..") || parts.some((p) => p === ".git")) {
    throw new DomainError("CONFLICT", `Refusing to write ${JSON.stringify(path)}: not a plain repo-relative path`);
  }
}

function checkFiles(files: FileChange[]) {
  if (files.length > MAX_FILES) throw new DomainError("CONFLICT", `Snapshot has too many files (${files.length} > ${MAX_FILES})`);
  const seen = new Set<string>();
  let total = 0;
  for (const f of files) {
    assertMirrorPath(f.path);
    if (seen.has(f.path)) throw new DomainError("CONFLICT", `${f.path} written twice`);
    seen.add(f.path);
    total += Buffer.byteLength(f.content);
  }
  if (total > MAX_TOTAL_BYTES) throw new DomainError("CONFLICT", "Snapshot is larger than 20 MiB");
}

export async function pushMirror(repo: GitopsRepo, deps: GitOpsDeps, input: { branch: string; files: FileChange[]; message: string }): Promise<MirrorResult> {
  assertProposalBranch(input.branch, repo.baseBranch);
  checkFiles(input.files);
  const provider = repo.provider as string;
  if (provider === "local") return mirrorLocal(repo, deps, input);
  if (provider === "github") return mirrorGithub(repo, deps, input);
  throw new DomainError("CONFLICT", `Backups to ${provider} repos aren't supported yet`);
}

// ---------------------------------------------------------------------------
// Local (development, tests)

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

async function git(args: string[], cwd?: string): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.file.allow=always", "-c", "user.name=Charthouse", "-c", "user.email=charthouse@localhost", ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", HOME: tmpdir() },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new DomainError("SOURCE_UNREACHABLE", `git ${args[0]}: ${err.trim().split("\n").at(-1) ?? code}`);
  return out.trim();
}

async function mirrorLocal(repo: GitopsRepo, deps: GitOpsDeps, input: { branch: string; files: FileChange[]; message: string }): Promise<MirrorResult> {
  const remote = await localPath(repo, deps);
  const ref = `refs/heads/${input.branch}`;
  const work = await mkdtemp(join(tmpdir(), "charthouse-backup-"));
  try {
    await git(["init", "--quiet", work]);
    const head = (await git(["ls-remote", remote, ref])).split(/\s+/)[0] || null;
    if (head) await git(["fetch", "--quiet", remote, ref], work);
    for (const f of input.files) {
      const target = join(work, ...f.path.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, f.content);
    }
    // The index holds exactly the snapshot: files gone from the data disappear from the branch.
    await git(["add", "-A"], work);
    const tree = await git(["write-tree"], work);
    if (head && (await git(["rev-parse", `${head}^{tree}`], work)) === tree) return { branch: input.branch, commit: head, changed: false, files: input.files.length };
    const commit = await git(["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", input.message], work);
    await git(["push", "--quiet", "--force", remote, `${commit}:${ref}`], work);
    return { branch: input.branch, commit, changed: true, files: input.files.length };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// GitHub (REST Git Data API)

function parseGithubUrl(url: string): { host: string; owner: string; repo: string } | null {
  const m = /^https:\/\/([a-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url);
  return m ? { host: m[1]!, owner: m[2]!, repo: m[3]! } : null;
}

async function githubToken(repo: GitopsRepo, deps: GitOpsDeps, api: string, parsed: { owner: string; repo: string }, doFetch: typeof fetch): Promise<string> {
  if (repo.auth !== "app") {
    const token = repo.credentialsRef ? await deps.resolveToken(repo.credentialsRef) : null;
    if (!token) throw new DomainError("SOURCE_UNREACHABLE", `No token for ${repo.name}: set credentialsRef to a secret that holds one`);
    return token;
  }
  const app = await resolveGithubApp(deps, repo.organizationId);
  if (!app) throw new DomainError("SOURCE_UNREACHABLE", NO_GITHUB_APP);
  const jwt = appJwt(app.appId, app.privateKey);
  const call = async <T>(method: string, url: string, body?: unknown): Promise<T> => {
    const res = await doFetch(url, {
      method,
      headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json", "User-Agent": "charthouse" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new DomainError("SOURCE_UNREACHABLE", "GitHub response too large");
    if (!res.ok) throw new DomainError("SOURCE_UNREACHABLE", `GitHub App ${method} ${new URL(url).pathname}: ${res.status}`);
    return JSON.parse(text) as T;
  };
  const installation = await call<{ id: number }>("GET", `${api}/repos/${parsed.owner}/${parsed.repo}/installation`);
  const minted = await call<{ token: string }>("POST", `${api}/app/installations/${installation.id}/access_tokens`, { repositories: [parsed.repo], permissions: { contents: "write", metadata: "read" } });
  return minted.token;
}

async function mirrorGithub(repo: GitopsRepo, deps: GitOpsDeps, input: { branch: string; files: FileChange[]; message: string }): Promise<MirrorResult> {
  const parsed = parseGithubUrl(repo.url);
  if (!parsed) throw new DomainError("INVALID_CHART", "Not a GitHub repo URL", { problems: [] });
  const api = (repo.apiUrl ?? (parsed.host === "github.com" ? "https://api.github.com" : `https://${parsed.host}/api/v3`)).replace(/\/+$/, "");
  const host = new URL(api).host;
  if (host !== "api.github.com" && !(deps.githubApiHosts ?? []).includes(host)) throw new DomainError("SOURCE_UNREACHABLE", `${host} isn't an allowed GitHub API host (GITOPS_GITHUB_API_HOSTS)`);
  const doFetch = deps.fetch ?? fetch;
  const token = await githubToken(repo, deps, api, parsed, doFetch);
  const base = `${api}/repos/${parsed.owner}/${parsed.repo}`;
  const call = async <T>(method: string, path: string, body?: unknown, ok: number[] = []): Promise<{ status: number; data: T }> => {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json", "User-Agent": "charthouse" },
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
    if (!res.ok && !ok.includes(res.status)) throw new DomainError("SOURCE_UNREACHABLE", `GitHub ${method} ${path}: ${res.status} ${(data as { message?: string } | undefined)?.message ?? res.statusText}`);
    return { status: res.status, data };
  };
  const branchPath = input.branch.split("/").map(encodeURIComponent).join("/");
  const existing = await call<{ object: { sha: string } }>("GET", `/git/ref/heads/${branchPath}`, undefined, [404]);
  const head = existing.status === 404 ? null : existing.data.object.sha;
  const headTree = head ? (await call<{ tree: { sha: string } }>("GET", `/git/commits/${head}`)).data.tree.sha : null;
  // The full tree, no base_tree: the branch holds exactly the snapshot.
  const tree = await call<{ sha: string }>("POST", "/git/trees", { tree: input.files.map((f) => ({ path: f.path, mode: "100644", type: "blob", content: f.content })) });
  if (head && tree.data.sha === headTree) return { branch: input.branch, commit: head, changed: false, files: input.files.length };
  const commit = await call<{ sha: string }>("POST", "/git/commits", { message: input.message, tree: tree.data.sha, parents: head ? [head] : [] });
  if (head) await call("PATCH", `/git/refs/heads/${branchPath}`, { sha: commit.data.sha, force: true });
  else await call("POST", "/git/refs", { ref: `refs/heads/${input.branch}`, sha: commit.data.sha });
  return { branch: input.branch, commit: commit.data.sha, changed: true, files: input.files.length };
}
