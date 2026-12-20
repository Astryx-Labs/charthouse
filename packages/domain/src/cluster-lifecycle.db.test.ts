/**
 * Cluster settings and deregistration against a real database: edits of environment, region, labels and
 * driver (with the direct-apply opt-in rules), refusals while rollouts target the cluster, owner/admin only,
 * other organizations' clusters NOT_FOUND, an audit entry for each change, and deregistration as a soft
 * delete that keeps rollout and audit history.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";

import { listAudit, type AuditActor } from "./audit";
import { authenticateAgent, createCluster, deregisterCluster, getCluster, listClusters, MANAGERS_ONLY, updateCluster } from "./clusters";
import { directSettings, listAudit as listCommandAudit, setOptIn } from "./commands";
import { createRepo } from "./gitops";
import { abort, createRollout, getRollout } from "./rollouts";
import { search } from "./search";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";

const SIGNING = { enabled: true, publicKey: "test", keyId: "test" };
const person = (a: { id: string; name: string }): AuditActor => ({ kind: "person", id: a.id, label: a.name });

async function auditOf(db: Db, orgId: string, clusterId: string) {
  return db
    .select({ action: schema.auditEvents.action, summary: schema.auditEvents.summary, before: schema.auditEvents.before, after: schema.auditEvents.after, actor: schema.auditEvents.actorLabel })
    .from(schema.auditEvents)
    .where(and(eq(schema.auditEvents.organizationId, orgId), eq(schema.auditEvents.clusterId, clusterId)))
    .orderBy(schema.auditEvents.occurredAt);
}

/** An organization (owner, admin, member), billing-api 0.1.0 → 0.2.0 and a dev cluster running 0.1.0. */
async function setup(db: Db, driver: "flux" | "helm" = "flux") {
  const o = await org(db, { members: [{ name: "Ada Admin", role: "admin" }, { name: "Mo Member", role: "member" }] });
  const chart = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 3 } }]);
  const c = await cluster(db, o.id, { name: "dev-a", environment: "dev", region: "us-east-1", driver, labels: { team: "payments", tier: "edge" } }, [{ chart: "billing-api", version: "0.1.0" }]);
  const rollout = () => createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["dev"] } }, o.owner);
  return { o, chart, c, rollout, admin: o.members[0]!, member: o.members[1]! };
}

