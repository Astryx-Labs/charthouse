/**
 * Chart secrets through delivery, against a real database: a target whose
 * secrets can't reach its cluster is held at plan and at delivery the same
 * way for flux, argocd, helm and managed (and blocks the wave gate); on helm
 * and managed the signed helm-upgrade carries the secrets part (references
 * and ciphertext only); scoping stays per organization.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { generateSigningKey, publicKeyFromBase64, verifyCommand, type HelmUpgradePayload } from "@charthouse/core/commands";
import { encryptSecretManifest } from "@charthouse/core/sops";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { generateX25519Identity, identityToRecipient } from "age-encryption";
import { parse } from "yaml";

import { commandSigner, ingestCapabilities, leaseCommands, setOptIn, signingInfo } from "./commands";
import { advance, approve, createRollout, getRollout, previewRollout } from "./rollouts";
import { addAgeKey, deleteChartSecret, getChartSecrets, saveChartSecret, scopeTarget, secretPlanFor, secretPlansFor, setChartSecretSettings, setClusterSettings, setStore } from "./secrets";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";

const signer = commandSigner(generateSigningKey().privateKeyPem);
const signing = signingInfo(signer);
const NO_GITOPS = { resolveToken: async () => null, localRoot: null };
const DRIVERS = ["flux", "argocd", "helm", "managed"] as const;
const PLAINTEXT = "hunter2-correct-horse";
const stagingKey = await identityToRecipient(await generateX25519Identity());
const CAPS = {
  commandsEnabled: true,
  helm: { available: true, version: "v3.22.1" },
  applyCrds: true,
  releases: { allNamespaces: true, namespaces: {} },
  secrets: { sopsKey: true, externalSecrets: { allNamespaces: true, namespaces: {} } },
};

/** billing-api 0.1.0 → 0.2.0 declaring one secret key, a cluster per driver on 0.1.0 in staging, and a staging age key. */
async function setup(db: Db, drivers: readonly (typeof DRIVERS)[number][] = DRIVERS) {
  const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
  const chart = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 3 } }]);
  const ids: Record<string, string> = {};
  for (const d of drivers) ids[d] = (await cluster(db, o.id, { name: `stg-${d}`, environment: "staging", driver: d }, [{ chart: "billing-api", version: "0.1.0" }])).id;
  await addAgeKey(db, o.id, { scope: { kind: "environment", value: "staging" }, name: "staging", recipient: stagingKey }, "alice");
  await setChartSecretSettings(db, o.id, chart.chartId, { keys: [{ key: "auth.password", mode: "secret", valuePath: "auth.existingSecret" }], editors: [] }, "alice");
  const scope = { kind: "environment" as const, value: "staging" };
  const saveSops = async () => {
    const target = await scopeTarget(db, o.id, chart.chartId, scope);
    const document = await encryptSecretManifest({ name: target.secretName, namespace: target.namespace, values: { "auth.password": PLAINTEXT }, recipients: target.recipients.map((r) => r.recipient) });
    await saveChartSecret(db, o.id, { chartId: chart.chartId, scope, external: null, sops: { document } }, "alice");
    return document;
  };
  const input = { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["staging"], waves: "single" as const } };
  const start = async () => {
    const { ref } = await createRollout(db, o.id, input, o.owner);
    await approve(db, o.id, ref, o.members[0]!);
    await advance(db, o.id, NO_GITOPS, ref, o.owner);
    return ref;
  };
  const direct = async (d: "helm" | "managed", caps: Record<string, unknown> = CAPS) => {
    await setOptIn(db, o.id, ids[d]!, { directApply: true }, "Owner", signing);
    await ingestCapabilities(db, ids[d]!, caps as typeof CAPS);
    await setClusterSettings(db, o.id, ids[d]!, { decryptInCluster: true, readSecretsInCluster: false, argocdSopsPlugin: false }, "alice");
  };
  return { o, chart, ids, scope, saveSops, input, start, direct };
}

