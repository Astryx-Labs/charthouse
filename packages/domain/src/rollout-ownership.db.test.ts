/**
 * Ownership holds (ownership.ts, core/ownership) against a real database and a local GitOps repo: Charthouse
 * plans upgrades, removals and installs only over releases it delivers. A release the GitOps repo applies
 * (Flux Kustomization, Argo CD Application), or one installed outside Git, is held with the reason and the
 * release to adopt; approve/start refuse a rollout whose every target is held; delivery checks again; stored
 * rollouts show such targets held on read. The R-0005 incident: billing-api on k8s-prod, applied by the
 * repo's own flux-system/app-billing-api, got a second HelmRelease proposed next to it.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import { OWNERSHIP_HOLD_REF } from "@charthouse/core/ownership";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";

import { ingestReport } from "./clusters";
import { createRepo, setClusterRepo } from "./gitops";
import { advance, approve, createRemoval, createRollout, getRollout, planRemoval, planRollout, previewRollout } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org, report } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

setDefaultTimeout(30_000);

const CHART = "billing-api";

/** An organization with an admin, billing-api 0.1.0 → 0.2.0 published, and k8s-prod (flux, the local repo) running 0.1.0 with `owner`. */
async function setup(db: Db, gitRepo: LocalGitRepo, owner: "charthouse" | "repo" | "outside" = "repo") {
  const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
  const alice = o.members[0]!;
  const chart = await authoredChart(db, o.id, CHART, [{}, { values: { replicaCount: 3 } }]);
  await publish(db, o.id, fakeOciRegistry(), chart.versions[0]!.id, chart.versions[1]!.id);
  const repo = await createRepo(db, o.id, { name: "infrastructure", provider: "local", url: gitRepo.url });
  const prod = await cluster(db, o.id, { name: "k8s-prod", environment: "staging", driver: "flux" }, [{ chart: CHART, version: "0.1.0", owner }]);
  await setClusterRepo(db, o.id, prod.id, repo.id);
  const input = { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { clusterIds: [prod.id] } };
  return { o, alice, chart, repo, prod, input };
}

const ADOPT_FIRST = "Adopt it first (keeps name, namespace, chart and values), then upgrade.";

