import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { MEDIA, ociTag, parseRegistryUrl, pushChart, registryConnection, type OciDeps } from "./oci";

const sha = (b: Uint8Array | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

/** A tiny in-memory OCI distribution registry behind token auth. */
function fakeRegistry(opts: { requireAuth?: boolean } = {}) {
  const blobs = new Map<string, Uint8Array>();
  const manifests = new Map<string, { body: Uint8Array; digest: string }>();
  const calls: string[] = [];
  let tokenRequests = 0;
  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    const headers = new Headers(init.headers);
    if (url.hostname === "auth.example.com") {
      tokenRequests++;
      expect(url.searchParams.get("scope")).toBe("repository:charts/demo:pull,push");
      expect(headers.get("authorization")).toBe(`Basic ${Buffer.from("bot:s3cret").toString("base64")}`);
      return Response.json({ token: "registry-token" });
    }
    if (opts.requireAuth && headers.get("authorization") !== "Bearer registry-token") {
      return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="https://auth.example.com/token",service="registry.example.com"' } });
    }
    const m = /^\/v2\/(.+)\/(blobs|manifests)\/(.+)$/.exec(url.pathname);
    if (url.pathname.endsWith("/blobs/uploads/") && method === "POST") return new Response("", { status: 202, headers: { Location: "/upload/123" } });
    if (url.pathname === "/upload/123" && method === "PUT") {
      const body = new Uint8Array(init.body as Uint8Array);
      expect(sha(body)).toBe(url.searchParams.get("digest")!);
      blobs.set(url.searchParams.get("digest")!, body);
      return new Response("", { status: 201 });
    }
    if (m?.[2] === "blobs" && method === "HEAD") return new Response("", { status: blobs.has(m[3]!) ? 200 : 404 });
    if (m?.[2] === "manifests" && method === "HEAD") {
      const found = manifests.get(m[3]!);
      return new Response("", { status: found ? 200 : 404, headers: found ? { "Docker-Content-Digest": found.digest } : {} });
    }
    if (m?.[2] === "manifests" && method === "PUT") {
      const body = new TextEncoder().encode(String(init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : init.body));
      const manifest = JSON.parse(new TextDecoder().decode(body)) as { config: { digest: string }; layers: { digest: string }[] };
      for (const d of [manifest.config.digest, ...manifest.layers.map((l) => l.digest)]) if (!blobs.has(d)) return new Response("missing blob", { status: 400 });
      manifests.set(m[3]!, { body, digest: sha(body) });
      return new Response("", { status: 201, headers: { "Docker-Content-Digest": sha(body) } });
    }
    return new Response(`unexpected ${method} ${url.pathname}`, { status: 500 });
  }) as unknown as typeof fetch;
  return { blobs, manifests, calls, fetchFn, tokenRequests: () => tokenRequests };
}

const input = { chartName: "demo", version: "1.2.3+build.5", metadata: { apiVersion: "v2", name: "demo", version: "1.2.3+build.5" }, archive: new Uint8Array([31, 139, 8, 0, 1, 2, 3]), created: "2026-12-03T00:00:00.000Z" };

describe("registry URLs and tags", () => {
  test("oci://host[:port]/path; plain HTTP only for localhost", () => {
    expect(parseRegistryUrl("oci://ghcr.io/acme/charts")).toEqual({ host: "ghcr.io", path: "acme/charts", plainHttp: false });
    expect(parseRegistryUrl("oci://localhost:5001/charts")).toEqual({ host: "localhost:5001", path: "charts", plainHttp: true });
    for (const bad of ["https://ghcr.io/acme", "oci://GHCR.io/x", "oci://ghcr.io/../x", "oci://evil.com@ghcr.io/x"]) expect(() => parseRegistryUrl(bad)).toThrow();
  });
  test("build metadata: + becomes _ (Helm's rule)", () => {
    expect(ociTag("1.2.3+build.5")).toBe("1.2.3_build.5");
  });
});

