/**
 * Keeps each Flux cluster's index (`<prefix>/clusters/<cluster>/kustomization.yaml`)
 * listing the `<chart>.flux.yaml` files Charthouse delivers there, so one
 * bootstrap Flux Kustomization pointed at that directory picks up every chart
 * with no further repo edits (packages/core/src/flux-index.ts has the rules).
 *
 * The index is merged against the base branch at proposal time through
 * readBaseFiles, which every writer implements (github, gitlab, gitea,
 * local): entries other charts and people added stay. It is a structural
 * merge, so the index never goes through the line-based hand-edit merge.
 *
 * When a cluster has no index yet, it is seeded with the `.flux.yaml` files
 * Charthouse wrote there earlier that are still on the base branch: adding a
 * kustomization.yaml changes what the bootstrap Kustomization applies, and a
 * chart missing from it would be pruned.
 *
 * Known limit: two unmerged proposals for different charts on the same cluster
 * each read the same base index, so the second to merge has a conflict on it.
 * Re-delivering after the first merges rebuilds the branch on the new base.
 *
 * Removal (removal.ts) drops the chart's entry with
 * mergeFluxIndex(existing, [], [entry]) in the same change that deletes its
 * `.flux.yaml` and overlay.
 */
import { FLUX_INDEX_FILE, fluxIndexEntryOf, mergeFluxIndex } from "@charthouse/core/flux-index";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, like } from "drizzle-orm";

import { DomainError } from "./errors";
import { readBaseFiles, type FileChange, type GitOpsDeps, type GitopsRepo } from "./gitops";

const { gitopsWrittenFiles } = schema;

/** The `.flux.yaml` entries in `files`, grouped by cluster directory. */
export function fluxEntriesByDir(files: FileChange[], prefix: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const f of files) {
    const hit = fluxIndexEntryOf(f.path, prefix);
    if (hit) out.set(hit.dir, [...(out.get(hit.dir) ?? []), hit.entry]);
  }
  return out;
}

/**
 * The index file of every Flux cluster directory `files` writes a
 * `.flux.yaml` into, merged with what the repo's base branch holds now.
 * Empty when `files` has none (other drivers).
 */
export async function fluxIndexFiles(db: Db, repo: GitopsRepo, deps: GitOpsDeps, files: FileChange[]): Promise<FileChange[]> {
  const byDir = fluxEntriesByDir(files, repo.pathPrefix);
  if (!byDir.size) return [];
  const indexPath = (dir: string) => `${dir}/${FLUX_INDEX_FILE}`;
  const current = await readBaseFiles(repo, deps, [...byDir.keys()].map(indexPath));
  const out: FileChange[] = [];
  for (const [dir, entries] of byDir) {
    const existing = current.get(indexPath(dir)) ?? null;
    const seed = existing === null ? await earlierEntries(db, repo, deps, dir) : [];
    try {
      out.push({ path: indexPath(dir), content: mergeFluxIndex(existing, [...seed, ...entries]) });
    } catch (err) {
      throw new DomainError("CONFLICT", `${indexPath(dir)}: ${(err as Error).message}. Fix it in the repo, then re-deliver.`);
    }
  }
  return out;
}

/** `.flux.yaml` files Charthouse wrote to a cluster directory before, that the base branch still has. */
export async function earlierEntries(db: Db, repo: GitopsRepo, deps: GitOpsDeps, dir: string): Promise<string[]> {
  const rows = await db
    .select({ path: gitopsWrittenFiles.path })
    .from(gitopsWrittenFiles)
    .where(and(eq(gitopsWrittenFiles.repoId, repo.id), like(gitopsWrittenFiles.path, `${dir.replace(/[\\%_]/g, "\\$&")}/%.flux.yaml`)));
  const paths = rows.map((r) => r.path).filter((p) => fluxIndexEntryOf(p, repo.pathPrefix)?.dir === dir);
  if (!paths.length) return [];
  const present = await readBaseFiles(repo, deps, paths);
  return paths.filter((p) => present.get(p) !== null).map((p) => p.slice(dir.length + 1));
}
