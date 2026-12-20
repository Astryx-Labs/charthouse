/**
 * The generated agent install against a real database: bootstrap tokens (hashed, one hour, single use, scoped
 * to their cluster), the exchange for the long-lived agent token, the bundle's RBAC per the cluster's settings,
 * the Flux source found by the agent, and the existing releases list. Other organizations' clusters are NOT_FOUND.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";
import { parseAllDocuments } from "yaml";

import { agentInstallSummary, agentValues, exchangeBootstrapToken, getInstallSettings, installBundle, mintBootstrapToken, pendingBootstrap, saveInstallSettings, type AgentInstallDeps } from "./agent-install";
import { authenticateAgent, ingestReport } from "./clusters";
import { saveChoices, existingReleases } from "./setup";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";

const deps: AgentInstallDeps = { hubUrl: "https://charthouse.example.com/", internalHubUrl: "http://charthouse-api.charthouse.svc.cluster.local:3001", image: "ghcr.io/astryx-labs/charthouse:v0.5.0-agent", commandPublicKey: "MCowBQYDK2VwAyEAtest" };

type Doc = { kind: string; metadata: { name: string; namespace?: string }; rules?: { resources: string[]; verbs: string[] }[]; spec?: any; roleRef?: { name: string } };
const docs = (yaml: string) => parseAllDocuments(yaml).map((d) => d.toJS() as Doc);
const envOf = (yaml: string) => Object.fromEntries((docs(yaml).find((d) => d.kind === "Deployment")!.spec.template.spec.containers[0].env as { name: string; value?: string }[]).map((e) => [e.name, e.value ?? "(ref)"]));

describe.skipIf(!hasTestDb)("agent install: bootstrap tokens (database)", () => {
  let db: Db;
  beforeEach(async () => {
    db = await testDb();
    await resetDb(db);
  });

  test("minted hashed, exchanged once for the agent token; reuse and the old agent token are refused", async () => {
    const o = await org(db);
    const c = await cluster(db, o.id, { name: "k8s-prod" });
    const minted = await mintBootstrapToken(db, o.id, c.id, "Owner");
    expect(minted.token).toMatch(/^chboot_/);
    const [row] = await db.select().from(schema.agentBootstrapTokens).where(eq(schema.agentBootstrapTokens.clusterId, c.id));
    // Only the hash is stored.
    expect(row!.tokenHash).toBe(createHash("sha256").update(minted.token).digest("hex"));
    expect(JSON.stringify(row)).not.toContain(minted.token);
    expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBeGreaterThan(59 * 60_000);
    expect(await pendingBootstrap(db, o.id, [c.id])).toHaveLength(1);

    // The bundle works with the live token, for its own cluster only.
    expect(await installBundle(db, c.id, minted.token, deps)).not.toBeNull();
    const other = await cluster(db, o.id, { name: "other" });
    expect(await installBundle(db, other.id, minted.token, deps)).toBeNull();
    expect(await installBundle(db, c.id, "chboot_wrong", deps)).toBeNull();

    const out = await exchangeBootstrapToken(db, minted.token);
    expect(out).toMatchObject({ clusterId: c.id, organizationId: o.id });
    expect(await authenticateAgent(db, out!.agentToken)).toEqual({ clusterId: c.id, organizationId: o.id });
    // The cluster's earlier agent token stops working (the existing token model: one token per cluster).
    expect(await authenticateAgent(db, c.agentToken)).toBeNull();

    // Single use: the exchange and the bundle refuse it now.
    expect(await exchangeBootstrapToken(db, minted.token)).toBeNull();
    expect(await installBundle(db, c.id, minted.token, deps)).toBeNull();
    expect(await pendingBootstrap(db, o.id, [c.id])).toHaveLength(0);
    // Not an agent token either.
    expect(await authenticateAgent(db, minted.token)).toBeNull();
  });

  test("expired after an hour; concurrent exchanges: one wins", async () => {
    const o = await org(db);
    const c = await cluster(db, o.id, { name: "k8s-prod" });
    const past = await mintBootstrapToken(db, o.id, c.id, "Owner", new Date(Date.now() - 61 * 60_000));
    expect(await exchangeBootstrapToken(db, past.token)).toBeNull();
    expect(await installBundle(db, c.id, past.token, deps)).toBeNull();

    const live = await mintBootstrapToken(db, o.id, c.id, "Owner");
    const results = await Promise.all([exchangeBootstrapToken(db, live.token), exchangeBootstrapToken(db, live.token), exchangeBootstrapToken(db, live.token)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test("other organizations' clusters are NOT_FOUND; a deregistered cluster's token is dead", async () => {
    const o = await org(db);
    const other = await org(db);
    const c = await cluster(db, o.id, { name: "k8s-prod" });
    await expect(mintBootstrapToken(db, other.id, c.id, "Owner")).rejects.toThrow(/not found/i);
    await expect(getInstallSettings(db, other.id, c.id)).rejects.toThrow(/not found/i);
    await expect(saveInstallSettings(db, other.id, c.id, { helmHistory: true }, "Owner")).rejects.toThrow(/not found/i);
    await expect(agentInstallSummary(db, other.id, c.id, deps)).rejects.toThrow(/not found/i);
    await expect(existingReleases(db, other.id, c.id)).rejects.toThrow(/not found/i);

    const minted = await mintBootstrapToken(db, o.id, c.id, "Owner");
    await db.update(schema.clusters).set({ deregisteredAt: new Date() }).where(eq(schema.clusters.id, c.id));
    expect(await exchangeBootstrapToken(db, minted.token)).toBeNull();
  });
});

describe.skipIf(!hasTestDb)("agent install: bundle per choices (database)", () => {
  let db: Db;
  beforeEach(async () => {
    db = await testDb();
    await resetDb(db);
  });

  test("Flux: read-only, hub URL and cluster id filled, no command key; Flux source found by the agent", async () => {
    const o = await org(db);
    const c = await cluster(db, o.id, { name: "k8s-prod", driver: "flux" });
    expect((await getInstallSettings(db, o.id, c.id)).fluxSourceFrom).toBe("default");
    await ingestReport(db, c.id, { agentVersion: "test", kubeVersion: "v1.34.5", releases: [], crds: [], fluxSources: [{ namespace: "flux-system", name: "flux-system", url: "https://user:pw@github.com/acme/infra" }] });
    const s = await getInstallSettings(db, o.id, c.id);
    expect(s).toMatchObject({ fluxSource: { namespace: "flux-system", name: "flux-system" }, fluxSourceFrom: "agent", helmHistory: false });
    // Credentials never kept from a reported URL.
    expect(s.detectedSources[0]!.url).toBe("https://github.com/acme/infra");

    const { token } = await mintBootstrapToken(db, o.id, c.id, "Owner");
    const yaml = (await installBundle(db, c.id, token, deps))!.yaml;
    expect(yaml).not.toContain("CHANGE-ME");
    expect(envOf(yaml)).toMatchObject({ CHARTHOUSE_URL: "https://charthouse.example.com", CHARTHOUSE_CLUSTER_ID: c.id, COLLECT_HELM_SECRETS: "false" });
    expect(envOf(yaml).COMMAND_PUBLIC_KEY).toBeUndefined();
    expect(docs(yaml).some((d) => d.metadata.name === "charthouse-agent-helm-secrets" || d.roleRef?.name === "admin")).toBe(false);
    expect(docs(yaml).find((d) => d.metadata.name === "charthouse-agent-bootstrap")).toMatchObject({ stringData: { token } } as never);
    const summary = await agentInstallSummary(db, o.id, c.id, deps);
    expect(summary.access.excluded).toContain("You chose Flux, so the agent never writes to the cluster");
    expect(summary.commandKeyIncluded).toBe(false);
  });

  test("Helm: RoleBindings exactly for the listed namespaces, Secrets read, command key; CRD apply and migration only when chosen", async () => {
    const o = await org(db);
    const c = await cluster(db, o.id, { name: "edge", driver: "helm" });
    // Defaults for a direct driver: Helm history on.
    expect((await getInstallSettings(db, o.id, c.id)).helmHistory).toBe(true);
    await saveInstallSettings(db, o.id, c.id, { namespaces: ["billing", "apps"] }, "Owner");
    let yaml = (await installBundle(db, c.id, (await mintBootstrapToken(db, o.id, c.id, "Owner")).token, deps))!.yaml;
    const bindings = docs(yaml).filter((d) => d.kind === "RoleBinding" && d.roleRef?.name === "admin").map((d) => d.metadata.namespace);
    expect(bindings).toEqual(["apps", "billing"]);
    expect(yaml).not.toContain("CHANGE-ME");
    expect(envOf(yaml)).toMatchObject({ COLLECT_HELM_SECRETS: "true", COMMAND_PUBLIC_KEY: "MCowBQYDK2VwAyEAtest" });
    expect(docs(yaml).some((d) => d.metadata.name === "charthouse-agent-crds")).toBe(false);
    expect(docs(yaml).some((d) => d.metadata.name === "charthouse-agent-storage-migration")).toBe(false);

    await ingestReport(db, c.id, {
      agentVersion: "test",
      kubeVersion: "v1.34.5",
      releases: [],
      crds: [{ name: "certificates.cert-manager.io", group: "cert-manager.io", kind: "Certificate", scope: "Namespaced", servedVersions: ["v1"], storageVersion: "v1", storedVersions: ["v1"], specDigest: "0".repeat(64) }],
    });
    await saveInstallSettings(db, o.id, c.id, { applyCrds: true, migrateStorage: true, inClusterHub: true }, "Owner");
    yaml = (await installBundle(db, c.id, (await mintBootstrapToken(db, o.id, c.id, "Owner")).token, deps))!.yaml;
    expect(docs(yaml).some((d) => d.metadata.name === "charthouse-agent-crds" && d.kind === "ClusterRole")).toBe(true);
    const migration = docs(yaml).find((d) => d.metadata.name === "charthouse-agent-storage-migration" && d.kind === "ClusterRole")!;
    expect(JSON.stringify(migration.rules)).toContain("cert-manager.io");
    expect(envOf(yaml).CHARTHOUSE_URL).toBe("http://charthouse-api.charthouse.svc.cluster.local:3001");

    await expect(saveInstallSettings(db, o.id, c.id, { namespaces: ["Not_A_Namespace"] }, "Owner")).rejects.toThrow(/namespace/);
    const values = await agentValues(db, o.id, c.id, deps, null);
    expect(values).toContain("applyCrds: true");
  });

  test("GitOps drivers ignore direct-only settings", async () => {
    const o = await org(db);
    const c = await cluster(db, o.id, { name: "argo", driver: "argocd" });
    const s = await saveInstallSettings(db, o.id, c.id, { namespaces: ["apps"], applyCrds: true, sopsAgeKey: true }, "Owner");
    expect(s).toMatchObject({ namespaces: [], applyCrds: false, sopsAgeKey: false });
  });
});

describe.skipIf(!hasTestDb)("existing releases (database)", () => {
  let db: Db;
  beforeEach(async () => {
    db = await testDb();
    await resetDb(db);
  });

  test("lists what Charthouse doesn't deliver, with adoptability, catalog and import links", async () => {
    const o = await org(db);
    await saveChoices(db, o.id, { drivers: ["flux"], teamSize: "solo", chartSecrets: false, authoring: false }, "Owner");
    await authoredChart(db, o.id, "podinfo", [{}]);
    await cluster(db, o.id, { name: "k8s-prod" }, [
      { chart: "podinfo", version: "0.1.0", owner: "repo" },
      { chart: "cilium", version: "1.16.5", owner: "repo" },
      { chart: "mine", version: "1.0.0" },
      { chart: "legacy", version: "2.0.0", owner: "outside" },
    ]);
    await cluster(db, o.id, { name: "silent" });
    const out = await existingReleases(db, o.id);
    const byName = Object.fromEntries(out.releases.map((r) => [r.name, r]));
    // Charthouse's own release isn't listed.
    expect(Object.keys(byName).sort()).toEqual(["cilium", "legacy", "podinfo"]);
    expect(byName.podinfo).toMatchObject({ deliveredBy: "gitops", adoptable: true, chartId: expect.any(String), versionInCatalog: true, automation: null });
    expect(byName.cilium).toMatchObject({ chartId: null, importHref: "/charts/import?chart=cilium&version=1.16.5" });
    // A plain Helm release on a Flux cluster: not adoptable by this driver.
    expect(byName.legacy).toMatchObject({ deliveredBy: "outside", adoptable: false });

    const other = await org(db);
    expect((await existingReleases(db, other.id)).releases).toEqual([]);
  });
});
