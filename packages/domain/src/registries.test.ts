import { describe, expect, test } from "bun:test";

import { checkAccess } from "./registries";
import type { RegistryConnection, RegistryCredentials } from "./registry-client";

const conn: RegistryConnection = { host: "registry.example.com", plainHttp: false, provider: "generic", credentialsRef: "pull", options: {} };
const bot = { username: "bot", password: "s3cret", hosts: ["registry.example.com", "auth.example.com"] };
const basic = `Basic ${Buffer.from("bot:s3cret").toString("base64")}`;

function fake(handler: (url: URL, auth: string | null) => Response) {
  const seen: string[] = [];
  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    seen.push(url.toString());
    return handler(url, new Headers(init.headers).get("authorization"));
  }) as unknown as typeof fetch;
  return { seen, fetchFn };
}
const deps = (creds: RegistryCredentials, fetchFn: typeof fetch) => ({ credentials: async () => creds, fetch: fetchFn });

describe("checkAccess", () => {
  const bearer = (url: URL, auth: string | null) => {
    if (url.hostname === "auth.example.com") return auth === basic ? Response.json({ token: "t" }) : new Response("", { status: 401 });
    return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="https://auth.example.com/token",service="registry.example.com"' } });
  };

  test("Bearer: a token from the realm without a repository scope proves the credentials", async () => {
    const f = fake(bearer);
    expect(await checkAccess(conn, deps(bot, f.fetchFn))).toEqual({ ok: true, message: "Reached registry.example.com: credentials accepted (pull rights are checked per repository)" });
    expect(f.seen[1]).toBe("https://auth.example.com/token?service=registry.example.com");
  });

  test("wrong credentials and no credentials", async () => {
    expect((await checkAccess(conn, deps({ ...bot, password: "nope" }, fake(bearer).fetchFn))).ok).toBe(false);
    const anon = await checkAccess({ ...conn, credentialsRef: null }, deps(null, fake(bearer).fetchFn));
    expect(anon.ok).toBe(true);
    expect(anon.message).toContain("no credentials configured");
  });

  test("Basic challenge", async () => {
    const f = fake((_url, auth) => (auth === basic ? new Response("{}") : new Response("", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="registry"' } })));
    expect((await checkAccess(conn, deps(bot, f.fetchFn))).message).toContain("credentials accepted");
  });

  test("credential errors and unreachable registries are reported, not thrown", async () => {
    const failing = { credentials: async () => Promise.reject(new Error("Secret pull has no username and password")), fetch: fake(bearer).fetchFn };
    expect(await checkAccess(conn, failing)).toEqual({ ok: false, message: "Secret pull has no username and password" });
    const down = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await checkAccess(conn, deps(bot, down))).toEqual({ ok: false, message: "registry.example.com: connect ECONNREFUSED" });
  });
});
