/**
 * Git chart sources: one chart directory at one ref (branch, tag or commit)
 * of a Git repository on GitHub (or GitHub Enterprise), GitLab or
 * Gitea/Forgejo, imported as a normal chart version (read-only; new versions
 * arrive by re-import or scheduled sync).
 *
 * How it's fetched, and why:
 * - Through the forge's REST API, never `git`: resolve the ref to a commit
 *   (that SHA is recorded as the version's provenance), then download that
 *   commit's tar.gz archive. No git hooks, no git config, no checkout, and
 *   nothing is written to disk: the archive is streamed through gunzip and a
 *   small tar reader in memory, and only the chart directory's files are kept.
 *   (A `git` CLI fallback for other hosts is deliberately not offered: git
 *   does its own DNS and connects itself, so the SSRF guard couldn't pin it.)
 * - Hosts: github.com and gitlab.com, plus the operator's GitOps allow-lists
 *   (GITOPS_GITHUB_API_HOSTS, GITOPS_GITLAB_API_HOSTS, GITOPS_GITEA_API_HOSTS).
 *   Any other host is refused. Every request goes through the SSRF guard
 *   (safe-fetch.ts) with a timeout, and redirects are followed here, hop by
 *   hop, re-checked.
 * - Credentials: none (public repos), a forge token from a source secret
 *   (source-credentials.ts: bound to hosts and orgs, name stored, never the
 *   token), or Charthouse's GitHub App (a contents:read installation token for
 *   that one repo; App repos are bound to the first organization that uses
 *   them, as for GitOps repos). Never a user's OAuth token. The token goes to
 *   the forge's API host only: a redirect to another host (GitHub's codeload)
 *   is followed without it.
 * - Limits: the download is capped (MAX_GIT_ARCHIVE_BYTES), so is everything
 *   gunzip produces (MAX_GIT_EXPANDED_BYTES), and the kept chart directory
 *   is held to the archive limits (archive.ts LIMITS). An entry that climbs
 *   out of the archive (`..`, absolute) fails the import; so does a symlink or
 *   hard link inside the chart directory.
 * - The chart directory is packaged into a .tgz in memory (deterministic:
 *   sorted, fixed mtime) and goes through the same validation and import as
 *   an upload (readChartArchive, importArchive), subcharts in charts/ included.
 *   Dependencies Chart.yaml declares but charts/ doesn't vendor are reported
 *   as problems: Charthouse doesn't fetch them.
 * - Published versions are immutable: the same Chart.yaml version from a
 *   commit whose chart files differ is refused (charts.ts importArchive).
 */
import { createHash } from "node:crypto";