describe.skipIf(!hasTestDb)("cluster settings and deregistration (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("environment, region and labels (set and remove) change, with one audit entry per change", async () => {
    const db = await testDb();
    const { o, c, admin } = await setup(db);
    expect(await updateCluster(db, o.id, c.id, { environment: "staging", region: "", setLabels: { team: "billing", owner: "ada" }, removeLabels: ["tier", "absent"] }, person(admin))).toEqual({ changed: true });
    const got = await getCluster(db, o.id, c.id);
    expect(got).toMatchObject({ environment: "staging", region: null, labels: { team: "billing", owner: "ada" } });
    const [entry] = await auditOf(db, o.id, c.id);
    expect(entry).toMatchObject({ action: "cluster.update", actor: "Ada Admin", before: { environment: "dev", region: "us-east-1", labels: { team: "payments", tier: "edge" } }, after: { environment: "staging", region: null } });
    expect(entry!.summary).toContain("environment dev → staging");
    expect(entry!.summary).toContain("+team=billing +owner=ada −tier");

    // Nothing to change: no entry.
    expect(await updateCluster(db, o.id, c.id, { environment: "staging", removeLabels: ["tier"] }, person(admin))).toEqual({ changed: false });
    expect(await auditOf(db, o.id, c.id)).toHaveLength(1);
    await expect(updateCluster(db, o.id, c.id, { setLabels: { a: "1" }, removeLabels: ["a"] }, person(admin))).rejects.toThrow("both set and removed");
  });

  test("only owners and admins; another organization's cluster is NOT_FOUND", async () => {
    const db = await testDb();
    const { o, c, member } = await setup(db);
    await expect(updateCluster(db, o.id, c.id, { region: "eu-west-1" }, person(member))).rejects.toThrow(MANAGERS_ONLY);
    await expect(deregisterCluster(db, o.id, c.id, "dev-a", person(member))).rejects.toThrow(MANAGERS_ONLY);

    const other = await org(db);
    await expect(updateCluster(db, other.id, c.id, { region: "eu-west-1" }, person(other.owner))).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(deregisterCluster(db, other.id, c.id, "dev-a", person(other.owner))).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await getCluster(db, o.id, c.id)).region).toBe("us-east-1");
  });

  test("driver and environment changes wait for rollouts that target the cluster; labels don't", async () => {
    const db = await testDb();
    const { o, c, rollout } = await setup(db, "helm");
    const r = await rollout();
    await expect(updateCluster(db, o.id, c.id, { driver: "managed" }, person(o.owner))).rejects.toThrow(`Can't change the delivery driver while a rollout targets dev-a: ${r.ref} (planned)`);
    await expect(updateCluster(db, o.id, c.id, { environment: "prod" }, person(o.owner))).rejects.toThrow("Can't change the environment");
    expect(await updateCluster(db, o.id, c.id, { setLabels: { canary: "true" } }, person(o.owner))).toEqual({ changed: true });
    await abort(db, o.id, r.ref, o.owner);
    expect(await updateCluster(db, o.id, c.id, { driver: "managed" }, person(o.owner))).toEqual({ changed: true });
  });

  test("moving to a direct driver starts with direct apply off; leaving it turns the opt-ins off; GitOps needs a repo", async () => {
    const db = await testDb();
    const { o, c } = await setup(db, "flux");
    const repo = await createRepo(db, o.id, { name: "infra", provider: "github", url: "https://github.com/acme/infra", auth: "token", credentialsRef: "infra-token" });

    await updateCluster(db, o.id, c.id, { driver: "helm" }, person(o.owner));
    const [moved] = await auditOf(db, o.id, c.id);
    expect(moved).toMatchObject({ action: "cluster.driver", before: { driver: "flux" }, after: { driver: "helm", gitopsRepoId: null } });
    expect(moved!.summary).toContain("direct apply stays off");
    expect((await directSettings(db, o.id, c.id, SIGNING)).directApply.on).toBe(false);

    // The explicit opt-in is what turns it on.
    await setOptIn(db, o.id, c.id, { directApply: true, applyCrds: true }, o.owner.name, SIGNING);
    expect((await directSettings(db, o.id, c.id, SIGNING)).directApply.on).toBe(true);

    await expect(updateCluster(db, o.id, c.id, { driver: "argocd" }, person(o.owner))).rejects.toThrow("Pick the GitOps repo Argo CD");
    const other = await org(db);
    const foreign = await createRepo(db, other.id, { name: "theirs", provider: "github", url: "https://github.com/other/infra", auth: "token", credentialsRef: "t" });
    await expect(updateCluster(db, o.id, c.id, { driver: "argocd", gitopsRepoId: foreign.id }, person(o.owner))).rejects.toMatchObject({ code: "NOT_FOUND" });

    await updateCluster(db, o.id, c.id, { driver: "argocd", gitopsRepoId: repo.id }, person(o.owner));
    expect((await getCluster(db, o.id, c.id)).gitopsRepo?.id).toBe(repo.id);
    const opts = await db.select().from(schema.clusterDirectSettings).where(eq(schema.clusterDirectSettings.clusterId, c.id));
    expect(opts[0]).toMatchObject({ directApply: false, applyCrds: false });
    const outs = (await listCommandAudit(db, o.id, c.id)).filter((e) => e.action === "opt_out");
    expect(outs.map((e) => e.message).sort()).toEqual(["Turned off apply CRDs (cluster-scoped customresourcedefinitions) for dev-a: the driver changed to Argo CD", "Turned off direct apply for dev-a: the driver changed to Argo CD"]);

    // Back to helm: the old opt-in doesn't come back.
    await updateCluster(db, o.id, c.id, { driver: "helm" }, person(o.owner));
    expect((await directSettings(db, o.id, c.id, SIGNING)).directApply.on).toBe(false);
    expect((await getCluster(db, o.id, c.id)).gitopsRepo).toBeNull();
  });

  test("deregistering needs the name, waits for rollouts, revokes the token and keeps history", async () => {
    const db = await testDb();
    const { o, c, rollout, admin } = await setup(db, "helm");
    await setOptIn(db, o.id, c.id, { directApply: true }, o.owner.name, SIGNING);
    const r = await rollout();

    await expect(deregisterCluster(db, o.id, c.id, "dev-b", person(admin))).rejects.toThrow("Type the cluster's name (dev-a) to confirm");
    await expect(deregisterCluster(db, o.id, c.id, "dev-a", person(admin))).rejects.toThrow(`Can't deregister while a rollout targets dev-a: ${r.ref} (planned)`);
    await abort(db, o.id, r.ref, o.owner);

    expect(await deregisterCluster(db, o.id, c.id, " dev-a ", person(admin))).toEqual({ name: "dev-a" });
    expect(await listClusters(db, o.id)).toEqual([]);
    await expect(getCluster(db, o.id, c.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(updateCluster(db, o.id, c.id, { region: "x" }, person(admin))).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(deregisterCluster(db, o.id, c.id, "dev-a", person(admin))).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await authenticateAgent(db, c.agentToken)).toBeNull();
    expect((await search(db, o.id, "dev-a")).clusters).toEqual([]);
    expect(await db.select().from(schema.observedReleases).where(eq(schema.observedReleases.clusterId, c.id))).toEqual([]);

    // The row, its rollout targets and its audit trail stay.
    const [row] = await db.select().from(schema.clusters).where(eq(schema.clusters.id, c.id));
    expect(row).toMatchObject({ deregisteredBy: "Ada Admin", agentTokenHash: null });
    expect(row!.deregisteredAt).toBeInstanceOf(Date);
    expect((await getRollout(db, o.id, r.ref)).targets.map((t) => t.name)).toEqual(["dev-a"]);
    const entries = await auditOf(db, o.id, c.id);
    expect(entries.at(-1)).toMatchObject({ action: "cluster.deregister", actor: "Ada Admin", before: { name: "dev-a", driver: "helm" } });
    // The organization's audit log still lists the cluster's entries (by name) and the opt-out.
    const log = { events: (await listAudit(db, o.id, {}, undefined, 200)).events.filter((e) => e.cluster?.id === c.id && e.cluster.name === "dev-a") };
    expect(log.events.map((e) => e.action)).toContain("cluster.deregister");
    expect(log.events.some((e) => e.source === "commands" && e.summary.includes("deregistered"))).toBe(true);

    // The name is free again.
    const again = await createCluster(db, o.id, { name: "dev-a", driver: "flux" });
    expect(again.id).not.toBe(c.id);
    expect((await listClusters(db, o.id)).map((x) => x.id)).toEqual([again.id]);
  });
});
