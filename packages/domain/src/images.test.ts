import { describe, expect, test } from "bun:test";
import { parse } from "yaml";

import { connectionOf, editChartFiles, normalizeRepository, resolveCandidate } from "./images";
import type { RegistryClientDeps } from "./registry-client";

const D1 = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const D2 = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/** A registry with one repository behind token auth: tags list and manifest HEADs. */
function fakeRegistry(tags: Record<string, string>) {
  const calls: string[] = [];
  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    const headers = new Headers(init.headers);
    if (url.hostname === "auth.example.com") {
      expect(url.searchParams.get("scope")).toBe("repository:acme/billing-api:pull");
      expect(headers.get("authorization")).toBe(`Basic ${Buffer.from("bot:s3cret").toString("base64")}`);
      return Response.json({ token: "t" });
    }
    if (headers.get("authorization") !== "Bearer t") {
      return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="https://auth.example.com/token",service="registry.example.com"' } });
    }
    if (url.pathname === "/v2/acme/billing-api/tags/list") return Response.json({ name: "acme/billing-api", tags: Object.keys(tags) });
    const m = /^\/v2\/acme\/billing-api\/manifests\/(.+)$/.exec(url.pathname);
    if (m && method === "HEAD") {
      const digest = tags[m[1]!];
      return new Response("", { status: digest ? 200 : 404, headers: digest ? { "Docker-Content-Digest": digest } : {} });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const deps: RegistryClientDeps = { credentials: async (conn) => (conn.credentialsRef === "registry-bot" ? { username: "bot", password: "s3cret", hosts: ["registry.example.com", "auth.example.com"] } : null), fetch: fetchFn };
  return { deps, calls };
}

const conn = connectionOf({ url: "oci://registry.example.com", credentialsRef: "registry-bot" });

describe("normalizeRepository", () => {
  test("accepts a bare path or one prefixed with the registry host", () => {
    expect(normalizeRepository("ghcr.io", "acme/billing-api")).toBe("acme/billing-api");
    expect(normalizeRepository("ghcr.io", "ghcr.io/acme/billing-api")).toBe("acme/billing-api");
    expect(normalizeRepository("localhost:5000", "localhost:5000/demo")).toBe("demo");
  });

  test("refuses another host, tags, digests and bad names", () => {
    expect(() => normalizeRepository("ghcr.io", "docker.io/library/nginx")).toThrow("isn't this registry's host");
    expect(() => normalizeRepository("ghcr.io", "acme/api:1.0")).toThrow("no tag or digest");
    expect(() => normalizeRepository("ghcr.io", "Acme/API")).toThrow("Not an image repository path");
  });
});

describe("resolveCandidate", () => {
  test("semver: lists tags, picks the highest in range, resolves its digest", async () => {
    const { deps, calls } = fakeRegistry({ "1.0.0": D1, "1.4.0": D2, "2.0.0": D1, latest: D2 });
    const c = await resolveCandidate(conn, deps, "acme/billing-api", { kind: "semver", range: ">=1.0.0 <2" });
    expect(c).toEqual({ tag: "1.4.0", digest: D2, reason: "1.4.0 is the highest of 3 SemVer tags satisfying >=1.0.0 <2" });
    expect(calls).toContain("GET /v2/acme/billing-api/tags/list");
    expect(calls).toContain("HEAD /v2/acme/billing-api/manifests/1.4.0");
  });

  test("track: resolves the tag without listing", async () => {
    const { deps, calls } = fakeRegistry({ main: D1 });
    const c = await resolveCandidate(conn, deps, "acme/billing-api", { kind: "track", tag: "main" });
    expect(c.digest).toBe(D1);
    expect(calls.some((x) => x.includes("tags/list"))).toBe(false);
  });

  test("a missing tracked tag or no match is explained, not thrown", async () => {
    const { deps } = fakeRegistry({ "1.0.0": D1 });
    expect((await resolveCandidate(conn, deps, "acme/billing-api", { kind: "track", tag: "main" })).reason).toContain("doesn't exist");
    expect((await resolveCandidate(conn, deps, "acme/billing-api", { kind: "semver", range: "^3" })).reason).toContain("no tag satisfies ^3");
  });

  test("bad credentials surface as a registry error", async () => {
    const { deps } = fakeRegistry({ main: D1 });
    const anon = connectionOf({ url: "oci://registry.example.com", credentialsRef: null });
    await expect(resolveCandidate(anon, deps, "acme/billing-api", { kind: "track", tag: "main" })).rejects.toThrow();
  });
});

describe("editChartFiles", () => {
  const files = {
    valuesYaml: "image:\n  repository: registry.example.com/acme/billing-api\n  tag: 1.0.0 # managed by Charthouse\n",
    chartYaml: "apiVersion: v2\nname: billing-api\nversion: 0.1.0\nappVersion: \"1.0.0\"\n",
  };

  test("inline mode with appVersion", () => {
    const out = editChartFiles(files, { tagPath: "image.tag", digestPath: null, mode: "inline", setAppVersion: true }, "1.4.0", D2);
    expect(out.valuesYaml).toContain(`tag: 1.4.0@${D2} # managed by Charthouse`);
    expect(out.chartYaml).toContain('appVersion: "1.4.0"');
    expect(out.applied.map((a) => a.path)).toEqual(["image.tag", "Chart.yaml appVersion"]);
  });

  test("split mode, appVersion left alone", () => {
    const out = editChartFiles(files, { tagPath: "image.tag", digestPath: "image.digest", mode: "split", setAppVersion: false }, "1.4.0", D2);
    expect(parse(out.valuesYaml).image).toEqual({ repository: "registry.example.com/acme/billing-api", tag: "1.4.0", digest: D2 });
    expect(out.chartYaml).toBeNull();
  });

  test("nothing to change when the chart already pins it", () => {
    const pinned = { ...files, valuesYaml: `image:\n  tag: 1.4.0@${D2}\n`, chartYaml: files.chartYaml.replace('"1.0.0"', '"1.4.0"') };
    const out = editChartFiles(pinned, { tagPath: "image.tag", digestPath: null, mode: "inline", setAppVersion: true }, "1.4.0", D2);
    expect(out.applied.every((a) => a.before === a.after)).toBe(true);
  });

  test("a values path that can't be written is a chart problem", () => {
    expect(() => editChartFiles({ ...files, valuesYaml: "image: nginx\n" }, { tagPath: "image.tag", digestPath: null, mode: "inline", setAppVersion: false }, "1.4.0", D2)).toThrow("values.yaml");
  });
});
