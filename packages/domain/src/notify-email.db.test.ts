/**
 * Email channels and transition notifications against a real database:
 * channels queue and send through a fake transport with retries and backoff,
 * transitions (agent offline/online, CRD drift, KEV, critical with a fix in
 * production) fire once, invitations are rate limited per organization, and
 * everything stays inside its organization. Nothing is ever really sent.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { crdSpecDigest } from "@charthouse/core/drift";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";
import { parse } from "yaml";

import { ingestReport } from "./clusters";
import { invitationAllowed, INVITES_PER_HOUR } from "./invitations";
import { backoffMs, deleteChannel, listChannels, MAX_ATTEMPTS, notify, recentDeliveries, saveChannel, sendDue, sendTest, type NotifyDeps } from "./notify";
import { orgTransitions } from "./notify-events";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, crd, org } from "./testing/fixtures";
import { fakeMailer } from "./testing/mail";

const HOUR = 3_600_000;
const deps = (mailer: NotifyDeps["mailer"]): NotifyDeps => ({ resolveSecret: async () => null, publicUrl: "https://charthouse.example.test", mailer });

async function deliveries(db: Db, orgId: string) {
  return db
    .select({ event: schema.notificationDeliveries.event, payload: schema.notificationDeliveries.payload, status: schema.notificationDeliveries.status })
    .from(schema.notificationDeliveries)
    .innerJoin(schema.notificationChannels, eq(schema.notificationChannels.id, schema.notificationDeliveries.channelId))
    .where(eq(schema.notificationChannels.organizationId, orgId));
}
const titles = async (db: Db, orgId: string) => (await deliveries(db, orgId)).map((d) => `${d.event}: ${(d.payload as { title: string }).title}`).sort();

const CRD = "widgets.example.com";
const V1 = crd(CRD, { versions: ["v1"] });
const V2 = crd(CRD, { versions: ["v1", "v2"] });
const digest = (manifest: string) => crdSpecDigest((parse(manifest) as { spec: unknown }).spec);

async function reportCrd(db: Db, clusterId: string, specDigest: string) {
  await ingestReport(db, clusterId, {
    agentVersion: "test",
    kubeVersion: "v1.33.5",
    releases: [{ namespace: "widgets", name: "widgets", chart: "widgets", version: "0.2.0", appVersion: null, status: "deployed", revision: 2, managedBy: "flux", updatedAt: new Date().toISOString() }],
    crds: [{ name: CRD, group: "example.com", kind: "Widget", scope: "Namespaced", servedVersions: ["v1"], storageVersion: "v1", storedVersions: ["v1"], specDigest }],
  });
}

async function inClusterVuln(db: Db, orgId: string, clusterId: string, v: { cve: string; severity: "critical" | "high"; fixedIn: string | null }) {
  await db.insert(schema.clusterVulnerabilities).values({ organizationId: orgId, clusterId, namespace: "web", workloadKind: "Deployment", workloadName: "web", container: "app", image: "ghcr.io/acme/web:1.0.0", cve: v.cve, severity: v.severity, pkg: "openssl", installed: "3.0.1", fixedIn: v.fixedIn, reportedAt: new Date() });
}

describe.skipIf(!hasTestDb)("email notifications (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("email channels: recipients validated and stored, no secret", async () => {
    const db = await testDb();
    const o = await org(db);
    await expect(saveChannel(db, o.id, { name: "ops", kind: "email", recipients: [], events: ["rollout.done"], enabled: true }, "Ada")).rejects.toThrow("Add at least one recipient");
    await expect(saveChannel(db, o.id, { name: "ops", kind: "email", recipients: ["nope"], events: ["rollout.done"], enabled: true }, "Ada")).rejects.toThrow("nope isn't an email address");
    await expect(saveChannel(db, o.id, { name: "ops", kind: "email", recipients: Array.from({ length: 21 }, (_, i) => `p${i}@example.test`), events: [], enabled: true }, "Ada")).rejects.toThrow("At most 20");
    // Slack still needs its secret name.
    await expect(saveChannel(db, o.id, { name: "slack", kind: "slack", events: [], enabled: true }, "Ada")).rejects.toThrow("Kubernetes secret name");
    const { id } = await saveChannel(db, o.id, { name: "ops", kind: "email", secretRef: "ignored", recipients: ["Ops@Example.test", "ops@example.test", "sre@example.test"], events: ["rollout.done", "agent.offline"], enabled: true }, "Ada");
    const [c] = await listChannels(db, o.id);
    expect(c).toMatchObject({ id, kind: "email", secretRef: null, recipients: ["ops@example.test", "sre@example.test"], events: ["rollout.done", "agent.offline"] });
  });

  test("queued, sent through the transport, retried with backoff, and shown in recent deliveries", async () => {
    const db = await testDb();
    const o = await org(db);
    await saveChannel(db, o.id, { name: "ops", kind: "email", recipients: ["ops@example.test"], events: ["rollout.done"], enabled: true }, "Ada");
    const fake = fakeMailer({ fail: "421 try again later" });
    expect(await notify(db, o.id, { type: "rollout.done", title: "R-0001 done: web → 1.2.0", text: "All waves healthy.", link: "/rollouts/R-0001" })).toBe(1);
    // Not subscribed: nothing queued.
    expect(await notify(db, o.id, { type: "crd.drift", title: "x", text: "y" })).toBe(0);

    const t0 = new Date();
    expect(await sendDue(db, deps(fake.mailer), { now: t0 })).toEqual({ sent: 0, retrying: 1, failed: 0 });
    let [d] = await recentDeliveries(db, o.id);
    expect(d).toMatchObject({ channel: "ops", status: "pending", attempts: 1, lastError: "smtp.example.test: 421 try again later" });
    // Not due again until the backoff passes.
    expect(await sendDue(db, deps(fake.mailer), { now: new Date(t0.getTime() + backoffMs(1) - 1000) })).toEqual({ sent: 0, retrying: 0, failed: 0 });

    fake.state.fail = null;
    expect(await sendDue(db, deps(fake.mailer), { now: new Date(t0.getTime() + backoffMs(1) + 1000) })).toEqual({ sent: 1, retrying: 0, failed: 0 });
    [d] = await recentDeliveries(db, o.id);
    expect(d).toMatchObject({ status: "sent", attempts: 2, lastError: null, title: "R-0001 done: web → 1.2.0" });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ to: ["ops@example.test"], subject: "[Charthouse] R-0001 done: web → 1.2.0" });
    expect(fake.sent[0]!.text).toContain("https://charthouse.example.test/rollouts/R-0001");
  });

  test("without SMTP an email delivery fails with a reason after MAX_ATTEMPTS", async () => {
    const db = await testDb();
    const o = await org(db);
    await saveChannel(db, o.id, { name: "ops", kind: "email", recipients: ["ops@example.test"], events: ["rollout.done"], enabled: true }, "Ada");
    await notify(db, o.id, { type: "rollout.done", title: "done", text: "done" });
    let now = Date.now();
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await sendDue(db, deps(null), { now: new Date(now) });
      now += 2 * HOUR;
    }
    const [d] = await recentDeliveries(db, o.id);
    expect(d).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(d!.lastError).toContain("SMTP isn't configured");
  });

  test("send test goes right away; another organization's channel is NOT_FOUND", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    const { id } = await saveChannel(db, a.id, { name: "ops", kind: "email", recipients: ["ops@example.test"], events: [], enabled: true }, "Ada");
    const fake = fakeMailer();
    expect(await sendTest(db, a.id, deps(fake.mailer), id, "Ada")).toEqual({ ok: true, message: "Sent" });
    expect(fake.sent[0]!.subject).toBe("[Charthouse] Test notification from Charthouse");
    expect(await sendTest(db, a.id, deps(null), id, "Ada")).toMatchObject({ ok: false });

    await expect(sendTest(db, b.id, deps(fake.mailer), id, "Mallory")).rejects.toThrow("Channel not found");
    await expect(deleteChannel(db, b.id, id)).rejects.toThrow("Channel not found");
    await expect(saveChannel(db, b.id, { id, name: "mine", kind: "email", recipients: ["m@evil.test"], events: [], enabled: true }, "Mallory")).rejects.toThrow("Channel not found");
    expect(await listChannels(db, b.id)).toEqual([]);
    expect(await recentDeliveries(db, b.id)).toEqual([]);
    // b's events never reach a's channel.
    await saveChannel(db, a.id, { id, name: "ops", kind: "email", recipients: ["ops@example.test"], events: ["rollout.done"], enabled: true }, "Ada");
    expect(await notify(db, b.id, { type: "rollout.done", title: "b", text: "b" })).toBe(0);
  });

  test("agent offline and back online: once each, after a silent baseline", async () => {
    const db = await testDb();
    const o = await org(db);
    const other = await org(db);
    const prod = await cluster(db, o.id, { name: "prod-a", environment: "prod" });
    const fresh = await createdNeverReported(db, o.id);
    await saveChannel(db, o.id, { name: "ops", kind: "email", recipients: ["ops@example.test"], events: ["agent.offline"], enabled: true }, "Ada");
    await saveChannel(db, other.id, { name: "ops", kind: "email", recipients: ["ops@other.test"], events: ["agent.offline"], enabled: true }, "Bea");

    // First pass: a baseline, nothing sent (prod-a is fine; the never-reported cluster isn't "offline").
    expect(await orgTransitions(db, o.id)).toEqual({ started: 0, ended: 0, baseline: true });
    expect(await orgTransitions(db, o.id)).toEqual({ started: 0, ended: 0, baseline: false });

    await db.update(schema.clusters).set({ lastSeenAt: new Date(Date.now() - 2 * HOUR) }).where(eq(schema.clusters.id, prod.id));
    expect((await orgTransitions(db, o.id)).started).toBe(1);
    expect((await orgTransitions(db, o.id)).started).toBe(0);
    expect(await titles(db, o.id)).toEqual(["agent.offline: Agent on prod-a is offline"]);

    await db.update(schema.clusters).set({ lastSeenAt: new Date() }).where(eq(schema.clusters.id, prod.id));
    expect(await orgTransitions(db, o.id)).toEqual({ started: 0, ended: 1, baseline: false });
    expect(await orgTransitions(db, o.id)).toEqual({ started: 0, ended: 0, baseline: false });
    expect(await titles(db, o.id)).toEqual(["agent.offline: Agent on prod-a is back online", "agent.offline: Agent on prod-a is offline"]);

    // Silent again: a recurrence notifies again.
    await db.update(schema.clusters).set({ lastSeenAt: new Date(Date.now() - 2 * HOUR) }).where(eq(schema.clusters.id, prod.id));
    expect((await orgTransitions(db, o.id)).started).toBe(1);

    // Nothing leaked into the other organization.
    await orgTransitions(db, other.id);
    expect(await deliveries(db, other.id)).toEqual([]);
    expect(fresh).toBeTruthy();
  });

  test("no subscribed channel: nothing derived is remembered, so a new channel starts from a baseline", async () => {
    const db = await testDb();
    const o = await org(db);
    const prod = await cluster(db, o.id, { name: "prod-a", environment: "prod" });
    await db.update(schema.clusters).set({ lastSeenAt: new Date(Date.now() - 2 * HOUR) }).where(eq(schema.clusters.id, prod.id));
    // Subscribed only to something else.
    await saveChannel(db, o.id, { name: "ops", kind: "email", recipients: ["ops@example.test"], events: ["rollout.done"], enabled: true }, "Ada");
    expect(await orgTransitions(db, o.id)).toEqual({ started: 0, ended: 0, baseline: false });
    expect(await db.select().from(schema.notifyMarks)).toEqual([]);
    await saveChannel(db, o.id, { name: "agents", kind: "email", recipients: ["ops@example.test"], events: ["agent.offline"], enabled: true }, "Ada");
    expect(await orgTransitions(db, o.id)).toEqual({ started: 0, ended: 0, baseline: true });
    expect(await orgTransitions(db, o.id)).toEqual({ started: 0, ended: 0, baseline: false });
    expect(await deliveries(db, o.id)).toEqual([]);
  });

  test("CRD drift: a new drift notifies once", async () => {
    const db = await testDb();
    const o = await org(db);
    await authoredChart(db, o.id, "widgets", [{ files: { "crds/widgets.yaml": V1 } }, { files: { "crds/widgets.yaml": V2 } }]);
    const dev = await cluster(db, o.id, { name: "dev-a", environment: "dev" });
    await reportCrd(db, dev.id, digest(V2));
    await saveChannel(db, o.id, { name: "ops", kind: "email", recipients: ["ops@example.test"], events: ["crd.drift"], enabled: true }, "Ada");
    await orgTransitions(db, o.id);
    // The CRD on dev-a is hand-edited.
    await reportCrd(db, dev.id, "0".repeat(64));
    expect((await orgTransitions(db, o.id)).started).toBe(1);
    expect((await orgTransitions(db, o.id)).started).toBe(0);
    expect(await titles(db, o.id)).toEqual([`crd.drift: CRD ${CRD} modified live on dev-a`]);
    // Fixed: the mark goes (no "resolved" message for drift), and the next drift is new again.
    await reportCrd(db, dev.id, digest(V2));
    expect(await orgTransitions(db, o.id)).toEqual({ started: 0, ended: 0, baseline: false });
    expect(await db.select().from(schema.notifyMarks).where(and(eq(schema.notifyMarks.organizationId, o.id), eq(schema.notifyMarks.key, `drift:${dev.id}:${CRD}`)))).toEqual([]);
  });

  test("KEV newly running, and a new critical with a fix in production (not in dev): once each", async () => {
    const db = await testDb();
    const o = await org(db);
    const prod = await cluster(db, o.id, { name: "prod-a", environment: "prod" });
    const dev = await cluster(db, o.id, { name: "dev-a", environment: "dev" });
    await saveChannel(db, o.id, { name: "sec", kind: "email", recipients: ["sec@example.test"], events: ["security.kev_found", "security.critical_fixable"], enabled: true }, "Ada");
    await orgTransitions(db, o.id);

    await db.insert(schema.kevEntries).values({ cve: "CVE-2026-0001", name: "OpenSSL bug" }).onConflictDoNothing();
    await inClusterVuln(db, o.id, dev.id, { cve: "CVE-2026-0001", severity: "high", fixedIn: null });
    await inClusterVuln(db, o.id, prod.id, { cve: "CVE-2026-0002", severity: "critical", fixedIn: "3.0.9" });
    await inClusterVuln(db, o.id, dev.id, { cve: "CVE-2026-0003", severity: "critical", fixedIn: "3.0.9" });
    await inClusterVuln(db, o.id, prod.id, { cve: "CVE-2026-0004", severity: "critical", fixedIn: null });

    expect((await orgTransitions(db, o.id)).started).toBe(2);
    expect((await orgTransitions(db, o.id)).started).toBe(0);
    expect(await titles(db, o.id)).toEqual([
      "security.critical_fixable: Critical CVE-2026-0002 with a fix is running in prod",
      "security.kev_found: CVE-2026-0001 (known exploited) is running in the fleet",
    ]);
  });

  test("invitations: at most INVITES_PER_HOUR per organization per hour", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    expect(await invitationAllowed(db, a.id)).toBe(true);
    await db.insert(schema.invitation).values(
      Array.from({ length: INVITES_PER_HOUR }, (_, i) => ({ id: randomUUID(), organizationId: a.id, email: `p${i}@example.test`, role: "member", status: "pending", expiresAt: new Date(Date.now() + 48 * HOUR), inviterId: a.owner.id })),
    );
    expect(await invitationAllowed(db, a.id)).toBe(false);
    expect(await invitationAllowed(db, b.id)).toBe(true);
    // An hour later the window has moved on.
    expect(await invitationAllowed(db, a.id, new Date(Date.now() + HOUR + 1000))).toBe(true);
  });
});

/** A registered cluster whose agent has never reported. */
async function createdNeverReported(db: Db, orgId: string) {
  const c = await cluster(db, orgId, { name: "new-a", environment: "dev" });
  await db.update(schema.clusters).set({ lastSeenAt: null }).where(eq(schema.clusters.id, c.id));
  return c;
}
