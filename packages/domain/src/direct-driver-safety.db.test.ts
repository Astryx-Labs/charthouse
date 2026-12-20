/**
 * Direct-driver safety (helm, managed: Charthouse's RBAC and approvals are the only gate, AGENTS.md):
 * - the approval floor: never fewer than one approval with a direct target, even where the environment asks for none;
 * - auto-start never starts a direct plan no person approved;
 * - held targets block the wave gate until a person skips them ("done with skipped clusters");
 * - without a command signing key, direct deliveries are held, never queued;
 * - single-operator mode: the rules for turning it on, and the confirmation every self-approval needs.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { DIRECT_APPROVAL_NOTE } from "@charthouse/core/rollout";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import { autoAdvanceTick, setRolloutAutomation } from "./automation";
import { generateSigningKey, publicKeyFromBase64, verifyCommand } from "@charthouse/core/commands";

import { commandSigner, ingestCapabilities, leaseCommands, recordResult, setOptIn, setSigningAvailability, SIGNING_KEY_HOLD } from "./commands";
import { advance, approve, createRollout, getRollout, previewRollout, skipHeld } from "./rollouts";
import { getSingleOperator, setSingleOperator, turnOffForNewMember } from "./single-operator";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, blobs, cluster, org, report, updateStage } from "./testing/fixtures";
import { fakeOciRegistry, publish } from "./testing/registry";

const NO_GITOPS = { resolveToken: async () => null, localRoot: null };
const SIGNING = { enabled: true, publicKey: "x", keyId: "k" };
const signer = commandSigner(generateSigningKey().privateKeyPem);

/** The cluster's agent leases its commands, runs them (succeeded), and reports billing-api 0.2.0. */
async function agentUpgrades(db: Db, orgId: string, clusterId: string) {
  const agent = { clusterId, organizationId: orgId };
  for (;;) {
    const lease = await leaseCommands(db, agent, signer, blobs);
    if (!lease.commands.length) break;
    for (const c of lease.commands) {
      const v = verifyCommand(c, { publicKey: publicKeyFromBase64(signer.publicKey), clusterId, organizationId: orgId });
      if (!v.ok) throw new Error("bad signature");
      const now = new Date().toISOString();
      await recordResult(db, agent, v.envelope.id, { outcome: "succeeded", exitCode: 0, message: "ok", stdoutTail: "", stderrTail: "", startedAt: now, finishedAt: now, durationMs: 1 });
    }
  }
  await report(db, clusterId, [{ chart: "billing-api", version: "0.2.0" }]);
}

const READY = { commandsEnabled: true, helm: { available: true, version: "v3.22.1" }, applyCrds: false, releases: { allNamespaces: true, namespaces: {} } };

/** billing-api 0.1.0 → 0.2.0 published; dev clusters (the default pipeline's dev stage asks for no approval). */
async function setup(db: Db, clusters: { name: string; driver: "flux" | "helm" | "managed"; ready?: boolean }[], members: { name: string; role: "owner" | "admin" | "member" }[] = [{ name: "Alice", role: "admin" }]) {
  const o = await org(db, { members });
  const chart = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 3 } }]);
  await publish(db, o.id, fakeOciRegistry(), chart.versions[0]!.id, chart.versions[1]!.id);
  const ids: Record<string, string> = {};
  for (const c of clusters) {
    const { id } = await cluster(db, o.id, { name: c.name, environment: "dev", driver: c.driver }, [{ chart: "billing-api", version: "0.1.0" }]);
    if (c.ready) {
      await setOptIn(db, o.id, id, { directApply: true }, o.owner.name, SIGNING);
      await ingestCapabilities(db, id, READY);
    }
    ids[c.name] = id;
  }
  // No bake time, so waves follow each other in the test; the dev stage still asks for no approval.
  if (clusters.length) await updateStage(db, o.id, "dev", { bakeMinutes: 0 }, o.owner);
  const plan = (waves: "single" | "each" = "single", only?: string[]) =>
    createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: only ? { clusterIds: only.map((n) => ids[n]!), waves } : { environments: ["dev"], waves } }, o.owner);
  return { o, chart, ids, plan, alice: o.members[0] };
}

