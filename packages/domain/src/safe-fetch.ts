/**
 * The SSRF guard: a drop-in `fetch` for every server-side request to a URL a
 * user (or a document a user points us at) supplied: Helm repo indexes and
 * the chart URLs inside them, OCI registries (tags, manifests, blobs, the
 * token realm a registry names, ping, publish), and notification webhooks.
 *
 * Before each request — and each redirect hop, since every caller follows
 * redirects itself (`redirect: "manual"`) and this follows them hop by hop
 * when asked to — the host name is resolved and every address it resolves to
 * must be public (packages/core/src/net-address.ts: no loopback, RFC 1918,
 * link-local, CGNAT, unique-local, multicast, 0.0.0.0/8, cloud metadata, or
 * IPv4-mapped/NAT64/6to4 forms of those). The request then connects to the
 * address that was checked, not to whatever a second lookup returns: the URL
 * is rewritten to that IP with the original Host header, and for https the
 * certificate is verified against the original name (`tls.serverName`). So a
 * DNS answer that flips to 127.0.0.1 between check and connect (rebinding)
 * can't redirect the connection.
 *
 * Escape hatches:
 * - CHARTHOUSE_FETCH_ALLOW_PRIVATE: comma-separated host names (`*.corp` for
 *   subdomains), IPs and CIDRs an operator trusts (an internal Helm repo,
 *   registry or webhook receiver). A host name entry allows that name whatever
 *   it resolves to; a CIDR allows any name resolving into it.
 * - Outside production (NODE_ENV !== "production") localhost, 127.0.0.1,
 *   [::1] and host.docker.internal stay reachable for local registries and
 *   repos, as before.
 *
 * Internal service-to-service calls (renderer, scanner, the agent endpoint,
 * S3) never go through this: their URLs come from the operator's env.
 */
import { lookup } from "node:dns/promises";

import { allowListed, classifyIP, describeBlock, formatIP, isLocalHostName, parseAllowList, parseIP, type AllowEntry } from "@charthouse/core/net-address";

import { DomainError } from "./errors";

export const ALLOW_PRIVATE_ENV = "CHARTHOUSE_FETCH_ALLOW_PRIVATE";
/** Reachable without the allow-list outside production only. */
export const DEV_LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "host.docker.internal"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const MAX_REDIRECTS = 5;

/** Every address a host name resolves to. */
export type Resolve = (hostname: string) => Promise<string[]>;

export type SafeFetchOptions = {
  resolve?: Resolve;
  /** The fetch that finally connects (tests inject one). */
  fetch?: typeof fetch;
  /** Overrides CHARTHOUSE_FETCH_ALLOW_PRIVATE. */
  allowPrivate?: string | null;
  /** Overrides NODE_ENV === "production". */
  production?: boolean;
};

