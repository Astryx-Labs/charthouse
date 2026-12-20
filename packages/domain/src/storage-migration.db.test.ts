/**
 * Storage-version migrations against a real database: a cluster still storing
 * a version the new chart version stops serving becomes a target with a
 * migration step (irreversible, said in the plan); without the cluster's
 * opt-in it is held with a link to enable it; with it, every driver gets a
 * signed migrate-storage command first (direct drivers then apply CRDs and
 * upgrade, GitOps drivers get the change proposed once it's done); progress,
 * continuations, failures and resume, audit, and cross-org NOT_FOUND.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import { generateSigningKey, publicKeyFromBase64, verifyCommand, type MigrateStoragePayload } from "@charthouse/core/commands";
import { STORAGE_MIGRATION_WARNING } from "@charthouse/core/storage-migration";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { ingestReport } from "./clusters";
import { commandSigner, directSettings, ingestCapabilities, leaseCommands, listAudit, MIGRATION_HOLD_REF, recordProgress, recordResult, setOptIn, signingInfo, type AgentIdentity } from "./commands";
import { createRepo, setClusterRepo } from "./gitops";
import { acknowledge, advance, approve, createRollout, deliverAfterMigration, getRollout, previewRollout, redeliver, setPaused } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, cluster, crd, fixtureOrigin, org } from "./testing/fixtures";
import { localGitRepo, type LocalGitRepo } from "./testing/gitops";
import { fakeOciRegistry, publish } from "./testing/registry";

// The GitOps tests drive a real local Git repository.
setDefaultTimeout(30_000);

const signer = commandSigner(generateSigningKey().privateKeyPem);
const signing = signingInfo(signer);
const NO_GITOPS = { resolveToken: async () => null, localRoot: null };
const W = "widgets.example.com";
const CAPS = { commandsEnabled: true, helm: { available: true, version: "v3.22.1" }, applyCrds: true, releases: { allNamespaces: true, namespaces: {} }, secrets: { sopsKey: true, externalSecrets: { allNamespaces: true, namespaces: {} } }, migrateStorage: { crdStatus: true } };
type Driver = "flux" | "argocd" | "helm" | "managed";

const result = (migration: Record<string, unknown> | undefined, over: Record<string, unknown> = {}) => ({
  outcome: "succeeded" as const,
  exitCode: 0,
  message: null,
  stdoutTail: "",
  stderrTail: "",
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  durationMs: 1000,
  ...(migration ? { migration: { crd: W, dryRun: false, total: 42, migrated: 42, gone: 0, failed: 0, cursor: "team-b/w-41", complete: true, trimmed: true, ...migration } } : {}),
  ...over,
});

/** The agent's report: the release, and the CRD as the cluster has it (served v1alpha1 + v1, storage v1, still storing v1alpha1). */
async function reportCrd(db: Db, clusterId: string, stored: string[]) {
  await ingestReport(db, clusterId, {
    agentVersion: "test",
    kubeVersion: "v1.33.5",
    releases: [{ namespace: "billing-api", name: "billing-api", chart: "billing-api", version: "0.1.0", appVersion: null, status: "deployed", revision: 1, managedBy: "flux", updatedAt: new Date().toISOString(), origin: fixtureOrigin({ chart: "billing-api" }) }],
    crds: [{ name: W, group: "example.com", kind: "Widget", scope: "Namespaced", servedVersions: ["v1alpha1", "v1"], storageVersion: "v1", storedVersions: stored, specDigest: "a".repeat(64), objects: 42 }],
  } as Parameters<typeof ingestReport>[2]);
}

/**
 * billing-api 0.1.0 serves widgets v1alpha1 + v1 (stores v1); 0.2.0 serves only v1. One cluster per driver, all on
 * 0.1.0, still storing v1alpha1. With `git`, the versions are published and GitOps clusters are connected to it.
 */
