/**
 * Who may do what across organizations and roles, against a real database:
 * GitHub App repos are bound to the organization that connected them, a
 * member's publish doesn't push to auto-publish registries, and only owners
 * and admins delete a never-published chart by discarding its draft.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { createAuthoredChart, discardDraft, DISCARD_DELETES_CHART, newDraft } from "./authoring";
import { chartVersionPublished, recentLog, setChartAutomation } from "./automation";
import { getChart } from "./charts";
import { checkGithubAppMint, createRepo, GITHUB_APP_REPO_TAKEN } from "./gitops";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, org } from "./testing/fixtures";
import { chartRegistry, fakeOciRegistry } from "./testing/registry";

describe.skipIf(!hasTestDb)("organization permissions (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("a GitHub App repo belongs to the organization that connected it first", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    await createRepo(db, a.id, { name: "infra", provider: "github", url: "https://github.com/acme/infra", auth: "app" });
    // Same repo, however the URL is spelled: refused for another organization with App auth.
    for (const url of ["https://github.com/acme/infra", "https://github.com/Acme/Infra.git"]) {
      await expect(createRepo(db, b.id, { name: "infra", provider: "github", url, auth: "app" })).rejects.toThrow(GITHUB_APP_REPO_TAKEN);
    }
    // The setup wizard's mint check refuses it before asking GitHub.
    const deps = { resolveToken: async () => null, localRoot: null, githubApp: { appId: "1", privateKey: "unused" } };
    expect(await checkGithubAppMint(db, b.id, deps, { url: "https://github.com/acme/infra" })).toEqual({ ok: false, message: GITHUB_APP_REPO_TAKEN });
    // With its own token it's fine (GitHub decides what that token may do), and so is another repo with the App.
    await createRepo(db, b.id, { name: "infra", provider: "github", url: "https://github.com/acme/infra", auth: "token", credentialsRef: "b-token" });
    await createRepo(db, b.id, { name: "infra-b", provider: "github", url: "https://github.com/acme/infra-b", auth: "app" });
    // The first organization can connect it again (e.g. under another name).
    await createRepo(db, a.id, { name: "infra-again", provider: "github", url: "https://github.com/acme/infra", auth: "app" });
  });

  test("a member's publish records why auto-publish didn't push; an owner's pushes", async () => {
    const db = await testDb();
    const o = await org(db);
    const reg = fakeOciRegistry();
    const chart = await authoredChart(db, o.id, "billing-api", [{}, {}]);
    const { id: registryId } = await chartRegistry(db, o.id);
    await setChartAutomation(db, o.id, chart.chartId, { autoPublishRegistryIds: [registryId] }, o.owner);

    await chartVersionPublished(db, o.id, blobs, reg.oci, { chartVersionId: chart.versions[0]!.id, by: "Mia Member", autoPublish: false });
    const skipped = (await recentLog(db, o.id)).filter((l) => l.rule === "auto-publish");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ outcome: "skipped" });
    expect(skipped[0]!.message).toContain("owner or admin");
    expect(reg.calls.some((c) => c.includes("PUT"))).toBe(false);

    await chartVersionPublished(db, o.id, blobs, reg.oci, { chartVersionId: chart.versions[1]!.id, by: "Olu Owner", autoPublish: true });
    const done = (await recentLog(db, o.id)).filter((l) => l.rule === "auto-publish" && l.outcome === "done");
    expect(done).toHaveLength(1);
  });

  test("discarding the only draft of a never-published chart deletes it only for owners and admins", async () => {
    const db = await testDb();
    const o = await org(db);
    const { chartId, draftId } = await createAuthoredChart(db, o.id, { template: "web", name: "fresh", image: "ghcr.io/acme/fresh" } as Parameters<typeof createAuthoredChart>[2]);
    await expect(discardDraft(db, o.id, draftId, { mayDeleteChart: false })).rejects.toThrow(DISCARD_DELETES_CHART);
    expect((await getChart(db, o.id, chartId)).id).toBe(chartId);
    expect(await discardDraft(db, o.id, draftId, { mayDeleteChart: true })).toEqual({ chartDeleted: true });
  });

  test("a member may still discard a draft of a published chart (the versions stay)", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "billing-api", [{}]);
    const { draftId } = await newDraft(db, o.id, chart.chartId);
    expect(await discardDraft(db, o.id, draftId, { mayDeleteChart: false })).toEqual({ chartDeleted: false });
  });
});
