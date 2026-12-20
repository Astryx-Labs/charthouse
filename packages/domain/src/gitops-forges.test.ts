import { describe, expect, test } from "bun:test";

import { parseForgeUrl } from "./gitops-forges";
import { listBaseFiles, proposeChange, pullNumber, pullState, readBaseFiles, type GitopsRepo, type GitOpsDeps } from "./gitops";

const repo = (over: Partial<GitopsRepo>): GitopsRepo => ({
  id: "00000000-0000-4000-8000-000000000001",
  organizationId: "org-a",
  name: "infra",
  provider: "gitlab",
  url: "https://gitlab.com/acme/platform/infra",
  apiUrl: null,
  baseBranch: "main",
  pathPrefix: "",
  auth: "token",
  credentialsRef: "gitops-token",
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});
const change = (files: { path: string; content: string }[]) => ({ branch: "charthouse/r-0001/wave-1", files, title: "R-0001 wave 1", body: "body" });

type Call = { method: string; url: string; body?: any; headers: Headers };
type Route = (method: string, url: string, body: any) => Response | undefined;
const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });

function fake(route: Route, extra: Partial<GitOpsDeps> = {}) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const u = String(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: u, body, headers: new Headers(init.headers) });
    return route(method, u, body) ?? json(500, { message: `unexpected ${method} ${u}` });
  }) as unknown as typeof fetch;
  const deps: GitOpsDeps = { resolveToken: async (ref) => (ref === "gitops-token" ? "secret-token" : null), localRoot: null, fetch: fetchFn, ...extra };
  return { calls, deps };
}

test("forge URLs: host and path segments, no dot segments", () => {
  expect(parseForgeUrl("https://gitlab.com/acme/platform/infra.git")).toEqual({ host: "gitlab.com", segments: ["acme", "platform", "infra"] });
  expect(parseForgeUrl("https://git.example.com:8443/acme/infra/")).toEqual({ host: "git.example.com:8443", segments: ["acme", "infra"] });
  expect(parseForgeUrl("https://gitlab.com/acme/../infra")).toBeNull();
  expect(parseForgeUrl("http://gitlab.com/acme/infra")).toBeNull();
  expect(parseForgeUrl("https://gitlab.com/infra")).toBeNull();
});

