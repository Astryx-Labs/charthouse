/**
 * Direct delivery against a real database: opt-ins, holds with precise
 * reasons, queue → lease (signed, once) → result updating the rollout target,
 * CRDs before the release, the failure budget, archives, reverts and audit.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { generateSigningKey, publicKeyFromBase64, verifyCommand, type SignedCommand } from "@charthouse/core/commands";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { commandArchive, commandSigner, directSettings, ingestCapabilities, leaseCommands, listAudit, listCommands, recordResult, setOptIn, signingInfo, type AgentIdentity } from "./commands";
import { advance, approve, createRollout, getRollout, redeliver, revertWave, setPaused } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, cluster, crd, HEALTHY, org, report } from "./testing/fixtures";

const signer = commandSigner(generateSigningKey().privateKeyPem);
const signing = signingInfo(signer);
const NO_GITOPS = { resolveToken: async () => null, localRoot: null };
const CAPS = { commandsEnabled: true, helm: { available: true, version: "v3.22.1" }, applyCrds: true, releases: { allNamespaces: true, namespaces: {} } };
const ok = (over: Partial<Parameters<typeof recordResult>[3]> = {}) => ({ outcome: "succeeded" as const, exitCode: 0, message: null, stdoutTail: "Release upgraded", stderrTail: "", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), durationMs: 1200, ...over });

/** An org, billing-api 0.1.0 → 0.2.0 (0.2.0 optionally ships a CRD), and helm clusters on 0.1.0 in staging. */
async function setup(db: Db, opts: { crds?: boolean; clusters?: string[] } = {}) {
  const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
  const chart = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 3 }, files: opts.crds ? { "crds/widgets.yaml": crd("widgets.example.com") } : {} }]);
  const ids: Record<string, { id: string; agent: AgentIdentity }> = {};
  for (const name of opts.clusters ?? ["stg-helm"]) {
    const { id } = await cluster(db, o.id, { name, environment: "staging", driver: "helm" }, [{ chart: "billing-api", version: "0.1.0" }]);
    ids[name] = { id, agent: { clusterId: id, organizationId: o.id } };
  }
  const start = async () => {
    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["staging"], waves: "single" } }, o.owner);
    await approve(db, o.id, ref, o.members[0]!);
    await advance(db, o.id, NO_GITOPS, ref, o.owner);
    return ref;
  };
  const optIn = async (name: string, v: { directApply?: boolean; applyCrds?: boolean }, caps: Partial<typeof CAPS> = {}) => {
    await setOptIn(db, o.id, ids[name]!.id, v, "Owner", signing);
    await ingestCapabilities(db, ids[name]!.id, { ...CAPS, ...caps });
  };
  const target = async (ref: string, name: string) => (await getRollout(db, o.id, ref)).targets.find((t) => t.name === name)!;
  return { o, chart, ids, start, optIn, target };
}

const verify = (s: SignedCommand, agent: AgentIdentity) => verifyCommand(s, { publicKey: publicKeyFromBase64(signer.publicKey), clusterId: agent.clusterId, organizationId: agent.organizationId });

