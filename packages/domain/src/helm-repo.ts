/**
 * Classic Helm repositories: an index.yaml listing every chart version and
 * where its .tgz lives. (Charts in OCI registries: oci-import.ts.)
 *
 * Repo URLs and the chart URLs in a repo's own index are untrusted: every
 * request (and every redirect hop, followed here, not by fetch) must be
 * http(s), times out, and has its body read with a hard byte cap. Bun's fetch
 * opens file:// URLs, so the scheme check is what keeps a malicious index from
 * pointing at local files. The default fetcher is safeFetch (safe-fetch.ts):
 * each hop's host must resolve to a public address (or be allow-listed with
 * CHARTHOUSE_FETCH_ALLOW_PRIVATE), and the request connects to the address
 * that was checked.
 *
 * Private repos: credentials from a source secret (source-credentials.ts,
 * already checked against the secret's hosts/orgs) go only to the repo's own
 * host. Each hop decides afresh, so a redirect to another host, or an index
 * whose chart URLs point at another host (GitHub releases, a CDN), gets no
 * Authorization header; and they're never sent over plain http except to a
 * development localhost.
 */
import { parseSemVer, sortVersionsDesc } from "@charthouse/core/semver";
import { parse } from "yaml";

import { MAX_ARCHIVE_BYTES } from "./archive";
import { DomainError } from "./errors";
import { DEV_LOCAL_HOSTS, safeFetch } from "./safe-fetch";
import type { RepoAuth } from "./source-credentials";
import { readBytesCapped } from "./registry-client";

type IndexEntry = { name: string; version: string; appVersion?: string; urls?: string[]; digest?: string; deprecated?: boolean };
type RepoIndex = { apiVersion?: string; entries?: Record<string, IndexEntry[]> };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** index.yaml past this is refused (the largest public indexes are a few MiB). */
export const MAX_INDEX_BYTES = 10 * 1024 * 1024;
/** Redirects followed per request before giving up. */
export const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 30_000;

