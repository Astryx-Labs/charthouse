import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateKeyPairSync, createVerify } from "node:crypto";

import { appJwt, assertProposalBranch, assertSafePath, clearInstallationTokenCache, githubPushRefusal, githubRepoKey, installationTokenKey, listBaseFiles, proposeChange, type GitopsRepo, type GitOpsDeps } from "./gitops";

const repo = (over: Partial<GitopsRepo>): GitopsRepo => ({
  id: "00000000-0000-4000-8000-000000000001",
  organizationId: "org-a",
  name: "infra",
  provider: "github",
  url: "https://github.com/acme/infra",
  apiUrl: null,
  baseBranch: "main",
  pathPrefix: "",
  auth: "token",
  credentialsRef: "gitops-token",
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});
const files = [{ path: "clusters/dev/traefik/values-patch.yaml", content: "spec: {}\n" }];

describe("guards", () => {
  test("paths must be plain and repo-relative", () => {
    for (const bad of ["/etc/passwd", "../x", "a/../b", "a//b", ".git/config", ".github/workflows/x.yaml", "a/./b", ""]) expect(() => assertSafePath(bad)).toThrow();
    expect(() => assertSafePath("fleet/apps/traefik/43.0.0/crds/x.yaml")).not.toThrow();
  });
  test("only charthouse/ branches, never the base", () => {
    expect(() => assertProposalBranch("main", "main")).toThrow();
    expect(() => assertProposalBranch("feature/x", "main")).toThrow();
    expect(() => assertProposalBranch("charthouse/r-0001/../main", "main")).toThrow();
    expect(() => assertProposalBranch("charthouse/r-0001/wave-1", "main")).not.toThrow();
  });
});