describe.skipIf(!hasTestDb)("direct delivery (database)", () => {
  beforeEach(async () => {
    await resetDb(await testDb());
  });

  test("without the direct apply opt-in the target is held with the reason, and nothing is queued", async () => {
    const db = await testDb();
    const { o, ids, start, target } = await setup(db);
    const ref = await start();
    const t = await target(ref, "stg-helm");
    expect(t.status).toBe("held");
    expect(t.note).toMatch(/Direct apply is off for stg-helm/);
    expect((await leaseCommands(db, ids["stg-helm"]!.agent, signer, blobs)).commands).toEqual([]);
    expect(await listCommands(db, o.id, { clusterId: ids["stg-helm"]!.id })).toEqual([]);
  });

  test("opted in, but the agent never reported its capabilities: held, and the settings warn", async () => {
    const db = await testDb();
    const { o, ids, start, target } = await setup(db);
    await setOptIn(db, o.id, ids["stg-helm"]!.id, { directApply: true }, "Owner", signing);
    const ref = await start();
    expect((await target(ref, "stg-helm")).note).toMatch(/hasn't reported what it can do/);
    const s = await directSettings(db, o.id, ids["stg-helm"]!.id, signing);
    expect(s.directApply.on).toBe(true);
    expect(s.directApply.by).toBe("Owner");
    expect(s.warnings.join(" ")).toMatch(/hasn't reported/);
  });

  test("queue → lease (signed, once) → result: the target is delivered, then healthy from the agent's report", async () => {
    const db = await testDb();
    const { o, ids, start, optIn, target } = await setup(db);
    await optIn("stg-helm", { directApply: true });
    const ref = await start();
    const queued = await target(ref, "stg-helm");
    expect(queued.status).toBe("pending");
    expect(queued.commands?.map((c) => [c.kind, c.status])).toEqual([["helm-upgrade", "queued"]]);

    const agent = ids["stg-helm"]!.agent;
    const lease = await leaseCommands(db, agent, signer, blobs);
    expect(lease.clusterId).toBe(agent.clusterId);
    expect(lease.commands).toHaveLength(1);
    const v = verify(lease.commands[0]!, agent);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const e = v.envelope;
    expect(e.kind).toBe("helm-upgrade");
    const payload = e.payload as { release: string; namespace: string; version: string; valuesYaml: string; chart: { archivePath?: string; sha256?: string | null } };
    expect(payload).toMatchObject({ release: "billing-api", namespace: "billing-api", version: "0.2.0" });
    expect(payload.valuesYaml).toContain("replicaCount: 3");
    expect(payload.chart.archivePath).toBe(`/api/agent/commands/${e.id}/archive`);
    expect(Date.parse(e.expiresAt) - Date.parse(e.issuedAt)).toBeLessThanOrEqual(15 * 60_000);
    // Never leased twice.
    expect((await leaseCommands(db, agent, signer, blobs)).commands).toEqual([]);

    // The archive is served to this agent while the lease lasts, matching the signed digest when it's the original.
    const archive = await commandArchive(db, agent, blobs, e.id);
    expect(archive.bytes.byteLength).toBeGreaterThan(0);
    if (payload.chart.sha256) expect(new Bun.CryptoHasher("sha256").update(archive.bytes).digest("hex")).toBe(payload.chart.sha256);

    await recordResult(db, agent, e.id, ok());
    const delivered = await target(ref, "stg-helm");
    expect(delivered.status).toBe("delivered");
    expect(delivered.deliveryRef).toBe(`command:${e.id}`);
    expect(delivered.commands?.[0]?.result?.stdoutTail).toBe("Release upgraded");
    // The same result again is accepted (a retried POST); a different one isn't.
    expect((await recordResult(db, agent, e.id, ok())).duplicate).toBe(true);
    await expect(recordResult(db, agent, e.id, ok({ outcome: "failed", exitCode: 1 }))).rejects.toThrow(/Command is succeeded/);
    await expect(commandArchive(db, agent, blobs, e.id)).rejects.toThrow(/Command is succeeded/);

    await report(db, ids["stg-helm"]!.id, [{ chart: "billing-api", version: "0.2.0", health: HEALTHY }]);
    expect((await target(ref, "stg-helm")).status).toBe("healthy");

    const actions = (await listAudit(db, o.id, ids["stg-helm"]!.id)).map((a) => a.action).reverse();
    expect(actions).toEqual(["opt_in", "queued", "leased", "succeeded"]);
    const events = (await getRollout(db, o.id, ref)).events.map((x) => x.message);
    expect(events.some((m) => /queued helm-upgrade billing-api 0.2.0/.test(m))).toBe(true);
    expect(events.some((m) => /helm upgrade billing-api\/billing-api to billing-api 0.2.0 succeeded/.test(m))).toBe(true);
  });

  test("a version with CRDs is held when the CRD opt-in is off", async () => {
    const db = await testDb();
    const { start, optIn, target } = await setup(db, { crds: true });
    await optIn("stg-helm", { directApply: true });
    const ref = await start();
    const t = await target(ref, "stg-helm");
    expect(t.status).toBe("held");
    expect(t.note).toMatch(/ships 1 CRD and "Apply CRDs" is off/);
  });

  test("CRD opt-in on but the agent lacks RBAC: held, and the settings say so", async () => {
    const db = await testDb();
    const { o, ids, start, optIn, target } = await setup(db, { crds: true });
    await optIn("stg-helm", { directApply: true, applyCrds: true }, { applyCrds: false });
    const ref = await start();
    expect((await target(ref, "stg-helm")).note).toMatch(/lacks RBAC to patch customresourcedefinitions/);
    expect((await directSettings(db, o.id, ids["stg-helm"]!.id, signing)).warnings.join(" ")).toMatch(/Opted in, but the agent lacks RBAC/);
  });

  test("with the CRD opt-in, apply-crds runs first; helm-upgrade is leased only after it succeeded", async () => {
    const db = await testDb();
    const { ids, start, optIn, target } = await setup(db, { crds: true });
    await optIn("stg-helm", { directApply: true, applyCrds: true });
    const ref = await start();
    const agent = ids["stg-helm"]!.agent;
    const first = await leaseCommands(db, agent, signer, blobs);
    expect(first.commands.map((c) => c.envelope.kind)).toEqual(["apply-crds"]);
    expect(first.pending).toBe(1);
    const crds = (first.commands[0]!.envelope.payload as { crds: { name: string; manifest: string }[] }).crds;
    expect(crds.map((c) => c.name)).toEqual(["widgets.example.com"]);
    expect((await leaseCommands(db, agent, signer, blobs)).commands).toEqual([]);
    await recordResult(db, agent, first.commands[0]!.envelope.id, ok({ stdoutTail: "widgets.example.com serverside-applied" }));
    expect((await target(ref, "stg-helm")).note).toMatch(/CRDs applied/);
    const second = await leaseCommands(db, agent, signer, blobs);
    expect(second.commands.map((c) => c.envelope.kind)).toEqual(["helm-upgrade"]);
  });

  test("a failed apply-crds cancels the upgrade, fails the target, and the failure budget pauses the rollout", async () => {
    const db = await testDb();
    const { o, ids, start, optIn, target } = await setup(db, { crds: true, clusters: ["stg-helm", "stg-helm-b"] });
    await optIn("stg-helm", { directApply: true, applyCrds: true });
    const ref = await start();
    const agent = ids["stg-helm"]!.agent;
    const [cmd] = (await leaseCommands(db, agent, signer, blobs)).commands;
    await recordResult(db, agent, cmd!.envelope.id, ok({ outcome: "failed", exitCode: 1, message: "widgets.example.com: 409 conflict", stderrTail: "conflict with helm" }));
    const r = await getRollout(db, o.id, ref);
    const t = r.targets.find((x) => x.name === "stg-helm")!;
    expect(t.status).toBe("failed");
    expect(t.note).toMatch(/apply-crds failed on stg-helm/);
    expect(t.commands?.map((c) => [c.kind, c.status])).toEqual([
      ["helm-upgrade", "cancelled"],
      ["apply-crds", "failed"],
    ]);
    expect(r.status).toBe("paused");
    expect(r.events.some((e) => /Paused automatically/.test(e.message))).toBe(true);
    // Paused: nothing else is handed out for this rollout.
    expect((await leaseCommands(db, agent, signer, blobs)).commands).toEqual([]);
    expect((await target(ref, "stg-helm-b")).note).toMatch(/Direct apply is off/);
  });

  test("a rejected command (the agent refused it) fails the target with the agent's reason", async () => {
    const db = await testDb();
    const { ids, start, optIn, target } = await setup(db);
    await optIn("stg-helm", { directApply: true });
    const ref = await start();
    const agent = ids["stg-helm"]!.agent;
    const [cmd] = (await leaseCommands(db, agent, signer, blobs)).commands;
    await recordResult(db, agent, cmd!.envelope.id, ok({ outcome: "rejected", exitCode: null, message: "command expired" }));
    const t = await target(ref, "stg-helm");
    expect(t.status).toBe("failed");
    expect(t.note).toMatch(/the agent refused it: command expired/);
  });

  test("another cluster's agent can't lease, fetch or answer this cluster's commands", async () => {
    const db = await testDb();
    const { ids, start, optIn } = await setup(db, { clusters: ["stg-helm", "stg-other"] });
    await optIn("stg-helm", { directApply: true });
    await start();
    const other = ids["stg-other"]!.agent;
    expect((await leaseCommands(db, other, signer, blobs)).commands).toEqual([]);
    const [cmd] = (await leaseCommands(db, ids["stg-helm"]!.agent, signer, blobs)).commands;
    await expect(recordResult(db, other, cmd!.envelope.id, ok())).rejects.toThrow(/not found/);
    await expect(commandArchive(db, other, blobs, cmd!.envelope.id)).rejects.toThrow(/No archive/);
    // And the envelope doesn't verify for the other cluster.
    expect(verify(cmd!, other)).toEqual({ ok: false, reason: "command is for another cluster" });
  });

  test("a paused rollout's queued commands wait; resuming hands them out", async () => {
    const db = await testDb();
    const { o, ids, start, optIn } = await setup(db);
    await optIn("stg-helm", { directApply: true });
    const ref = await start();
    await setPaused(db, o.id, ref, true, o.owner);
    expect((await leaseCommands(db, ids["stg-helm"]!.agent, signer, blobs)).commands).toEqual([]);
    await setPaused(db, o.id, ref, false, o.owner);
    expect((await leaseCommands(db, ids["stg-helm"]!.agent, signer, blobs)).commands).toHaveLength(1);
  });

  test("leased with no result past the deadline: expired, the target fails", async () => {
    const db = await testDb();
    const { ids, start, optIn, target } = await setup(db, { clusters: ["stg-helm", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"] });
    await optIn("stg-helm", { directApply: true });
    const ref = await start();
    const agent = ids["stg-helm"]!.agent;
    const [cmd] = (await leaseCommands(db, agent, signer, blobs)).commands;
    await db.update(schema.agentCommands).set({ leaseExpiresAt: new Date(Date.now() - 1000) }).where(eq(schema.agentCommands.id, cmd!.envelope.id));
    const t = await target(ref, "stg-helm");
    expect(t.status).toBe("failed");
    expect(t.note).toMatch(/never reported a result/);
    expect(t.commands?.[0]?.status).toBe("expired");
  });

  test("turning direct apply off cancels what's queued; re-delivery replaces queued commands", async () => {
    const db = await testDb();
    const { o, ids, start, optIn, target } = await setup(db);
    await optIn("stg-helm", { directApply: true });
    const ref = await start();
    await redeliver(db, o.id, NO_GITOPS, ref, o.owner);
    const statuses = (await target(ref, "stg-helm")).commands?.map((c) => c.status);
    expect(statuses).toEqual(["queued", "cancelled"]);
    await setOptIn(db, o.id, ids["stg-helm"]!.id, { directApply: false }, "Owner", signing);
    expect((await target(ref, "stg-helm")).commands?.map((c) => c.status)).toEqual(["cancelled", "cancelled"]);
    const audit = (await listAudit(db, o.id, ids["stg-helm"]!.id)).map((a) => a.action);
    expect(audit).toContain("opt_out");
    expect(audit.filter((a) => a === "cancelled")).toHaveLength(2);
  });

  test("opt-ins are for helm / managed clusters only", async () => {
    const db = await testDb();
    const o = await org(db);
    const { id } = await cluster(db, o.id, { name: "flux-a", driver: "flux" });
    await expect(setOptIn(db, o.id, id, { directApply: true }, "Owner", signing)).rejects.toThrow(/changes go through Git/);
    expect((await directSettings(db, o.id, id, signing)).eligible).toBe(false);
    // Another organization's cluster is invisible.
    const other = await org(db);
    await expect(directSettings(db, other.id, id, signing)).rejects.toThrow(/Cluster not found/);
  });

  test("reverting a direct wave queues helm upgrade back to the earlier version, never CRDs", async () => {
    const db = await testDb();
    const { o, ids, start, optIn, target } = await setup(db, { crds: true });
    await optIn("stg-helm", { directApply: true, applyCrds: true });
    const ref = await start();
    const agent = ids["stg-helm"]!.agent;
    for (const _ of [1, 2]) {
      const [cmd] = (await leaseCommands(db, agent, signer, blobs)).commands;
      await recordResult(db, agent, cmd!.envelope.id, ok());
    }
    expect((await target(ref, "stg-helm")).status).toBe("delivered");
    await revertWave(db, o.id, NO_GITOPS, ref, 1, o.owner);
    const t = await target(ref, "stg-helm");
    expect(t.note).toMatch(/Revert queued for the agent/);
    const revert = t.commands?.find((c) => c.purpose === "revert");
    expect(revert?.kind).toBe("helm-upgrade");
    expect(revert?.summary).toMatch(/back to billing-api 0.1.0/);
    const lease = await leaseCommands(db, agent, signer, blobs);
    // Only the release goes back: no apply-crds for a revert.
    expect(lease.commands.map((c) => [c.envelope.kind, (c.envelope.payload as { version: string }).version])).toEqual([["helm-upgrade", "0.1.0"]]);
    await recordResult(db, agent, lease.commands[0]!.envelope.id, ok());
    expect((await target(ref, "stg-helm")).note).toMatch(/Reverted by the agent/);
  });

  test("reverting a wave whose direct target never got anything only cancels its queued commands", async () => {
    const db = await testDb();
    const { o, start, optIn, target } = await setup(db);
    await optIn("stg-helm", { directApply: true });
    const ref = await start();
    await revertWave(db, o.id, NO_GITOPS, ref, 1, o.owner);
    const t = await target(ref, "stg-helm");
    expect(t.note).toMatch(/nothing was delivered/);
    expect(t.commands?.map((c) => [c.purpose, c.status])).toEqual([["deliver", "cancelled"]]);
  });
});