export const systemResolve: Resolve = async (hostname) => (await lookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

const allowCache = new Map<string, AllowEntry[]>();
function allowEntries(raw: string): AllowEntry[] {
  let entries = allowCache.get(raw);
  if (!entries) {
    const parsed = parseAllowList(raw);
    if (parsed.invalid.length) console.warn(`${ALLOW_PRIVATE_ENV}: ignoring ${parsed.invalid.join(", ")} (not a host name, IP or CIDR)`);
    entries = parsed.entries;
    allowCache.set(raw, entries);
  }
  return entries;
}

const refuse = (host: string, what: string) =>
  new DomainError("SOURCE_UNREACHABLE", `${host} ${what}; refusing to fetch it from the server. If it is an internal service you trust, allow it with ${ALLOW_PRIVATE_ENV}`);

/**
 * Check one URL against the guard. Returns the address to connect to (null:
 * connect to the URL as is — an IP literal, or a development localhost).
 */
export async function checkFetchTarget(url: URL, opts: SafeFetchOptions = {}): Promise<{ address: string | null }> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new DomainError("SOURCE_UNREACHABLE", `${url.protocol} URLs aren't fetched; only http and https`);
  const production = opts.production ?? process.env.NODE_ENV === "production";
  const entries = allowEntries(opts.allowPrivate ?? process.env[ALLOW_PRIVATE_ENV] ?? "");
  // URL parsing already turned 2130706433, 0x7f.1 and friends into a dotted quad.
  const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!production && DEV_LOCAL_HOSTS.has(hostname)) return { address: null };

  const literal = parseIP(hostname);
  if (literal) {
    const block = classifyIP(literal);
    if (block && !allowListed(entries, hostname, literal)) throw refuse(hostname, `is ${describeBlock(block)}`);
    return { address: null };
  }
  if (isLocalHostName(hostname) && !allowListed(entries, hostname, null)) throw refuse(hostname, "is a local host name");

  let addresses: string[];
  try {
    addresses = await (opts.resolve ?? systemResolve)(hostname);
  } catch (err) {
    throw new DomainError("SOURCE_UNREACHABLE", `${hostname}: DNS lookup failed (${(err as Error).message})`);
  }
  if (!addresses.length) throw new DomainError("SOURCE_UNREACHABLE", `${hostname}: DNS lookup returned no addresses`);
  // Every answer must pass: a resolver may hand the connection any of them.
  for (const raw of addresses) {
    const ip = parseIP(raw);
    if (!ip) throw new DomainError("SOURCE_UNREACHABLE", `${hostname}: DNS returned an unreadable address`);
    const block = classifyIP(ip);
    if (block && !allowListed(entries, hostname, ip)) throw refuse(hostname, `resolves to ${describeBlock(block)} (${formatIP(ip)})`);
  }
  // Pinning gives up fetch's own IPv6/IPv4 fallback; prefer IPv4, which every pod network routes.
  return { address: addresses.find((a) => !a.includes(":")) ?? addresses[0]! };
}

/** One request, to the checked address, never following a redirect. */
async function once(url: URL, init: RequestInit, opts: SafeFetchOptions): Promise<Response> {
  const doFetch = opts.fetch ?? fetch;
  const { address } = await checkFetchTarget(url, opts);
  if (!address) return doFetch(url.toString(), { ...init, redirect: "manual" });
  const pinned = new URL(url);
  pinned.hostname = address.includes(":") ? `[${address}]` : address;
  const headers = new Headers(init.headers);
  headers.set("Host", url.host);
  // A caller's tls options (a private CA bundle for a Helm repo) are kept; the name to verify is always the original host.
  const tls = url.protocol === "https:" ? { tls: { ...(init as { tls?: object }).tls, serverName: url.hostname } } : {};
  return doFetch(pinned.toString(), { ...init, ...tls, headers, redirect: "manual" } as RequestInit);
}

/** A fetch with the guard on every request and redirect hop. */
export function createSafeFetch(opts: SafeFetchOptions = {}): typeof fetch {
  const safe = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    if (input instanceof Request) throw new TypeError("safeFetch takes a URL, not a Request");
    const mode = init.redirect ?? "follow";
    let url = new URL(input);
    const origin = url.origin;
    let method = (init.method ?? "GET").toUpperCase();
    let body = init.body;
    let headers = new Headers(init.headers);
    for (let hop = 0; ; hop++) {
      const res = await once(url, { ...init, method, body, headers }, opts);
      if (mode === "manual" || !REDIRECT_STATUSES.has(res.status)) return res;
      await res.body?.cancel().catch(() => {});
      if (mode === "error") throw new TypeError(`${url.host}: unexpected redirect`);
      if (hop >= MAX_REDIRECTS) throw new DomainError("SOURCE_UNREACHABLE", `${url.host}: more than ${MAX_REDIRECTS} redirects`);
      const location = res.headers.get("location");
      if (!location) throw new DomainError("SOURCE_UNREACHABLE", `${url.host}: redirect without a location`);
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new DomainError("SOURCE_UNREACHABLE", `${url.host}: redirect to an invalid URL`);
      }
      if ((res.status === 303 && method !== "HEAD") || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
      if (next.origin !== origin) {
        headers = new Headers(headers);
        for (const h of ["authorization", "cookie", "proxy-authorization"]) headers.delete(h);
      }
      url = next;
    }
  };
  return Object.assign(safe, { preconnect: () => {} }) as unknown as typeof fetch;
}

/** The guarded fetch with the process's env (CHARTHOUSE_FETCH_ALLOW_PRIVATE, NODE_ENV) and system DNS. */
export const safeFetch: typeof fetch = createSafeFetch();