import { parseChartYaml } from "@charthouse/core/chart";
import { COMMIT_SHA, gitSourceName, isValidGitRef, normalizeChartPath, parseGitRepoUrl, shortSha, unvendoredDependencies, type GitRepoUrl } from "@charthouse/core/git-source";
import { satisfies } from "@charthouse/core/range";
import type { ChartVersionProvenance, Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";
import { createTarGzip } from "nanotar";

import { LIMITS, MAX_ARCHIVE_BYTES, readChartArchive } from "./archive";
import type { BlobStore } from "./blobs";
import { importArchive, type ImportOutcome } from "./charts";
import { DomainError } from "./errors";
import { assertGithubAppRepoFree, installationToken, NO_GITHUB_APP, READ_PERMISSIONS } from "./gitops";
import type { FetchLike } from "./helm-repo";
import { safeFetch } from "./safe-fetch";
import { gitSourceToken, type SourceDeps } from "./source-credentials";
import type { OrgId } from "./scope";

const { chartSources } = schema;

/** The forge's tar.gz of a whole commit: compressed bytes downloaded at most. */
export const MAX_GIT_ARCHIVE_BYTES = 100 * 1024 * 1024;
/** Everything gunzip produces from it (the whole repo at that commit), counted, not kept. */
export const MAX_GIT_EXPANDED_BYTES = 512 * 1024 * 1024;
const TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;
const MAX_API_BYTES = 1024 * 1024;
/** Pax / GNU long-name records: a path, not a payload. */
const MAX_META_BYTES = 64 * 1024;

export type GitAuth = "none" | "token" | "app";
export type GitImportInput = { repoUrl: string; ref: string; path: string; auth?: GitAuth; credentialsRef?: string | null };
export type GitImportOutcome = ImportOutcome & { commit: string; source: string };

type ForgeKind = "github" | "gitlab" | "gitea";
type Forge = { kind: ForgeKind; api: string; apiHost: string; repo: GitRepoUrl };

const problem = (field: string, message: string) => new DomainError("INVALID_CHART", message, { problems: [{ field, message }] });
const enc = encodeURIComponent;

// ---------------------------------------------------------------------------
// Input and forge

/** The checked input: canonical repo URL, ref, normalized chart path and auth. */
export function validateGitInput(input: GitImportInput): { repo: GitRepoUrl; ref: string; path: string; auth: GitAuth; credentialsRef: string | null } {
  const repo = parseGitRepoUrl(input.repoUrl);
  if (!repo) throw problem("repoUrl", "An https URL of a repository: https://github.com/<owner>/<repo> (SSH URLs and credentials in the URL aren't supported)");
  const ref = input.ref.trim();
  if (!isValidGitRef(ref)) throw problem("ref", "A branch, tag or commit SHA (e.g. main, v1.2.0)");
  const path = normalizeChartPath(input.path);
  if (path === null) throw problem("path", "The chart directory relative to the repository root, e.g. charts/my-app (no .., no hidden directories)");
  const credentialsRef = input.credentialsRef?.trim() || null;
  const auth: GitAuth = input.auth ?? (credentialsRef ? "token" : "none");
  if (auth === "token" && !credentialsRef) throw problem("credentialsRef", "Token auth needs the name of the secret holding the token");
  if (auth !== "token" && credentialsRef) throw problem("credentialsRef", "A secret is only used with token auth");
  return { repo, ref, path, auth, credentialsRef };
}

/** Which forge serves this repo, and its API base. Only allow-listed hosts. */
export function resolveForge(repo: GitRepoUrl, deps: Pick<SourceDeps, "githubApiHosts" | "gitlabApiHosts" | "giteaApiHosts">): Forge {
  const host = repo.host.toLowerCase();
  const listed = (list?: string[]) => (list ?? []).some((h) => h.toLowerCase() === host);
  const ownerRepo = (forge: Forge): Forge => {
    if (repo.segments.length !== 2) throw problem("repoUrl", `${repo.url}: expected https://${host}/<owner>/<repo>`);
    return forge;
  };
  if (host === "github.com") return ownerRepo({ kind: "github", api: "https://api.github.com", apiHost: "api.github.com", repo });
  if (listed(deps.githubApiHosts)) return ownerRepo({ kind: "github", api: `https://${host}/api/v3`, apiHost: host, repo });
  // GitLab groups nest: any depth.
  if (host === "gitlab.com" || listed(deps.gitlabApiHosts)) return { kind: "gitlab", api: `https://${host}/api/v4`, apiHost: host, repo };
  if (listed(deps.giteaApiHosts)) return ownerRepo({ kind: "gitea", api: `https://${host}/api/v1`, apiHost: host, repo });
  throw problem(
    "repoUrl",
    `${host} isn't a Git host Charthouse fetches from. Git sources are read through the GitHub, GitLab or Gitea API: github.com and gitlab.com, plus hosts the operator lists in GITOPS_GITHUB_API_HOSTS, GITOPS_GITLAB_API_HOSTS or GITOPS_GITEA_API_HOSTS.`,
  );
}

const repoPath = (f: Forge) => (f.kind === "gitlab" ? `/projects/${enc(f.repo.segments.join("/"))}` : `/repos/${f.repo.segments.map(enc).join("/")}`);

/** The headers that authenticate to the forge's API (sent to its API host only). */
async function authHeaders(db: Db, orgId: OrgId, deps: SourceDeps, forge: Forge, auth: GitAuth, credentialsRef: string | null): Promise<Record<string, string>> {
  if (auth === "none") return {};
  if (auth === "app") {
    if (forge.kind !== "github") throw problem("auth", "The GitHub App only works for GitHub repositories; use a token for GitLab and Gitea");
    await assertGithubAppRepoFree(db, orgId, forge.repo.url);
    const app = deps.githubApp ? (typeof deps.githubApp === "function" ? await deps.githubApp(orgId) : deps.githubApp) : null;
    if (!app) throw new DomainError("SOURCE_UNREACHABLE", NO_GITHUB_APP);
    const [owner, repo] = forge.repo.segments as [string, string];
    const token = await installationToken(orgId, app, forge.api, { owner, repo }, (deps.fetch ?? safeFetch) as typeof fetch, READ_PERMISSIONS);
    return { Authorization: `Bearer ${token}` };
  }
  const token = await gitSourceToken(deps, orgId, credentialsRef!, forge.repo.host);
  if (forge.kind === "gitlab") return { "PRIVATE-TOKEN": token };
  if (forge.kind === "gitea") return { Authorization: `token ${token}` };
  return { Authorization: `Bearer ${token}` };
}

/**
 * GET a forge URL, following redirects hop by hop (each through the guarded fetch): the auth headers go only to
 * the forge's API host over https, never to a host a redirect names.
 */
async function forgeGet(doFetch: FetchLike, forge: Forge, rawUrl: string, headers: Record<string, string>, accept: string, signal: AbortSignal): Promise<Response> {
  let url = new URL(rawUrl);
  for (let hop = 0; ; hop++) {
    if (url.protocol !== "https:") throw new DomainError("SOURCE_UNREACHABLE", `${forge.repo.host}: refusing a non-https URL (${url.protocol})`);
    const send = url.host.toLowerCase() === forge.apiHost.toLowerCase() ? headers : {};
    let res: Response;
    try {
      res = await doFetch(url.toString(), { headers: { ...send, Accept: accept, "User-Agent": "charthouse" }, redirect: "manual", signal });
    } catch (err) {
      if (err instanceof DomainError) throw err;
      throw new DomainError("SOURCE_UNREACHABLE", `${url.host}: ${(err as Error).message}`);
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) throw new DomainError("SOURCE_UNREACHABLE", `${url.host}: redirect without a location`);
      if (hop >= MAX_REDIRECTS) throw new DomainError("SOURCE_UNREACHABLE", `${url.host}: more than ${MAX_REDIRECTS} redirects`);
      try {
        url = new URL(location, url);
      } catch {
        throw new DomainError("SOURCE_UNREACHABLE", `${url.host}: redirect to an invalid URL`);
      }
      continue;
    }
    return res;
  }
}