describe.skipIf(!hasTestDb)("chart secrets through delivery (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("plan: a declared secret key with no value holds every driver's cluster back, with the reason", async () => {
    const db = await testDb();
    const { o, input } = await setup(db);
    const plan = await previewRollout(db, o.id, input);
    expect(plan.targets).toEqual([]);
    const held = plan.excluded.filter((e) => e.blocked).sort((a, b) => a.name.localeCompare(b.name));
    expect(held.map((e) => e.name)).toEqual(["stg-argocd", "stg-flux", "stg-helm", "stg-managed"]);
    for (const e of held) expect(e.reason).toBe("chart secrets: Secret key auth.password has no value for cluster " + e.name + " (environment staging): set it on the chart's Secrets tab (External Secrets or SOPS) for this environment or cluster, then re-deliver");
  });

  test("plan: with SOPS set, flux and the opted-in direct drivers are targets that say how secrets arrive; argocd without the plugin stays held", async () => {
    const db = await testDb();
    const { o, ids, input, saveSops } = await setup(db);
    await saveSops();
    for (const d of ["helm", "managed"] as const) await setClusterSettings(db, o.id, ids[d]!, { decryptInCluster: true, readSecretsInCluster: false, argocdSopsPlugin: false }, "alice");
    const plan = await previewRollout(db, o.id, input);
    const by = new Map(plan.targets.map((t) => [t.name, t]));
    expect([...by.keys()].sort()).toEqual(["stg-flux", "stg-helm", "stg-managed"]);
    expect(by.get("stg-flux")!.secrets).toEqual({ via: "git", summary: "In the Git change: 1 SOPS Secret (Flux decrypts)" });
    for (const d of ["stg-helm", "stg-managed"]) {
      expect(by.get(d)!.secrets!.via).toBe("agent");
      expect(by.get(d)!.secrets!.summary).toMatch(/^The agent decrypts 1 SOPS Secret with its in-cluster age key and applies it in the release namespace before helm upgrade/);
    }
    expect(plan.excluded.find((e) => e.name === "stg-argocd")!.reason).toMatch(/^chart secrets: .*no SOPS plugin/);
    // The stored rollout keeps it for the rollout page.
    const { ref } = await createRollout(db, o.id, input, o.owner);
    expect((await getRollout(db, o.id, ref)).targets.find((t) => t.name === "stg-helm")!.secrets!.via).toBe("agent");
  });

  test("helm / managed: the signed helm-upgrade carries the SOPS ciphertext and the Secret name; never plaintext", async () => {
    const db = await testDb();
    const { o, ids, saveSops, start, direct } = await setup(db, ["helm", "managed"]);
    const doc = await saveSops();
    await direct("helm");
    await direct("managed");
    const ref = await start();
    for (const d of ["helm", "managed"] as const) {
      const t = (await getRollout(db, o.id, ref)).targets.find((x) => x.name === `stg-${d}`)!;
      expect(t.status).toBe("pending");
      expect(t.note).toMatch(/the agent first applies 1 SOPS Secret \(decrypted in-cluster\) in the release namespace/);
      const lease = await leaseCommands(db, { clusterId: ids[d]!, organizationId: o.id }, signer, { get: async () => null } as never);
      expect(lease.commands).toHaveLength(1);
      const v = verifyCommand(lease.commands[0]!, { publicKey: publicKeyFromBase64(signer.publicKey), clusterId: ids[d]!, organizationId: o.id });
      expect(v.ok).toBe(true);
      const payload = (v as { envelope: { payload: HelmUpgradePayload } }).envelope.payload;
      expect(payload.secrets).toEqual({ externalSecrets: [], sopsSecrets: [{ name: "billing-api-secrets-env-staging", scope: "environment staging", document: doc }], values: [] });
      expect(parse(payload.valuesYaml).auth.existingSecret).toBe("billing-api-secrets-env-staging");
    }
    // Nothing the hub stored or signed holds the plaintext.
    const rows = await db.select().from(schema.agentCommands);
    expect(JSON.stringify(rows)).not.toContain(PLAINTEXT);
  });

  test("helm: an ExternalSecret goes in the signed command; RBAC the agent reported missing holds it", async () => {
    const db = await testDb();
    const { o, ids, chart, scope, start, direct } = await setup(db, ["helm"]);
    await setStore(db, o.id, { kind: "SecretStore", nameTemplate: "{namespace}-secret-store", provider: "aws-secrets-manager", scope }, "alice");
    await saveChartSecret(db, o.id, { chartId: chart.chartId, scope, external: { keys: ["auth.password"] } }, "alice");
    await direct("helm", { ...CAPS, secrets: { sopsKey: false, externalSecrets: { allNamespaces: false, namespaces: { "billing-api": false } } } });
    let ref = await start();
    let t = (await getRollout(db, o.id, ref)).targets[0]!;
    expect(t.status).toBe("held");
    expect(t.deliveryRef).toBe("hold:secrets");
    expect(t.note).toMatch(/lacks RBAC to apply ExternalSecrets in billing-api/);

    await ingestCapabilities(db, ids.helm!, { ...CAPS, secrets: { sopsKey: false, externalSecrets: { allNamespaces: false, namespaces: { "billing-api": true } } } });
    await db.delete(schema.rollouts);
    ref = await start();
    t = (await getRollout(db, o.id, ref)).targets[0]!;
    expect(t.status).toBe("pending");
    const lease = await leaseCommands(db, { clusterId: ids.helm!, organizationId: o.id }, signer, { get: async () => null } as never);
    const payload = lease.commands[0]!.envelope.payload as HelmUpgradePayload;
    expect(payload.secrets!.sopsSecrets).toEqual([]);
    expect(payload.secrets!.externalSecrets).toHaveLength(1);
    const es = parse(payload.secrets!.externalSecrets[0]!.manifest);
    expect(es).toMatchObject({ kind: "ExternalSecret", metadata: { name: "billing-api-secrets", namespace: "billing-api" }, spec: { secretStoreRef: { name: "billing-api-secret-store" } } });
    expect(parse(payload.valuesYaml).auth.existingSecret).toBe("billing-api-secrets");
  });

  test("helm: an agent without an age key, or one that predates secrets, holds the target with the reason", async () => {
    const db = await testDb();
    const { o, ids, saveSops, start, direct } = await setup(db, ["helm"]);
    await saveSops();
    await direct("helm", { ...CAPS, secrets: { sopsKey: false, externalSecrets: { allNamespaces: true, namespaces: {} } } });
    let ref = await start();
    expect((await getRollout(db, o.id, ref)).targets[0]!.note).toMatch(/agent has no age key \(SOPS_AGE_KEY_FILE\)/);
    const { secrets: _drop, ...old } = CAPS;
    await ingestCapabilities(db, ids.helm!, old as typeof CAPS);
    await db.delete(schema.rollouts);
    ref = await start();
    const t = (await getRollout(db, o.id, ref)).targets[0]!;
    expect(t.note).toMatch(/predates it/);
    expect((await leaseCommands(db, { clusterId: ids.helm!, organizationId: o.id }, signer, { get: async () => null } as never)).commands).toEqual([]);
  });

  test("delivery: secrets removed after planning hold flux and helm alike, and block the wave gate", async () => {
    const db = await testDb();
    const { o, chart, input, saveSops, direct } = await setup(db, ["flux", "helm"]);
    await saveSops();
    await direct("helm");
    const { ref } = await createRollout(db, o.id, input, o.owner);
    expect((await getRollout(db, o.id, ref)).targets).toHaveLength(2);
    // Someone deletes the scope's secrets before the wave goes out.
    const tab = await getChartSecrets(db, o.id, chart.chartId);
    await deleteChartSecret(db, o.id, tab.scopes[0]!.id);
    await approve(db, o.id, ref, o.members[0]!);
    await advance(db, o.id, NO_GITOPS, ref, o.owner);
    const r = await getRollout(db, o.id, ref);
    for (const t of r.targets) {
      expect(t.status).toBe("held");
      expect(t.deliveryRef).toBe("hold:secrets");
      expect(t.note).toMatch(/^Chart secrets: Secret key auth.password has no value for cluster stg-(flux|helm)/);
    }
    expect(r.status).toBe("running");
    // A direct target held for secrets doesn't slip through the gate like one held for "direct apply off".
    await expect(advance(db, o.id, NO_GITOPS, ref, o.owner)).rejects.toThrow(/Wave 1 has 2 held clusters/);
  });

  test("scoping: another organization's chart or cluster is never planned", async () => {
    const db = await testDb();
    const a = await setup(db, ["helm"]);
    const b = await org(db);
    const bCluster = await cluster(db, b.id, { name: "b-helm", environment: "staging", driver: "helm" }, [{ chart: "billing-api", version: "0.1.0" }]);
    const release = { name: "billing-api", namespace: "billing-api" };
    await expect(secretPlanFor(db, b.id, { chartId: a.chart.chartId, clusterId: bCluster.id, release })).rejects.toThrow(/not found/i);
    await expect(secretPlanFor(db, a.o.id, { chartId: a.chart.chartId, clusterId: bCluster.id, release })).rejects.toThrow(/not found/i);
    await expect(secretPlansFor(db, b.id, a.chart.chartId, [{ clusterId: bCluster.id, release }])).rejects.toThrow(/not found/i);
    const plans = await secretPlansFor(db, a.o.id, a.chart.chartId, [{ clusterId: bCluster.id, release }, { clusterId: a.ids.helm!, release }]);
    expect([...plans.keys()]).toEqual([a.ids.helm!]);
  });
});