async function setup(db: Db, drivers: Driver[] = ["helm"], git?: LocalGitRepo) {
  const o = await org(db, { members: [{ name: "Alice", role: "admin" }, { name: "Bob", role: "member" }] });
  const chart = await authoredChart(db, o.id, "billing-api", [{ files: { "crds/widgets.yaml": crd(W, { versions: ["v1alpha1", "v1"], storage: "v1" }) } }, { files: { "crds/widgets.yaml": crd(W, { versions: ["v1"] }) } }]);
  const repo = git ? await createRepo(db, o.id, { name: "infra", provider: "local", url: git.url }) : null;
  if (git) await publish(db, o.id, fakeOciRegistry(), chart.versions[0]!.id, chart.versions[1]!.id);
  const ids: Record<string, { id: string; agent: AgentIdentity }> = {};
  for (const d of drivers) {
    const { id } = await cluster(db, o.id, { name: `stg-${d}`, environment: "staging", driver: d }, [{ chart: "billing-api", version: "0.1.0" }]);
    await reportCrd(db, id, ["v1alpha1", "v1"]);
    if (repo && (d === "flux" || d === "argocd")) await setClusterRepo(db, o.id, id, repo.id);
    ids[d] = { id, agent: { clusterId: id, organizationId: o.id } };
  }
  const deps = git?.deps ?? NO_GITOPS;
  const input = { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["staging"], waves: "single" as const } };
  const start = async () => {
    const { ref } = await createRollout(db, o.id, input, o.owner);
    await acknowledge(db, o.id, ref, o.members[0]!);
    for (const m of o.members) await approve(db, o.id, ref, m);
    await advance(db, o.id, deps, ref, o.owner);
    return ref;
  };
  const optIn = async (d: Driver, v: { directApply?: boolean; applyCrds?: boolean; migrateStorage?: boolean }) => {
    await setOptIn(db, o.id, ids[d]!.id, v, "Owner", signing);
    await ingestCapabilities(db, ids[d]!.id, CAPS);
  };
  const target = async (ref: string, d: Driver) => (await getRollout(db, o.id, ref)).targets.find((t) => t.name === `stg-${d}`)!;
  return { o, chart, ids, input, deps, start, optIn, target };
}

const verified = (lease: Awaited<ReturnType<typeof leaseCommands>>, agent: AgentIdentity) =>
  lease.commands.map((s) => {
    const v = verifyCommand(s, { publicKey: publicKeyFromBase64(signer.publicKey), clusterId: agent.clusterId, organizationId: agent.organizationId });
    if (!v.ok) throw new Error(v.reason);
    return v.envelope;
  });