describe.skipIf(!hasTestDb)("direct-driver safety (database)", () => {
  beforeEach(async () => resetDb(await testDb()));
  afterEach(() => setSigningAvailability(() => true));

  describe("approval floor", () => {
    test("dev stage with 0 approvals + a helm target: needs 1, and the plan says why", async () => {
      const db = await testDb();
      const { o, chart, plan } = await setup(db, [{ name: "dev-helm", driver: "helm" }]);
      const preview = await previewRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["dev"] } });
      expect(preview.approvalsRequired).toBe(1);
      expect(preview.notes).toContain(DIRECT_APPROVAL_NOTE);
      const { ref } = await plan();
      const r = await getRollout(db, o.id, ref);
      expect(r.status).toBe("planned");
      expect(r.approvalsRequired).toBe(1);
      expect(r.directApprovalFloor).toBe(true);
    });

    test("managed counts too; GitOps-only dev plans still need none", async () => {
      const db = await testDb();
      const a = await setup(db, [{ name: "dev-managed", driver: "managed" }]);
      expect((await getRollout(db, a.o.id, (await a.plan()).ref)).approvalsRequired).toBe(1);
      const b = await setup(db, [{ name: "dev-flux", driver: "flux" }]);
      const r = await getRollout(db, b.o.id, (await b.plan()).ref);
      expect(r.approvalsRequired).toBe(0);
      expect(r.status).toBe("approved");
      expect(r.directApprovalFloor).toBe(false);
    });

    test("a mixed plan (flux + helm) is floored as a whole", async () => {
      const db = await testDb();
      const { o, plan } = await setup(db, [{ name: "dev-flux", driver: "flux" }, { name: "dev-helm", driver: "helm" }]);
      expect((await getRollout(db, o.id, (await plan()).ref)).approvalsRequired).toBe(1);
    });
  });

  describe("auto-start", () => {
    test("never starts a direct plan without a person's approval; starts it once one approves", async () => {
      const db = await testDb();
      const { o, alice, plan } = await setup(db, [{ name: "dev-helm", driver: "helm", ready: true }]);
      const { ref } = await plan();
      await setRolloutAutomation(db, o.id, ref, { autoAdvance: true, autoStart: true }, o.owner);
      await autoAdvanceTick(db, NO_GITOPS);
      expect((await getRollout(db, o.id, ref)).status).toBe("planned");
      await approve(db, o.id, ref, alice!);
      await autoAdvanceTick(db, NO_GITOPS);
      expect((await getRollout(db, o.id, ref)).status).toBe("running");
    });

    test("an approved direct rollout with no person's approval (a system actor, or a driver switched later) goes back to planned", async () => {
      const db = await testDb();
      const { o, ids, plan } = await setup(db, [{ name: "dev-flux", driver: "flux" }]);
      const { ref } = await plan();
      expect((await getRollout(db, o.id, ref)).status).toBe("approved");
      // The cluster switches to helm after planning.
      await db.update(schema.clusters).set({ driver: "helm" }).where(eq(schema.clusters.id, ids["dev-flux"]!));
      await setRolloutAutomation(db, o.id, ref, { autoAdvance: true, autoStart: true }, o.owner);
      await autoAdvanceTick(db, NO_GITOPS);
      const r = await getRollout(db, o.id, ref);
      expect(r.status).toBe("planned");
      expect(r.approvalsRequired).toBe(1);
      expect(r.events.some((e) => /Back to planned: Direct delivery needs at least one approval/.test(e.message))).toBe(true);
      await expect(advance(db, o.id, NO_GITOPS, ref, o.owner)).rejects.toThrow(/Rollout is planned/);
    });
  });

  describe("held targets and the wave gate", () => {
    test("a held direct target blocks the wave until a person skips it; skipping is recorded; the rollout ends done with skipped clusters", async () => {
      const db = await testDb();
      const { o, alice, ids, plan } = await setup(db, [{ name: "dev-a", driver: "helm", ready: true }, { name: "dev-b", driver: "helm" }, { name: "dev-c", driver: "helm", ready: true }]);
      const { ref } = await plan("each", ["dev-a", "dev-b", "dev-c"]);
      await approve(db, o.id, ref, alice!);
      await advance(db, o.id, NO_GITOPS, ref, o.owner);
      // Wave 1 (dev-a) delivered as a command; the agent runs it and reports it healthy.
      await agentUpgrades(db, o.id, ids["dev-a"]!);
      expect((await getRollout(db, o.id, ref)).targets.find((t) => t.name === "dev-a")!.status).toBe("healthy");
      await advance(db, o.id, NO_GITOPS, ref, o.owner);
      // Wave 2: dev-b has direct apply off, so it's held. It used to slip through the gate.
      let r = await getRollout(db, o.id, ref);
      expect(r.currentWave).toBe(2);
      expect(r.targets.find((t) => t.name === "dev-b")!.status).toBe("held");
      await expect(advance(db, o.id, NO_GITOPS, ref, o.owner)).rejects.toThrow(/Wave 2 has 1 held cluster: .*Skip held clusters in wave 2/);
      // Only the current wave, and only held clusters.
      await expect(skipHeld(db, o.id, ref, 1, o.owner)).rejects.toThrow(/Only the current wave \(2\)/);
      expect(await skipHeld(db, o.id, ref, 2, o.owner)).toEqual({ skipped: ["dev-b"] });
      await expect(skipHeld(db, o.id, ref, 2, o.owner)).rejects.toThrow(/no held clusters/);
      r = await getRollout(db, o.id, ref);
      expect(r.targets.find((t) => t.name === "dev-b")!.status).toBe("skipped");
      expect(r.skipped).toEqual([expect.objectContaining({ wave: 2, clusters: ["dev-b"], by: o.owner.name })]);
      expect(r.events.some((e) => e.actor === o.owner.name && /Skipped 1 held cluster in wave 2: dev-b/.test(e.message))).toBe(true);

      await advance(db, o.id, NO_GITOPS, ref, o.owner);
      await agentUpgrades(db, o.id, ids["dev-c"]!);
      r = await getRollout(db, o.id, ref);
      expect(r.status).toBe("done");
      expect(r.outcome).toBe("done_with_skipped");
      expect(r.events.some((e) => /Rollout done with skipped clusters: 1 cluster skipped/.test(e.message))).toBe(true);
    });

    test("auto-advance stops at a held wave and never skips", async () => {
      const db = await testDb();
      const { o, alice, ids, plan } = await setup(db, [{ name: "dev-a", driver: "helm", ready: true }, { name: "dev-b", driver: "helm" }]);
      const { ref } = await plan("each", ["dev-a", "dev-b"]);
      await approve(db, o.id, ref, alice!);
      await setRolloutAutomation(db, o.id, ref, { autoAdvance: true, autoStart: true }, o.owner);
      await autoAdvanceTick(db, NO_GITOPS); // starts wave 1
      await agentUpgrades(db, o.id, ids["dev-a"]!);
      await getRollout(db, o.id, ref); // health refresh
      await autoAdvanceTick(db, NO_GITOPS); // delivers wave 2: dev-b held
      // The last wave with a held target: never "done" on its own.
      await agentUpgrades(db, o.id, ids["dev-a"]!);
      let r = await getRollout(db, o.id, ref);
      expect(r.targets.find((t) => t.name === "dev-b")!.status).toBe("held");
      expect(r.status).toBe("running");
      await autoAdvanceTick(db, NO_GITOPS);
      r = await getRollout(db, o.id, ref);
      expect(r.status).toBe("running");
      expect(r.targets.find((t) => t.name === "dev-b")!.status).toBe("held");
    });

    test("cross-org: skipping another organization's rollout is NOT_FOUND", async () => {
      const db = await testDb();
      const { o, alice, plan } = await setup(db, [{ name: "dev-b", driver: "helm" }]);
      const { ref } = await plan();
      await approve(db, o.id, ref, alice!);
      await advance(db, o.id, NO_GITOPS, ref, o.owner);
      const other = await org(db);
      await expect(skipHeld(db, other.id, ref, 1, other.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(approve(db, other.id, ref, other.owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
  });

  describe("command signing key", () => {
    test("without a signing key, direct deliveries are held with the reason (nothing queued), and re-deliver once it's back", async () => {
      const db = await testDb();
      const { o, alice, ids, plan } = await setup(db, [{ name: "dev-a", driver: "helm", ready: true }]);
      const { ref } = await plan();
      await approve(db, o.id, ref, alice!);
      setSigningAvailability(() => false);
      await advance(db, o.id, NO_GITOPS, ref, o.owner);
      const t = (await getRollout(db, o.id, ref)).targets[0]!;
      expect(t.status).toBe("held");
      expect(t.note).toBe(SIGNING_KEY_HOLD);
      expect(t.note).toMatch(/command signing key not configured/);
      expect(await db.select().from(schema.agentCommands).where(eq(schema.agentCommands.clusterId, ids["dev-a"]!))).toHaveLength(0);
      setSigningAvailability(() => true);
      const { redeliver } = await import("./rollouts");
      await redeliver(db, o.id, NO_GITOPS, ref, o.owner);
      expect((await getRollout(db, o.id, ref)).targets[0]!.status).toBe("pending");
    });
  });

  describe("single-operator mode", () => {
    const solo = (db: Db) => setup(db, [{ name: "dev-helm", driver: "helm", ready: true }], []);

    test("off by default; the only member (owner) turns it on; refused with a second member, a pending invitation, or a token", async () => {
      const db = await testDb();
      const { o } = await solo(db);
      expect((await getSingleOperator(db, o.id, { id: o.owner.id })).enabled).toBe(false);
      await expect(setSingleOperator(db, o.id, true, o.owner, { viaToken: true })).rejects.toThrow(/API token/);
      const view = await setSingleOperator(db, o.id, true, o.owner);
      expect(view).toMatchObject({ enabled: true, by: o.owner.name, members: 1 });

      const two = await setup(db, [], [{ name: "Alice", role: "admin" }]);
      await expect(setSingleOperator(db, two.o.id, true, two.o.owner)).rejects.toThrow(/exactly one member \(it has 2\)/);
      await expect(setSingleOperator(db, two.o.id, true, two.alice!)).rejects.toThrow(/Only the organization's owner/);
      expect((await getSingleOperator(db, two.o.id, { id: two.o.owner.id })).canEnable).toBe(false);

      const pending = await solo(db);
      await db.insert(schema.invitation).values({ id: randomUUID(), organizationId: pending.o.id, email: "bob@example.test", role: "admin", status: "pending", expiresAt: new Date(Date.now() + 86_400_000), inviterId: pending.o.owner.id });
      await expect(setSingleOperator(db, pending.o.id, true, pending.o.owner)).rejects.toThrow(/invitation is pending/);
    });

    test("an invitation or a new member turns it off, with the reason kept and an audit entry", async () => {
      const db = await testDb();
      const { o } = await solo(db);
      await setSingleOperator(db, o.id, true, o.owner);
      expect(await turnOffForNewMember(db, o.id, "Owner invited bob@example.test", { kind: "person", id: o.owner.id, label: o.owner.name })).toBe(true);
      const view = await getSingleOperator(db, o.id, { id: o.owner.id });
      expect(view).toMatchObject({ enabled: false, offReason: "Owner invited bob@example.test" });
      const audits = await db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.organizationId, o.id), eq(schema.auditEvents.action, "organization.single_operator")));
      expect(audits).toHaveLength(1);
      expect(await turnOffForNewMember(db, o.id, "again", { kind: "person", label: "x" })).toBe(false);
    });

    test("without it, a solo owner can't approve their own direct plan", async () => {
      const db = await testDb();
      const { o, plan } = await solo(db);
      const { ref } = await plan();
      const r = await getRollout(db, o.id, ref, o.owner.id);
      expect(r.soloApproval.allowed).toBe(false);
      expect(r.singleOperator).toBe(false);
      await expect(approve(db, o.id, ref, o.owner)).rejects.toThrow(/second approver.*single-operator mode/);
    });

    test("with it: self-approval needs the password re-entered AND the cluster name typed; recorded as soloOperator", async () => {
      const db = await testDb();
      const { o, plan } = await solo(db);
      await setSingleOperator(db, o.id, true, o.owner);
      const { ref } = await plan();
      const r = await getRollout(db, o.id, ref, o.owner.id);
      expect(r.singleOperator).toBe(true);
      expect(r.soloApproval).toMatchObject({ allowed: true, confirm: { phrase: "dev-helm", password: false } });

      await expect(approve(db, o.id, ref, o.owner)).rejects.toThrow(/password re-entered/);
      await expect(approve(db, o.id, ref, o.owner, { confirm: { reauthenticated: false, phrase: "dev-helm" } })).rejects.toThrow(/password re-entered/);
      await expect(approve(db, o.id, ref, o.owner, { confirm: { reauthenticated: true, phrase: "dev-hel" } })).rejects.toThrow(/Type the cluster name exactly to confirm: dev-helm/);
      // Never through an API token, whatever it sends.
      await expect(approve(db, o.id, ref, o.owner, { allowSolo: false, confirm: { reauthenticated: true, phrase: "dev-helm" } })).rejects.toThrow(/API token/);
      expect((await getRollout(db, o.id, ref)).status).toBe("planned");

      expect(await approve(db, o.id, ref, o.owner, { confirm: { reauthenticated: true, phrase: "dev-helm" } })).toEqual({ solo: true, soloOperator: true });
      const after = await getRollout(db, o.id, ref, o.owner.id);
      expect(after.status).toBe("approved");
      expect(after.soloApproved).toBe(true);
      expect(after.events.some((e) => /^Single-operator approval: /.test(e.message))).toBe(true);
      const trail = await db.select().from(schema.commandAudit).where(eq(schema.commandAudit.rolloutId, after.id));
      expect(trail).toHaveLength(1);
      expect(trail[0]).toMatchObject({ action: "solo_approved", actor: o.owner.name });
      expect(trail[0]!.message).toMatch(/soloOperator: true/);
    });

    test("refused once a second member exists, even with the mode still on", async () => {
      const db = await testDb();
      const { o, plan } = await solo(db);
      await setSingleOperator(db, o.id, true, o.owner);
      const { ref } = await plan();
      const uid = randomUUID();
      await db.insert(schema.user).values({ id: uid, name: "Bob", email: `${uid.slice(0, 8)}@example.test` });
      await db.insert(schema.member).values({ id: randomUUID(), organizationId: o.id, userId: uid, role: "member", createdAt: new Date() });
      await expect(approve(db, o.id, ref, o.owner, { confirm: { reauthenticated: true, phrase: "dev-helm" } })).rejects.toThrow(/Someone else in the organization/);
    });
  });
});