describe.skipIf(!hasTestDb)("ownership holds (database + local GitOps repo)", () => {
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  test("a repo-delivered Flux release is held with the adopt link; the plan can't be saved", async () => {
    const db = await testDb();
    const { o, prod, input } = await setup(db, gitRepo, "repo");
    const plan = await previewRollout(db, o.id, input);
    expect(plan.targets).toEqual([]);
    expect(plan.excluded).toEqual([
      {
        clusterId: prod.id,
        name: "k8s-prod",
        fromVersion: "0.1.0",
        blocked: true,
        reason: `${CHART} on k8s-prod is delivered by flux-system/app-${CHART} in your GitOps repo, not by Charthouse. ${ADOPT_FIRST}`,
        adopt: { clusterId: prod.id, namespace: CHART, name: CHART, managedBy: "flux" },
      },
    ]);
    await expect(createRollout(db, o.id, input, o.owner)).rejects.toThrow(/Nothing to roll out: every cluster that needs it is held\. billing-api on k8s-prod is delivered by flux-system\/app-billing-api/);
  });

  test("an Argo CD Application in the repo holds it too", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, CHART, [{}, {}]);
    const argo = await cluster(db, o.id, { name: "argo-prod", driver: "argocd" });
    await ingestReport(db, argo.id, {
      agentVersion: "0.5.0",
      kubeVersion: "v1.33.5",
      releases: [{ namespace: "web", name: "web", chart: CHART, version: "0.1.0", appVersion: null, status: "deployed", revision: 1, managedBy: "argocd", updatedAt: null, origin: { chartUrl: null, owner: { kind: "Application", name: "web", namespace: "argocd", path: null, prune: null, sourceUrl: null } } }],
      crds: [],
    });
    const plan = await planRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { clusterIds: [argo.id] } });
    expect(plan.targets).toEqual([]);
    expect(plan.excluded[0]).toMatchObject({ blocked: true, reason: `web on argo-prod is delivered by the Argo CD Application argocd/web in your GitOps repo, not by Charthouse. ${ADOPT_FIRST}`, adopt: { clusterId: argo.id, namespace: "web", name: "web", managedBy: "argocd" } });
  });

  test("a Helm release installed outside Git is held (direct drivers too)", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, CHART, [{}, {}]);
    const direct = await cluster(db, o.id, { name: "edge", driver: "helm" }, [{ chart: CHART, version: "0.1.0", owner: "outside" }]);
    const plan = await planRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { clusterIds: [direct.id] } });
    expect(plan.targets).toEqual([]);
    expect(plan.excluded[0]).toMatchObject({ blocked: true, reason: `${CHART} on edge was installed outside Git (plain Helm), not by Charthouse. ${ADOPT_FIRST}`, adopt: { managedBy: "helm" } });
    // Removing it is held the same way.
    const removal = await planRemoval(db, o.id, { chartId: chart.chartId, slice: { clusterIds: [direct.id] } });
    expect(removal.targets).toEqual([]);
    expect(removal.excluded[0]).toMatchObject({ blocked: true, reason: `${CHART} on edge was installed outside Git (plain Helm), not by Charthouse. Adopt it first (keeps name, namespace, chart and values), then remove it.` });
    await expect(createRemoval(db, o.id, { chartId: chart.chartId, slice: { clusterIds: [direct.id] } }, o.owner)).rejects.toThrow(/Nothing to remove: every cluster that runs billing-api is held/);
  });

  test("a Charthouse-delivered release is a normal target", async () => {
    const db = await testDb();
    const { o, prod, input } = await setup(db, gitRepo, "charthouse");
    const plan = await previewRollout(db, o.id, input);
    expect(plan.targets.map((t) => t.clusterId)).toEqual([prod.id]);
    expect(plan.excluded).toEqual([]);
  });

  test("an adopted release is a normal target", async () => {
    const db = await testDb();
    const { o, chart, prod, input } = await setup(db, gitRepo, "repo");
    // An adoption that reached the release: Charthouse delivers it from then on.
    const [r] = await db
      .insert(schema.rollouts)
      .values({ organizationId: o.id, ref: "R-0001", kind: "adopt", chartId: chart.chartId, toVersionId: chart.versions[0]!.id, status: "done", severity: "warning", approvalsRequired: 1, plan: {}, createdBy: o.owner.id, createdByName: o.owner.name })
      .returning({ id: schema.rollouts.id });
    await db.insert(schema.rolloutTargets).values({ rolloutId: r!.id, clusterId: prod.id, wave: 1, releaseName: CHART, releaseNamespace: CHART, status: "healthy", fromVersion: "0.1.0" });
    const plan = await planRollout(db, o.id, input);
    expect(plan.targets.map((t) => t.clusterId)).toEqual([prod.id]);
    expect(plan.excluded).toEqual([]);
  });

  test("an install whose name/namespace another owner's release already takes is held", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "widgets", [{}]);
    const prod = await cluster(db, o.id, { name: "prod" }, [{ chart: "legacy-widgets", version: "1.0.0", namespace: "widgets", owner: "repo" }]);
    // The fixture names the release after its chart: rename it to the install's name.
    await db.update(schema.observedReleases).set({ name: "widgets" });
    const plan = await planRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[0]!.id, slice: { clusterIds: [prod.id] }, install: { namespace: "widgets", releaseName: "widgets" } });
    expect(plan.targets).toEqual([]);
    expect(plan.excluded[0]).toMatchObject({ clusterId: prod.id, fromVersion: null, blocked: true });
    expect(plan.excluded[0]!.reason).toMatch(/widgets\/widgets is already a release of legacy-widgets/);
  });

  test("delivery checks again: a release handed to the repo after planning is held, nothing is proposed; approve and start refuse when every target is held", async () => {
    const db = await testDb();
    const { o, alice, prod, input } = await setup(db, gitRepo, "charthouse");
    const { ref } = await createRollout(db, o.id, input, o.owner);
    // The repo takes the release over before approval.
    await report(db, prod.id, [{ chart: CHART, version: "0.1.0", owner: "repo" }]);
    const shown = await getRollout(db, o.id, ref);
    expect(shown.targets[0]).toMatchObject({ status: "held", deliveryRef: OWNERSHIP_HOLD_REF, valuesKnown: false, adopt: { clusterId: prod.id, namespace: CHART, name: CHART, managedBy: "flux" } });
    expect(shown.targets[0]!.note).toContain("is delivered by flux-system/app-billing-api in your GitOps repo, not by Charthouse");
    await expect(approve(db, o.id, ref, alice)).rejects.toThrow(/Every cluster in R-0001 is held/);

    // Approved while it was still Charthouse's, then handed over: start refuses, and nothing reaches the repo.
    await report(db, prod.id, [{ chart: CHART, version: "0.1.0" }]);
    await approve(db, o.id, ref, alice);
    await report(db, prod.id, [{ chart: CHART, version: "0.1.0", owner: "repo" }]);
    const mainBefore = await gitRepo.rev("main");
    await expect(advance(db, o.id, gitRepo.deps, ref, o.owner)).rejects.toThrow(/Every cluster in R-0001 is held/);
    expect(await gitRepo.rev("main")).toBe(mainBefore);
    expect(await gitRepo.rev("charthouse/r-0001/wave-1")).toBeNull();
  });

  test("delivery holds the target that changed hands and delivers the rest", async () => {
    const db = await testDb();
    const { o, alice, chart, repo, prod } = await setup(db, gitRepo, "charthouse");
    const other = await cluster(db, o.id, { name: "k3s-dev", environment: "staging" }, [{ chart: CHART, version: "0.1.0" }]);
    await setClusterRepo(db, o.id, other.id, repo.id);
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { clusterIds: [prod.id, other.id], waves: "single" } }, o.owner);
    await approve(db, o.id, ref, alice);
    await report(db, prod.id, [{ chart: CHART, version: "0.1.0", owner: "repo" }]);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const rows = await db.select().from(schema.rolloutTargets);
    const held = rows.find((t) => t.clusterId === prod.id)!;
    expect(held).toMatchObject({ status: "held", deliveryRef: OWNERSHIP_HOLD_REF, prUrl: null });
    expect(held.files).toEqual([]);
    expect(rows.find((t) => t.clusterId === other.id)!.status).toBe("delivered");
    // Only k3s-dev's files are proposed; nothing for k8s-prod (no second HelmRelease next to the repo's).
    const files = await gitRepo.files("charthouse/r-0001/wave-1");
    expect(files.some((f) => f.includes("k3s-dev"))).toBe(true);
    expect(files.filter((f) => f.includes("k8s-prod"))).toEqual([]);
  });
});
