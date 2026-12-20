import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertMirrorPath, pushMirror } from "./backup-writer";
import type { GitopsRepo, GitOpsDeps } from "./gitops";

const git = async (args: string[], cwd?: string) => {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  const out = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
  return out.trim();
};

const repo = (url: string): GitopsRepo => ({
  id: "00000000-0000-4000-8000-000000000001",
  organizationId: "org-a",
  name: "infra",
  provider: "local",
  url,
  apiUrl: null,
  baseBranch: "main",
  pathPrefix: "",
  auth: "token",
  credentialsRef: null,
  createdAt: new Date(),
  updatedAt: new Date(),
});

describe("mirror writer (local bare repo)", () => {
  test("paths: dotfiles fine, traversal and .git refused", () => {
    expect(() => assertMirrorPath("charts/web/0.1.0/.helmignore")).not.toThrow();
    for (const bad of ["../x", "a/../b", ".git/config", "a//b", "/abs", ""]) expect(() => assertMirrorPath(bad)).toThrow();
  });

  test("replaces the branch content in one commit per change, never touches main", async () => {
    const root = await mkdtemp(join(tmpdir(), "ch-backup-test-"));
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
      const r = repo(`file://${bare}`);
      const deps: GitOpsDeps = { resolveToken: async () => null, localRoot: root };
      const branch = "charthouse/backup";

      const first = await pushMirror(r, deps, { branch, message: "backup", files: [{ path: "ch/a.yaml", content: "a: 1\n" }, { path: "ch/b.yaml", content: "b: 1\n" }] });
      expect(first.changed).toBe(true);
      expect(await git(["show", `${branch}:ch/a.yaml`], bare)).toBe("a: 1");
      // Only the snapshot: nothing from main.
      expect((await git(["ls-tree", "-r", "--name-only", branch], bare)).split("\n")).toEqual(["ch/a.yaml", "ch/b.yaml"]);

      const same = await pushMirror(r, deps, { branch, message: "backup", files: [{ path: "ch/b.yaml", content: "b: 1\n" }, { path: "ch/a.yaml", content: "a: 1\n" }] });
      expect(same).toMatchObject({ changed: false, commit: first.commit });

      const second = await pushMirror(r, deps, { branch, message: "backup", files: [{ path: "ch/a.yaml", content: "a: 2\n" }] });
      expect(second.changed).toBe(true);
      expect(await git(["rev-parse", `${branch}^`], bare)).toBe(first.commit!);
      expect(await git(["ls-tree", "-r", "--name-only", branch], bare)).toBe("ch/a.yaml");
      expect(await git(["rev-parse", "main"], bare)).toBe(mainBefore);

      await expect(pushMirror(r, deps, { branch: "main", message: "x", files: [] })).rejects.toThrow(/charthouse\//);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
