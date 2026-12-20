/**
 * Remove rollouts against a real database and a local GitOps repo: the plan
 * (targets only where the chart runs, notes, severity, approvals), the Flux
 * PR (overlay and .flux.yaml deleted, the cluster index keeps other charts,
 * the shared version base kept while another cluster uses it and deleted
 * when none does), completion from the agent's report, a signed
 * helm-uninstall for a direct cluster, the Argo CD Application deleted,
 * locks, freezes, and no revert.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import { generateSigningKey, publicKeyFromBase64, verifyCommand } from "@charthouse/core/commands";
import type { Db } from "@charthouse/db";
import { parse } from "yaml";

import { commandSigner, ingestCapabilities, leaseCommands, recordResult, setOptIn, signingInfo } from "./commands";
import { createRepo, setClusterRepo } from "./gitops";
import { createFreeze } from "./policies";
import { advance, approve, createRemoval, createRollout, getRollout, listRollouts, planRemoval, previewRemoval, revertWave, skipHeld } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, cluster, crd, org, report, updateStage, type FixtureRelease } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

// Real git clones per delivery: slower than bun's 5 s default on CI runners.
setDefaultTimeout(30_000);

const resources = (yaml: string | null) => (parse(yaml ?? "") as { resources?: string[] } | null)?.resources;

/**
 * billing-api (0.1.0, 0.2.0 shipping a CRD) and ledger, both published, on two staging Flux clusters in one
 * repo. `onMain` delivers billing-api 0.2.0 (and ledger 0.2.0 to stg-a) through ordinary upgrade rollouts and
 * merges them, then the agents report what runs.
 */
async function setup(db: Db, gitRepo: LocalGitRepo) {
  const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
  const alice = o.members[0]!;
  const reg = fakeOciRegistry();
  const billing = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 2 }, files: { "crds/invoices.yaml": crd("invoices.billing.example.com") } }]);
  const ledger = await authoredChart(db, o.id, "ledger", [{}, { values: { replicaCount: 2 } }]);
  for (const c of [billing, ledger]) await publish(db, o.id, reg, c.versions[0]!.id, c.versions[1]!.id);
  const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
  const a = await cluster(db, o.id, { name: "stg-a", environment: "staging" }, [
    { chart: "billing-api", version: "0.1.0" },
    { chart: "ledger", version: "0.1.0" },
  ]);
  const b = await cluster(db, o.id, { name: "stg-b", environment: "staging" }, [{ chart: "billing-api", version: "0.1.0" }]);
  for (const c of [a, b]) await setClusterRepo(db, o.id, c.id, repo.id);
  const running: Record<string, FixtureRelease[]> = {
    [a.id]: [
      { chart: "billing-api", version: "0.2.0" },
      { chart: "ledger", version: "0.2.0" },
    ],
    [b.id]: [{ chart: "billing-api", version: "0.2.0" }],
  };
  const upgrade = async (chart: typeof billing, clusterIds: string[]) => {
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { clusterIds, waves: "single" } }, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    await gitRepo.merge(`charthouse/${ref.toLowerCase()}/wave-1`);
    return ref;
  };
  const onMain = async () => {
    const refs = [await upgrade(billing, [a.id, b.id]), await upgrade(ledger, [a.id])];
    for (const [id, rel] of Object.entries(running)) await report(db, id, rel);
    // The upgrades finish from the reports, releasing their locks.
    for (const ref of refs) expect((await getRollout(db, o.id, ref)).status).toBe("done");
  };
  /** Plan, approve and deliver wave 1 of a removal of billing-api from these clusters. */
  const remove = async (clusterIds: string[]) => {
    const { ref } = await createRemoval(db, o.id, { chartId: billing.chartId, slice: { clusterIds, waves: "single" } }, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    return { ref, branch: `charthouse/${ref.toLowerCase()}/wave-1` };
  };
  return { o, alice, billing, ledger, repo, a, b, running, onMain, remove };
}

