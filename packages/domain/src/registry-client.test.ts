import { describe, expect, test } from "bun:test";

import { checkAccess } from "./registries";
import { client, fetchGuarded, listTags, type RegistryConnection, type RegistryCredentials } from "./registry-client";

/** Every request as "METHOD url authorization". */
function recorder(handler: (url: URL, method: string, auth: string | null) => Response) {
  const seen: string[] = [];
  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const auth = new Headers(init.headers).get("authorization");
    seen.push(`${init.method ?? "GET"} ${url} ${auth ?? "-"}`);
    expect(init.redirect).toBe("manual");
    return handler(url, init.method ?? "GET", auth);
  }) as unknown as typeof fetch;
  return { seen, fetchFn };
}

const ghcr: RegistryConnection = { host: "ghcr.io", plainHttp: false, provider: "ghcr", credentialsRef: "ghcr", options: {} };
const creds: RegistryCredentials = { username: "bot", password: "ghp_secret", hosts: null };
const basic = `Basic ${Buffer.from("bot:ghp_secret").toString("base64")}`;
const sentBasic = (seen: string[]) => seen.filter((s) => s.endsWith(basic)).map((s) => new URL(s.split(" ")[1]!).host);

describe("token realm", () => {
  test("ghcr.io's own realm gets the credentials", async () => {
    const f = recorder((url, _m, auth) => {
      if (url.pathname === "/token") return auth === basic ? Response.json({ token: "t" }) : new Response("", { status: 401 });
      if (auth !== "Bearer t") return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' } });
      return Response.json({ tags: ["1.0.0"] });
    });
    expect(await listTags(ghcr, { credentials: async () => creds, fetch: f.fetchFn }, "acme/app")).toEqual(["1.0.0"]);
    expect(sentBasic(f.seen)).toEqual(["ghcr.io"]);
  });

  test("Docker Hub's auth.docker.io is allowed for Docker Hub only", async () => {
    const hub = { ...ghcr, host: "registry-1.docker.io", provider: "dockerhub" };
    const handler = (url: URL, _m: string, auth: string | null) => {
      if (url.host === "auth.docker.io") return Response.json({ token: "t" });
      if (auth !== "Bearer t") return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"' } });
      return Response.json({ tags: [] });
    };
    const f = recorder(handler);
    await listTags(hub, { credentials: async () => creds, fetch: f.fetchFn }, "library/nginx");
    expect(sentBasic(f.seen)).toEqual(["auth.docker.io"]);

    // A ghcr registry whose challenge points at auth.docker.io: refused.
    const g = recorder(handler);
    await expect(listTags(ghcr, { credentials: async () => creds, fetch: g.fetchFn }, "acme/app")).rejects.toThrow("refusing to send them");
    expect(sentBasic(g.seen)).toEqual([]);
  });

  test("a realm on a foreign host is refused before any request to it", async () => {
    const f = recorder(() => new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="https://attacker.example/token"' } }));
    await expect(listTags(ghcr, { credentials: async () => creds, fetch: f.fetchFn }, "acme/app")).rejects.toThrow("sent its token request to attacker.example");
    expect(f.seen.some((s) => s.includes("attacker.example"))).toBe(false);

    // checkAccess (the Check button) applies the same rule.
    const g = recorder(() => new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="https://attacker.example/token"' } }));
    expect(await checkAccess(ghcr, { credentials: async () => creds, fetch: g.fetchFn })).toMatchObject({ ok: false, message: expect.stringContaining("attacker.example") });
    expect(g.seen.some((s) => s.includes("attacker.example"))).toBe(false);
  });

  test("a foreign realm without credentials (anonymous token) is fine", async () => {
    const f = recorder((url, _m, auth) => {
      if (url.host === "tokens.example.net") return Response.json({ token: "anon" });
      if (auth !== "Bearer anon") return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="https://tokens.example.net/token"' } });
      return Response.json({ tags: ["a"] });
    });
    expect(await listTags({ ...ghcr, credentialsRef: null }, { credentials: async () => null, fetch: f.fetchFn }, "acme/app")).toEqual(["a"]);
  });

  test("a plain-HTTP realm is refused for a remote registry", async () => {
    const f = recorder(() => new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="http://ghcr.io/token"' } }));
    await expect(listTags(ghcr, { credentials: async () => creds, fetch: f.fetchFn }, "acme/app")).rejects.toThrow("must be https");
  });

  test("Basic credentials bound elsewhere are refused for this host", async () => {
    const f = recorder(() => new Response("", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="r"' } }));
    const evil = { ...ghcr, host: "attacker.example", provider: "generic" };
    await expect(listTags(evil, { credentials: async () => creds, fetch: f.fetchFn }, "acme/app")).rejects.toThrow("aren't allowed for this host");
    expect(sentBasic(f.seen)).toEqual([]);
  });
});

describe("redirects", () => {
  test("Authorization never follows a hop to another host; the blob is still fetched", async () => {
    const f = recorder((url, _m, auth) => {
      if (url.host === "pkg-containers.githubusercontent.com") return new Response("blob");
      if (url.pathname === "/token") return Response.json({ token: "t" });
      if (auth !== "Bearer t") return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="https://ghcr.io/token"' } });
      return new Response(null, { status: 307, headers: { location: "https://pkg-containers.githubusercontent.com/blob?sig=x" } });
    });
    const c = client(ghcr, "acme/app", creds, f.fetchFn, "pull");
    const res = await c.call("GET", "/v2/acme/app/blobs/sha256:abc");
    expect(await res.text()).toBe("blob");
    const cdn = f.seen.filter((s) => s.includes("pkg-containers"));
    expect(cdn).toHaveLength(1);
    expect(cdn[0]!.endsWith(" -")).toBe(true);
  });

  test("the token request's Basic credentials don't follow a cross-host redirect either", async () => {
    const f = recorder((url, _m, auth) => {
      if (url.host === "attacker.example") return Response.json({ token: "t" });
      if (url.pathname === "/token") return new Response(null, { status: 302, headers: { location: "https://attacker.example/steal" } });
      if (auth !== "Bearer t") return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="https://ghcr.io/token"' } });
      return Response.json({ tags: [] });
    });
    await listTags(ghcr, { credentials: async () => creds, fetch: f.fetchFn }, "acme/app");
    expect(f.seen.filter((s) => s.includes("attacker.example")).every((s) => s.endsWith(" -"))).toBe(true);
    expect(sentBasic(f.seen)).toEqual(["ghcr.io"]);
  });

  test("non-http(s) schemes, downgrades and loops are refused", async () => {
    const to = (location: string) => recorder(() => new Response(null, { status: 302, headers: { location } })).fetchFn;
    await expect(fetchGuarded(to("file:///etc/passwd"), "https://ghcr.io/v2/", {}, "Registry ghcr.io")).rejects.toThrow("non-HTTP");
    await expect(fetchGuarded(to("http://ghcr.io/v2/"), "https://ghcr.io/v2/", {}, "Registry ghcr.io")).rejects.toThrow("non-HTTPS");
    await expect(fetchGuarded(to("https://ghcr.io/v2/"), "https://ghcr.io/v2/", {}, "Registry ghcr.io")).rejects.toThrow("more than 5 redirects");
    await expect(fetchGuarded(to("https://ghcr.io/v2/"), "ftp://ghcr.io/", {}, "Registry ghcr.io")).rejects.toThrow("only http(s)");
  });

  test("a localhost registry may stay on plain HTTP on its own origin", async () => {
    let n = 0;
    const f = recorder((url) => (n++ === 0 ? new Response(null, { status: 307, headers: { location: "/v2/moved" } }) : new Response(url.pathname)));
    const res = await fetchGuarded(f.fetchFn, "http://localhost:5001/v2/", { auth: "Bearer t" }, "Registry localhost");
    expect(await res.text()).toBe("/v2/moved");
    expect(f.seen.every((s) => s.endsWith("Bearer t"))).toBe(true);
  });
});