function httpUrl(raw: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DomainError("SOURCE_UNREACHABLE", `${what} is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new DomainError("SOURCE_UNREACHABLE", `${what} uses ${url.protocol} — only http and https URLs are fetched`);
  }
  return url;
}

/**
 * The request options for one hop: the Authorization header (and private CA) only when the hop goes to the
 * repo's own host (host and port, exactly), and only over https (or http to a development localhost).
 */
export function hopInit(url: URL, auth: RepoAuth | null | undefined, production = process.env.NODE_ENV === "production"): RequestInit {
  if (!auth || url.host.toLowerCase() !== auth.host.toLowerCase()) return {};
  const localDev = !production && DEV_LOCAL_HOSTS.has(url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase());
  if (url.protocol !== "https:" && !localDev) throw new DomainError("SOURCE_UNREACHABLE", `${url.host}: credentials are only sent over https`);
  const init: RequestInit & { tls?: { ca: string } } = {};
  if (auth.authorization) init.headers = { Authorization: auth.authorization };
  if (auth.ca && url.protocol === "https:") init.tls = { ca: auth.ca };
  return init;
}

/** GET an http(s) URL, following at most MAX_REDIRECTS redirects, each re-checked. */
async function get(fetcher: FetchLike, rawUrl: string, auth?: RepoAuth | null): Promise<Response> {
  let url = httpUrl(rawUrl, rawUrl);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let hop = 0; ; hop++) {
    let res: Response;
    const init = hopInit(url, auth);
    try {
      res = await fetcher(url.toString(), { ...init, redirect: "manual", signal });
    } catch (err) {
      throw new DomainError("SOURCE_UNREACHABLE", `${url}: ${(err as Error).message}`);
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) throw new DomainError("SOURCE_UNREACHABLE", `${url}: redirect without a location`);
      if (hop >= MAX_REDIRECTS) throw new DomainError("SOURCE_UNREACHABLE", `${rawUrl}: more than ${MAX_REDIRECTS} redirects`);
      let next: string;
      try {
        next = new URL(location, url).toString();
      } catch {
        throw new DomainError("SOURCE_UNREACHABLE", `${url}: redirect to an invalid URL`);
      }
      url = httpUrl(next, `${url} redirected to ${next}, which`);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new DomainError("SOURCE_UNREACHABLE", `${url}: HTTP ${res.status}`);
    }
    return res;
  }
}

/** Read a body under `cap` bytes; a timeout or reset mid-body is SOURCE_UNREACHABLE. */
async function readBody(res: Response, cap: number, tooLarge: () => DomainError, where: string): Promise<Uint8Array> {
  try {
    return await readBytesCapped(res, cap, tooLarge);
  } catch (err) {
    if (err instanceof DomainError) throw err;
    throw new DomainError("SOURCE_UNREACHABLE", `${where}: ${(err as Error).message}`);
  }
}

export async function fetchRepoIndex(repoUrl: string, fetcher: FetchLike = safeFetch, auth?: RepoAuth | null): Promise<RepoIndex> {
  const base = repoUrl.endsWith("/") ? repoUrl : `${repoUrl}/`;
  httpUrl(base, `Repository URL ${repoUrl}`);
  const url = new URL("index.yaml", base).toString();
  const bytes = await readBody(await get(fetcher, url, auth), MAX_INDEX_BYTES, () => new DomainError("SOURCE_UNREACHABLE", `${repoUrl}: index.yaml is larger than ${MAX_INDEX_BYTES / 1024 / 1024} MiB`), url);
  const index = parse(new TextDecoder().decode(bytes)) as RepoIndex;
  if (!index?.entries) throw new DomainError("SOURCE_UNREACHABLE", `${repoUrl} has no chart index`);
  return index;
}

/** Pick a version: the one asked for, or the newest non-prerelease, non-deprecated one. */
export function resolveIndexEntry(index: RepoIndex, chart: string, version?: string): IndexEntry {
  const list = index.entries?.[chart];
  if (!list?.length) throw new DomainError("NOT_FOUND", `Chart ${chart} is not in this repository`);
  if (version) {
    const hit = list.find((e) => e.version === version || e.version === `v${version}`);
    if (!hit) throw new DomainError("NOT_FOUND", `${chart} ${version} is not in this repository`);
    return hit;
  }
  const stable = list.filter((e) => !e.deprecated && (parseSemVer(e.version)?.prerelease.length ?? 1) === 0);
  const pool = stable.length ? stable : list;
  const newest = sortVersionsDesc(pool.map((e) => e.version))[0];
  return pool.find((e) => e.version === newest)!;
}

export async function downloadChart(repoUrl: string, chart: string, version: string | undefined, fetcher: FetchLike = safeFetch, auth?: RepoAuth | null): Promise<Uint8Array> {
  const index = await fetchRepoIndex(repoUrl, fetcher, auth);
  const entry = resolveIndexEntry(index, chart, version);
  const href = entry.urls?.[0];
  if (!href) throw new DomainError("SOURCE_UNREACHABLE", `${chart} ${entry.version} has no download URL`);
  const base = repoUrl.endsWith("/") ? repoUrl : `${repoUrl}/`;
  let chartUrl: URL;
  try {
    chartUrl = new URL(href, base);
  } catch {
    throw new DomainError("INVALID_CHART", `${chart} ${entry.version}: the index's download URL is not a valid URL`, { problems: [] });
  }
  if (chartUrl.protocol !== "http:" && chartUrl.protocol !== "https:") {
    throw new DomainError("INVALID_CHART", `${chart} ${entry.version}: the index points at a ${chartUrl.protocol} URL — only http and https downloads are allowed`, { problems: [] });
  }
  const res = await get(fetcher, chartUrl.toString(), auth);
  return readBody(res, MAX_ARCHIVE_BYTES, () => new DomainError("INVALID_CHART", "Chart archive is too large", { problems: [] }), chartUrl.toString());
}
