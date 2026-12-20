import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readBaseFiles, type GitopsRepo, type GitOpsDeps } from "./gitops";
import { describeConflicts, reconcile, sha256, type WrittenRecord } from "./handedits";
import { filesDigest } from "./rollback";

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

const P = "clusters/dev/traefik/values-patch.yaml";
const wrote = "spec:\n  values:\n    replicas: 2\n    image:\n      tag: 1.0.0\n";
const record = (over: Partial<WrittenRecord> = {}): WrittenRecord => ({ path: P, sha256: sha256(wrote), content: wrote, baseSha256: null, ...over });

describe("reconcile", () => {
  const render = wrote.replace("tag: 1.0.0", "tag: 1.1.0");

  test("files never written before, or unchanged since, go through as rendered", () => {
    const fresh = reconcile([{ path: P, content: render }], [], new Map([[P, "something else\n"]]));
    expect(fresh.files).toEqual([{ path: P, content: render }]);
    const same = reconcile([{ path: P, content: render }], [record()], new Map([[P, wrote]]));
    expect(same.files[0]!.content).toBe(render);
    expect(same.merged).toEqual([]);
    expect(same.baseSha.get(P)).toBe(sha256(wrote));
  });

  test("an unmerged earlier proposal isn't mistaken for a hand edit", () => {
    // The base still has what it had when we proposed (absent here, or the old content).
    expect(reconcile([{ path: P, content: render }], [record()], new Map([[P, null]])).files[0]!.content).toBe(render);
    const old = "old: true\n";
    expect(reconcile([{ path: P, content: render }], [record({ baseSha256: sha256(old) })], new Map([[P, old]])).files[0]!.content).toBe(render);
  });

  test("a hand edit elsewhere in the file is merged and reported", () => {
    const edited = wrote.replace("replicas: 2", "replicas: 6");
    const r = reconcile([{ path: P, content: render }], [record()], new Map([[P, edited]]));
    expect(r.files[0]!.content).toBe(edited.replace("tag: 1.0.0", "tag: 1.1.0"));
    expect(r.merged).toEqual([P]);
    expect(r.conflicts).toEqual([]);
  });

  test("a hand edit on the same lines is a conflict: left out, never overwritten", () => {
    const edited = wrote.replace("tag: 1.0.0", "tag: 1.0.0-patched");
    const r = reconcile([{ path: P, content: render }, { path: "other.yaml", content: "x\n" }], [record()], new Map([[P, edited]]));
    expect(r.files.map((f) => f.path)).toEqual(["other.yaml"]);
    expect(r.conflicts).toHaveLength(1);
    expect(describeConflicts(r.conflicts)[0]).toBe(`${P}: repo line 5 vs new render line 5 (Charthouse last wrote line 5)`);
  });

  test("a merged file deleted by hand is a conflict", () => {
    const r = reconcile([{ path: P, content: render }], [record({ baseSha256: sha256("before\n") })], new Map([[P, null]]));
    expect(r.conflicts[0]).toMatchObject({ path: P, deleted: true });
    expect(describeConflicts(r.conflicts)[0]).toContain("deleted in the repo by hand");
  });
});

describe("readBaseFiles", () => {
  test("github: contents API on the base branch, blob fallback for large files, null when missing", async () => {
    const calls: string[] = [];
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    const fetchFn = (async (url: string) => {
      const u = String(url);
      calls.push(u);
      const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
      if (u.includes("/contents/a/small.yaml?ref=main")) return json(200, { type: "file", encoding: "base64", content: b64("small: 1\n"), sha: "s1" });
      if (u.includes("/contents/a/big.yaml?ref=main")) return json(200, { type: "file", encoding: "none", content: "", sha: "s2" });
      if (u.endsWith("/git/blobs/s2")) return json(200, { encoding: "base64", content: b64("big: 2\n") });
      if (u.includes("/contents/")) return json(404, { message: "Not Found" });
      return json(500, { message: `unexpected ${u}` });
    }) as unknown as typeof fetch;
    const deps: GitOpsDeps = { resolveToken: async () => "ghp_test", localRoot: null, fetch: fetchFn };
    const out = await readBaseFiles(repo({}), deps, ["a/small.yaml", "a/big.yaml", "a/missing.yaml"]);
    expect(out.get("a/small.yaml")).toBe("small: 1\n");
    expect(out.get("a/big.yaml")).toBe("big: 2\n");
    expect(out.get("a/missing.yaml")).toBeNull();
    expect(calls.every((c) => c.startsWith("https://api.github.com/repos/acme/infra/"))).toBe(true);
    await expect(readBaseFiles(repo({}), deps, ["../etc/passwd"])).rejects.toThrow(/plain repo-relative/);
  });

  test("local: reads the base branch of a bare repo exactly (trailing newlines kept), null when missing", async () => {
    const git = async (args: string[], cwd?: string) => {
      const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
      if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
    };
    const root = await mkdtemp(join(tmpdir(), "ch-handedits-test-"));
    try {
      const bare = join(root, "infra.git");
      await git(["init", "--quiet", "--bare", "--initial-branch=main", bare]);
      const seed = join(root, "seed");
      await git(["clone", "--quiet", bare, seed]);
      await Bun.write(join(seed, "clusters/dev/a.yaml"), "a: 1\n\n");
      await git(["add", "."], seed);
      await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "init"], seed);
      await git(["push", "--quiet", "origin", "HEAD:main"], seed);
      const out = await readBaseFiles(repo({ provider: "local", url: `file://${bare}`, credentialsRef: null }), { resolveToken: async () => null, localRoot: root }, ["clusters/dev/a.yaml", "clusters/dev/b.yaml"]);
      expect(out.get("clusters/dev/a.yaml")).toBe("a: 1\n\n");
      expect(out.get("clusters/dev/b.yaml")).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("the values digest ignores file order", () => {
  const a = { path: "a", content: "1" };
  const b = { path: "b", content: "2" };
  expect(filesDigest([a, b])).toBe(filesDigest([b, a]));
  expect(filesDigest([a, b])).not.toBe(filesDigest([a, { path: "b", content: "3" }]));
});
