/**
 * First install in a rollout, against a real database and a local GitOps repo:
 * clusters that don't run the chart become install targets when the plan asks
 * for it (and stay `notRunning` otherwise), a release-name collision with
 * another chart holds the cluster, the Flux delivery carries the release base,
 * the cluster overlay at the given namespace/name and the cluster index, health
 * comes from the agent reporting the new release, and installs aren't reverted.
 * Direct drivers get the same helm upgrade --install command at the new release.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import { generateSigningKey, publicKeyFromBase64, verifyCommand } from "@charthouse/core/commands";
import type { Db } from "@charthouse/db";
import { parse } from "yaml";

import { commandSigner, ingestCapabilities, leaseCommands, setOptIn, signingInfo } from "./commands";
import { createRepo, setClusterRepo } from "./gitops";
import { advance, approve, createRollout, getRollout, planRollout, revertWave } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, cluster, crd, HEALTHY, org, report } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

// A real local Git repository per test: over bun's 5 s default on CI runners.
setDefaultTimeout(30_000);

const install = { namespace: "charthouse-test", releaseName: "podinfo" };
/** The version authoredChart publishes first. */
const V = "0.1.0";

/** An org with an admin, podinfo (one version, V) published to a registry, and a flux cluster that doesn't run it, on the local repo. */
async function setup(db: Db, gitRepo: LocalGitRepo) {
  const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
  const alice = o.members[0]!;
  const chart = await authoredChart(db, o.id, "podinfo", [{ values: { replicaCount: 2 } }]);
  await publish(db, o.id, fakeOciRegistry(), chart.versions[0]!.id);
  const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
  const prod = await cluster(db, o.id, { name: "k8s-prod", environment: "staging", driver: "flux" });
  await setClusterRepo(db, o.id, prod.id, repo.id);
  const slice = { clusterIds: [prod.id] };
  const input = { chartId: chart.chartId, toVersionId: chart.versions[0]!.id, slice };
  return { o, alice, chart, repo, prod, slice, input };
}

