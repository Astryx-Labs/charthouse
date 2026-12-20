/**
 * Import Helm charts from OCI registries (`helm push` format): list a chart's
 * versions from its tags, pull one version and hand the .tgz to the same
 * archive import uploads and Helm repos use.
 *
 * References are user-supplied (oci://ghcr.io/acme/charts/podinfo), so every
 * request is bounded like helm-repo.ts: HTTPS only (plain HTTP only for a
 * registry on localhost), a timeout per request, a size cap per response
 * (manifest and tag list 1 MiB, the chart layer the archive import limit),
 * at most MAX_REDIRECTS redirects and those https only. A cross-host redirect
 * (ghcr.io sends blobs to pkg-containers.githubusercontent.com) never carries
 * the registry token. The layer's sha256 is checked before anything is read.
 *
 * Auth: requests go out anonymously; on a 401 the registry's challenge is
 * answered (Bearer token from its realm, or Basic) by registry-client.ts. When
 * the organization has a registry on the same host (Settings → Registries),
 * its credentialsRef supplies the credentials via registry-auth.ts; they're
 * never stored, logged or returned. Public packages (ghcr.io) work without one.
 *
 * Cosign/Notation signature verification is not done yet.
 */
import { createHash } from "node:crypto";

import { chartVersionsFromTags, newestChartVersion, parseOciChartRef, versionToTag, type OciChartRef, type OciChartVersion } from "@charthouse/core/oci-chart";
import { suggestRegistryProvider } from "@charthouse/core/registry";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { MAX_ARCHIVE_BYTES } from "./archive";
import type { BlobStore } from "./blobs";
import { readStoreImport, type ImportOutcome } from "./charts";
import { DomainError } from "./errors";
import { safeFetch } from "./safe-fetch";
import { MEDIA, ociCredentials, registryConnection, type OciDeps } from "./oci";
import { client, denied, LOCAL_HOSTS, MANIFEST_ACCEPT, readBytesCapped, TIMEOUT_MS, type Client, type RegistryConnection } from "./registry-client";
import type { OrgId } from "./scope";

const { ociRegistries } = schema;

export const MANIFEST_MAX_BYTES = 1024 * 1024;
export const TAGS_MAX_BYTES = 1024 * 1024;
export const MAX_REDIRECTS = 3;
/** Tag list pages followed (Link: rel="next"), and tags read at most. */
export const MAX_TAG_PAGES = 20;
export const MAX_TAGS = 10_000;
/** Versions returned to the version picker (newest first). */
export const VERSION_LIMIT = 200;

const INDEX_TYPES = new Set(["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"]);

const sha256 = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

const invalid = (message: string, field = "ref") => new DomainError("INVALID_CHART", message, { problems: [{ field, message }] });

/** A chart reference, or INVALID_CHART saying why it isn't one. */
export function parseChartRef(input: string): OciChartRef {
  const r = parseOciChartRef(input);
  if (!r.ok) throw invalid(r.message);
  return r.value;
}

/**
 * The connection for a reference's host: the organization's registry on that
 * host (the one whose path is the longest prefix of the repository, else one
 * with credentials), or an anonymous connection when there's none.
 */
export async function connectionFor(db: Db, orgId: OrgId, ref: OciChartRef): Promise<RegistryConnection & { registry: string | null }> {
  const host = ref.host === "docker.io" || ref.host === "index.docker.io" ? "registry-1.docker.io" : ref.host;
  const rows = await db.select().from(ociRegistries).where(eq(ociRegistries.organizationId, orgId));
  const matches = rows
    .flatMap((r) => {
      try {
        return [{ name: r.name, conn: registryConnection(r) }];
      } catch {
        return [];
      }
    })
    .filter((m) => m.conn.host === host)
    .map((m) => ({ ...m, prefix: !m.conn.path || ref.repository === m.conn.path || ref.repository.startsWith(`${m.conn.path}/`) ? m.conn.path.length + 1 : 0 }))
    .sort((a, b) => b.prefix - a.prefix || Number(!!b.conn.credentialsRef) - Number(!!a.conn.credentialsRef) || a.name.localeCompare(b.name));
  const best = matches[0];
  if (best) {
    const { path: _path, ...conn } = best.conn;
    return { ...conn, registry: best.name };
  }
  const hostname = host.replace(/:\d+$/, "");
  return { host, plainHttp: LOCAL_HOSTS.has(hostname), provider: suggestRegistryProvider(host), credentialsRef: null, options: {}, registry: null };
}

type Session = { conn: RegistryConnection; c: Client; doFetch: typeof fetch; ref: OciChartRef };

async function open(db: Db, orgId: OrgId, deps: OciDeps, ref: OciChartRef): Promise<Session & { registry: string | null }> {
  const { registry, ...conn } = await connectionFor(db, orgId, ref);
  const doFetch = deps.fetch ?? safeFetch;
  const creds = await ociCredentials(deps)(conn);
  return { conn, c: client(conn, ref.repository, creds, doFetch, "pull"), doFetch, ref, registry };
}