describe("github writer", () => {
  function fakeGithub(opts: { branchExists?: boolean; openPr?: string; base?: Record<string, string> } = {}) {
    const calls: { method: string; url: string; body?: unknown; auth: string | null }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      const u = String(url);
      const method = init.method ?? "GET";
      calls.push({ method, url: u, body: init.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init.headers).get("authorization") });
      const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
      const contents = /\/contents\/(.+)\?ref=main$/.exec(u);
      if (method === "GET" && contents) {
        // A file, or a directory listing (one level, like the contents API).
        const path = decodeURIComponent(contents[1]!);
        const base = opts.base ?? {};
        if (path in base) return json(200, { type: "file", encoding: "base64", content: Buffer.from(base[path]!).toString("base64"), sha: "blob" });
        const under = Object.keys(base).filter((p) => p.startsWith(`${path}/`));
        if (!under.length) return json(404, { message: "Not Found" });
        const entries = new Map<string, string>();
        for (const p of under) {
          const rest = p.slice(path.length + 1).split("/");
          entries.set(`${path}/${rest[0]}`, rest.length > 1 ? "dir" : "file");
        }
        return json(200, [...entries].map(([p, type]) => ({ path: p, type })));
      }
      if (method === "GET" && u.endsWith("/git/ref/heads/main")) return json(200, { object: { sha: "base-sha" } });
      if (method === "GET" && u.endsWith("/git/commits/base-sha")) return json(200, { tree: { sha: "base-tree" } });
      if (method === "POST" && u.endsWith("/git/trees")) return json(201, { sha: "new-tree" });
      if (method === "POST" && u.endsWith("/git/commits")) return json(201, { sha: "new-commit" });
      if (method === "GET" && u.includes("/git/ref/heads/charthouse/")) return opts.branchExists ? json(200, { object: { sha: "old" } }) : json(404, { message: "Not Found" });
      if (u.endsWith("/git/refs") || u.includes("/git/refs/heads/charthouse/")) return json(200, {});
      if (method === "GET" && u.includes("/pulls?")) return json(200, opts.openPr ? [{ html_url: opts.openPr }] : []);
      if (method === "POST" && u.endsWith("/pulls")) return json(201, { html_url: "https://github.com/acme/infra/pull/7" });
      return json(500, { message: `unexpected ${method} ${u}` });
    }) as unknown as typeof fetch;
    const deps: GitOpsDeps = { resolveToken: async (ref) => (ref === "gitops-token" ? "ghp_test" : null), localRoot: null, fetch: fetchFn };
    return { calls, deps };
  }

  test("one commit on a new charthouse/ branch, then a PR against the base", async () => {
    const { calls, deps } = fakeGithub();
    const out = await proposeChange(repo({}), deps, { branch: "charthouse/r-0001/wave-1", files, title: "t", body: "b" });
    expect(out).toEqual({ branch: "charthouse/r-0001/wave-1", commit: "new-commit", prUrl: "https://github.com/acme/infra/pull/7", changed: true });
    expect(calls.every((c) => c.url.startsWith("https://api.github.com/repos/acme/infra") && c.auth === "Bearer ghp_test")).toBe(true);
    expect(calls.find((c) => c.url.endsWith("/git/trees"))!.body).toMatchObject({ base_tree: "base-tree", tree: [{ path: files[0]!.path, mode: "100644", type: "blob" }] });
    expect(calls.find((c) => c.url.endsWith("/git/refs"))!.body).toEqual({ ref: "refs/heads/charthouse/r-0001/wave-1", sha: "new-commit" });
    expect(calls.find((c) => c.method === "POST" && c.url.endsWith("/pulls"))!.body).toMatchObject({ head: "charthouse/r-0001/wave-1", base: "main" });
    expect(calls.some((c) => c.method !== "GET" && c.url.includes("heads/main"))).toBe(false);
  });

  test("an existing branch is moved and its open PR reused", async () => {
    const { calls, deps } = fakeGithub({ branchExists: true, openPr: "https://github.com/acme/infra/pull/3" });
    const out = await proposeChange(repo({}), deps, { branch: "charthouse/r-0001/wave-1", files, title: "t", body: "b" });
    expect(out.prUrl).toBe("https://github.com/acme/infra/pull/3");
    expect(calls.find((c) => c.method === "PATCH")!.body).toEqual({ sha: "new-commit", force: true });
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/pulls"))).toBe(false);
  });

  test("deletions are tree entries with sha null, only for paths the base has; directories are listed recursively", async () => {
    const base = { "clusters/a/podinfo/kustomization.yaml": "k\n", "clusters/a/podinfo/secrets/s.yaml": "s\n", "clusters/a/podinfo.flux.yaml": "f\n", "clusters/b/podinfo.flux.yaml": "f\n" };
    const { calls, deps } = fakeGithub({ base });
    expect(await listBaseFiles(repo({}), deps, ["clusters/a/podinfo/", "clusters/none"])).toEqual(["clusters/a/podinfo/kustomization.yaml", "clusters/a/podinfo/secrets/s.yaml"]);
    const out = await proposeChange(repo({}), deps, { branch: "charthouse/r-0002/wave-1", files: [], deletes: ["clusters/a/podinfo.flux.yaml", "clusters/a/gone.yaml"], title: "t", body: "b" });
    expect(out.changed).toBe(true);
    expect((calls.find((c) => c.url.endsWith("/git/trees"))!.body as { tree: unknown[] }).tree).toEqual([{ path: "clusters/a/podinfo.flux.yaml", mode: "100644", type: "blob", sha: null }]);
    // Nothing the base has: nothing proposed.
    expect((await proposeChange(repo({}), deps, { branch: "charthouse/r-0002/wave-1", files: [], deletes: ["clusters/a/gone.yaml"], title: "t", body: "b" })).changed).toBe(false);
    await expect(proposeChange(repo({}), deps, { branch: "charthouse/x", files, deletes: [files[0]!.path], title: "t", body: "b" })).rejects.toThrow(/written and deleted/);
  });

  test("API hosts outside the allow list and missing tokens are refused", async () => {
    const { deps } = fakeGithub();
    await expect(proposeChange(repo({ url: "https://ghe.internal/acme/infra" }), deps, { branch: "charthouse/x", files, title: "t", body: "b" })).rejects.toThrow(/allowed GitHub API host/);
    await expect(proposeChange(repo({ credentialsRef: "other" }), deps, { branch: "charthouse/x", files, title: "t", body: "b" })).rejects.toThrow(/No token/);
  });
});