async function apiText(res: Response, what: string): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > MAX_API_BYTES) throw new DomainError("SOURCE_UNREACHABLE", `${what}: response too large`);
  const text = await res.text();
  if (text.length > MAX_API_BYTES) throw new DomainError("SOURCE_UNREACHABLE", `${what}: response too large`);
  return text;
}

function refusedStatus(res: Response, forge: Forge, ref: string, auth: GitAuth): DomainError | null {
  if (res.ok) return null;
  const where = `${forge.repo.url}${ref ? ` @ ${ref}` : ""}`;
  if (res.status === 404 || res.status === 422 || res.status === 400) {
    return new DomainError("NOT_FOUND", `${where}: not found${auth === "none" ? " (a private repository needs a token secret or the GitHub App)" : " (check the ref, and that the token or App can read this repository)"}`);
  }
  if (res.status === 401 || res.status === 403) return new DomainError("SOURCE_UNREACHABLE", `${where}: ${res.status} from ${forge.repo.host}: the credentials were refused (or the API rate limit was hit)`);
  return new DomainError("SOURCE_UNREACHABLE", `${where}: HTTP ${res.status} from ${forge.repo.host}`);
}

/** The commit a ref points at now. */
async function resolveCommit(doFetch: FetchLike, forge: Forge, headers: Record<string, string>, ref: string, auth: GitAuth, signal: AbortSignal): Promise<string> {
  const base = `${forge.api}${repoPath(forge)}`;
  let res: Response;
  let sha: unknown;
  if (forge.kind === "github") {
    res = await forgeGet(doFetch, forge, `${base}/commits/${enc(ref)}`, headers, "application/vnd.github.sha", signal);
    const err = refusedStatus(res, forge, ref, auth);
    if (err) throw (await res.body?.cancel().catch(() => {}), err);
    sha = (await apiText(res, "GitHub")).trim();
  } else if (forge.kind === "gitlab") {
    res = await forgeGet(doFetch, forge, `${base}/repository/commits/${enc(ref)}`, headers, "application/json", signal);
    const err = refusedStatus(res, forge, ref, auth);
    if (err) throw (await res.body?.cancel().catch(() => {}), err);
    sha = (JSON.parse((await apiText(res, "GitLab")) || "{}") as { id?: unknown }).id;
  } else {
    res = await forgeGet(doFetch, forge, `${base}/commits?sha=${enc(ref)}&limit=1&stat=false&verification=false&files=false`, headers, "application/json", signal);
    const err = refusedStatus(res, forge, ref, auth);
    if (err) throw (await res.body?.cancel().catch(() => {}), err);
    const list = JSON.parse((await apiText(res, "Gitea")) || "[]") as { sha?: unknown }[];
    sha = Array.isArray(list) ? list[0]?.sha : undefined;
  }
  if (typeof sha !== "string" || !COMMIT_SHA.test(sha)) throw new DomainError("NOT_FOUND", `${forge.repo.url}: ref ${ref} didn't resolve to a commit`);
  return sha;
}