describe("pushChart", () => {
  test("token auth, Helm media types, config + layer + manifest under the version tag", async () => {
    const reg = fakeRegistry({ requireAuth: true });
    const deps: OciDeps = { resolveCredentials: async (ref) => (ref === "push-creds" ? { username: "bot", password: "s3cret", hosts: ["registry.example.com", "auth.example.com"] } : null), fetch: reg.fetchFn };
    const out = await pushChart({ url: "oci://registry.example.com/charts", credentialsRef: "push-creds" }, deps, input);
    expect(out.ref).toBe("oci://registry.example.com/charts/demo:1.2.3_build.5");
    expect(out.existed).toBe(false);
    expect(reg.tokenRequests()).toBe(1);
    const stored = reg.manifests.get("1.2.3_build.5")!;
    const manifest = JSON.parse(new TextDecoder().decode(stored.body));
    expect(manifest.mediaType).toBe(MEDIA.manifest);
    expect(manifest.config.mediaType).toBe(MEDIA.config);
    expect(manifest.layers).toEqual([{ mediaType: MEDIA.chart, digest: sha(input.archive), size: input.archive.byteLength }]);
    expect(JSON.parse(new TextDecoder().decode(reg.blobs.get(manifest.config.digest)!))).toEqual(input.metadata);
    expect(out.digest).toBe(stored.digest);
  });

  test("the same bytes again are a no-op; different bytes under the same tag are refused", async () => {
    const reg = fakeRegistry();
    const deps: OciDeps = { resolveCredentials: async () => null, fetch: reg.fetchFn };
    const registry = { url: "oci://localhost:5001/charts", credentialsRef: null };
    await pushChart(registry, deps, input);
    const uploadsBefore = reg.calls.filter((c) => c.startsWith("PUT /upload")).length;
    expect((await pushChart(registry, deps, input)).existed).toBe(true);
    expect(reg.calls.filter((c) => c.startsWith("PUT /upload")).length).toBe(uploadsBefore);
    await expect(pushChart(registry, deps, { ...input, archive: new Uint8Array([9, 9, 9]) })).rejects.toThrow(/immutable/);
  });

  test("blobs the registry already has aren't uploaded again", async () => {
    const reg = fakeRegistry();
    const deps: OciDeps = { resolveCredentials: async () => null, fetch: reg.fetchFn };
    await pushChart({ url: "oci://localhost:5001/charts", credentialsRef: null }, deps, input);
    reg.manifests.clear(); // e.g. a new version reusing the same archive bytes
    const before = reg.calls.length;
    await pushChart({ url: "oci://localhost:5001/charts", credentialsRef: null }, deps, input);
    expect(reg.calls.slice(before).filter((c) => c.startsWith("POST")).length).toBe(0);
  });

  test("a credentialsRef with no secret behind it is refused before any request", async () => {
    const reg = fakeRegistry();
    await expect(pushChart({ url: "oci://registry.example.com/charts", credentialsRef: "missing" }, { resolveCredentials: async () => null, fetch: reg.fetchFn }, input)).rejects.toThrow(/No credentials/);
    expect(reg.calls).toHaveLength(0);
  });

  test("provider-aware credentials are preferred and get the provider and options", async () => {
    const reg = fakeRegistry({ requireAuth: true });
    const seen: unknown[] = [];
    const deps: OciDeps = {
      credentials: async (conn) => (seen.push(conn), { username: "bot", password: "s3cret", hosts: ["registry.example.com", "auth.example.com"] }),
      resolveCredentials: async () => {
        throw new Error("legacy resolver must not be used");
      },
      fetch: reg.fetchFn,
    };
    await pushChart({ url: "oci://registry.example.com/charts", credentialsRef: "push-creds", provider: "harbor", options: {} }, deps, input);
    expect(seen).toEqual([{ host: "registry.example.com", path: "charts", plainHttp: false, provider: "harbor", credentialsRef: "push-creds", options: {}, organizationId: null }]);
  });

  test("publishing needs a path in the registry URL", async () => {
    const reg = fakeRegistry();
    await expect(pushChart({ url: "oci://registry.example.com", credentialsRef: null }, { fetch: reg.fetchFn }, input)).rejects.toThrow(/has no path/);
    expect(reg.calls).toHaveLength(0);
  });
});

describe("registryConnection", () => {
  test("image-only registries may omit the path; Docker Hub's API host", () => {
    expect(registryConnection({ url: "oci://cgr.dev", credentialsRef: null })).toEqual({ host: "cgr.dev", path: "", plainHttp: false, provider: "generic", credentialsRef: null, options: {}, organizationId: null });
    expect(registryConnection({ url: "oci://docker.io", credentialsRef: "hub", provider: "dockerhub" }).host).toBe("registry-1.docker.io");
  });
});