const isRedirect = (status: number) => status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

/**
 * GET with redirects followed here, not by fetch: at most MAX_REDIRECTS, https
 * only (a same-origin hop on a localhost registry may stay http), and the
 * registry's Authorization only on its own origin.
 */
async function get(s: Session, url: string, headers: Record<string, string> = {}): Promise<Response> {
  const origin = new URL(s.c.base).origin;
  let res = await s.c.call("GET", "", { absolute: url, headers, redirect: "manual" });
  let current = url;
  for (let hop = 0; isRedirect(res.status); hop++) {
    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) throw new DomainError("SOURCE_UNREACHABLE", `Registry ${s.conn.host}: more than ${MAX_REDIRECTS} redirects`);
    const location = res.headers.get("location");
    if (!location) throw new DomainError("SOURCE_UNREACHABLE", `Registry ${s.conn.host}: redirect without a location`);
    const next = new URL(location, current);
    const sameOrigin = next.origin === origin;
    if (next.protocol !== "https:" && !(sameOrigin && s.conn.plainHttp)) throw new DomainError("SOURCE_UNREACHABLE", `Registry ${s.conn.host} redirected to a non-HTTPS URL; refusing`);
    current = next.toString();
    if (sameOrigin) {
      res = await s.c.call("GET", "", { absolute: current, headers, redirect: "manual" });
    } else {
      res = await s.doFetch(current, { headers: { "User-Agent": "charthouse", ...headers }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((err: Error) => {
        throw new DomainError("SOURCE_UNREACHABLE", `${next.host}: ${err.message}`);
      });
    }
  }
  return res;
}

const tooLarge = (what: string) => () => new DomainError("SOURCE_UNREACHABLE", `${what}: response too large`);

/** Every tag of the repository, following Link: rel="next" (n/last) pages up to the caps. */
async function listRepoTags(s: Session): Promise<string[]> {
  const what = `Listing tags of ${s.ref.ref}`;
  const origin = new URL(s.c.base).origin;
  const tags: string[] = [];
  let url = `${s.c.base}/v2/${s.ref.repository}/tags/list?n=1000`;
  for (let page = 0; page < MAX_TAG_PAGES; page++) {
    const res = await get(s, url, { Accept: "application/json" });
    if (!res.ok) denied(res, what);
    let body: { tags?: unknown };
    try {
      body = JSON.parse(new TextDecoder().decode(await readBytesCapped(res, TAGS_MAX_BYTES, tooLarge(what)))) as { tags?: unknown };
    } catch (err) {
      if (err instanceof DomainError) throw err;
      throw new DomainError("SOURCE_UNREACHABLE", `${what}: not a tag list`);
    }
    const batch = Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === "string") : [];
    tags.push(...batch);
    if (tags.length >= MAX_TAGS || batch.length === 0) break;
    const link = res.headers.get("link");
    if (!link) break;
    const m = /<([^>]+)>\s*;[^,]*rel="?next"?/i.exec(link);
    const next = m ? new URL(m[1]!, url) : new URL(`${s.c.base}/v2/${s.ref.repository}/tags/list?${new URLSearchParams({ n: "1000", last: batch.at(-1)! })}`);
    if (next.origin !== origin) throw new DomainError("SOURCE_UNREACHABLE", `${what}: the next page is on another host; refusing`);
    url = next.toString();
  }
  return [...new Set(tags)].slice(0, MAX_TAGS);
}

/** A reference's chart versions (SemVer tags, newest first). */
async function versionsOf(s: Session): Promise<OciChartVersion[]> {
  return chartVersionsFromTags(await listRepoTags(s));
}

type Descriptor = { mediaType?: unknown; digest?: unknown; size?: unknown };