function archiveUrl(forge: Forge, sha: string): string {
  const base = `${forge.api}${repoPath(forge)}`;
  if (forge.kind === "github") return `${base}/tarball/${sha}`;
  if (forge.kind === "gitlab") return `${base}/repository/archive.tar.gz?sha=${sha}`;
  return `${base}/archive/${sha}.tar.gz`;
}

// ---------------------------------------------------------------------------
// Streaming tar: only the chart directory's files are kept

export type ChartDirFile = { path: string; data: Uint8Array };

/** Reads exact byte counts from a stream, with a cap on everything read. */
class ByteReader {
  private chunks: Uint8Array[] = [];
  private available = 0;
  private total = 0;
  constructor(
    private reader: ReadableStreamDefaultReader<Uint8Array>,
    private cap: number,
  ) {}

  private async fill(n: number): Promise<boolean> {
    while (this.available < n) {
      let next: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;
      try {
        next = await this.reader.read();
      } catch (err) {
        if (err instanceof DomainError) throw err;
        throw new DomainError("INVALID_CHART", `The repository archive isn't a gzipped tar: ${(err as Error).message}`, { problems: [] });
      }
      if (next.done) return false;
      this.total += next.value.byteLength;
      if (this.total > this.cap) throw new DomainError("INVALID_CHART", `The repository archive expands past ${this.cap / 1024 / 1024} MiB`, { problems: [] });
      this.chunks.push(next.value);
      this.available += next.value.byteLength;
    }
    return true;
  }