describe("github app auth", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

  test("the App JWT is RS256-signed, issued by the App, and short-lived", () => {
    const jwt = appJwt("12345", privateKey, Date.UTC(2026, 11, 3, 12));
    const [h, b, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    const claims = JSON.parse(Buffer.from(b!, "base64url").toString());
    expect(claims.iss).toBe("12345");
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(sig!, "base64url"))).toBe(true);
  });

  test("mints a token scoped to the one repo with minimal permissions, caches it, and uses it for the change", async () => {
    clearInstallationTokenCache();
    const calls: { method: string; url: string; body?: unknown; auth: string | null }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      const u = String(url);
      const method = init.method ?? "GET";
      calls.push({ method, url: u, body: init.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init.headers).get("authorization") });
      const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
      if (u.endsWith("/repos/acme/infra/installation")) return json(200, { id: 42 });
      if (u.endsWith("/app/installations/42/access_tokens")) return json(201, { token: "ghs_installation", expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (method === "GET" && u.endsWith("/git/ref/heads/main")) return json(200, { object: { sha: "base-sha" } });
      if (method === "GET" && u.endsWith("/git/commits/base-sha")) return json(200, { tree: { sha: "base-tree" } });
      if (u.endsWith("/git/trees")) return json(201, { sha: "base-tree" }); // identical tree: nothing to propose
      return json(500, { message: `unexpected ${method} ${u}` });
    }) as unknown as typeof fetch;
    const deps: GitOpsDeps = { resolveToken: async () => null, localRoot: null, fetch: fetchFn, githubApp: { appId: "12345", privateKey } };
    const r = repo({ auth: "app", credentialsRef: null });
    for (let i = 0; i < 2; i++) expect((await proposeChange(r, deps, { branch: "charthouse/x", files, title: "t", body: "b" })).changed).toBe(false);

    const mint = calls.filter((c) => c.url.endsWith("/access_tokens"));
    expect(mint).toHaveLength(1); // cached for the second change
    expect(mint[0]!.body).toEqual({ repositories: ["infra"], permissions: { contents: "write", pull_requests: "write", metadata: "read" } });
    expect(mint[0]!.auth).toMatch(/^Bearer ey/);
    expect(calls.filter((c) => c.url.includes("/git/")).every((c) => c.auth === "Bearer ghs_installation")).toBe(true);
  });

  test("installation tokens are cached per organization and App: another organization or App mints its own", async () => {
    clearInstallationTokenCache();
    let minted = 0;
    const fetchFn = (async (url: string, init: RequestInit) => {
      const u = String(url);
      const method = init.method ?? "GET";
      const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
      if (u.endsWith("/repos/acme/infra/installation")) return json(200, { id: 42 });
      if (u.endsWith("/app/installations/42/access_tokens")) return json(201, { token: `ghs_${++minted}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (method === "GET" && u.endsWith("/git/ref/heads/main")) return json(200, { object: { sha: "base-sha" } });
      if (method === "GET" && u.endsWith("/git/commits/base-sha")) return json(200, { tree: { sha: "base-tree" } });
      if (u.endsWith("/git/trees")) return json(201, { sha: "base-tree" });
      return json(500, { message: `unexpected ${method} ${u}` });
    }) as unknown as typeof fetch;
    const deps = (appId: string): GitOpsDeps => ({ resolveToken: async () => null, localRoot: null, fetch: fetchFn, githubApp: { appId, privateKey } });
    const change = { branch: "charthouse/x", files, title: "t", body: "b" };
    await proposeChange(repo({ auth: "app", credentialsRef: null, organizationId: "org-a" }), deps("1"), change);
    await proposeChange(repo({ auth: "app", credentialsRef: null, organizationId: "org-a" }), deps("1"), change);
    expect(minted).toBe(1);
    await proposeChange(repo({ auth: "app", credentialsRef: null, organizationId: "org-b" }), deps("1"), change);
    expect(minted).toBe(2);
    await proposeChange(repo({ auth: "app", credentialsRef: null, organizationId: "org-a" }), deps("2"), change);
    expect(minted).toBe(3);
    expect(installationTokenKey("org-a", "1", "https://api.github.com", { owner: "Acme", repo: "Infra" })).not.toBe(installationTokenKey("org-b", "1", "https://api.github.com", { owner: "acme", repo: "infra" }));
  });

  test("GitHub repo identity ignores case and .git", () => {
    expect(githubRepoKey("https://github.com/Acme/Infra.git")).toBe(githubRepoKey("https://github.com/acme/infra"));
    expect(githubRepoKey("https://github.com/acme/infra")).not.toBe(githubRepoKey("https://github.com/acme/infra2"));
    expect(githubRepoKey("not a url")).toBeNull();
  });

  test("access check: the collaborator push flag counts for tokens, not for the App (its mint already demands contents:write)", () => {
    expect(githubPushRefusal("app", { push: false })).toBeNull();
    expect(githubPushRefusal("token", { push: false })).toMatch(/not push branches/);
    expect(githubPushRefusal("token", { push: true })).toBeNull();
    expect(githubPushRefusal("token", undefined)).toBeNull();
  });

  test("not installed on the repo, or no App configured: a clear refusal", async () => {
    clearInstallationTokenCache();
    const notInstalled = (async () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 })) as unknown as typeof fetch;
    const r = repo({ auth: "app", credentialsRef: null });
    await expect(proposeChange(r, { resolveToken: async () => null, localRoot: null, fetch: notInstalled, githubApp: { appId: "1", privateKey } }, { branch: "charthouse/x", files, title: "t", body: "b" })).rejects.toThrow(/isn't installed on acme\/infra/);
    await expect(proposeChange(r, { resolveToken: async () => null, localRoot: null }, { branch: "charthouse/x", files, title: "t", body: "b" })).rejects.toThrow(/No GitHub App configured/);
  });
});

describe("local writer", () => {
  const git = async (args: string[], cwd?: string) => {
    const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
    const out = await new Response(p.stdout).text();
    if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
    return out.trim();
  };

  test("pushes a charthouse/ branch to a bare repo and leaves main alone", async () => {
    const root = await mkdtemp(join(tmpdir(), "ch-gitops-test-"));
    try {
      const bare = join(root, "infra.git");
      await git(["init", "--quiet", "--bare", "--initial-branch=main", bare]);
      const seed = join(root, "seed");
      await git(["clone", "--quiet", bare, seed]);
      await Bun.write(join(seed, "README.md"), "infra\n");
      await git(["add", "."], seed);
      await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "init"], seed);
      await git(["push", "--quiet", "origin", "HEAD:main"], seed);
      const mainBefore = await git(["rev-parse", "main"], bare);

      const r = repo({ provider: "local", url: `file://${bare}`, credentialsRef: null });
      const deps: GitOpsDeps = { resolveToken: async () => null, localRoot: root };
      const out = await proposeChange(r, deps, { branch: "charthouse/r-0001/wave-1", files, title: "R-0001 wave 1", body: "body" });
      expect(out.changed).toBe(true);
      expect(await git(["show", `charthouse/r-0001/wave-1:${files[0]!.path}`], bare)).toBe("spec: {}");
      expect(await git(["rev-parse", "main"], bare)).toBe(mainBefore);

      // Same content again: nothing to propose.
      expect((await proposeChange(r, deps, { branch: "charthouse/r-0001/wave-1", files: [{ path: "README.md", content: "infra\n" }], title: "t", body: "b" })).changed).toBe(false);

      // Deletions: git rm of what main has (a directory listed first); missing paths are dropped.
      await Bun.write(join(seed, "clusters/a/podinfo/kustomization.yaml"), "k\n");
      await Bun.write(join(seed, "clusters/a/podinfo/values-patch.yaml"), "v\n");
      await Bun.write(join(seed, "clusters/a/podinfo.flux.yaml"), "f\n");
      await git(["add", "."], seed);
      await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "overlay"], seed);
      await git(["push", "--quiet", "origin", "HEAD:main"], seed);
      const overlay = await listBaseFiles(r, deps, ["clusters/a/podinfo"]);
      expect(overlay).toEqual(["clusters/a/podinfo/kustomization.yaml", "clusters/a/podinfo/values-patch.yaml"]);
      expect(await listBaseFiles(r, deps, ["clusters/none"])).toEqual([]);
      const del = await proposeChange(r, deps, { branch: "charthouse/r-0002/wave-1", files: [], deletes: [...overlay, "clusters/a/podinfo.flux.yaml", "clusters/a/missing.yaml"], title: "remove", body: "b" });
      expect(del.changed).toBe(true);
      expect((await git(["ls-tree", "-r", "--name-only", "charthouse/r-0002/wave-1"], bare)).split("\n")).toEqual(["README.md"]);
      expect((await git(["ls-tree", "-r", "--name-only", "main"], bare)).split("\n")).toContain("clusters/a/podinfo.flux.yaml");
      // Outside the root: refused.
      await expect(proposeChange(r, { ...deps, localRoot: join(root, "seed") }, { branch: "charthouse/x", files, title: "t", body: "b" })).rejects.toThrow(/outside/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