/** Pull one tag: the OCI manifest, then the chart layer, size-capped and digest-checked. */
async function pull(s: Session, tag: string): Promise<{ bytes: Uint8Array; manifestDigest: string }> {
  const at = `${s.ref.ref}:${tag}`;
  const res = await get(s, `${s.c.base}/v2/${s.ref.repository}/manifests/${tag}`, { Accept: MANIFEST_ACCEPT });
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {});
    throw new DomainError("NOT_FOUND", `${s.ref.chart} ${tag} is not in ${s.ref.ref}`);
  }
  if (!res.ok) denied(res, `Pulling ${at}`);
  const raw = await readBytesCapped(res, MANIFEST_MAX_BYTES, tooLarge(`Manifest of ${at}`));
  const computed = sha256(raw);
  const header = res.headers.get("docker-content-digest");
  if (header?.startsWith("sha256:") && header !== computed) throw invalid(`The manifest of ${at} doesn't match its digest (${header})`, "manifest");

  let manifest: { mediaType?: unknown; manifests?: unknown; config?: Descriptor; layers?: unknown };
  try {
    manifest = JSON.parse(new TextDecoder().decode(raw)) as typeof manifest;
  } catch {
    throw invalid(`The manifest of ${at} isn't JSON`, "manifest");
  }
  const mediaType = typeof manifest.mediaType === "string" ? manifest.mediaType : (res.headers.get("content-type") ?? "").split(";")[0]!.trim();
  if (INDEX_TYPES.has(mediaType) || Array.isArray(manifest.manifests)) {
    throw invalid(`${at} is an image index (a multi-platform image), not a Helm chart. Charts pushed with helm push are a single OCI manifest.`, "manifest");
  }
  if (mediaType && mediaType !== MEDIA.manifest) throw invalid(`${at} has a ${mediaType} manifest; a Helm chart is an OCI image manifest (${MEDIA.manifest})`, "manifest");
  if (manifest.config?.mediaType !== MEDIA.config) {
    throw invalid(`${at} isn't a Helm chart: its config is ${typeof manifest.config?.mediaType === "string" ? manifest.config.mediaType : "missing"}, not ${MEDIA.config}`, "manifest");
  }
  const layers = (Array.isArray(manifest.layers) ? manifest.layers : []) as Descriptor[];
  const charts = layers.filter((l) => l?.mediaType === MEDIA.chart);
  if (charts.length !== 1) throw invalid(`${at} has ${charts.length ? "more than one" : "no"} ${MEDIA.chart} layer`, "manifest");
  const layer = charts[0]!;
  const digest = typeof layer.digest === "string" ? layer.digest : "";
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw invalid(`The chart layer of ${at} has no sha256 digest`, "manifest");
  const tooBig = () => new DomainError("INVALID_CHART", `Chart archive is too large (over ${MAX_ARCHIVE_BYTES / 1024 / 1024} MiB)`, { problems: [] });
  if (typeof layer.size === "number" && layer.size > MAX_ARCHIVE_BYTES) throw tooBig();

  const blob = await get(s, `${s.c.base}/v2/${s.ref.repository}/blobs/${digest}`);
  if (!blob.ok) denied(blob, `Downloading the chart layer of ${at}`);
  const bytes = await readBytesCapped(blob, MAX_ARCHIVE_BYTES, tooBig);
  const got = sha256(bytes);
  if (got !== digest) throw invalid(`The chart layer of ${at} doesn't match its digest: expected ${digest}, got ${got}`, "layer");
  if (typeof layer.size === "number" && layer.size !== bytes.byteLength) throw invalid(`The chart layer of ${at} is ${bytes.byteLength} bytes, not the ${layer.size} its manifest says`, "layer");
  return { bytes, manifestDigest: header?.startsWith("sha256:") ? header : computed };
}

/** A chart's versions in a registry, newest first, for the version picker. */
export async function ociChartVersions(db: Db, orgId: OrgId, deps: OciDeps, input: { ref: string }) {
  const ref = parseChartRef(input.ref);
  const s = await open(db, orgId, deps, ref);
  const all = await versionsOf(s);
  return {
    ref: ref.ref,
    chart: ref.chart,
    /** The organization registry whose credentials were used; null for anonymous. */
    registry: s.registry,
    versions: all.slice(0, VERSION_LIMIT),
    total: all.length,
    truncated: all.length > VERSION_LIMIT,
  };
}

export type OciImportOutcome = ImportOutcome & { ref: string; digest: string };

/**
 * Pull a chart version from an OCI registry and import it like an upload,
 * recorded under an `oci` source (the registry path above the chart), so
 * source sync picks up newer tags. Without a version (and no tag in the
 * reference), the newest stable SemVer tag.
 */
export async function importFromOci(db: Db, orgId: OrgId, blobs: BlobStore, deps: OciDeps, input: { ref: string; version?: string }): Promise<OciImportOutcome> {
  const ref = parseChartRef(input.ref);
  const s = await open(db, orgId, deps, ref);
  let version = input.version?.trim() || (ref.tag ? ref.tag.replaceAll("_", "+") : "");
  if (!version) {
    const newest = newestChartVersion(await versionsOf(s));
    if (!newest) throw new DomainError("NOT_FOUND", `${ref.ref} has no SemVer chart versions`);
    version = newest.version;
  }
  const tag = versionToTag(version);
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(tag)) throw invalid(`Not a chart version: ${version}`, "version");
  const { bytes, manifestDigest } = await pull(s, tag);
  const out = await readStoreImport(db, orgId, blobs, bytes, { kind: "oci", url: ref.sourceUrl }, (archive) => {
    if (archive.chart.name !== ref.chart) throw invalid(`${ref.ref}:${tag} holds a chart named ${archive.chart.name}, not ${ref.chart}`, "name");
    if (archive.chart.version !== version) throw invalid(`${ref.ref}:${tag} holds ${archive.chart.name} ${archive.chart.version}, not ${version}`, "version");
  });
  return { ...out, ref: `${ref.ref}:${tag}`, digest: manifestDigest };
}

/** For source sync: the versions of the chart `name` under an OCI source URL. */
export async function sourceChartVersions(db: Db, orgId: OrgId, deps: OciDeps, sourceUrl: string, name: string): Promise<OciChartVersion[]> {
  const ref = parseChartRef(`${sourceUrl}/${name}`);
  return versionsOf(await open(db, orgId, deps, ref));
}
