import { afterAll, describe, expect, test } from "bun:test";

import { fetchRepoIndex, downloadChart } from "./helm-repo";
import { deliver } from "./notify";
import { listTags } from "./registry-client";
import { checkFetchTarget, createSafeFetch, type SafeFetchOptions } from "./safe-fetch";

type Call = { url: string; host: string | null; serverName: string | undefined; auth: string | null; method: string };

/** A fake network: DNS answers per name, responses per URL as the caller wrote it (Host + path). */
function fakeNet(dns: Record<string, string[]>, routes: Record<string, () => Response>, opts: Omit<SafeFetchOptions, "resolve" | "fetch"> = {}) {
  const calls: Call[] = [];
  const resolved: string[] = [];
  const resolve = async (host: string) => {
    resolved.push(host);
    const hit = dns[host];
    if (!hit) throw new Error("ENOTFOUND");
    return hit;
  };
  const fetchImpl = (async (input: string | URL, init: RequestInit & { tls?: { serverName?: string } } = {}) => {
    const u = new URL(input);
    const headers = new Headers(init.headers);
    calls.push({ url: u.toString(), host: headers.get("host"), serverName: init.tls?.serverName, auth: headers.get("authorization"), method: init.method ?? "GET" });
    expect(init.redirect).toBe("manual");
    const logical = `${u.protocol}//${headers.get("host") ?? u.host}${u.pathname}${u.search}`;
    const route = routes[logical];
    return route ? route() : new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const safe = createSafeFetch({ resolve, fetch: fetchImpl, production: true, allowPrivate: "", ...opts });
  return { safe, calls, resolved };
}

const redirect = (to: string, status = 302) => () => new Response(null, { status, headers: { location: to } });
const ok = (body = "ok") => () => new Response(body);

const refused = async (p: Promise<unknown>, match: RegExp = /CHARTHOUSE_FETCH_ALLOW_PRIVATE/) => {
  const err = (await p.then(
    () => null,
    (e: unknown) => e,
  )) as { code?: string; message: string } | null;
  expect(err).not.toBeNull();
  expect(err!.message).toMatch(match);
  return err!;
};

describe("safeFetch", () => {
  test("a public host is fetched at the address that was checked, with Host and SNI of the name", async () => {
    const net = fakeNet({ "ghcr.io": ["140.82.113.33"] }, { "https://ghcr.io/v2/": ok("hi") });
    const res = await net.safe("https://ghcr.io/v2/");
    expect(await res.text()).toBe("hi");
    expect(net.calls).toEqual([{ url: "https://140.82.113.33/v2/", host: "ghcr.io", serverName: "ghcr.io", auth: null, method: "GET" }]);
  });

  test("IPv6 answers are pinned in brackets; a port stays in Host", async () => {
    const net = fakeNet({ "charts.example": ["2606:4700::1"] }, { "http://charts.example:8080/index.yaml": ok() });
    await net.safe("http://charts.example:8080/index.yaml");
    expect(net.calls[0]).toMatchObject({ url: "http://[2606:4700::1]:8080/index.yaml", host: "charts.example:8080", serverName: undefined });
  });

  test("a host resolving to a private address is refused before any request", async () => {
    for (const addr of ["10.0.0.5", "172.20.1.1", "192.168.1.10", "127.0.0.1", "169.254.169.254", "100.64.1.1", "fd00::1", "fe80::1", "::1", "::ffff:10.0.0.5", "0.0.0.0", "224.0.0.1"]) {
      const net = fakeNet({ "evil.example": [addr] }, {});
      const err = await refused(net.safe("https://evil.example/index.yaml"));
      expect(err.code).toBe("SOURCE_UNREACHABLE");
      expect(net.calls).toEqual([]);
    }
  });

  test("every DNS answer must be public", async () => {
    const net = fakeNet({ "mixed.example": ["8.8.8.8", "127.0.0.1"] }, {});
    await refused(net.safe("https://mixed.example/"), /loopback address \(127\.0\.0\.1\)/);
  });

  test("literal-IP tricks are refused without DNS", async () => {
    for (const url of [
      "http://2130706433/",
      "http://0x7f.1/",
      "http://0x7f000001/",
      "http://0177.0.0.1/",
      "http://127.1/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]/",
      "http://[0:0:0:0:0:ffff:a9fe:a9fe]/latest/meta-data/",
      "http://169.254.169.254/latest/meta-data/",
      "http://0xa9fea9fe/",
      "http://[fd00:ec2::254]/",
      "http://0.0.0.0:8080/",
      "http://10.1.2.3/",
      "http://[64:ff9b::a00:1]/",
    ]) {
      const net = fakeNet({}, {});
      await refused(net.safe(url));
      expect([url, net.resolved, net.calls]).toEqual([url, [], []]);
    }
  });

  test("local host names are refused in production", async () => {
    for (const url of ["http://localhost:5000/v2/", "http://registry.localhost/", "http://metadata.google.internal/computeMetadata/v1/"]) {
      const net = fakeNet({ localhost: ["127.0.0.1"], "registry.localhost": ["127.0.0.1"], "metadata.google.internal": ["169.254.169.254"] }, {});
      await refused(net.safe(url));
      expect(net.calls).toEqual([]);
    }
  });

  test("outside production localhost stays reachable (local registries), other private hosts do not", async () => {
    const net = fakeNet({ "internal.example": ["10.0.0.1"] }, { "http://localhost:5001/v2/": ok(), "http://127.0.0.1:5001/v2/": ok(), "http://host.docker.internal:5001/v2/": ok() }, { production: false });
    expect((await net.safe("http://localhost:5001/v2/")).status).toBe(200);
    expect((await net.safe("http://127.0.0.1:5001/v2/")).status).toBe(200);
    expect((await net.safe("http://host.docker.internal:5001/v2/")).status).toBe(200);
    expect(net.calls.map((c) => c.url)).toEqual(["http://localhost:5001/v2/", "http://127.0.0.1:5001/v2/", "http://host.docker.internal:5001/v2/"]);
    await refused(net.safe("http://internal.example/"));
  });

  test("a redirect to a private host is refused", async () => {
    const net = fakeNet({ "charts.example": ["93.184.215.14"], "internal.example": ["10.0.0.7"] }, { "https://charts.example/index.yaml": redirect("http://internal.example/secret") });
    await refused(net.safe("https://charts.example/index.yaml"));
    expect(net.calls.length).toBe(1);
  });

  test("a redirect to a literal metadata address is refused", async () => {
    const net = fakeNet({ "charts.example": ["93.184.215.14"] }, { "https://charts.example/x": redirect("http://169.254.169.254/latest/meta-data/iam/") });
    await refused(net.safe("https://charts.example/x"), /cloud metadata/);
  });

  test("redirects between public hosts are followed, each hop pinned; Authorization stays on its origin", async () => {
    const net = fakeNet(
      { "a.example": ["93.184.215.14"], "b.example": ["93.184.215.15"] },
      { "https://a.example/one": redirect("/two", 301), "https://a.example/two": redirect("https://b.example/three", 307), "https://b.example/three": ok("done") },
    );
    const res = await net.safe("https://a.example/one", { headers: { Authorization: "Bearer t" } });
    expect(await res.text()).toBe("done");
    expect(net.calls.map((c) => [c.url, c.host, c.auth])).toEqual([
      ["https://93.184.215.14/one", "a.example", "Bearer t"],
      ["https://93.184.215.14/two", "a.example", "Bearer t"],
      ["https://93.184.215.15/three", "b.example", null],
    ]);
  });

  test("redirect: manual hands the 3xx back; the caller's next hop is checked again", async () => {
    const net = fakeNet({ "a.example": ["93.184.215.14"], "internal.example": ["192.168.0.2"] }, { "https://a.example/": redirect("https://internal.example/") });
    const res = await net.safe("https://a.example/", { redirect: "manual" });
    expect(res.status).toBe(302);
    await refused(net.safe(res.headers.get("location")!, { redirect: "manual" }));
  });

  test("too many redirects", async () => {
    const net = fakeNet({ "a.example": ["93.184.215.14"] }, { "https://a.example/": redirect("https://a.example/") });
    await refused(net.safe("https://a.example/"), /more than 5 redirects/);
  });

  test("non-http schemes are refused", async () => {
    const net = fakeNet({}, {});
    await refused(net.safe("file:///etc/passwd"), /only http and https/);
  });

  test("DNS failure is SOURCE_UNREACHABLE", async () => {
    const net = fakeNet({}, {});
    const err = await refused(net.safe("https://nowhere.example/"), /DNS lookup failed/);
    expect(err.code).toBe("SOURCE_UNREACHABLE");
  });
});

describe("CHARTHOUSE_FETCH_ALLOW_PRIVATE", () => {
  test("a host name entry allows that name (and *.suffix its subdomains)", async () => {
    const net = fakeNet({ "helm.corp": ["10.1.0.5"], "charts.corp.example": ["10.2.0.5"], "other.corp": ["10.1.0.6"] }, { "https://helm.corp/index.yaml": ok(), "https://charts.corp.example/index.yaml": ok() }, { allowPrivate: "helm.corp, *.corp.example" });
    expect((await net.safe("https://helm.corp/index.yaml")).status).toBe(200);
    expect(net.calls[0]).toMatchObject({ url: "https://10.1.0.5/index.yaml", host: "helm.corp", serverName: "helm.corp" });
    expect((await net.safe("https://charts.corp.example/index.yaml")).status).toBe(200);
    await refused(net.safe("https://other.corp/index.yaml"));
  });

  test("a CIDR entry allows names resolving into it, and literals in it", async () => {
    const net = fakeNet({ "registry.svc": ["10.96.4.2"], "elsewhere.svc": ["10.97.0.1"] }, { "https://registry.svc/v2/": ok(), "http://10.96.0.9/": ok() }, { allowPrivate: "10.96.0.0/16" });
    expect((await net.safe("https://registry.svc/v2/")).status).toBe(200);
    expect((await net.safe("http://10.96.0.9/")).status).toBe(200);
    await refused(net.safe("https://elsewhere.svc/v2/"));
    await refused(net.safe("http://10.97.0.1/"));
  });

  test("localhost in production only when listed", async () => {
    const net = fakeNet({ localhost: ["127.0.0.1"] }, { "http://localhost:5000/v2/": ok() }, { allowPrivate: "localhost" });
    expect((await net.safe("http://localhost:5000/v2/")).status).toBe(200);
  });

  test("checkFetchTarget reports what it pins", async () => {
    expect(await checkFetchTarget(new URL("https://ghcr.io/"), { resolve: async () => ["140.82.113.33"], production: true, allowPrivate: "" })).toEqual({ address: "140.82.113.33" });
    expect(await checkFetchTarget(new URL("https://8.8.8.8/"), { resolve: async () => [], production: true, allowPrivate: "" })).toEqual({ address: null });
  });
});

describe("the fetch helpers use the guard", () => {
  const index = (chartUrl: string) => () => new Response(`apiVersion: v1\nentries:\n  demo:\n    - name: demo\n      version: 1.0.0\n      urls: ["${chartUrl}"]\n`);

  test("helm repo: index on a private host", async () => {
    const net = fakeNet({ "charts.internal": ["10.0.0.3"] }, {});
    await refused(fetchRepoIndex("https://charts.internal/", net.safe));
  });

  test("helm repo: a public index whose chart URL points at a private address", async () => {
    const net = fakeNet({ "charts.example": ["93.184.215.14"], "evil.internal": ["192.168.7.7"] }, { "https://charts.example/index.yaml": index("https://evil.internal/demo-1.0.0.tgz") });
    await refused(downloadChart("https://charts.example", "demo", "1.0.0", net.safe));
  });

  test("helm repo: an index redirect into metadata", async () => {
    const net = fakeNet({ "charts.example": ["93.184.215.14"] }, { "https://charts.example/index.yaml": redirect("http://[::ffff:169.254.169.254]/") });
    await refused(fetchRepoIndex("https://charts.example", net.safe));
  });

  test("registry: a token realm on a private address", async () => {
    const net = fakeNet(
      { "registry.example": ["93.184.215.14"], "auth.internal": ["10.10.10.10"] },
      { "https://registry.example/v2/acme/app/tags/list?n=1000": () => new Response("{}", { status: 401, headers: { "www-authenticate": 'Bearer realm="https://auth.internal/token",service="registry.example"' } }) },
    );
    const conn = { host: "registry.example", plainHttp: false, provider: "generic", credentialsRef: null, options: {} };
    await refused(listTags(conn, { credentials: async () => null, fetch: net.safe }, "acme/app"));
  });

  test("notifications: a webhook on a private address", async () => {
    const net = fakeNet({ "hooks.internal": ["172.16.0.9"] }, {});
    const deps = { resolveSecret: async () => ({ url: "https://hooks.internal/charthouse", secret: null }), publicUrl: "https://charthouse.example", fetch: net.safe };
    await refused(deliver({ kind: "webhook", secretRef: "hook" }, { type: "rollout.done", title: "t", text: "x" }, "d1", deps));
  });
});

describe("pinning with Bun's real fetch", () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new Response(`${req.headers.get("host")} ${new URL(req.url).pathname}`) });
  afterAll(() => server.stop(true));

  test("connects to the checked address and sends the original Host", async () => {
    const safe = createSafeFetch({ resolve: async () => ["127.0.0.1"], production: true, allowPrivate: "charts.test" });
    const res = await safe(`http://charts.test:${server.port}/index.yaml`);
    expect(await res.text()).toBe(`charts.test:${server.port} /index.yaml`);
  });

  test("refuses the same server when it isn't allow-listed", async () => {
    const safe = createSafeFetch({ resolve: async () => ["127.0.0.1"], production: true, allowPrivate: "" });
    await refused(safe(`http://charts.test:${server.port}/index.yaml`));
    await refused(safe(`http://127.0.0.1:${server.port}/`));
  });
});