  /** Exactly n bytes, or null at a clean end of stream. */
  async read(n: number): Promise<Uint8Array | null> {
    if (!(await this.fill(n))) {
      if (this.available === 0) return null;
      throw new DomainError("INVALID_CHART", "The repository archive is truncated", { problems: [] });
    }
    const out = new Uint8Array(n);
    let offset = 0;
    while (offset < n) {
      const head = this.chunks[0]!;
      const take = Math.min(head.byteLength, n - offset);
      out.set(head.subarray(0, take), offset);
      offset += take;
      if (take === head.byteLength) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
    }
    this.available -= n;
    return out;
  }

  /** Drop n bytes without keeping them (still counted against the cap). */
  async skip(n: number): Promise<void> {
    let left = n;
    while (left > 0) {
      if (this.available === 0 && !(await this.fill(1))) throw new DomainError("INVALID_CHART", "The repository archive is truncated", { problems: [] });
      const head = this.chunks[0]!;
      const take = Math.min(head.byteLength, left);
      if (take === head.byteLength) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
      this.available -= take;
      left -= take;
    }
  }

  async cancel() {
    await this.reader.cancel().catch(() => {});
  }
}

const latin = new TextDecoder("latin1");
const utf8 = new TextDecoder("utf-8");
const cString = (b: Uint8Array) => {
  const end = b.indexOf(0);
  return utf8.decode(end === -1 ? b : b.subarray(0, end));
};

function tarNumber(field: Uint8Array): number {
  // GNU base-256 for sizes past 8 GiB: far past any cap here, so refuse it.
  if (field[0]! & 0x80) throw new DomainError("INVALID_CHART", "The repository archive has an entry too large to read", { problems: [] });
  const text = latin.decode(field).replace(/\0.*$/s, "").trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new DomainError("INVALID_CHART", "The repository archive has a malformed tar header", { problems: [] });
  return parseInt(text, 8);
}

/** Pax records ("<len> key=value\n") → the keys we read (path, linkpath, size). */
function paxRecords(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  const text = utf8.decode(data);
  let i = 0;
  while (i < text.length) {
    const space = text.indexOf(" ", i);
    if (space === -1) break;
    const len = Number(text.slice(i, space));
    if (!Number.isInteger(len) || len <= 0) break;
    const record = text.slice(space + 1, i + len - 1);
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += len;
  }
  return out;
}

/** An entry name that would land outside the archive's directory if extracted. */
const climbs = (name: string) => name.startsWith("/") || name.split("/").includes("..");

/**
 * Stream a forge archive (gzipped tar, one top-level directory) and keep the regular files under `chartPath`
 * (relative to the top-level directory; "" for the root), paths relative to the chart directory. Refuses entries
 * that climb out of the archive anywhere in it, links inside the chart directory, and more files or bytes than a
 * chart may have.
 */