describe.skipIf(!hasTestDb)("rollout first install (database + local GitOps repo)", () => {
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  test("without install, a cluster that doesn't run the chart stays notRunning and nothing is delivered", async () => {
    const db = await testDb();
    const { o, input } = await setup(db, gitRepo);
    const plan = await planRollout(db, o.id, input);
    expect(plan.install).toBeNull();
    expect(plan.notRunning).toBe(1);
    expect(plan.targets).toEqual([]);
    expect(plan.paths).toEqual([]);
    await expect(createRollout(db, o.id, input, o.owner)).rejects.toThrow(/Nothing to roll out/);
    expect(await gitRepo.rev("charthouse/r-0001/wave-1")).toBeNull();
  });

  test("plan with install: an install target, the new install path (safe), and the namespace note", async () => {
    const db = await testDb();
    const { o, prod, input } = await setup(db, gitRepo);
    const plan = await planRollout(db, o.id, { ...input, install });
    expect(plan.install).toEqual(install);
    expect(plan.notRunning).toBe(1);
    expect(plan.targets.map((t) => [t.name, t.fromVersion, t.release])).toEqual([["k8s-prod", null, { name: "podinfo", namespace: "charthouse-test" }]]);
    expect(plan.paths).toMatchObject([{ from: "new install", install: true, clusters: 1, inCatalog: true, severity: "safe", removedCrds: [], irreversible: null }]);
    expect(plan.severity).toBe("safe");
    expect(plan.approvalsRequired).toBe(1);
    expect(plan.notes.join(" ")).toMatch(/doesn't create namespaces.*charthouse-test must already exist/);
    // Values: what the layers set over the defaults (none here).
    expect(plan.targets[0]!.valuesChangesTotal).toBe(0);
    expect(plan.waves.flatMap((w) => w.clusterIds)).toEqual([prod.id]);
  });

  test("every CRD the version ships counts as added on the install path; new CRDs aren't destructive", async () => {
    const db = await testDb();
    const { o, prod } = await setup(db, gitRepo);
    const withCrd = await authoredChart(db, o.id, "widgets", [{ files: { "crds/widgets.yaml": crd("widgets.example.com") } }]);
    const plan = await planRollout(db, o.id, { chartId: withCrd.chartId, toVersionId: withCrd.versions[0]!.id, slice: { clusterIds: [prod.id] }, install: { namespace: "widgets", releaseName: "widgets" } });
    expect(plan.paths).toMatchObject([{ from: "new install", install: true, severity: "safe", crds: [{ name: "widgets.example.com", status: "added", severity: "safe", changes: [] }] }]);
    expect(plan.severity).toBe("safe");
    expect(plan.approvalsRequired).toBe(1);
    // The upgrade-only note about helm rollback and CRDs isn't added for a pure install.
    expect(plan.notes.join(" ")).not.toContain("helm rollback doesn't revert CRDs");
  });

  test("an install target colliding with another chart's release at that namespace/name is held", async () => {
    const db = await testDb();
    const { o, input } = await setup(db, gitRepo);
    // The fixture names releases after their chart: release charthouse-test/nginx of chart nginx.
    const other = await cluster(db, o.id, { name: "k3s-edge", environment: "staging", driver: "flux" }, [{ chart: "nginx", version: "1.0.0", namespace: "charthouse-test" }]);
    const plan = await planRollout(db, o.id, { ...input, slice: { clusterIds: [input.slice.clusterIds[0]!, other.id] }, install: { namespace: "charthouse-test", releaseName: "nginx" } });
    expect(plan.targets.map((t) => t.name)).toEqual(["k8s-prod"]);
    expect(plan.excluded).toMatchObject([{ name: "k3s-edge", fromVersion: null, blocked: true }]);
    expect(plan.excluded[0]!.reason).toMatch(/charthouse-test\/nginx is already a release of nginx/);
  });

  test("invalid names are refused", async () => {
    const db = await testDb();
    const { o, input } = await setup(db, gitRepo);
    await expect(planRollout(db, o.id, { ...input, install: { namespace: "Charthouse_Test", releaseName: "podinfo" } })).rejects.toThrow(/isn't a Kubernetes name/);
    await expect(planRollout(db, o.id, { ...input, install: { namespace: "ok", releaseName: "x".repeat(54) } })).rejects.toThrow(/isn't a Helm release name/);
  });

  test("approve and deliver: the proposal has the release base, the overlay at the install's namespace/name, the .flux.yaml and the index; healthy from the agent; not revertable", async () => {
    const db = await testDb();
    const { o, alice, prod, input } = await setup(db, gitRepo);
    const { ref } = await createRollout(db, o.id, { ...input, install }, o.owner);
    let r = await getRollout(db, o.id, ref);
    expect(r.install).toEqual(install);
    expect(r.targets.map((t) => [t.name, t.fromVersion, t.release])).toEqual([["k8s-prod", null, { name: "podinfo", namespace: "charthouse-test" }]]);
    expect(r.events.some((e) => /1 new install as charthouse-test\/podinfo/.test(e.message))).toBe(true);
    expect(r.rollbackPlan[0]!.action).toMatch(/^Not revertable/);

    await approve(db, o.id, ref, alice);
    const mainBefore = await gitRepo.rev("main");
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const branch = "charthouse/r-0001/wave-1";
    expect(await gitRepo.rev("main")).toBe(mainBefore);
    const files = await gitRepo.files(branch);
    expect(files).toEqual(
      expect.arrayContaining([
        `apps/podinfo/${V}/release/helmrelease.yaml`,
        `apps/podinfo/${V}/release/helmrepository.yaml`,
        `apps/podinfo/${V}/release/kustomization.yaml`,
        "clusters/k8s-prod/podinfo/kustomization.yaml",
        "clusters/k8s-prod/podinfo/values-patch.yaml",
        "clusters/k8s-prod/podinfo.flux.yaml",
        "clusters/k8s-prod/kustomization.yaml",
      ]),
    );
    const hr = parse((await gitRepo.show(branch, `apps/podinfo/${V}/release/helmrelease.yaml`))!);
    expect(hr.metadata).toEqual({ name: "podinfo", namespace: "charthouse-test" });
    // The namespace is platform-owned: no createNamespace.
    expect(hr.spec.install).toEqual({ crds: "Skip" });
    expect(parse((await gitRepo.show(branch, "clusters/k8s-prod/podinfo/values-patch.yaml"))!).metadata).toEqual({ name: "podinfo", namespace: "charthouse-test" });
    expect(parse((await gitRepo.show(branch, "clusters/k8s-prod/podinfo/kustomization.yaml"))!).patches[0].target).toEqual({ kind: "HelmRelease", name: "podinfo" });
    expect(parse((await gitRepo.show(branch, "clusters/k8s-prod/kustomization.yaml"))!).resources).toEqual(["podinfo.flux.yaml"]);

    r = await getRollout(db, o.id, ref);
    expect(r.targets[0]).toMatchObject({ status: "delivered", deliveryRef: `infra:${branch}` });

    // Healthy once the agent reports the new release at the target version.
    await report(db, prod.id, [{ chart: "podinfo", version: V, namespace: "charthouse-test", health: HEALTHY }]);
    r = await getRollout(db, o.id, ref);
    expect(r.targets[0]!.status).toBe("healthy");
    expect(r.status).toBe("done");

    // Reverting an install would mean removing it: not proposed, with the reason.
    await expect(revertWave(db, o.id, gitRepo.deps, ref, 1, o.owner)).rejects.toThrow(/Only running, paused or aborted/);
  });

  test("revert of a running wave skips the install with a clear note", async () => {
    const db = await testDb();
    const { o, alice, input } = await setup(db, gitRepo);
    const { ref } = await createRollout(db, o.id, { ...input, install }, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    await revertWave(db, o.id, gitRepo.deps, ref, 1, o.owner);
    const r = await getRollout(db, o.id, ref);
    expect(r.targets[0]!.note).toMatch(/new install, and a revert never removes a release\. To take it off, plan a remove rollout/);
    expect(r.events.some((e) => /k8s-prod \(new install; not revertable\)/.test(e.message))).toBe(true);
    expect(await gitRepo.rev("charthouse/r-0001/revert-wave-1")).toBeNull();
  });

  test("a helm cluster gets helm upgrade --install at the new release", async () => {
    const db = await testDb();
    const { o, alice, chart } = await setup(db, gitRepo);
    const signer = commandSigner(generateSigningKey().privateKeyPem);
    const helm = await cluster(db, o.id, { name: "k3s-helm", environment: "staging", driver: "helm" });
    await setOptIn(db, o.id, helm.id, { directApply: true }, "Owner", signingInfo(signer));
    await ingestCapabilities(db, helm.id, { commandsEnabled: true, helm: { available: true, version: "v3.22.1" }, applyCrds: true, releases: { allNamespaces: true, namespaces: {} } });
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[0]!.id, slice: { clusterIds: [helm.id] }, install }, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const t = (await getRollout(db, o.id, ref)).targets[0]!;
    expect(t.status).toBe("pending");
    expect(t.note).toMatch(/helm upgrade --install .*namespace charthouse-test must already exist/);
    const agent = { clusterId: helm.id, organizationId: o.id };
    const lease = await leaseCommands(db, agent, signer, blobs);
    const v = verifyCommand(lease.commands[0]!, { publicKey: publicKeyFromBase64(signer.publicKey), clusterId: helm.id, organizationId: o.id });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.envelope.kind).toBe("helm-upgrade");
    expect(v.envelope.payload).toMatchObject({ release: "podinfo", namespace: "charthouse-test", version: V });
  });
});
