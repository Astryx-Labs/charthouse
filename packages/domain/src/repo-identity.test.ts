import { beforeEach, describe, expect, test } from "bun:test";

import type { GitOpsDeps, GitopsRepo } from "./gitops";
import { clearRepoIdentityCache, matchGitopsRepo } from "./repo-identity";
import { fakeGithubGitops } from "./testing/github-gitops";

const now = new Date();
const gitopsRepo = (over: Partial<GitopsRepo> = {}): GitopsRepo => ({
  id: "00000000-0000-0000-0000-000000000001",
  organizationId: "org-1",
  name: "infra",
  provider: "github",
  url: "https://github.com/acme/infrastructure",
  apiUrl: null,
  baseBranch: "main",
  pathPrefix: "",
  auth: "token",
  credentialsRef: "gh",
  createdAt: now,
  updatedAt: now,
  ...over,
});

describe("matchGitopsRepo", () => {
  beforeEach(() => clearRepoIdentityCache());

  test("the same URL once normalised: no forge call", async () => {
    const gh = fakeGithubGitops({ fullName: "acme/infrastructure", files: {} });
    for (const url of ["https://github.com/Acme/Infrastructure.git/", "git@github.com:acme/infrastructure.git", "https://x-access-token:secret@github.com/acme/infrastructure"]) {
      expect(await matchGitopsRepo(gitopsRepo(), gh.deps, url)).toEqual({ same: true, redirect: null });
    }
    expect(gh.requests).toEqual([]);
    expect(await matchGitopsRepo(gitopsRepo(), gh.deps, null)).toEqual({ same: null });
  });

  test("GitHub: a transferred repo's old URL resolves to the same repo; cached", async () => {
    const gh = fakeGithubGitops({ fullName: "acme/infrastructure", files: {}, redirects: ["billing-api/infrastructure"] });
    const m = await matchGitopsRepo(gitopsRepo(), gh.deps, "https://github.com/billing-api/infrastructure.git");
    expect(m).toEqual({ same: true, redirect: { from: "billing-api/infrastructure", to: "acme/infrastructure", forge: "GitHub", stale: "url" } });
    expect(gh.requests).toContain("https://api.github.com/repos/billing-api/infrastructure");
    expect(gh.requests).toContain("https://api.github.com/repositories/4242");
    const before = gh.requests.length;
    await matchGitopsRepo(gitopsRepo(), gh.deps, "ssh://git@github.com/billing-api/infrastructure");
    expect(gh.requests.length).toBe(before);
    // Charthouse's own URL is the old name.
    clearRepoIdentityCache();
    const flipped = await matchGitopsRepo(gitopsRepo({ url: "https://github.com/billing-api/infrastructure" }), gh.deps, "https://github.com/acme/infrastructure");
    expect(flipped).toMatchObject({ same: true, redirect: { from: "billing-api/infrastructure", stale: "repo" } });
  });

  test("GitHub: a different repo is different; no access or no token is unknown", async () => {
    const gh = fakeGithubGitops({ fullName: "acme/infrastructure", files: {}, repos: { "acme/elsewhere": 7 } });
    expect(await matchGitopsRepo(gitopsRepo(), gh.deps, "https://github.com/acme/elsewhere")).toEqual({ same: false, canonical: { url: "acme/elsewhere", repo: "acme/infrastructure" } });
    const missing = await matchGitopsRepo(gitopsRepo(), gh.deps, "https://github.com/billing-api/infrastructure");
    expect(missing).toMatchObject({ same: "unknown", forge: "GitHub" });
    expect((missing as { error: string }).error).toContain("404");
    const noToken = await matchGitopsRepo(gitopsRepo(), { ...gh.deps, resolveToken: async () => null }, "https://github.com/billing-api/infrastructure");
    expect(noToken).toMatchObject({ same: "unknown", error: expect.stringContaining("No token") });
  });

  test("another host or a local repo: different without asking", async () => {
    const gh = fakeGithubGitops({ fullName: "acme/infrastructure", files: {} });
    expect(await matchGitopsRepo(gitopsRepo(), gh.deps, "https://gitlab.com/acme/infrastructure")).toEqual({ same: false, canonical: null });
    expect(await matchGitopsRepo(gitopsRepo({ provider: "local", url: "file:///srv/infra.git" }), gh.deps, "https://github.com/a/b")).toEqual({ same: false, canonical: null });
    expect(gh.requests).toEqual([]);
  });

  test("redirects off the API origin aren't followed; unlisted API hosts aren't called", async () => {
    const calls: string[] = [];
    const deps: GitOpsDeps = {
      resolveToken: async () => "t",
      localRoot: null,
      fetch: (async (url: string) => {
        calls.push(url);
        return new Response(null, { status: 301, headers: { location: "https://evil.example.com/repos/x/y" } });
      }) as unknown as typeof fetch,
    };
    expect(await matchGitopsRepo(gitopsRepo(), deps, "https://github.com/old/infrastructure")).toMatchObject({ same: "unknown", error: expect.stringContaining("outside its API") });
    expect(calls.every((c) => c.startsWith("https://api.github.com/"))).toBe(true);
    const ghe = await matchGitopsRepo(gitopsRepo({ url: "https://git.corp.example/a/b" }), deps, "https://git.corp.example/c/b");
    expect(ghe).toMatchObject({ same: "unknown", error: expect.stringContaining("isn't an allowed GitHub API host") });
  });

  test("GitLab: path_with_namespace through /projects/:id; Gitea: full_name, following a same-host redirect", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const deps: GitOpsDeps = {
      resolveToken: async () => "t0k",
      localRoot: null,
      giteaApiHosts: ["git.example.com"],
      fetch: (async (url: string, init?: RequestInit) => {
        seen.push({ url, headers: new Headers(init?.headers) });
        const u = new URL(url);
        if (u.host === "gitlab.com") {
          const path = decodeURIComponent(u.pathname.slice("/api/v4/projects/".length));
          return Response.json({ id: 99, path_with_namespace: path.startsWith("old-group/") ? "platform/infra/gitops" : path === "platform/infra/gitops" ? "platform/infra/gitops" : "x/y" });
        }
        if (u.pathname === "/api/v1/repos/olduser/infra") return new Response(null, { status: 307, headers: { location: "/api/v1/repos/team/infra" } });
        if (u.pathname === "/api/v1/repos/team/infra") return Response.json({ id: 5, full_name: "team/infra" });
        return Response.json({ message: "not found" }, { status: 404 });
      }) as unknown as typeof fetch,
    };
    const gl = await matchGitopsRepo(gitopsRepo({ provider: "gitlab", url: "https://gitlab.com/platform/infra/gitops" }), deps, "https://gitlab.com/old-group/infra/gitops.git");
    expect(gl).toEqual({ same: true, redirect: { from: "old-group/infra/gitops", to: "platform/infra/gitops", forge: "GitLab", stale: "url" } });
    expect(seen.some((s) => s.url === "https://gitlab.com/api/v4/projects/old-group%2Finfra%2Fgitops" && s.headers.get("private-token") === "t0k")).toBe(true);
    const gt = await matchGitopsRepo(gitopsRepo({ provider: "gitea", url: "https://git.example.com/team/infra" }), deps, "https://git.example.com/olduser/infra");
    expect(gt).toMatchObject({ same: true, redirect: { from: "olduser/infra", to: "team/infra", forge: "Gitea" } });
    expect(seen.find((s) => s.url.startsWith("https://git.example.com/"))!.headers.get("authorization")).toBe("token t0k");
  });
});
