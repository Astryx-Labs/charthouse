/**
 * GitOps PR state per rollout target: polled from the forge (a fake GitHub here), with conditional
 * requests; merged (with its merge commit), closed without merging (targets held, next step), re-opened.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { createRepo, setClusterRepo, type GitOpsDeps } from "./gitops";
import { PR_CLOSED_NOTE, pollPullRequests } from "./pull-requests";
import { advance, approve, createRollout, getRollout, redeliver } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

const PR = "https://github.com/acme/infra/pull/7";
const API = "https://api.github.com/repos/acme/infra/pulls/7";

/** A fake GitHub answering GET /pulls/7 with `next()`; records each request's If-None-Match. */
function fakeGithub(local: GitOpsDeps) {
  const seen: (string | null)[] = [];
  let body: Record<string, unknown> = { state: "open", merged: false, mergeable_state: "clean" };
  let etag = '"e1"';
  const fetchFn = (async (url: string, init: RequestInit) => {
    if (String(url) !== API) return new Response(JSON.stringify({ message: "unexpected" }), { status: 500 });
    const inm = new Headers(init.headers).get("if-none-match");
    seen.push(inm);
    if (inm && inm === etag) return new Response(null, { status: 304 });
    return new Response(JSON.stringify(body), { status: 200, headers: { etag } });
  }) as unknown as typeof fetch;
  return {
    seen,
    deps: { ...local, resolveToken: async (ref: string) => (ref === "gh-token" ? "t" : null), fetch: fetchFn } as GitOpsDeps,
    set(next: Record<string, unknown>, nextEtag: string) {
      body = next;
      etag = nextEtag;
    },
  };
}

describe.skipIf(!hasTestDb)("GitOps pull request state (database)", () => {
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  /** A running rollout whose one Flux target was proposed in PR #7 on a GitHub repo. */
  async function proposed(db: Db) {
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    const chart = await authoredChart(db, o.id, "web", [{}, { values: { replicaCount: 3 } }]);
    await publish(db, o.id, fakeOciRegistry(), ...chart.versions.map((v) => v.id));
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
    const c = await cluster(db, o.id, { name: "stg-a", environment: "staging" }, [{ chart: "web", version: "0.1.0" }]);
    await setClusterRepo(db, o.id, c.id, repo.id);
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: {} }, o.owner);
    await approve(db, o.id, ref, o.members[0]!);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    // As if the repo were on GitHub and the delivery had opened PR #7 there.
    await db.update(schema.gitopsRepos).set({ provider: "github", url: "https://github.com/acme/infra", auth: "token", credentialsRef: "gh-token" }).where(eq(schema.gitopsRepos.id, repo.id));
    const r = await getRollout(db, o.id, ref);
    await db.update(schema.rolloutTargets).set({ prUrl: PR, prState: "open" }).where(eq(schema.rolloutTargets.id, r.targets[0]!.id));
    return { o, ref, repo };
  }

  test("open, then unchanged (304 via If-None-Match), then merged with its merge commit: recorded and in the activity", async () => {
    const db = await testDb();
    const { o, ref } = await proposed(db);
    const gh = fakeGithub(gitRepo.deps);
    const t0 = new Date("2026-12-05T10:00:00Z");

    expect(await pollPullRequests(db, gh.deps, { now: t0 })).toMatchObject({ checked: 1, merged: 0 });
    let t = (await getRollout(db, o.id, ref)).targets[0]!;
    expect(t.pr).toMatchObject({ state: "open", mergeCommit: null, checks: "passing" });

    // Within the interval nothing is asked again; after it, the ETag makes it a 304.
    expect((await pollPullRequests(db, gh.deps, { now: new Date(t0.getTime() + 10_000) })).checked).toBe(0);
    expect(await pollPullRequests(db, gh.deps, { now: new Date(t0.getTime() + 61_000) })).toMatchObject({ checked: 1, notModified: 1 });
    expect(gh.seen).toEqual([null, '"e1"']);

    gh.set({ state: "closed", merged: true, merge_commit_sha: "0123456789abcdef" }, '"e2"');
    expect(await pollPullRequests(db, gh.deps, { now: new Date(t0.getTime() + 122_000) })).toMatchObject({ merged: 1 });
    const r = await getRollout(db, o.id, ref);
    t = r.targets[0]!;
    expect(t.pr).toMatchObject({ state: "merged", mergeCommit: "0123456789abcdef", checks: null });
    expect(t.status).toBe("delivered");
    expect(r.events[0]!.message).toBe(`Pull request merged: ${PR} (merge commit 0123456). stg-a: deploying; health comes from the agents.`);
    // Merged is settled: not polled again.
    expect((await pollPullRequests(db, gh.deps, { now: new Date(t0.getTime() + 600_000) })).checked).toBe(0);
  });

  test("closed without merging holds the target with the next step; re-opened puts it back; re-delivering tracks the new PR", async () => {
    const db = await testDb();
    const { o, ref } = await proposed(db);
    const gh = fakeGithub(gitRepo.deps);
    const t0 = new Date("2026-12-05T10:00:00Z");
    gh.set({ state: "closed", merged: false }, '"c1"');
    expect(await pollPullRequests(db, gh.deps, { now: t0 })).toMatchObject({ closed: 1 });
    let r = await getRollout(db, o.id, ref);
    expect(r.targets[0]!.status).toBe("held");
    expect(r.targets[0]!.pr?.state).toBe("closed");
    expect(r.targets[0]!.note).toStartWith(`${PR_CLOSED_NOTE} (${PR}): nothing was deployed. Re-open it, or re-deliver the wave`);
    expect(r.events[0]!.message).toMatch(new RegExp(`^${PR_CLOSED_NOTE} \\(${PR.replaceAll("/", "\\/")}\\): stg-a held, nothing deployed. Next: re-open it, re-deliver the wave, or abort ${ref}.`));

    gh.set({ state: "open", merged: false, mergeable_state: "unstable" }, '"o2"');
    expect(await pollPullRequests(db, gh.deps, { now: new Date(t0.getTime() + 61_000) })).toMatchObject({ reopened: 1 });
    r = await getRollout(db, o.id, ref);
    expect(r.targets[0]!.status).toBe("delivered");
    expect(r.targets[0]!.pr).toMatchObject({ state: "open", checks: "failing" });

    // Closed again, then re-delivered: the new proposal starts over as an open, unchecked PR.
    gh.set({ state: "closed", merged: false }, '"c3"');
    await pollPullRequests(db, gh.deps, { now: new Date(t0.getTime() + 122_000) });
    expect((await getRollout(db, o.id, ref)).targets[0]!.status).toBe("held");
    await db.update(schema.gitopsRepos).set({ provider: "local", url: gitRepo.url, auth: "token", credentialsRef: null });
    await redeliver(db, o.id, gitRepo.deps, ref, o.owner);
    const t = (await getRollout(db, o.id, ref)).targets[0]!;
    expect(t.status).toBe("delivered");
    expect(t.pr).toBeNull(); // the local provider opens no PR
  });

  test("a forge error backs off: the repo is skipped for the rest of the tick and the PR waits for its interval", async () => {
    const db = await testDb();
    await proposed(db);
    const failing = { ...gitRepo.deps, resolveToken: async () => "t", fetch: (async () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403 })) as unknown as typeof fetch };
    const t0 = new Date("2026-12-05T10:00:00Z");
    expect(await pollPullRequests(db, failing, { now: t0 })).toMatchObject({ checked: 0, failed: 1 });
    expect(await pollPullRequests(db, failing, { now: new Date(t0.getTime() + 30_000) })).toMatchObject({ checked: 0, failed: 0 });
  });
});