describe.skipIf(!hasTestDb)("storage-version migrations (database)", () => {
  let git: LocalGitRepo | null = null;
  beforeEach(async () => {
    await resetDb(await testDb());
  });
  afterEach(() => {
    git?.cleanup();
    git = null;
  });

  test("the plan makes the cluster a target with a migration step and says it can't be undone", async () => {
    const db = await testDb();
    const { o, input } = await setup(db, ["helm", "flux"]);
    const plan = await previewRollout(db, o.id, input);
    expect(plan.excluded.filter((e) => e.blocked)).toEqual([]);
    expect(plan.targets.map((t) => t.migrations)).toEqual([
      [{ crd: W, from: ["v1", "v1alpha1"], to: "v1", group: "example.com", resource: "widgets", scope: "Namespaced", objects: 42 }],
      [{ crd: W, from: ["v1", "v1alpha1"], to: "v1", group: "example.com", resource: "widgets", scope: "Namespaced", objects: 42 }],
    ]);
    expect(plan.notes.join(" ")).toContain(STORAGE_MIGRATION_WARNING);
    expect(plan.notes.join(" ")).toMatch(/"Storage-version migrations" is off for stg-flux, stg-helm/);
    // Dropping a served version is breaking: two approvers and an acknowledgement, as usual.
    expect(plan.severity).toBe("breaking");
    expect(plan.approvalsRequired).toBe(2);
  });

  test("a cluster whose live storage version the target doesn't serve stays held with the safe path", async () => {
    const db = await testDb();
    const { o, ids, input } = await setup(db);
    await ingestReport(db, ids.helm!.id, {
      agentVersion: "test",
      kubeVersion: "v1.33.5",
      releases: [{ namespace: "billing-api", name: "billing-api", chart: "billing-api", version: "0.1.0", appVersion: null, status: "deployed", revision: 1, managedBy: "flux", updatedAt: new Date().toISOString(), origin: fixtureOrigin({ chart: "billing-api" }) }],
      crds: [{ name: W, group: "example.com", kind: "Widget", scope: "Namespaced", servedVersions: ["v1alpha1"], storageVersion: "v1alpha1", storedVersions: ["v1alpha1"], specDigest: "b".repeat(64) }],
    } as Parameters<typeof ingestReport>[2]);
    const plan = await previewRollout(db, o.id, input);
    expect(plan.targets).toEqual([]);
    expect(plan.excluded[0]).toMatchObject({ blocked: true, reason: expect.stringContaining("still stores widgets.example.com v1alpha1") });
  });

  test("without the opt-in the target is held with a link to the cluster's Settings, and nothing is queued", async () => {
    const db = await testDb();
    git = await localGitRepo();
    const { ids, start, optIn, target } = await setup(db, ["helm", "flux"], git);
    await optIn("helm", { directApply: true, applyCrds: true });
    const ref = await start();
    for (const d of ["helm", "flux"] as const) {
      const t = await target(ref, d);
      expect(t.status).toBe("held");
      expect(t.deliveryRef).toBe(MIGRATION_HOLD_REF);
      expect(t.note).toContain(`"Storage-version migrations" is off`);
      expect(t.note).toContain(`/fleet/${ids[d]!.id}?tab=settings`);
      expect(t.migrations?.[0]).toMatchObject({ crd: W, status: "held", runs: 0 });
      expect((await leaseCommands(db, ids[d]!.agent, signer, blobs)).commands).toEqual([]);
    }
  });

  for (const d of ["helm", "managed"] as const) {
    test(`${d}: migrate-storage first, then the CRD apply and the release, each signed; progress shows live`, async () => {
      const db = await testDb();
      const { o, ids, start, optIn, target } = await setup(db, [d]);
      await optIn(d, { directApply: true, applyCrds: true, migrateStorage: true });
      const ref = await start();
      const t = await target(ref, d);
      expect(t.status).toBe("pending");
      expect(t.note).toContain("can't be undone safely, helm rollback won't revert it");
      expect(t.commands?.map((c) => c.kind).reverse()).toEqual(["migrate-storage", "apply-crds", "helm-upgrade"]);

      // Only the migration is leasable: the CRD apply (which stops serving v1alpha1) waits for it.
      const agent = ids[d]!.agent;
      const [e] = verified(await leaseCommands(db, agent, signer, blobs), agent);
      expect(e!.kind).toBe("migrate-storage");
      expect(e!.payload as MigrateStoragePayload).toMatchObject({ crd: W, group: "example.com", resource: "widgets", storageVersion: "v1", dropVersions: ["v1alpha1"], resumeAfter: null, dryRun: false });

      await recordProgress(db, agent, e!.id, { crd: W, dryRun: false, total: 42, migrated: 17, gone: 0, failed: 0, cursor: "team-a/w-16", complete: false, trimmed: false });
      expect((await target(ref, d)).migrations?.[0]).toMatchObject({ status: "running", progress: { migrated: 17, total: 42 }, runs: 1 });
      await expect(recordProgress(db, agent, e!.id, { crd: "gadgets.example.com", dryRun: false, total: 1, migrated: 1, gone: 0, failed: 0, cursor: null, complete: false, trimmed: false })).rejects.toThrow(/migrates widgets.example.com/);

      const out = await recordResult(db, agent, e!.id, result({}));
      expect(out.followUp).toBeNull();
      expect((await target(ref, d)).migrations?.[0]).toMatchObject({ status: "done", progress: { migrated: 42, trimmed: true } });
      const next = verified(await leaseCommands(db, agent, signer, blobs), agent);
      expect(next.map((x) => x.kind)).toEqual(["apply-crds"]);

      const actions = (await listAudit(db, o.id, ids[d]!.id)).filter((a) => a.commandId === e!.id).map((a) => a.action).reverse();
      expect(actions).toEqual(["queued", "leased", "succeeded"]);
      const optInAudit = (await listAudit(db, o.id, ids[d]!.id)).find((a) => a.action === "opt_in" && a.message.includes("storage-version migrations"));
      expect(optInAudit?.message).toContain("trim CRD status.storedVersions");
    });
  }

  for (const d of ["flux", "argocd"] as const) {
    test(`${d}: the agent migrates first (no direct apply needed), then the change goes to Git`, async () => {
      const db = await testDb();
      git = await localGitRepo();
      const { o, ids, deps, start, optIn, target } = await setup(db, [d], git);
      await optIn(d, { migrateStorage: true });
      const ref = await start();
      const t = await target(ref, d);
      expect(t.status).toBe("pending");
      expect(t.deliveryRef).toMatch(/^command:/);
      expect(t.note).toContain("the change is proposed in Git once the migration is done");
      expect(t.commands?.map((c) => c.kind)).toEqual(["migrate-storage"]);
      expect(await git.rev(`charthouse/${ref.toLowerCase()}/wave-1`)).toBeNull();

      const agent = ids[d]!.agent;
      const [e] = verified(await leaseCommands(db, agent, signer, blobs), agent);
      expect(e!.kind).toBe("migrate-storage");
      const out = await recordResult(db, agent, e!.id, result({}));
      expect(out.followUp).toEqual({ rolloutId: expect.any(String), targetId: t.id });
      // Now the change goes to Git through the normal GitOps delivery (a charthouse/ branch, never the base branch).
      expect(await deliverAfterMigration(db, deps, out.followUp!)).toBe(true);
      const after = await target(ref, d);
      expect(after.status).toBe("delivered");
      expect(after.deliveryRef).toBe(`infra:charthouse/${ref.toLowerCase()}/wave-1`);
      expect(await git.rev(`charthouse/${ref.toLowerCase()}/wave-1`)).not.toBeNull();
      expect(after.migrations?.[0]?.status).toBe("done");
      // Re-delivering doesn't migrate again.
      await redeliver(db, o.id, deps, ref, o.owner);
      expect((await target(ref, d)).commands?.filter((c) => c.kind === "migrate-storage")).toHaveLength(1);
    });
  }

  test("a run that hits its time budget is continued from its cursor; what waited on it waits on the continuation", async () => {
    const db = await testDb();
    const { ids, start, optIn, target } = await setup(db);
    await optIn("helm", { directApply: true, applyCrds: true, migrateStorage: true });
    const ref = await start();
    const agent = ids.helm!.agent;
    const [first] = verified(await leaseCommands(db, agent, signer, blobs), agent);
    await recordResult(db, agent, first!.id, result({ migrated: 20, cursor: "team-a/w-19", complete: false, trimmed: false }));
    const [second] = verified(await leaseCommands(db, agent, signer, blobs), agent);
    expect(second!.kind).toBe("migrate-storage");
    expect((second!.payload as MigrateStoragePayload).resumeAfter).toBe("team-a/w-19");
    expect((await target(ref, "helm")).note).toContain("run 2 continues after team-a/w-19");
    await recordResult(db, agent, second!.id, result({}));
    expect(verified(await leaseCommands(db, agent, signer, blobs), agent).map((x) => x.kind)).toEqual(["apply-crds"]);
  });

  test("a failed run fails the target and cancels the upgrade; re-delivering resumes after the cursor", async () => {
    const db = await testDb();
    const { o, ids, start, optIn, target } = await setup(db);
    await optIn("helm", { directApply: true, applyCrds: true, migrateStorage: true });
    const ref = await start();
    const agent = ids.helm!.agent;
    const [e] = verified(await leaseCommands(db, agent, signer, blobs), agent);
    await recordResult(db, agent, e!.id, result({ migrated: 8, failed: 1, cursor: "team-a/w-07", complete: false, trimmed: false }, { outcome: "failed", exitCode: 1, message: "team-a/w-08: admission webhook denied" }));
    const t = await target(ref, "helm");
    expect(t.status).toBe("failed");
    expect(t.note).toContain("status.storedVersions is untouched");
    expect(t.commands?.filter((c) => c.status === "cancelled").map((c) => c.kind).sort()).toEqual(["apply-crds", "helm-upgrade"]);
    expect(t.migrations?.[0]?.status).toBe("failed");

    // The failure budget paused the rollout; resume, then re-deliver.
    await setPaused(db, o.id, ref, false, o.owner);
    await redeliver(db, o.id, NO_GITOPS, ref, o.owner);
    const [again] = verified(await leaseCommands(db, agent, signer, blobs), agent);
    expect(again!.kind).toBe("migrate-storage");
    expect((again!.payload as MigrateStoragePayload).resumeAfter).toBe("team-a/w-07");
  });

  test("turning the opt-in off cancels queued migrations and what waits on them", async () => {
    const db = await testDb();
    const { o, ids, start, optIn, target } = await setup(db);
    await optIn("helm", { directApply: true, applyCrds: true, migrateStorage: true });
    const ref = await start();
    await setOptIn(db, o.id, ids.helm!.id, { migrateStorage: false }, "Owner", signing);
    expect((await target(ref, "helm")).commands?.every((c) => c.status === "cancelled")).toBe(true);
    expect((await leaseCommands(db, ids.helm!.agent, signer, blobs)).commands).toEqual([]);
  });

  test("the opt-in works on GitOps clusters (direct apply still doesn't), shows in settings, and warns about agent RBAC", async () => {
    const db = await testDb();
    const { o, ids } = await setup(db, ["flux"]);
    const s = await setOptIn(db, o.id, ids.flux!.id, { migrateStorage: true }, "Owner", signing);
    expect(s.migrateStorage).toMatchObject({ on: true, by: "Owner" });
    expect(s.eligible).toBe(false);
    await expect(setOptIn(db, o.id, ids.flux!.id, { directApply: true }, "Owner", signing)).rejects.toThrow(/delivers through Flux/);
    await ingestCapabilities(db, ids.flux!.id, { ...CAPS, migrateStorage: { crdStatus: false } });
    expect((await directSettings(db, o.id, ids.flux!.id, signing)).warnings.join(" ")).toContain("rbac-storage-migration.yaml");
  });

  test("another organization's cluster or command is NOT_FOUND", async () => {
    const db = await testDb();
    const { ids, start, optIn } = await setup(db);
    const other = await org(db);
    await expect(setOptIn(db, other.id, ids.helm!.id, { migrateStorage: true }, "Mallory", signing)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(directSettings(db, other.id, ids.helm!.id, signing)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await optIn("helm", { directApply: true, applyCrds: true, migrateStorage: true });
    await start();
    const [e] = verified(await leaseCommands(db, ids.helm!.agent, signer, blobs), ids.helm!.agent);
    const { id: foreignCluster } = await cluster(db, other.id, { name: "foreign", driver: "helm" });
    const foreign = { clusterId: foreignCluster, organizationId: other.id };
    const p = { crd: W, dryRun: false, total: 1, migrated: 1, gone: 0, failed: 0, cursor: null, complete: false, trimmed: false };
    await expect(recordProgress(db, foreign, e!.id, p)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(recordResult(db, foreign, e!.id, result({}))).rejects.toMatchObject({ code: "NOT_FOUND" });
    const [row] = await db.select({ status: schema.agentCommands.status }).from(schema.agentCommands).where(eq(schema.agentCommands.id, e!.id));
    expect(row!.status).toBe("leased");
  });
});
