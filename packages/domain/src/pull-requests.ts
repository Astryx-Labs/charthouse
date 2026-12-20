/**
 * GitOps pull request state: Charthouse opens a PR per repo per wave for Flux and Argo CD clusters
 * (rollouts.ts, removal.ts, adoption.ts, rollback-release.ts) and then follows it here, polled from the
 * job loop (the "gitops-prs" job; the loop's advisory lock keeps it to one replica at a time).
 *
 * Per rollout target it records the PR's state (open, merged with its merge commit, closed without
 * merging) and, where the forge reports it in the same response, its checks. Transitions land in the
 * rollout's activity. A PR closed without merging holds its delivered targets with the next step
 * (re-open it, or re-deliver the wave to propose it again, or abort); re-opening it puts them back.
 *
 * Forges: GitHub (App installation tokens or a token in a secret), GitLab and Gitea/Forgejo (token in a
 * secret), the same auth as writes (gitops.ts). Rate limits: conditional requests (If-None-Match with the
 * last ETag; a 304 doesn't count on GitHub), each PR at most once per interval, a bounded batch per tick,
 * and a repo that errors (rate limited, unreachable) is skipped for the rest of the tick. No webhooks:
 * the API has no forge webhook endpoint, so polling is the only path.
 */
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";

import { pullState, type GitOpsDeps, type GitopsRepo } from "./gitops";
import { keepCurrentAutoMerge } from "./keep-current";
import { notifyRolloutEvent } from "./notify";
import { publishRollout } from "./realtime";

const { rollouts, rolloutTargets, rolloutEvents, clusters, gitopsRepos } = schema;

export const PR_JOB = "gitops-prs";
/** How a target held because its PR was closed unmerged starts its note (re-opening the PR undoes it). */
export const PR_CLOSED_NOTE = "Pull request closed without merging";

/** The PR columns to set whenever a delivery (re)proposes: a new or reused PR starts out open and unchecked. */
export function prTracking(prUrl: string | null) {
  return { prUrl, prState: prUrl ? ("open" as const) : null, prMergeCommit: null, prChecks: null, prCheckedAt: null, prEtag: null };
}

export type PollResult = { checked: number; notModified: number; merged: number; closed: number; reopened: number; failed: number; skipped: number };

type Kind = NonNullable<(typeof rolloutEvents.$inferInsert)["kind"]>;
async function log(db: Db, rolloutId: string, message: string, tone: "info" | "breaking" | "safe", kind: Kind) {
  await db.insert(rolloutEvents).values({ rolloutId, actor: "charthouse", message, tone, kind });
  await notifyRolloutEvent(db, { rolloutId, kind, actor: "charthouse", message });
  await publishRollout(db, rolloutId);
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : null);

/**
 * Poll the forges for PRs Charthouse opened that aren't settled: open or not checked yet (any rollout
 * status: a PR merged after an abort still deploys), and closed ones of rollouts still running or paused
 * (someone may re-open them). Each PR at most once per `minIntervalMs`, at most `limit` per tick, oldest
 * check first. Targets touched in the last `maxAgeDays` only.
 */