describe.skipIf(!hasTestDb)("remove rollouts (database + local GitOps repo)", () => {
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  test("plan: targets only where the chart runs, with their observed release and version; warning; notes", async () => {
    const db = await testDb();
    const { o, billing, a, b, onMain } = await setup(db, gitRepo);
    await onMain();
    const idle = await cluster(db, o.id, { name: "stg-c", environment: "staging" });
    const plan = await planRemoval(db, o.id, { chartId: billing.chartId, slice: { environments: ["staging"] } });
    expect(plan.kind).toBe("remove");
    expect(plan.inSlice).toBe(3);
    expect(plan.notRunning).toBe(1);
    expect(plan.targets.map((t) => [t.name, t.fromVersion, t.release])).toEqual([
      ["stg-a", "0.2.0", { name: "billing-api", namespace: "billing-api" }],
      ["stg-b", "0.2.0", { name: "billing-api", namespace: "billing-api" }],
    ]);
    expect(plan.targets.some((t) => t.clusterId === idle.id)).toBe(false);
    expect(plan.toVersion.version).toBe("0.2.0");
    expect(plan.severity).toBe("warning");
    expect(plan.approvalsRequired).toBe(1);
    expect(plan.removal).toEqual({ crdsLeft: ["invoices.billing.example.com"] });
    const notes = plan.notes.join("\n");
    expect(notes).toMatch(/Helm never deletes CRDs.*invoices\.billing\.example\.com/);
    expect(notes).toMatch(/PersistentVolumeClaims created from a StatefulSet/);
    expect(notes).toMatch(/can't be undone/);
    expect(notes).toMatch(/Flux: .*prune: false, so the CRDs stay/);
    expect(plan.waves.flatMap((w) => w.clusterIds).sort()).toEqual([a.id, b.id].sort());
  });

  test("an approval is always required, even where the environment needs none; the drafter can't approve", async () => {
    const db = await testDb();
    const { o, alice, billing, a, onMain } = await setup(db, gitRepo);
    await onMain();
    await updateStage(db, o.id, "staging", { approvalsRequired: 0 }, o.owner);
    expect((await previewRemoval(db, o.id, { chartId: billing.chartId, slice: { clusterIds: [a.id] } })).approvalsRequired).toBe(1);
    const { ref } = await createRemoval(db, o.id, { chartId: billing.chartId, slice: { clusterIds: [a.id] } }, o.owner);
    let r = await getRollout(db, o.id, ref);
    expect([r.kind, r.status, r.severity, r.approvalsRequired]).toEqual(["remove", "planned", "warning", 1]);
    await expect(advance(db, o.id, gitRepo.deps, ref, o.owner)).rejects.toThrow(/Rollout is planned/);
    await expect(approve(db, o.id, ref, o.owner)).rejects.toThrow(/drafted this plan/);
    await approve(db, o.id, ref, alice);
    r = await getRollout(db, o.id, ref);
    expect(r.status).toBe("approved");
    expect((await listRollouts(db, o.id)).find((x) => x.ref === ref)!.kind).toBe("remove");
  });

  test("flux: the PR deletes the overlay and .flux.yaml, the index keeps the other chart, the shared base stays while another cluster uses it", async () => {
    const db = await testDb();
    const { o, a, b, running, onMain, remove } = await setup(db, gitRepo);
    await onMain();
    const mainBefore = await gitRepo.rev("main");
    expect(await gitRepo.files("main")).toEqual(expect.arrayContaining(["clusters/stg-a/billing-api/kustomization.yaml", "apps/billing-api/0.2.0/release/helmrelease.yaml", "apps/billing-api/0.2.0/crds/kustomization.yaml"]));

    // Remove from stg-a: stg-b still uses the 0.2.0 base.
    const first = await remove([a.id]);
    expect(await gitRepo.rev("main")).toBe(mainBefore);
    const files = await gitRepo.files(first.branch);
    expect(files.filter((f) => f.startsWith("clusters/stg-a/billing-api"))).toEqual([]);
    expect(files).not.toContain("clusters/stg-a/billing-api.flux.yaml");
    expect(files).toContain("clusters/stg-a/ledger.flux.yaml");
    expect(files).toContain("clusters/stg-b/billing-api.flux.yaml");
    expect(files).toEqual(expect.arrayContaining(["apps/billing-api/0.2.0/release/helmrelease.yaml", "apps/billing-api/0.2.0/crds/kustomization.yaml"]));
    expect(resources(await gitRepo.show(first.branch, "clusters/stg-a/kustomization.yaml"))).toEqual(["ledger.flux.yaml"]);
    expect(resources(await gitRepo.show(first.branch, "clusters/stg-b/kustomization.yaml"))).toEqual(["billing-api.flux.yaml"]);
    let r = await getRollout(db, o.id, first.ref);
    expect(r.targets[0]).toMatchObject({ status: "delivered", deliveryRef: `infra:${first.branch}` });
    expect(r.targets[0]!.files.map((f) => f.path)).toEqual(["clusters/stg-a/billing-api.flux.yaml", "clusters/stg-a/billing-api/kustomization.yaml", "clusters/stg-a/billing-api/values-patch.yaml"]);
    expect(r.rollbackPlan[0]!.action).toMatch(/^Not revertable/);
    await expect(revertWave(db, o.id, gitRepo.deps, first.ref, 1, o.owner)).rejects.toThrow(/A removal can't be reverted/);

    // Still reported: not done yet. The agent's report without the release: done.
    r = await getRollout(db, o.id, first.ref);
    expect(r.status).toBe("running");
    await gitRepo.merge(first.branch);
    await report(db, a.id, running[a.id]!.filter((x) => x.chart !== "billing-api"));
    r = await getRollout(db, o.id, first.ref);
    expect(r.targets[0]!.status).toBe("healthy");
    expect(r.targets[0]!.note).toMatch(/no longer reports billing-api\/billing-api/);
    expect(r.status).toBe("done");
    expect(r.events.some((e) => /Removal done/.test(e.message))).toBe(true);

    // Remove from stg-b, the last user of the 0.2.0 base: the base goes too.
    const second = await remove([b.id]);
    const after = await gitRepo.files(second.branch);
    expect(after.filter((f) => f.startsWith("apps/billing-api/"))).toEqual([]);
    expect(after.filter((f) => f.startsWith("clusters/stg-b/billing-api"))).toEqual([]);
    expect(resources(await gitRepo.show(second.branch, "clusters/stg-b/kustomization.yaml"))).toEqual([]);
    // ledger untouched.
    expect(after).toContain("clusters/stg-a/ledger.flux.yaml");
    expect(after.some((f) => f.startsWith("apps/ledger/0.2.0/"))).toBe(true);
  });

  test("locks: a removal can't overlap an active rollout of the same release; freezes block it", async () => {
    const db = await testDb();
    const { o, billing, a, onMain } = await setup(db, gitRepo);
    await onMain();
    await createRemoval(db, o.id, { chartId: billing.chartId, slice: { clusterIds: [a.id] } }, o.owner);
    await expect(createRemoval(db, o.id, { chartId: billing.chartId, slice: { clusterIds: [a.id] } }, o.owner)).rejects.toThrow(/One active rollout per cluster and release/);
    // Superseding works while nothing was delivered.
    const { ref } = await createRemoval(db, o.id, { chartId: billing.chartId, slice: { clusterIds: [a.id] }, supersede: true }, o.owner);
    expect((await getRollout(db, o.id, ref)).status).toBe("planned");
    await createFreeze(db, o.id, { environment: "staging", startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 3_600_000), reason: "quarter end" }, o.owner);
    await expect(createRemoval(db, o.id, { chartId: billing.chartId, slice: { clusterIds: [a.id] }, supersede: true }, o.owner)).rejects.toThrow(/Blocked by policy: .*quarter end/);
  });

  test("a cluster that doesn't run the chart isn't a target; nothing to remove is refused", async () => {
    const db = await testDb();
    const { o, billing } = await setup(db, gitRepo);
    const idle = await cluster(db, o.id, { name: "stg-c", environment: "staging" });
    expect((await planRemoval(db, o.id, { chartId: billing.chartId, slice: { clusterIds: [idle.id] } })).targets).toEqual([]);
    await expect(createRemoval(db, o.id, { chartId: billing.chartId, slice: { clusterIds: [idle.id] } }, o.owner)).rejects.toThrow(/Nothing to remove/);
  });

  test("helm: a signed helm-uninstall for the agent; succeeded → delivered; gone from the report → done", async () => {
    const db = await testDb();
    const { o, alice, billing } = await setup(db, gitRepo);
    const signer = commandSigner(generateSigningKey().privateKeyPem);
    const helm = await cluster(db, o.id, { name: "k3s-helm", environment: "staging", driver: "helm" }, [{ chart: "billing-api", version: "0.1.0" }]);
    // A second helm cluster without direct apply: held with the reason, nothing queued for it.
    const off = await cluster(db, o.id, { name: "k3s-off", environment: "staging", driver: "helm" }, [{ chart: "billing-api", version: "0.1.0" }]);
    await setOptIn(db, o.id, helm.id, { directApply: true }, "Owner", signingInfo(signer));
    await ingestCapabilities(db, helm.id, { commandsEnabled: true, helm: { available: true, version: "v3.22.1" }, applyCrds: false, releases: { allNamespaces: true, namespaces: {} } });
    const { ref } = await createRemoval(db, o.id, { chartId: billing.chartId, slice: { clusterIds: [helm.id, off.id], waves: "single" } }, o.owner);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const held = (await getRollout(db, o.id, ref)).targets.find((x) => x.clusterId === off.id)!;
    expect(held.status).toBe("held");
    expect(held.note).toMatch(/Direct apply is off/);
    let t = (await getRollout(db, o.id, ref)).targets.find((x) => x.clusterId === helm.id)!;
    expect(t.status).toBe("pending");
    expect(t.note).toMatch(/helm uninstall billing-api\/billing-api --wait.*CRDs.*stay/);

    const agent = { clusterId: helm.id, organizationId: o.id };
    const lease = await leaseCommands(db, agent, signer, blobs);
    expect(lease.commands).toHaveLength(1);
    const v = verifyCommand(lease.commands[0]!, { publicKey: publicKeyFromBase64(signer.publicKey), clusterId: helm.id, organizationId: o.id });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.envelope.kind).toBe("helm-uninstall");
    expect(v.envelope.payload).toEqual({ release: "billing-api", namespace: "billing-api", timeoutSeconds: 300 });
    // Signed for this cluster only.
    expect(verifyCommand(lease.commands[0]!, { publicKey: publicKeyFromBase64(signer.publicKey), clusterId: crypto.randomUUID(), organizationId: o.id }).ok).toBe(false);

    const now = new Date().toISOString();
    await recordResult(db, agent, v.envelope.id, { outcome: "succeeded", exitCode: 0, message: "ok", stdoutTail: 'release "billing-api" uninstalled', stderrTail: "", startedAt: now, finishedAt: now, durationMs: 1000 });
    const mine = (x: Awaited<ReturnType<typeof getRollout>>) => x.targets.find((y) => y.clusterId === helm.id)!;
    let r = await getRollout(db, o.id, ref);
    expect(mine(r).status).toBe("delivered");
    expect(mine(r).commands![0]).toMatchObject({ kind: "helm-uninstall", status: "succeeded" });
    expect(r.status).toBe("running");
    await report(db, helm.id, []);
    r = await getRollout(db, o.id, ref);
    expect(mine(r).status).toBe("healthy");
    // The held cluster (no direct apply) blocks the gate until a person skips it; then done with skipped clusters.
    expect(r.status).toBe("running");
    expect(await skipHeld(db, o.id, ref, 1, o.owner)).toEqual({ skipped: ["k3s-off"] });
    r = await getRollout(db, o.id, ref);
    expect(r.status).toBe("done");
    expect(r.outcome).toBe("done_with_skipped");
    expect(r.events.some((e) => /Removal done with skipped clusters: 1 cluster skipped/.test(e.message))).toBe(true);
  });

  test("argocd: the PR deletes the cluster's Application; the note says Argo CD keeps the workloads without the finalizer", async () => {
    const db = await testDb();
    const { o, alice, billing, repo } = await setup(db, gitRepo);
    const argo = await cluster(db, o.id, { name: "argo-a", environment: "staging", driver: "argocd" }, [{ chart: "billing-api", version: "0.1.0" }]);
    await setClusterRepo(db, o.id, argo.id, repo.id);
    const up = await createRollout(db, o.id, { chartId: billing.chartId, toVersionId: billing.versions[1]!.id, slice: { clusterIds: [argo.id] } }, o.owner);
    await approve(db, o.id, up.ref, alice);
    await advance(db, o.id, gitRepo.deps, up.ref, o.owner);
    await gitRepo.merge(`charthouse/${up.ref.toLowerCase()}/wave-1`);
    await report(db, argo.id, [{ chart: "billing-api", version: "0.2.0" }]);
    expect((await getRollout(db, o.id, up.ref)).status).toBe("done");
    expect(await gitRepo.files("main")).toContain("clusters/argo-a/billing-api.application.yaml");

    const { ref } = await createRemoval(db, o.id, { chartId: billing.chartId, slice: { clusterIds: [argo.id] } }, o.owner);
    expect((await getRollout(db, o.id, ref)).notes.join("\n")).toMatch(/Argo CD: .*resources-finalizer/);
    await approve(db, o.id, ref, alice);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const branch = `charthouse/${ref.toLowerCase()}/wave-1`;
    const files = await gitRepo.files(branch);
    expect(files).not.toContain("clusters/argo-a/billing-api.application.yaml");
    // Its CRDs directory had no other user in the repo: deleted with it.
    expect(files.filter((f) => f.startsWith("apps/billing-api/"))).toEqual([]);
    const t = (await getRollout(db, o.id, ref)).targets[0]!;
    expect(t.status).toBe("delivered");
    expect(t.note).toMatch(/no resources-finalizer\.argocd\.argoproj\.io: Argo CD deletes only the Application/);
  });
});