describe("gitlab writer", () => {
  const PROJECT = "https://gitlab.com/api/v4/projects/acme%2Fplatform%2Finfra";
  function gitlab(opts: { existing?: Record<string, string>; openMr?: string } = {}) {
    return fake((method, u) => {
      const file = /\/repository\/files\/([^/]+)\/raw\?ref=main$/.exec(u);
      if (method === "GET" && file) {
        const content = opts.existing?.[decodeURIComponent(file[1]!)];
        return content === undefined ? json(404, { message: "404 File Not Found" }) : new Response(content, { status: 200 });
      }
      const tree = /\/repository\/tree\?path=([^&]+)&ref=main&recursive=true&per_page=100&page=1$/.exec(u);
      if (method === "GET" && tree) {
        const dir = decodeURIComponent(tree[1]!);
        const under = Object.keys(opts.existing ?? {}).filter((p) => p.startsWith(`${dir}/`));
        return under.length ? json(200, [{ path: dir + "/sub", type: "tree" }, ...under.map((p) => ({ path: p, type: "blob" }))]) : json(404, { message: "404 Tree Not Found" });
      }
      if (method === "POST" && u.endsWith("/repository/commits")) return json(201, { id: "c0ffee" });
      if (method === "GET" && u.includes("/merge_requests?")) return json(200, opts.openMr ? [{ web_url: opts.openMr }] : []);
      if (method === "POST" && u.endsWith("/merge_requests")) return json(201, { web_url: "https://gitlab.com/acme/platform/infra/-/merge_requests/9" });
      return undefined;
    });
  }

  test("one commit with create and update actions on a branch rebuilt from the base, then a merge request", async () => {
    const { calls, deps } = gitlab({ existing: { "fleet/a.yaml": "old\n", "fleet/same.yaml": "same\n" } });
    const out = await proposeChange(
      repo({}),
      deps,
      change([
        { path: "fleet/a.yaml", content: "new\n" },
        { path: "fleet/b.yaml", content: "added\n" },
        { path: "fleet/same.yaml", content: "same\n" },
      ]),
    );
    expect(out).toEqual({ branch: "charthouse/r-0001/wave-1", commit: "c0ffee", prUrl: "https://gitlab.com/acme/platform/infra/-/merge_requests/9", changed: true });
    expect(calls.every((c) => c.url.startsWith(PROJECT) && c.headers.get("private-token") === "secret-token")).toBe(true);
    const commit = calls.find((c) => c.url.endsWith("/repository/commits"))!;
    expect(commit.body).toMatchObject({ branch: "charthouse/r-0001/wave-1", start_branch: "main", force: true });
    expect(commit.body.actions).toEqual([
      { action: "update", file_path: "fleet/a.yaml", content: "new\n" },
      { action: "create", file_path: "fleet/b.yaml", content: "added\n" },
    ]);
    expect(calls.find((c) => c.method === "POST" && c.url.endsWith("/merge_requests"))!.body).toMatchObject({ source_branch: "charthouse/r-0001/wave-1", target_branch: "main" });
  });

  test("deletions are delete actions in the same commit, only for files the base has; directories are listed from the tree", async () => {
    const { calls, deps } = gitlab({ existing: { "clusters/a/podinfo/kustomization.yaml": "k\n", "clusters/a/podinfo/x/s.yaml": "s\n", "clusters/a/podinfo.flux.yaml": "f\n" } });
    expect(await listBaseFiles(repo({}), deps, ["clusters/a/podinfo", "clusters/none"])).toEqual(["clusters/a/podinfo/kustomization.yaml", "clusters/a/podinfo/x/s.yaml"]);
    await proposeChange(repo({}), deps, { ...change([{ path: "clusters/a/kustomization.yaml", content: "resources: []\n" }]), deletes: ["clusters/a/podinfo.flux.yaml", "clusters/a/missing.yaml"] });
    expect(calls.find((c) => c.url.endsWith("/repository/commits"))!.body.actions).toEqual([
      { action: "create", file_path: "clusters/a/kustomization.yaml", content: "resources: []\n" },
      { action: "delete", file_path: "clusters/a/podinfo.flux.yaml" },
    ]);
  });

  test("an open merge request for the branch is reused", async () => {
    const { calls, deps } = gitlab({ openMr: "https://gitlab.com/acme/platform/infra/-/merge_requests/3" });
    const out = await proposeChange(repo({}), deps, change([{ path: "fleet/a.yaml", content: "new\n" }]));
    expect(out.prUrl).toBe("https://gitlab.com/acme/platform/infra/-/merge_requests/3");
    expect(calls.find((c) => c.url.includes("/merge_requests?"))!.url).toContain("source_branch=charthouse%2Fr-0001%2Fwave-1&target_branch=main");
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/merge_requests"))).toBe(false);
  });

  test("nothing different from the base: no commit, no merge request", async () => {
    const { calls, deps } = gitlab({ existing: { "fleet/a.yaml": "same\n" } });
    expect((await proposeChange(repo({}), deps, change([{ path: "fleet/a.yaml", content: "same\n" }]))).changed).toBe(false);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  test("reads base-branch files for hand-edit reconciliation (missing: null)", async () => {
    const { deps } = gitlab({ existing: { "fleet/a.yaml": "by hand\n" } });
    const out = await readBaseFiles(repo({}), deps, ["fleet/a.yaml", "fleet/none.yaml"]);
    expect([...out]).toEqual([
      ["fleet/a.yaml", "by hand\n"],
      ["fleet/none.yaml", null],
    ]);
  });

  test("self-managed hosts must be allow-listed; a missing token is refused", async () => {
    const { calls, deps } = gitlab();
    const selfManaged = repo({ url: "https://gitlab.internal/acme/infra" });
    await expect(proposeChange(selfManaged, deps, change([{ path: "a.yaml", content: "x" }]))).rejects.toThrow(/allowed GitLab API host/);
    await expect(proposeChange(repo({ credentialsRef: "other" }), deps, change([{ path: "a.yaml", content: "x" }]))).rejects.toThrow(/No token/);
    expect(calls).toHaveLength(0);
    // Allow-listed: the default API base is https://<host>/api/v4.
    const allowed = gitlab({ existing: { "a.yaml": "x" } });
    await proposeChange(selfManaged, { ...allowed.deps, gitlabApiHosts: ["gitlab.internal"] }, change([{ path: "a.yaml", content: "x" }]));
    expect(allowed.calls[0]!.url.startsWith("https://gitlab.internal/api/v4/projects/acme%2Finfra/")).toBe(true);
  });
});

describe("gitea writer", () => {
  const API = "https://git.example.com/api/v1/repos/acme/infra";
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  function gitea(opts: { base?: Record<string, string>; branch?: Record<string, string> | null; openPr?: string; noBatch?: boolean } = {}) {
    return fake(
      (method, u) => {
        const file = /\/contents\/(.+)\?ref=(.+)$/.exec(u);
        if (method === "GET" && file) {
          const ref = decodeURIComponent(file[2]!);
          const files = ref === "main" ? opts.base : opts.branch;
          const path = decodeURIComponent(file[1]!);
          const content = files?.[path];
          if (content === undefined) {
            // A directory: one level of entries, like the contents API.
            const under = Object.keys(files ?? {}).filter((p) => p.startsWith(`${path}/`));
            if (!under.length) return json(404, { message: "not found" });
            const entries = new Map(under.map((p) => { const rest = p.slice(path.length + 1).split("/"); return [`${path}/${rest[0]}`, rest.length > 1 ? "dir" : "file"] as const; }));
            return json(200, [...entries].map(([p, type]) => ({ path: p, type })));
          }
          return json(200, { type: "file", encoding: "base64", content: b64(content), sha: `sha-${ref}-${content.trim()}` });
        }
        if (method === "GET" && u.endsWith("/branches/charthouse/r-0001/wave-1")) return opts.branch ? json(200, { name: "charthouse/r-0001/wave-1" }) : json(404, { message: "not found" });
        if (method === "DELETE" && u.endsWith("/branches/charthouse/r-0001/wave-1")) return new Response(null, { status: 204 });
        if (method === "POST" && u.endsWith("/contents")) return opts.noBatch ? json(404, { message: "404 page not found" }) : json(201, { commit: { sha: "batch-sha" } });
        if ((method === "POST" || method === "PUT" || method === "DELETE") && /\/contents\/.+/.test(u)) return json(201, { commit: { sha: `file-sha-${method}` } });
        if (method === "GET" && u.includes("/pulls?")) return json(200, opts.openPr ? [{ html_url: opts.openPr, head: { ref: "charthouse/r-0001/wave-1" }, base: { ref: "main" } }] : []);
        if (method === "POST" && u.endsWith("/pulls")) return json(201, { html_url: "https://git.example.com/acme/infra/pulls/5" });
        return undefined;
      },
      { giteaApiHosts: ["git.example.com"] },
    );
  }
  const r = (over: Partial<GitopsRepo> = {}) => repo({ provider: "gitea", url: "https://git.example.com/acme/infra", ...over });

  test("one batch commit on a new branch from the base, then a pull request", async () => {
    const { calls, deps } = gitea({ base: { "fleet/a.yaml": "old\n" } });
    const out = await proposeChange(
      r(),
      deps,
      change([
        { path: "fleet/a.yaml", content: "new\n" },
        { path: "fleet/b.yaml", content: "added\n" },
      ]),
    );
    expect(out).toEqual({ branch: "charthouse/r-0001/wave-1", commit: "batch-sha", prUrl: "https://git.example.com/acme/infra/pulls/5", changed: true });
    expect(calls.every((c) => c.url.startsWith(API) && c.headers.get("authorization") === "token secret-token")).toBe(true);
    const batch = calls.find((c) => c.method === "POST" && c.url.endsWith("/contents"))!;
    expect(batch.body).toMatchObject({ branch: "main", new_branch: "charthouse/r-0001/wave-1" });
    expect(batch.body.files).toEqual([
      { operation: "update", path: "fleet/a.yaml", content: b64("new\n"), sha: "sha-main-old" },
      { operation: "create", path: "fleet/b.yaml", content: b64("added\n") },
    ]);
    expect(calls.find((c) => c.method === "POST" && c.url.endsWith("/pulls"))!.body).toMatchObject({ head: "charthouse/r-0001/wave-1", base: "main" });
    expect(calls.some((c) => c.method !== "GET" && c.body?.branch === "main" && !c.body?.new_branch)).toBe(false);
  });

  test("an open pull request is reused and its branch committed on top (not deleted)", async () => {
    const { calls, deps } = gitea({ base: {}, branch: { "fleet/a.yaml": "earlier\n" }, openPr: "https://git.example.com/acme/infra/pulls/2" });
    const out = await proposeChange(r(), deps, change([{ path: "fleet/a.yaml", content: "new\n" }]));
    expect(out.prUrl).toBe("https://git.example.com/acme/infra/pulls/2");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(calls.find((c) => c.url.endsWith("/contents"))!.body).toMatchObject({ branch: "charthouse/r-0001/wave-1", files: [{ operation: "update", sha: "sha-charthouse/r-0001/wave-1-earlier" }] });
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/pulls"))).toBe(false);
  });

  test("a stale branch without a pull request is recreated from the base", async () => {
    const { calls, deps } = gitea({ base: {}, branch: { "fleet/a.yaml": "stale\n" } });
    await proposeChange(r(), deps, change([{ path: "fleet/a.yaml", content: "new\n" }]));
    expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/branches/charthouse/r-0001/wave-1"))).toBe(true);
    expect(calls.find((c) => c.url.endsWith("/contents"))!.body).toMatchObject({ branch: "main", new_branch: "charthouse/r-0001/wave-1", files: [{ operation: "create" }] });
  });

  test("servers without the batch endpoint get one commit per file, the first creating the branch", async () => {
    const { calls, deps } = gitea({ base: { "fleet/a.yaml": "old\n" }, noBatch: true });
    const out = await proposeChange(
      r(),
      deps,
      change([
        { path: "fleet/a.yaml", content: "new\n" },
        { path: "fleet/b.yaml", content: "added\n" },
      ]),
    );
    const perFile = calls.filter((c) => /\/contents\/fleet\//.test(c.url) && c.method !== "GET");
    expect(perFile.map((c) => [c.method, c.body.branch, c.body.new_branch])).toEqual([
      ["PUT", "main", "charthouse/r-0001/wave-1"],
      ["POST", "charthouse/r-0001/wave-1", undefined],
    ]);
    expect(perFile[0]!.body.sha).toBe("sha-main-old");
    expect(out.commit).toBe("file-sha-POST");
  });

  test("deletions: delete operations with the file's sha in the batch, DELETE per file without it; directories walked", async () => {
    const base = { "clusters/a/podinfo/kustomization.yaml": "k\n", "clusters/a/podinfo/x/s.yaml": "s\n", "clusters/a/podinfo.flux.yaml": "f\n" };
    const one = gitea({ base });
    expect(await listBaseFiles(r(), one.deps, ["clusters/a/podinfo", "clusters/none"])).toEqual(["clusters/a/podinfo/kustomization.yaml", "clusters/a/podinfo/x/s.yaml"]);
    await proposeChange(r(), one.deps, { ...change([]), deletes: ["clusters/a/podinfo.flux.yaml", "clusters/a/missing.yaml"] });
    expect(one.calls.find((c) => c.method === "POST" && c.url.endsWith("/contents"))!.body.files).toEqual([{ operation: "delete", path: "clusters/a/podinfo.flux.yaml", sha: "sha-main-f" }]);

    const old = gitea({ base, noBatch: true });
    await proposeChange(r(), old.deps, { ...change([]), deletes: ["clusters/a/podinfo.flux.yaml"] });
    const del = old.calls.find((c) => c.method === "DELETE" && /\/contents\/clusters\//.test(c.url))!;
    expect(del.body).toMatchObject({ branch: "main", new_branch: "charthouse/r-0001/wave-1", sha: "sha-main-f" });
    expect(del.body.content).toBeUndefined();
  });

  test("reads base-branch files; hosts outside the allow list and missing tokens are refused", async () => {
    const { deps } = gitea({ base: { "fleet/a.yaml": "by hand\n" } });
    expect([...(await readBaseFiles(r(), deps, ["fleet/a.yaml", "fleet/none.yaml"]))]).toEqual([
      ["fleet/a.yaml", "by hand\n"],
      ["fleet/none.yaml", null],
    ]);
    await expect(proposeChange(r({ url: "https://codeberg.org/acme/infra" }), deps, change([{ path: "a.yaml", content: "x" }]))).rejects.toThrow(/allowed Gitea API host/);
    await expect(proposeChange(r({ credentialsRef: null }), deps, change([{ path: "a.yaml", content: "x" }]))).rejects.toThrow(/No token/);
  });
});

describe("pull request state", () => {
  test("PR numbers from each forge's web URL", () => {
    expect(pullNumber("https://github.com/acme/infra/pull/12")).toBe(12);
    expect(pullNumber("https://gitlab.com/acme/platform/infra/-/merge_requests/7")).toBe(7);
    expect(pullNumber("https://git.example.com/acme/infra/pulls/3")).toBe(3);
    expect(pullNumber("https://github.com/acme/infra/tree/main")).toBeNull();
  });

  test("GitHub: conditional request, 304 is not modified; merged carries the merge commit; mergeable_state gives checks", async () => {
    const states = [
      json(200, { state: "open", merged: false, mergeable_state: "unstable" }),
      new Response(null, { status: 304 }),
      json(200, { state: "closed", merged: true, merge_commit_sha: "abc123def" }),
    ];
    const { calls, deps } = fake((method, u) => (method === "GET" && u === "https://api.github.com/repos/acme/infra/pulls/12" ? states.shift() : undefined));
    const gh = repo({ provider: "github", url: "https://github.com/acme/infra" });
    const etagged = (r: Response) => (r.headers.set("etag", '"v1"'), r);
    states[0] = etagged(states[0]!);
    expect(await pullState(gh, deps, "https://github.com/acme/infra/pull/12", null)).toEqual({ notModified: false, state: "open", mergeCommit: null, checks: "failing", etag: '"v1"' });
    expect(await pullState(gh, deps, "https://github.com/acme/infra/pull/12", '"v1"')).toEqual({ notModified: true });
    expect(calls[1]!.headers.get("if-none-match")).toBe('"v1"');
    expect(await pullState(gh, deps, "https://github.com/acme/infra/pull/12", '"v1"')).toMatchObject({ state: "merged", mergeCommit: "abc123def", checks: null });
  });

  test("GitLab: opened / merged (squash commit) / closed, head pipeline as checks, conflicts", async () => {
    const MR = "https://gitlab.com/api/v4/projects/acme%2Fplatform%2Finfra/merge_requests/7";
    const states = [
      json(200, { state: "opened", head_pipeline: { status: "running" } }),
      json(200, { state: "opened", has_conflicts: true, head_pipeline: { status: "success" } }),
      json(200, { state: "merged", merge_commit_sha: null, squash_commit_sha: "feed42" }),
      json(200, { state: "closed" }),
      json(404, { message: "404 Not found" }),
    ];
    const { deps } = fake((method, u) => (method === "GET" && u === MR ? states.shift() : undefined));
    const url = "https://gitlab.com/acme/platform/infra/-/merge_requests/7";
    expect(await pullState(repo({}), deps, url, null)).toMatchObject({ state: "open", checks: "pending" });
    expect(await pullState(repo({}), deps, url, null)).toMatchObject({ state: "open", checks: "conflict" });
    expect(await pullState(repo({}), deps, url, null)).toMatchObject({ state: "merged", mergeCommit: "feed42" });
    expect(await pullState(repo({}), deps, url, null)).toMatchObject({ state: "closed", mergeCommit: null });
    expect(await pullState(repo({}), deps, url, null)).toMatchObject({ state: "closed", gone: true });
  });

  test("Gitea: merged flag and merge commit; unmergeable while open is a conflict", async () => {
    const PR = "https://git.example.com/api/v1/repos/acme/infra/pulls/3";
    const states = [json(200, { state: "open", mergeable: false }), json(200, { state: "closed", merged: true, merge_commit_sha: "c0ffee" })];
    const { deps } = fake((method, u) => (method === "GET" && u === PR ? states.shift() : undefined), { giteaApiHosts: ["git.example.com"] });
    const g = repo({ provider: "gitea", url: "https://git.example.com/acme/infra" });
    expect(await pullState(g, deps, "https://git.example.com/acme/infra/pulls/3", null)).toMatchObject({ state: "open", checks: "conflict" });
    expect(await pullState(g, deps, "https://git.example.com/acme/infra/pulls/3", null)).toMatchObject({ state: "merged", mergeCommit: "c0ffee" });
  });
});