export async function pollPullRequests(db: Db, deps: GitOpsDeps, opts: { now?: Date; limit?: number; minIntervalMs?: number; maxAgeDays?: number } = {}): Promise<PollResult> {
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? 30;
  const dueBefore = new Date(now.getTime() - (opts.minIntervalMs ?? 60_000));
  const since = new Date(now.getTime() - (opts.maxAgeDays ?? 30) * 86_400_000);
  const out: PollResult = { checked: 0, notModified: 0, merged: 0, closed: 0, reopened: 0, failed: 0, skipped: 0 };

  const rows = await db
    .select({ t: rolloutTargets, rolloutId: rollouts.id, ref: rollouts.ref, orgId: rollouts.organizationId, repoId: clusters.gitopsRepoId, cluster: clusters.name })
    .from(rolloutTargets)
    .innerJoin(rollouts, eq(rollouts.id, rolloutTargets.rolloutId))
    .innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId))
    .where(
      and(
        sql`${rolloutTargets.prUrl} is not null`,
        gt(rolloutTargets.updatedAt, since),
        or(isNull(rolloutTargets.prCheckedAt), lt(rolloutTargets.prCheckedAt, dueBefore)),
        or(
          isNull(rolloutTargets.prState),
          eq(rolloutTargets.prState, "open"),
          and(eq(rolloutTargets.prState, "closed"), inArray(rollouts.status, ["running", "paused"])),
        ),
      ),
    )
    .orderBy(sql`${rolloutTargets.prCheckedAt} asc nulls first`, asc(rolloutTargets.updatedAt));

  // One forge call per PR (a PR covers every cluster of its repo in the wave).
  const prs = new Map<string, { url: string; repoId: string; orgId: string; rolloutId: string; ref: string; targets: typeof rows }>();
  for (const row of rows) {
    if (!row.repoId || !row.t.prUrl) continue;
    const key = `${row.rolloutId}|${row.t.prUrl}`;
    const pr = prs.get(key) ?? { url: row.t.prUrl, repoId: row.repoId, orgId: row.orgId, rolloutId: row.rolloutId, ref: row.ref, targets: [] };
    pr.targets.push(row);
    prs.set(key, pr);
  }
  const batch = [...prs.values()].slice(0, limit);
  out.skipped = prs.size - batch.length;

  const repos = new Map<string, GitopsRepo | null>();
  const failing = new Set<string>();
  for (const pr of batch) {
    if (failing.has(pr.repoId)) {
      out.skipped++;
      continue;
    }
    let repo = repos.get(pr.repoId);
    if (repo === undefined) {
      // The repo must be the rollout's organization's (a cluster can't point elsewhere, but check anyway).
      [repo = null] = await db.select().from(gitopsRepos).where(and(eq(gitopsRepos.id, pr.repoId), eq(gitopsRepos.organizationId, pr.orgId)));
      repos.set(pr.repoId, repo);
    }
    if (!repo || repo.provider === "local") continue;
    const ids = pr.targets.map((x) => x.t.id);
    const etag = pr.targets[0]!.t.prEtag;
    let state: Awaited<ReturnType<typeof pullState>>;
    try {
      state = await pullState(repo, deps, pr.url, etag);
    } catch (err) {
      out.failed++;
      // Back off: this repo waits for the next tick (and each PR for its interval).
      failing.add(pr.repoId);
      await db.update(rolloutTargets).set({ prCheckedAt: now }).where(inArray(rolloutTargets.id, ids));
      console.error(`[pull-requests] ${pr.url}: ${(err as Error).message}`);
      continue;
    }
    out.checked++;
    if (state.notModified) {
      out.notModified++;
      await db.update(rolloutTargets).set({ prCheckedAt: now }).where(inArray(rolloutTargets.id, ids));
      continue;
    }
    const before = pr.targets[0]!.t.prState;
    const prevChecks = pr.targets[0]!.t.prChecks;
    await db.update(rolloutTargets).set({ prState: state.state, prMergeCommit: state.mergeCommit, prChecks: state.checks, prEtag: state.etag, prCheckedAt: now }).where(inArray(rolloutTargets.id, ids));
    const names = pr.targets.map((x) => x.cluster).join(", ");
    if (state.state === "merged" && before !== "merged") {
      out.merged++;
      await log(db, pr.rolloutId, `Pull request merged: ${pr.url}${state.mergeCommit ? ` (merge commit ${short(state.mergeCommit)})` : ""}. ${names}: deploying; health comes from the agents.`, "safe", "pr_merged");
    } else if (state.state === "closed" && before !== "closed") {
      out.closed++;
      const why = state.gone ? `${PR_CLOSED_NOTE}: ${pr.url} no longer exists` : `${PR_CLOSED_NOTE} (${pr.url})`;
      const delivered = pr.targets.filter((x) => x.t.status === "delivered").map((x) => x.t.id);
      if (delivered.length) {
        await db
          .update(rolloutTargets)
          .set({ status: "held", note: `${why}: nothing was deployed. Re-open it, or re-deliver the wave to propose it again (resume the rollout first if it's paused), or abort the rollout.` })
          .where(inArray(rolloutTargets.id, delivered));
      }
      await log(db, pr.rolloutId, `${why}: ${names} ${delivered.length ? "held, nothing deployed" : "unchanged"}. Next: re-open it, re-deliver the wave, or abort ${pr.ref}.`, "breaking", "pr_closed");
    } else if (state.state === "open" && before === "closed") {
      out.reopened++;
      const held = pr.targets.filter((x) => x.t.status === "held" && x.t.note?.startsWith(PR_CLOSED_NOTE)).map((x) => x.t.id);
      if (held.length) await db.update(rolloutTargets).set({ status: "delivered", note: "Pull request re-opened; merging it deploys" }).where(inArray(rolloutTargets.id, held));
      await log(db, pr.rolloutId, `Pull request re-opened: ${pr.url}. ${names}: merging it deploys.`, "info", "pr_reopened");
    } else if (state.state === "open" && (await keepCurrentAutoMerge(db, deps, repo, { rolloutId: pr.rolloutId, ref: pr.ref, url: pr.url, checks: state.checks, clusterIds: pr.targets.map((x) => x.t.clusterId) }))) {
      // Keep current: merged by Charthouse (the environment allows it, checks pass); the next poll sees it merged.
      await db.update(rolloutTargets).set({ prCheckedAt: null, prEtag: null }).where(inArray(rolloutTargets.id, ids));
    } else if (before !== state.state || prevChecks !== state.checks) {
      // Checks (or a first look) changed: live pages refresh; no activity entry for every CI run.
      await publishRollout(db, pr.rolloutId);
    }
  }
  return out;
}
