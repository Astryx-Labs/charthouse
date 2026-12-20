/**
 * Rolling a release back after its rollout is done: a new rollout of kind rollback, through approvals and
 * waves; a PR restoring the earlier files for Flux / Argo CD, a signed helm rollback (or upgrade back) for
 * helm / managed; what it can't undo; releases Charthouse didn't deliver; organization scoping.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { generateSigningKey, publicKeyFromBase64, verifyCommand } from "@charthouse/core/commands";
import type { Db } from "@charthouse/db";

import { getCluster } from "./clusters";
import { commandSigner, ingestCapabilities, leaseCommands, recordResult, setOptIn, signingInfo } from "./commands";
import { createRepo, setClusterRepo } from "./gitops";
import { recordLastKnownGood } from "./rollback";
import { advance, approve, createRollback, createRollout, getRollout, planRollback, previewRollback, revertWave } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, cluster, crd, HEALTHY, org, report } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

const signer = commandSigner(generateSigningKey().privateKeyPem);
const signing = signingInfo(signer);
const CAPS = { commandsEnabled: true, helm: { available: true, version: "v3.22.1" }, applyCrds: true, releases: { allNamespaces: true, namespaces: {} } };
const ok = { outcome: "succeeded" as const, exitCode: 0, message: null, stdoutTail: "", stderrTail: "", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), durationMs: 1000 };

describe.skipIf(!hasTestDb)("rolling back a release after its rollout (database)", () => {
  let gitRepo: LocalGitRepo;
  beforeEach(async () => {
    await resetDb(await testDb());
    gitRepo = await localGitRepo();
  });
  afterEach(() => gitRepo.cleanup());

  /** widgets 0.1.0 → 0.2.0 (ships widgets CRD v1) → 0.3.0 (adds gizmos CRD and a new default), on a Flux cluster wired to the local repo. */
  async function fluxFleet(db: Db, opts: { solo?: boolean } = {}) {
    const o = await org(db, opts.solo ? {} : { members: [{ name: "Alice", role: "admin" }] });
    const chart = await authoredChart(db, o.id, "widgets", [
      {},
      { files: { "crds/widgets.yaml": crd("widgets.example.com") } },
      { values: { metrics: { enabled: true } }, files: { "crds/gizmos.yaml": crd("gizmos.example.com") } },
    ]);
    await publish(db, o.id, fakeOciRegistry(), ...chart.versions.map((v) => v.id));
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
    const dev = await cluster(db, o.id, { name: "dev-a", environment: "staging" }, [{ chart: "widgets", version: "0.1.0" }]);
    await setClusterRepo(db, o.id, dev.id, repo.id);
    const approver = opts.solo ? o.owner : o.members[0]!;
    /** Plan, approve, deliver, merge and report healthy: a done rollout to `to`. */
    const done = async (to: number, version: string) => {
      const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[to]!.id, slice: {} }, o.owner);
      if ((await getRollout(db, o.id, ref)).status === "planned") await approve(db, o.id, ref, approver);
      await advance(db, o.id, gitRepo.deps, ref, o.owner);
      await gitRepo.merge(`charthouse/${ref.toLowerCase()}/wave-1`);
      await report(db, dev.id, [{ chart: "widgets", version, health: HEALTHY }]);
      expect((await getRollout(db, o.id, ref)).status).toBe("done");
      return ref;
    };
    return { o, chart, dev, approver, done };
  }

  test("Flux: a PR restores the files delivered for the previous version; CRDs the newer version added stay, and the plan says so", async () => {
    const db = await testDb();
    const { o, dev, approver, done } = await fluxFleet(db);
    const first = await done(1, "0.2.0");
    const second = await done(2, "0.3.0");
    const r1Files = (await getRollout(db, o.id, first)).targets[0]!.files;

    // The release panel / cluster page offer it.
    const rel = (await getCluster(db, o.id, dev.id)).releases.find((r) => r.chart === "widgets")!;
    expect(rel.rollback).toEqual({ available: true, rolloutRef: second, toVersion: "0.2.0", reason: `Roll back to 0.2.0, the version it ran before ${second}` });
    // So does the rollout page.
    expect((await getRollout(db, o.id, second)).rollbackOffer).toMatchObject({ available: true, toVersion: "0.2.0" });

    const plan = await previewRollback(db, o.id, { ref: second });
    expect(plan.kind).toBe("rollback");
    expect(plan.toVersion.version).toBe("0.2.0");
    expect(plan.targets.map((t) => [t.name, t.fromVersion])).toEqual([["dev-a", "0.3.0"]]);
    expect(plan.rollback!.irreversible).toContain("gizmos.example.com: added by 0.3.0; it stays installed with its custom resources (Helm never removes CRDs)");
    expect(plan.rollback!.irreversible.join(" ")).toMatch(/Values 0.2.0 doesn't have stop applying: metrics/);
    expect(plan.rollback!.actions[0]!.action).toMatch(/^Pull request restores the files Charthouse delivered when dev-a last ran 0.2.0 healthy/);
    expect(plan.severity).toBe("warning");
    expect(plan.blockedBy).toEqual([]);

    const { ref } = await createRollback(db, o.id, { ref: second }, o.owner);
    let r = await getRollout(db, o.id, ref);
    expect(r.kind).toBe("rollback");
    expect(r.status).toBe("planned");
    expect(r.rollback).toMatchObject({ rollsBack: second, fromVersion: "0.3.0", toVersion: "0.2.0" });
    expect(r.rollbackPlan[0]!.action).toMatch(/^Not revertable: this rollout is itself a rollback/);
    // Approvals as usual: the drafter can't approve with someone else in the organization.
    await expect(approve(db, o.id, ref, o.owner)).rejects.toThrow(/You drafted this plan/);
    await approve(db, o.id, ref, approver);

    const mainBefore = await gitRepo.rev("main");
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const branch = `charthouse/${ref.toLowerCase()}/wave-1`;
    expect(await gitRepo.rev("main")).toBe(mainBefore);
    // The overlay is the one R-0001 delivered for 0.2.0; the Flux Kustomization keeps applying 0.3.0's CRDs.
    const overlayPath = "clusters/dev-a/widgets/kustomization.yaml";
    expect(await gitRepo.show(branch, overlayPath)).toBe(r1Files.find((f) => f.path === overlayPath)!.content.trimEnd());
    const overlay = (await gitRepo.show(branch, "clusters/dev-a/widgets.flux.yaml"))!;
    expect(await gitRepo.show(branch, overlayPath)).toContain("apps/widgets/0.2.0/release");
    expect(overlay).not.toContain("apps/widgets/0.2.0/crds");
    expect(overlay).toContain("apps/widgets/0.3.0/crds");
    // The 0.3.0 CRDs (gizmos included) are untouched on the branch.
    expect(await gitRepo.show(branch, "apps/widgets/0.3.0/crds/gizmos.example.com.yaml")).toContain("gizmos.example.com");
    r = await getRollout(db, o.id, ref);
    expect(r.targets[0]!.status).toBe("delivered");
    expect(r.targets[0]!.note).toMatch(/restores the files delivered when it last ran 0.2.0 healthy/);

    await gitRepo.merge(branch);
    await report(db, dev.id, [{ chart: "widgets", version: "0.2.0", health: HEALTHY }]);
    r = await getRollout(db, o.id, ref);
    expect(r.status).toBe("done");
    expect(r.events[0]!.message).toBe("Rollback done: every cluster back on widgets 0.2.0");
    // Now the release says it was rolled back, and the done rollout can't be rolled back twice.
    expect((await getCluster(db, o.id, dev.id)).releases[0]!.rollback!.reason).toMatch(/^Already rolled back by R-0003/);
    expect((await getRollout(db, o.id, second)).rollbackOffer).toMatchObject({ available: false, reason: `Already rolled back by ${ref}` });
    await expect(revertWave(db, o.id, gitRepo.deps, ref, 1, o.owner)).rejects.toThrow(/A rollback's waves aren't reverted/);
  });

  test("Argo CD: with no healthy delivery of the previous version on record, the PR re-renders it with today's layers", async () => {
    const db = await testDb();
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    const chart = await authoredChart(db, o.id, "web", [{}, { values: { replicaCount: 3 } }]);
    await publish(db, o.id, fakeOciRegistry(), ...chart.versions.map((v) => v.id));
    const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: gitRepo.url });
    const argo = await cluster(db, o.id, { name: "stg-argo", environment: "staging", driver: "argocd" }, [{ chart: "web", version: "0.1.0" }]);
    await setClusterRepo(db, o.id, argo.id, repo.id);
    const { ref: up } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: {} }, o.owner);
    await approve(db, o.id, up, o.members[0]!);
    await advance(db, o.id, gitRepo.deps, up, o.owner);
    await gitRepo.merge("charthouse/r-0001/wave-1");
    await report(db, argo.id, [{ chart: "web", version: "0.2.0", health: HEALTHY }]);
    const delivered = (await getRollout(db, o.id, up)).targets[0]!.files.find((f) => f.content.includes("kind: Application"))!;
    expect(delivered.content).toContain("0.2.0");

    const plan = await planRollback(db, o.id, { ref: up });
    expect(plan.rollback.actions[0]!.action).toMatch(/^Pull request re-renders 0.1.0 with today's values layers/);
    const { ref } = await createRollback(db, o.id, { ref: up }, o.owner);
    await approve(db, o.id, ref, o.members[0]!);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    const app = (await gitRepo.show(`charthouse/${ref.toLowerCase()}/wave-1`, delivered.path))!;
    expect(app).toContain("kind: Application");
    expect(app).toMatch(/targetRevision: "?0\.1\.0"?/);
    const t = (await getRollout(db, o.id, ref)).targets[0]!;
    expect(t.status).toBe("delivered");
    expect(t.note).toMatch(/re-rendered 0.1.0 with today's values layers/);
  });

  test("solo owner: the rollback goes through the solo-owner approval on GitOps clusters", async () => {
    const db = await testDb();
    const { o, done } = await fluxFleet(db, { solo: true });
    await done(1, "0.2.0");
    const second = await done(2, "0.3.0");
    const { ref } = await createRollback(db, o.id, { ref: second }, o.owner);
    expect((await getRollout(db, o.id, ref)).status).toBe("planned");
    expect(await approve(db, o.id, ref, o.owner)).toMatchObject({ solo: true });
    expect((await getRollout(db, o.id, ref)).status).toBe("approved");
  });

  test("helm: a signed helm rollback to the revision that ran the previous version; without one, helm upgrade back; never a solo approval", async () => {
    const db = await testDb();
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    const chart = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 3 } }]);
    const a = await cluster(db, o.id, { name: "stg-a", environment: "staging", driver: "helm" }, [{ chart: "billing-api", version: "0.1.0", revision: 3 }]);
    const b = await cluster(db, o.id, { name: "stg-b", environment: "staging", driver: "managed" }, [{ chart: "billing-api", version: "0.1.0", revision: 5 }]);
    for (const c of [a, b]) {
      await setOptIn(db, o.id, c.id, { directApply: true }, "Owner", signing);
      await ingestCapabilities(db, c.id, CAPS);
    }
    // stg-a was last healthy on 0.1.0 at Helm revision 3; stg-b's revision was never recorded.
    const release = { namespace: "billing-api", name: "billing-api" };
    await recordLastKnownGood(db, { clusterId: a.id, release, chartId: chart.chartId, chartVersionId: chart.versions[0]!.id, version: "0.1.0", files: [], rolloutId: null, revision: 3 });

    const { ref: up } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { waves: "single" } }, o.owner);
    await approve(db, o.id, up, o.members[0]!);
    await advance(db, o.id, { resolveToken: async () => null, localRoot: null }, up, o.owner);
    for (const c of [a, b]) {
      for (const cmd of (await leaseCommands(db, { clusterId: c.id, organizationId: o.id }, signer, blobs)).commands) await recordResult(db, { clusterId: c.id, organizationId: o.id }, cmd.envelope.id, ok);
    }
    await report(db, a.id, [{ chart: "billing-api", version: "0.2.0", revision: 4, health: HEALTHY }]);
    await report(db, b.id, [{ chart: "billing-api", version: "0.2.0", revision: 6, health: HEALTHY }]);
    expect((await getRollout(db, o.id, up)).status).toBe("done");

    const plan = await planRollback(db, o.id, { ref: up });
    expect(plan.rollback.actions.map((x) => x.action)).toEqual([
      "The agent runs a signed helm rollback to revision 3 (the revision that ran 0.1.0; restores its values as they were). helm rollback doesn't revert CRDs.",
      "The agent runs a signed helm upgrade to 0.1.0 with today's values layers, --skip-crds (no Helm revision on record for 0.1.0). helm rollback doesn't revert CRDs.",
    ]);
    expect(plan.rollback.irreversible).toEqual([]);
    expect(plan.severity).toBe("safe");

    const { ref } = await createRollback(db, o.id, { ref: up }, o.owner);
    // Direct drivers: Charthouse's approval is the only gate, so the drafter never approves alone.
    await expect(approve(db, o.id, ref, o.owner)).rejects.toThrow(/You drafted this plan/);
    await approve(db, o.id, ref, o.members[0]!);
    await advance(db, o.id, { resolveToken: async () => null, localRoot: null }, ref, o.owner);

    const leasedA = await leaseCommands(db, { clusterId: a.id, organizationId: o.id }, signer, blobs);
    expect(leasedA.commands).toHaveLength(1);
    const rb = leasedA.commands[0]!;
    expect(rb.envelope.kind).toBe("helm-rollback");
    expect(rb.envelope.payload).toMatchObject({ release: "billing-api", namespace: "billing-api", revision: 3 });
    expect(verifyCommand(rb, { publicKey: publicKeyFromBase64(signer.publicKey), clusterId: a.id, organizationId: o.id }).ok).toBe(true);
    const leasedB = await leaseCommands(db, { clusterId: b.id, organizationId: o.id }, signer, blobs);
    expect(leasedB.commands.map((c) => [c.envelope.kind, (c.envelope.payload as { version?: string }).version])).toEqual([["helm-upgrade", "0.1.0"]]);

    await recordResult(db, { clusterId: a.id, organizationId: o.id }, rb.envelope.id, ok);
    let r = await getRollout(db, o.id, ref);
    expect(r.targets.find((t) => t.name === "stg-a")!.status).toBe("delivered");
    await recordResult(db, { clusterId: b.id, organizationId: o.id }, leasedB.commands[0]!.envelope.id, ok);
    await report(db, a.id, [{ chart: "billing-api", version: "0.1.0", revision: 5, health: HEALTHY }]);
    await report(db, b.id, [{ chart: "billing-api", version: "0.1.0", revision: 7, health: HEALTHY }]);
    r = await getRollout(db, o.id, ref);
    expect(r.status).toBe("done");
  });

  test("releases Charthouse didn't deliver, in-flight rollouts and clusters outside the rollout are refused, and say why", async () => {
    const db = await testDb();
    const { o, chart, dev, approver } = await fluxFleet(db);
    // dev-a's release came from its repo, not Charthouse.
    expect((await getCluster(db, o.id, dev.id)).releases[0]!.rollback).toMatchObject({ available: false, rolloutRef: null });
    expect((await getCluster(db, o.id, dev.id)).releases[0]!.rollback!.reason).toMatch(/^Delivered from your GitOps repo, not by Charthouse/);

    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: {} }, o.owner);
    await expect(planRollback(db, o.id, { ref })).rejects.toThrow(/Only a done rollout can be rolled back \(R-0001 is planned\)/);
    await approve(db, o.id, ref, approver);
    await advance(db, o.id, gitRepo.deps, ref, o.owner);
    await expect(createRollback(db, o.id, { ref }, o.owner)).rejects.toThrow(/Revert its waves from the rollout page instead/);

    await gitRepo.merge("charthouse/r-0001/wave-1");
    await report(db, dev.id, [{ chart: "widgets", version: "0.2.0", health: HEALTHY }]);
    expect((await getRollout(db, o.id, ref)).status).toBe("done");
    const other = await cluster(db, o.id, { name: "dev-b", environment: "staging" }, [{ chart: "widgets", version: "0.1.0" }]);
    await expect(planRollback(db, o.id, { ref, clusterIds: [other.id] })).rejects.toThrow(/didn't deliver to that cluster/);
    // Changed outside Charthouse since: nothing to roll back.
    await report(db, dev.id, [{ chart: "widgets", version: "0.3.0", health: HEALTHY }]);
    await expect(createRollback(db, o.id, { ref }, o.owner)).rejects.toThrow(/Nothing to roll back: dev-a: runs 0.3.0 now, not 0.2.0/);
  });

  test("another organization's rollout or clusters are NOT_FOUND", async () => {
    const db = await testDb();
    const { o, done } = await fluxFleet(db);
    await done(1, "0.2.0");
    const second = await done(2, "0.3.0");
    const other = await org(db);
    await expect(planRollback(db, other.id, { ref: second })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(createRollback(db, other.id, { ref: second }, other.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const theirs = await cluster(db, other.id, { name: "theirs" }, []);
    await expect(planRollback(db, o.id, { ref: second, clusterIds: [theirs.id] })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
