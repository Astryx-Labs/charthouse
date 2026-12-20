/**
 * A throwaway local GitOps repo for DB tests: a bare repo with one commit on
 * `main`, under a temp root that doubles as GITOPS_LOCAL_ROOT. Deliveries and
 * reverts push charthouse/ branches to it; tests read them back with git.
 *
 *   const gitRepo = await localGitRepo();
 *   afterEach(() => gitRepo.cleanup());
 *   await createRepo(db, orgId, { name: "infra", provider: "local", url: gitRepo.url });
 *   await advance(db, orgId, gitRepo.deps, ref, actor);
 */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GitOpsDeps } from "../gitops";

async function git(args: string[], cwd?: string): Promise<string> {
  const p = Bun.spawn(["git", "-c", "user.name=test", "-c", "user.email=test@example.test", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trim();
}

export async function localGitRepo(seed: Record<string, string> = { "README.md": "infra\n" }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ch-db-gitops-")));
  const bare = join(root, "infra.git");
  await git(["init", "--quiet", "--bare", "--initial-branch=main", bare]);
  const work = join(root, "seed");
  await git(["clone", "--quiet", bare, work]);
  for (const [path, content] of Object.entries(seed)) await Bun.write(join(work, path), content);
  await git(["add", "."], work);
  await git(["commit", "--quiet", "-m", "init"], work);
  await git(["push", "--quiet", "origin", "HEAD:main"], work);

  const deps: GitOpsDeps = { resolveToken: async () => null, localRoot: root };
  return {
    root,
    url: `file://${bare}`,
    deps,
    /** The commit a branch points at, or null when it doesn't exist. */
    rev: async (branch: string) => git(["--git-dir", bare, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).catch(() => null),
    /** Every file on a branch. */
    files: async (branch: string) => (await git(["--git-dir", bare, "ls-tree", "-r", "--name-only", `refs/heads/${branch}`])).split("\n").filter(Boolean),
    /** A file's content on a branch, or null when it isn't there. */
    show: async (branch: string, path: string) => git(["--git-dir", bare, "show", `refs/heads/${branch}:${path}`]).catch(() => null),
    /** Merge a branch into main, as a person merging the pull request would. */
    merge: async (branch: string) => {
      await git(["fetch", "--quiet", "origin"], work);
      await git(["checkout", "--quiet", "main"], work);
      await git(["reset", "--quiet", "--hard", "origin/main"], work);
      await git(["merge", "--quiet", "--no-edit", `origin/${branch}`], work);
      await git(["push", "--quiet", "origin", "HEAD:main"], work);
    },
    /** Commit files straight to main (what was there before Charthouse, or a hand edit). */
    commitToMain: async (files: Record<string, string>) => {
      await git(["fetch", "--quiet", "origin"], work);
      await git(["checkout", "--quiet", "main"], work);
      await git(["reset", "--quiet", "--hard", "origin/main"], work);
      for (const [path, content] of Object.entries(files)) await Bun.write(join(work, path), content);
      await git(["add", "."], work);
      await git(["commit", "--quiet", "-m", "by hand"], work);
      await git(["push", "--quiet", "origin", "HEAD:main"], work);
    },
    /** Delete files straight from main (a hand edit). */
    deleteFromMain: async (paths: string[]) => {
      await git(["fetch", "--quiet", "origin"], work);
      await git(["checkout", "--quiet", "main"], work);
      await git(["reset", "--quiet", "--hard", "origin/main"], work);
      await git(["rm", "--quiet", "--", ...paths], work);
      await git(["commit", "--quiet", "-m", "by hand"], work);
      await git(["push", "--quiet", "origin", "HEAD:main"], work);
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export type LocalGitRepo = Awaited<ReturnType<typeof localGitRepo>>;
