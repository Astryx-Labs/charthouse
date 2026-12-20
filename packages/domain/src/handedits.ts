/**
 * Hand edits in GitOps repos. Charthouse records the sha256 and content of
 * every file it proposes (per repo and path). Before the next proposal to
 * that repo it reads each path on the base branch:
 *
 * - same as what we wrote: merged, untouched;
 * - same as what the base held when we wrote it: our proposal isn't merged
 *   yet (a retry, or an open PR), not a hand edit;
 * - anything else: a person edited it. Three-way merge (base = what we last
 *   wrote, theirs = the repo now, ours = the new render). A clean merge is
 *   written with a note in the PR body; a conflict holds the clusters that
 *   need the file. Nothing is overwritten silently.
 *
 * Known limit: when a person edits the base while an earlier proposal is
 * still unmerged, the merge base is that unmerged proposal rather than the
 * base it was cut from; that can only produce extra conflicts, which hold.
 */
import { createHash } from "node:crypto";

import { describeRange, diff3Merge, type MergeConflict } from "@charthouse/core/merge";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray, sql } from "drizzle-orm";

import { readBaseFiles, type FileChange, type GitOpsDeps, type GitopsRepo } from "./gitops";

const { gitopsWrittenFiles } = schema;

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export type WrittenRecord = { path: string; sha256: string; content: string; baseSha256: string | null };

export type FileConflict = { path: string; conflicts: MergeConflict[]; deleted?: boolean };

export type Reconciled = {
  /** What to write: the new render, with hand edits merged in. Conflicting files are left out. */
  files: FileChange[];
  /** Paths where a hand edit was merged cleanly. */
  merged: string[];
  conflicts: FileConflict[];
  /** Base-branch sha256 per path at the time of reading (null: absent), for recording after the proposal. */
  baseSha: Map<string, string | null>;
};

/** Pure: decide per file from what we last wrote and what the base branch holds now. */
export function reconcile(files: FileChange[], records: WrittenRecord[], current: Map<string, string | null>): Reconciled {
  const byPath = new Map(records.map((r) => [r.path, r]));
  const out: Reconciled = { files: [], merged: [], conflicts: [], baseSha: new Map() };
  for (const f of files) {
    const now = current.get(f.path) ?? null;
    const nowSha = now === null ? null : sha256(now);
    out.baseSha.set(f.path, nowSha);
    const rec = byPath.get(f.path);
    if (!rec || nowSha === rec.sha256 || nowSha === rec.baseSha256) {
      out.files.push(f);
      continue;
    }
    if (now === null) {
      // We wrote it, it was merged (the base had something else before), and a person deleted it.
      out.conflicts.push({ path: f.path, deleted: true, conflicts: [] });
      continue;
    }
    const m = diff3Merge(rec.content, now, f.content);
    if (m.clean) {
      out.files.push({ path: f.path, content: m.text });
      out.merged.push(f.path);
    } else out.conflicts.push({ path: f.path, conflicts: m.conflicts });
  }
  return out;
}

/** One line per conflicting file, naming both sides' line ranges. */
export function describeConflicts(conflicts: FileConflict[]): string[] {
  return conflicts.map((c) =>
    c.deleted
      ? `${c.path}: deleted in the repo by hand after Charthouse wrote it`
      : `${c.path}: ${c.conflicts.map((x) => `repo ${describeRange(x.theirs)} vs new render ${describeRange(x.ours)} (Charthouse last wrote ${describeRange(x.base)})`).join("; ")}`,
  );
}

/** Read the base branch and reconcile the files about to be proposed to a repo. */
export async function reconcileWithRepo(db: Db, repo: GitopsRepo, deps: GitOpsDeps, files: FileChange[]): Promise<Reconciled> {
  const paths = files.map((f) => f.path);
  const records = paths.length
    ? await db
        .select({ path: gitopsWrittenFiles.path, sha256: gitopsWrittenFiles.sha256, content: gitopsWrittenFiles.content, baseSha256: gitopsWrittenFiles.baseSha256 })
        .from(gitopsWrittenFiles)
        .where(and(eq(gitopsWrittenFiles.repoId, repo.id), inArray(gitopsWrittenFiles.path, paths)))
    : [];
  const current = await readBaseFiles(repo, deps, paths);
  return reconcile(files, records, current);
}

/** After a successful proposal: remember what was written to each path. */
export async function recordWritten(db: Db, repo: GitopsRepo, input: { rolloutId: string | null; branch: string; files: FileChange[]; baseSha: Map<string, string | null> }) {
  if (!input.files.length) return;
  await db
    .insert(gitopsWrittenFiles)
    .values(
      input.files.map((f) => ({
        repoId: repo.id,
        path: f.path,
        sha256: sha256(f.content),
        content: f.content,
        baseSha256: input.baseSha.get(f.path) ?? null,
        rolloutId: input.rolloutId,
        branch: input.branch,
      })),
    )
    .onConflictDoUpdate({
      target: [gitopsWrittenFiles.repoId, gitopsWrittenFiles.path],
      set: {
        sha256: sql`excluded.sha256`,
        content: sql`excluded.content`,
        baseSha256: sql`excluded.base_sha256`,
        rolloutId: sql`excluded.rollout_id`,
        branch: sql`excluded.branch`,
        writtenAt: sql`now()`,
      },
    });
}
