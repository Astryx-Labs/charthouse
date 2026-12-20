/**
 * An in-memory OCI distribution registry for DB tests, on http://localhost:5001
 * (plain HTTP is allowed for localhost). It serves what Charthouse calls:
 * tag listing and manifest HEADs (image watches), blob/manifest pushes
 * (publishing charts), and manifest/blob GETs (importing charts). Anonymous
 * with no auth challenge unless `auth` is given.
 *
 *   const reg = fakeOciRegistry();
 *   reg.tag("acme/api", "1.4.0", D1);                    // an image tag
 *   await publish(db, orgId, reg, chart.versions[1]!.id); // a chart pushed + recorded
 *   reg.chart("charts/podinfo", "6.7.0", tgzBytes);      // a Helm chart artifact (helm push)
 *
 * Options:
 * - `auth`: a Bearer token challenge (realm http://localhost:5001/token). Anonymous
 *   tokens may pull every repository but `privateRepos`; a token got with the
 *   username/password (Basic on the realm) may pull everything.
 * - `tagPageSize`: tag lists are paginated with a Link: rel="next" header.
 * - `blobRedirect`: blob GETs redirect to https://blobs.example.test (like ghcr.io
 *   to pkg-containers.githubusercontent.com), which is served too.
 */
import { createHash } from "node:crypto";

import type { Db } from "@charthouse/db";

import type { ImageWatchDeps } from "../images";
import { createRegistry, MEDIA, publishChartVersion, type OciDeps } from "../oci";
import { blobs } from "./fixtures";

const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

export const REGISTRY_HOST = "localhost:5001";
export const BLOB_HOST = "blobs.example.test";

export type FakeRegistryOptions = {
  auth?: { username: string; password: string; privateRepos?: string[] };
  tagPageSize?: number;
  blobRedirect?: boolean;
};

export type ChartArtifactOptions = {
  configMediaType?: string;
  layerMediaType?: string;
  /** The digest the manifest claims for the layer (default: the real one). */
  layerDigest?: string;
  /** The size the manifest claims for the layer (default: the real one). */
  layerSize?: number;
};