export async function extractChartDir(gzipped: ReadableStream<Uint8Array>, chartPath: string, opts: { maxExpandedBytes?: number } = {}): Promise<ChartDirFile[]> {
  const stream = gzipped.pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  const reader = new ByteReader(stream.getReader(), opts.maxExpandedBytes ?? MAX_GIT_EXPANDED_BYTES);
  const prefix = chartPath ? `${chartPath}/` : "";
  const files: ChartDirFile[] = [];
  let bytes = 0;
  let pax: Record<string, string> = {};
  let longName: string | null = null;
  try {
    for (;;) {
      const header = await reader.read(512);
      if (!header || header.every((b) => b === 0)) break;
      const size = tarNumber(header.subarray(124, 136));
      const type = String.fromCharCode(header[156]!) || "0";
      const padded = Math.ceil(size / 512) * 512;
      if (type === "x" || type === "g" || type === "L" || type === "K") {
        if (size > MAX_META_BYTES) throw new DomainError("INVALID_CHART", "The repository archive has an oversized tar metadata record", { problems: [] });
        const data = (await reader.read(padded))!.subarray(0, size);
        if (type === "x") pax = paxRecords(data);
        else if (type === "L") longName = cString(data);
        continue;
      }
      const ustarPrefix = latin.decode(header.subarray(257, 263)).startsWith("ustar") ? cString(header.subarray(345, 500)) : "";
      const rawName = pax.path ?? longName ?? (ustarPrefix ? `${ustarPrefix}/${cString(header.subarray(0, 100))}` : cString(header.subarray(0, 100)));
      const entrySize = pax.size !== undefined ? Number(pax.size) : size;
      pax = {};
      longName = null;
      if (!Number.isSafeInteger(entrySize) || entrySize < 0) throw new DomainError("INVALID_CHART", "The repository archive has a malformed tar header", { problems: [] });
      const dataLen = Math.ceil(entrySize / 512) * 512;
      if (climbs(rawName)) throw new DomainError("INVALID_CHART", `The repository archive has an entry outside its directory (${rawName.slice(0, 200)}); refusing it`, { problems: [{ field: "path", message: "Path traversal in the archive" }] });
      // Drop the forge's top-level directory (owner-repo-sha/).
      const rel = rawName.replace(/^\.\//, "").split("/").slice(1).join("/");
      const inside = prefix ? rel.startsWith(prefix) : rel.length > 0;
      if (!inside || type === "5") {
        await reader.skip(dataLen);
        continue;
      }
      const path = rel.slice(prefix.length).replace(/\/+$/, "");
      if (type === "1" || type === "2") throw new DomainError("INVALID_CHART", `${prefix}${path} is a ${type === "2" ? "symbolic" : "hard"} link; Git chart sources don't follow links`, { problems: [{ field: `${prefix}${path}`, message: "Links aren't supported" }] });
      if (type !== "0" && type !== "7") {
        await reader.skip(dataLen);
        continue;
      }
      if (entrySize > LIMITS.maxFileBytes) throw new DomainError("INVALID_CHART", `${prefix}${path} is larger than ${LIMITS.maxFileBytes} bytes`, { problems: [] });
      if (files.length >= LIMITS.maxFiles) throw new DomainError("INVALID_CHART", `The chart directory has more than ${LIMITS.maxFiles} files`, { problems: [] });
      bytes += entrySize;
      if (bytes > LIMITS.maxTotalBytes) throw new DomainError("INVALID_CHART", "The chart directory is too large", { problems: [] });
      const data = dataLen ? (await reader.read(dataLen))!.subarray(0, entrySize) : new Uint8Array(0);
      if (path) files.push({ path, data });
    }
  } finally {
    await reader.cancel();
  }
  return files;
}

/** Count (and cap) the compressed bytes as they stream by. */
function capped(body: ReadableStream<Uint8Array>, cap: number): ReadableStream<Uint8Array> {
  let total = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > cap) controller.error(new DomainError("INVALID_CHART", `The repository archive is larger than ${cap / 1024 / 1024} MiB`, { problems: [] }));
        else controller.enqueue(chunk);
      },
    }),
  );
}

// ---------------------------------------------------------------------------
// Packaging

/** sha256 over the sorted (path, sha256(content)) pairs: the same files give the same digest, whatever the packaging. */
export function chartDirDigest(files: ChartDirFile[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    h.update(f.path).update("\0").update(createHash("sha256").update(f.data).digest("hex")).update("\n");
  }
  return h.digest("hex");
}

/** The chart directory as `helm package` would lay it out (<name>/…), deterministic, in memory. */
export async function packageChartDir(files: ChartDirFile[], where: string): Promise<{ bytes: Uint8Array; name: string; contentDigest: string }> {
  const chartYaml = files.find((f) => f.path === "Chart.yaml");
  if (!chartYaml) throw problem("path", `No Chart.yaml in ${where}: the path must be a chart directory`);
  const parsed = parseChartYaml(utf8.decode(chartYaml.data));
  if (!parsed.chart) throw new DomainError("INVALID_CHART", `${where}/Chart.yaml is invalid`, { problems: parsed.problems });
  const name = parsed.chart.name;
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const bytes = await createTarGzip(sorted.map((f) => ({ name: `${name}/${f.path}`, data: f.data, attrs: { mtime: 0, mode: "644", uid: 0, gid: 0, user: "", group: "" } })));
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) throw new DomainError("INVALID_CHART", `The chart directory packages to more than ${MAX_ARCHIVE_BYTES / 1024 / 1024} MiB`, { problems: [] });
  return { bytes, name, contentDigest: chartDirDigest(files) };
}