export function fakeOciRegistry(opts: FakeRegistryOptions = {}) {
  const blobStore = new Map<string, Uint8Array>();
  /** "repo:reference" → manifest digest */
  const manifests = new Map<string, string>();
  /** manifest digest → body and media type (pushed or served manifests) */
  const bodies = new Map<string, { body: Uint8Array; type: string }>();
  const tokens = new Map<string, "anonymous" | "credentials">();
  const calls: string[] = [];
  /** Every request as "host path auth" (auth: none | bearer | basic), to check where tokens went. */
  const requests: { host: string; path: string; auth: "none" | "bearer" | "basic" }[] = [];

  const allowed = (repo: string, authz: string | null) => {
    if (!opts.auth) return true;
    const kind = authz?.startsWith("Bearer ") ? tokens.get(authz.slice(7)) : undefined;
    if (!kind) return false;
    return kind === "credentials" || !(opts.auth.privateRepos ?? []).includes(repo);
  };
  const challenge = (repo: string) =>
    new Response(JSON.stringify({ errors: [{ code: "UNAUTHORIZED" }] }), {
      status: 401,
      headers: { "WWW-Authenticate": `Bearer realm="http://${REGISTRY_HOST}/token",service="fake-registry",scope="repository:${repo}:pull"` },
    });

  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const authz = headers.get("authorization");
    calls.push(`${method} ${url.pathname}`);
    requests.push({ host: url.host, path: url.pathname, auth: !authz ? "none" : authz.startsWith("Bearer ") ? "bearer" : "basic" });

    if (url.host === BLOB_HOST) {
      if (url.protocol !== "https:") return new Response("https only", { status: 400 });
      const blob = blobStore.get(url.pathname.slice(1));
      return blob ? new Response(blob as Uint8Array<ArrayBuffer>, { headers: { "Content-Type": "application/octet-stream" } }) : new Response("", { status: 404 });
    }
    if (url.host !== REGISTRY_HOST) return new Response(`unexpected host ${url.host}`, { status: 500 });
    const path = url.pathname;

    if (path === "/token" && opts.auth) {
      const scope = url.searchParams.get("scope") ?? "";
      if (!/^repository:[^:]+:pull/.test(scope)) return new Response("bad scope", { status: 400 });
      let kind: "anonymous" | "credentials" = "anonymous";
      if (authz) {
        const [user, pass] = Buffer.from(authz.replace(/^Basic /, ""), "base64").toString().split(":");
        if (user !== opts.auth.username || pass !== opts.auth.password) return new Response("bad credentials", { status: 401 });
        kind = "credentials";
      }
      const token = `tok-${kind}-${tokens.size}`;
      tokens.set(token, kind);
      return Response.json({ token });
    }

    let m: RegExpExecArray | null;
    if ((m = /^\/v2\/(.+)\/tags\/list$/.exec(path)) && method === "GET") {
      const repo = m[1]!;
      if (!allowed(repo, authz)) return challenge(repo);
      const all = [...manifests.keys()]
        .filter((k) => k.startsWith(`${repo}:`))
        .map((k) => k.slice(repo.length + 1))
        .filter((t) => !t.startsWith("sha256:"))
        .sort();
      const last = url.searchParams.get("last");
      const n = Math.min(Number(url.searchParams.get("n") ?? 1000), opts.tagPageSize ?? 1000);
      const from = last ? all.findIndex((t) => t > last) : 0;
      const page = from < 0 ? [] : all.slice(from, from + n);
      const more = from >= 0 && from + n < all.length;
      return Response.json({ name: repo, tags: page }, more ? { headers: { Link: `</v2/${repo}/tags/list?n=${n}&last=${encodeURIComponent(page.at(-1)!)}>; rel="next"` } } : {});
    }
    if ((m = /^\/v2\/(.+)\/blobs\/uploads\/$/.exec(path)) && method === "POST") return new Response("", { status: 202, headers: { Location: `/upload/${m[1]}` } });
    if (path.startsWith("/upload/") && method === "PUT") {
      const body = new Uint8Array(init.body as Uint8Array);
      const digest = url.searchParams.get("digest")!;
      if (sha(body) !== digest) return new Response("digest mismatch", { status: 400 });
      blobStore.set(digest, body);
      return new Response("", { status: 201 });
    }
    if ((m = /^\/v2\/(.+)\/blobs\/(.+)$/.exec(path))) {
      const [repo, digest] = [m[1]!, m[2]!];
      if (method === "HEAD") return new Response("", { status: blobStore.has(digest) ? 200 : 404 });
      if (method === "GET") {
        if (!allowed(repo, authz)) return challenge(repo);
        const blob = blobStore.get(digest);
        if (!blob) return new Response("", { status: 404 });
        if (opts.blobRedirect) return new Response("", { status: 307, headers: { Location: `https://${BLOB_HOST}/${digest}` } });
        return new Response(blob as Uint8Array<ArrayBuffer>, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(blob.byteLength) } });
      }
    }
    if ((m = /^\/v2\/(.+)\/manifests\/(.+)$/.exec(path))) {
      const key = `${m[1]}:${m[2]}`;
      if (method === "HEAD" || method === "GET") {
        if (!allowed(m[1]!, authz)) return challenge(m[1]!);
        const digest = manifests.get(key);
        const stored = digest ? bodies.get(digest) : undefined;
        if (method === "GET" && stored) return new Response(stored.body as Uint8Array<ArrayBuffer>, { headers: { "Docker-Content-Digest": digest!, "Content-Type": stored.type } });
        return new Response("", { status: digest ? 200 : 404, headers: digest ? { "Docker-Content-Digest": digest } : {} });
      }
      if (method === "PUT") {
        const body = init.body instanceof Uint8Array ? init.body : new TextEncoder().encode(String(init.body));
        const digest = sha(body);
        manifests.set(key, digest);
        bodies.set(digest, { body, type: headers.get("content-type") ?? MEDIA.manifest });
        return new Response("", { status: 201, headers: { "Docker-Content-Digest": digest } });
      }
    }
    return new Response(`unexpected ${method} ${path}`, { status: 500 });
  }) as unknown as typeof fetch;

  /** Serve a manifest body under repo:tag (as a push would); returns its digest. */
  const manifest = (repository: string, tag: string, value: unknown, type: string = MEDIA.manifest) => {
    const body = new TextEncoder().encode(JSON.stringify(value));
    const digest = sha(body);
    bodies.set(digest, { body, type });
    manifests.set(`${repository}:${tag}`, digest);
    return digest;
  };

  const oci: OciDeps = { resolveCredentials: async () => null, fetch: fetchFn };
  const imageDeps: ImageWatchDeps = { credentials: async () => null, fetch: fetchFn, oci };
  return {
    calls,
    requests,
    oci,
    imageDeps,
    fetch: fetchFn,
    /** Point an image tag at a digest (a push to the image repo). */
    tag: (repository: string, tag: string, digest: string) => void manifests.set(`${repository}:${tag}`, digest),
    /** Chart pushes so far, as "repo:tag". */
    pushed: () => [...manifests.keys()],
    manifest,
    /** Store a blob (returns its digest). */
    blob: (bytes: Uint8Array) => {
      const digest = sha(bytes);
      blobStore.set(digest, bytes);
      return digest;
    },
    /** A Helm chart artifact under repo:tag, as `helm push` writes it; returns the manifest digest. */
    chart: (repository: string, tag: string, archive: Uint8Array, a: ChartArtifactOptions = {}) => {
      const config = new TextEncoder().encode(JSON.stringify({ name: repository.split("/").at(-1), version: tag.replaceAll("_", "+") }));
      blobStore.set(sha(config), config);
      // A wrong layerDigest serves these bytes under it, so the pull sees a digest mismatch.
      blobStore.set(a.layerDigest ?? sha(archive), archive);
      return manifest(repository, tag, {
        schemaVersion: 2,
        mediaType: MEDIA.manifest,
        config: { mediaType: a.configMediaType ?? MEDIA.config, digest: sha(config), size: config.byteLength },
        layers: [{ mediaType: a.layerMediaType ?? MEDIA.chart, digest: a.layerDigest ?? sha(archive), size: a.layerSize ?? archive.byteLength }],
      });
    },
  };
}

export type FakeOciRegistry = ReturnType<typeof fakeOciRegistry>;

/** The organization's chart registry on the fake host (created once per name). */
export async function chartRegistry(db: Db, orgId: string, name = "charts") {
  return createRegistry(db, orgId, { name, url: `oci://${REGISTRY_HOST}/charts` });
}

/**
 * Publish chart versions to the fake registry, so deliveries have somewhere
 * for clusters to pull them from (otherwise GitOps targets are held).
 */
export async function publish(db: Db, orgId: string, reg: FakeOciRegistry, ...chartVersionIds: string[]) {
  const { id: registryId } = await chartRegistry(db, orgId, `charts-${Math.random().toString(36).slice(2, 8)}`);
  for (const chartVersionId of chartVersionIds) await publishChartVersion(db, orgId, blobs, reg.oci, { chartVersionId, registryId, publishedBy: "test" });
  return { registryId };
}