// ---------------------------------------------------------------------------
// Import

type Fetched = { commit: string; bytes: Uint8Array; contentDigest: string };

async function connect(db: Db, orgId: OrgId, deps: SourceDeps, v: ReturnType<typeof validateGitInput>) {
  const forge = resolveForge(v.repo, deps);
  const headers = await authHeaders(db, orgId, deps, forge, v.auth, v.credentialsRef);
  return { forge, headers, doFetch: deps.fetch ?? safeFetch };
}

/** The commit `ref` points at (for sync: nothing is downloaded when it hasn't moved). */
async function currentCommit(c: Awaited<ReturnType<typeof connect>>, v: ReturnType<typeof validateGitInput>): Promise<string> {
  return resolveCommit(c.doFetch, c.forge, c.headers, v.ref, v.auth, AbortSignal.timeout(TIMEOUT_MS));
}

async function fetchChart(c: Awaited<ReturnType<typeof connect>>, v: ReturnType<typeof validateGitInput>, commit: string): Promise<Fetched> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const res = await forgeGet(c.doFetch, c.forge, archiveUrl(c.forge, commit), c.headers, "application/octet-stream", signal);
  const err = refusedStatus(res, c.forge, commit, v.auth);
  if (err) throw (await res.body?.cancel().catch(() => {}), err);
  const declared = Number(res.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > MAX_GIT_ARCHIVE_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw new DomainError("INVALID_CHART", `The repository archive is larger than ${MAX_GIT_ARCHIVE_BYTES / 1024 / 1024} MiB`, { problems: [] });
  }
  if (!res.body) throw new DomainError("SOURCE_UNREACHABLE", `${c.forge.repo.host}: empty archive`);
  let files: ChartDirFile[];
  try {
    files = await extractChartDir(capped(res.body, MAX_GIT_ARCHIVE_BYTES), v.path);
  } catch (e) {
    if (e instanceof DomainError) throw e;
    throw new DomainError("SOURCE_UNREACHABLE", `${c.forge.repo.host}: reading the archive: ${(e as Error).message}`);
  }
  const where = `${v.repo.url}${v.path ? `/${v.path}` : ""} @ ${shortSha(commit)}`;
  if (!files.length) throw problem("path", `Nothing at ${v.path || "the repository root"} in ${v.repo.url} @ ${shortSha(commit)}`);
  const pkg = await packageChartDir(files, where);
  return { commit, bytes: pkg.bytes, contentDigest: pkg.contentDigest };
}

function sourceRef(v: ReturnType<typeof validateGitInput>, forge: ForgeKind, commit: string) {
  return {
    kind: "git" as const,
    name: gitSourceName(v.repo, v.path, v.ref),
    url: v.repo.url,
    options: { ref: v.ref, path: v.path, auth: v.auth, forge, lastCommit: commit },
    credentialsRef: v.auth === "token" ? v.credentialsRef : null,
  };
}

async function store(db: Db, orgId: OrgId, blobs: BlobStore, v: ReturnType<typeof validateGitInput>, forge: ForgeKind, f: Fetched, check?: (version: string) => void): Promise<GitImportOutcome> {
  const archive = await readChartArchive(f.bytes);
  check?.(archive.chart.version);
  for (const dep of unvendoredDependencies(archive.chart.dependencies, archive.subcharts)) {
    archive.problems.push({ field: `dependencies.${dep}`, message: `${dep} isn't vendored in charts/: run helm dependency build and commit charts/ (Charthouse doesn't fetch dependencies)` });
  }
  await blobs.put(archive.digest, f.bytes, "application/gzip");
  const ref = sourceRef(v, forge, f.commit);
  const provenance: ChartVersionProvenance = { kind: "git", repo: v.repo.url, ref: v.ref, path: v.path, commit: f.commit, contentDigest: f.contentDigest };
  const out = await importArchive(db, orgId, archive, ref, provenance);
  return { ...out, commit: f.commit, source: ref.name };
}

/**
 * Import the chart at `path` of `repoUrl` at `ref` (owners/admins: the API checks the role). Becomes a normal
 * imported chart version with the commit as provenance; re-importing an unchanged version is a no-op, a changed
 * one at the same version is refused (CONFLICT).
 */
export async function importFromGit(db: Db, orgId: OrgId, blobs: BlobStore, deps: SourceDeps, input: GitImportInput): Promise<GitImportOutcome> {
  const v = validateGitInput(input);
  const c = await connect(db, orgId, deps, v);
  const commit = await currentCommit(c, v);
  return store(db, orgId, blobs, v, c.forge.kind, await fetchChart(c, v, commit));
}

/** A Git source as stored: its options back into import input. */
function storedInput(src: { url: string | null; options: Record<string, string>; credentialsRef: string | null }): GitImportInput {
  return { repoUrl: src.url ?? "", ref: src.options.ref ?? "", path: src.options.path ?? "", auth: (src.options.auth as GitAuth | undefined) ?? (src.credentialsRef ? "token" : "none"), credentialsRef: src.credentialsRef };
}

export type GitSyncResult = { imported: GitImportOutcome | null; result: string };

/**
 * One sync of a Git source (automation.ts): resolve the ref; when it moved, fetch that commit's chart directory.
 * A new Chart.yaml version is imported (within `versionRange` when set); the same version with the same files
 * just records the commit; the same version with other files is refused (thrown, CONFLICT) and remembered, so
 * the same commit isn't downloaded again until the ref moves.
 */
export async function syncGitSource(db: Db, orgId: OrgId, blobs: BlobStore, deps: SourceDeps, sourceId: string, opts: { versionRange?: string | null } = {}): Promise<GitSyncResult> {
  const [src] = await db
    .select()
    .from(chartSources)
    .where(and(eq(chartSources.id, sourceId), eq(chartSources.organizationId, orgId), eq(chartSources.kind, "git")));
  if (!src) throw new DomainError("NOT_FOUND", "Git source not found");
  const v = validateGitInput(storedInput(src));
  const c = await connect(db, orgId, deps, v);
  const commit = await currentCommit(c, v);
  const options = src.options;
  if (commit === options.lastCommit) return { imported: null, result: `Up to date (${shortSha(commit)})` };
  if (commit === options.refusedCommit && options.refusal) throw new DomainError("CONFLICT", options.refusal);

  const remember = (patch: Record<string, string>) => db.update(chartSources).set({ options: { ...options, ...patch } }).where(eq(chartSources.id, src.id));
  let outside: string | null = null;
  try {
    const out = await store(db, orgId, blobs, v, c.forge.kind, await fetchChart(c, v, commit), (version) => {
      if (opts.versionRange && !satisfies(version, opts.versionRange)) outside = version;
      if (outside) throw new DomainError("CONFLICT", "outside range");
    });
    if (!out.created) return { imported: null, result: `Up to date (${shortSha(commit)}: ${out.name} ${out.version} unchanged)` };
    return { imported: out, result: `Imported ${out.name} ${out.version} (${shortSha(commit)})` };
  } catch (err) {
    if (outside) {
      await remember({ lastCommit: commit });
      return { imported: null, result: `Skipped ${shortSha(commit)}: version ${outside} is outside ${opts.versionRange}` };
    }
    if (err instanceof DomainError && err.code === "CONFLICT") await remember({ refusedCommit: commit, refusal: err.message.slice(0, 1000) });
    throw err;
  }
}
