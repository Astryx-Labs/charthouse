/**
 * Chart secrets against the database: only ciphertext and references are
 * accepted, recipients come from cluster/environment keys plus editors, drift
 * flags re-encryption, and the values preview renders and holds per driver.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { encryptSecretManifest } from "@charthouse/core/sops";
import { generateX25519Identity, identityToRecipient } from "age-encryption";
import { parse, parseAllDocuments, stringify } from "yaml";

import { addAgeKey, getChartSecrets, saveChartSecret, scopeTarget, setChartSecretSettings, setClusterSettings, setStore } from "./secrets";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";
import { effectiveValues } from "./values";

const prodKey = await identityToRecipient(await generateX25519Identity());
const newKey = await identityToRecipient(await generateX25519Identity());
const editorKey = await identityToRecipient(await generateX25519Identity());

describe.skipIf(!hasTestDb)("chart secrets (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  async function setup(driver: "flux" | "argocd" | "helm" = "flux") {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "billing", [{}]);
    const c = await cluster(db, o.id, { name: "prod-a", environment: "prod", driver }, [{ chart: "billing", version: "0.1.0", namespace: "billing" }]);
    await addAgeKey(db, o.id, { scope: { kind: "environment", value: "prod" }, name: "prod flux", recipient: prodKey }, "alice");
    await setChartSecretSettings(
      db,
      o.id,
      chart.chartId,
      {
        keys: [
          { key: "auth.password", mode: "secret", valuePath: "auth.existingSecret" },
          { key: "DB_URL", mode: "values", valuePath: "db.url" },
          { key: "MAPBOX_TOKEN", mode: "values" },
        ],
        editors: [{ name: "alice", recipient: editorKey }],
      },
      "alice",
    );
    return { db, o, chart, c };
  }

  test("age keys: private keys refused", async () => {
    const { db, o } = await setup();
    await expect(addAgeKey(db, o.id, { scope: { kind: "environment", value: "prod" }, name: "oops", recipient: await generateX25519Identity() }, "alice")).rejects.toThrow(/PRIVATE key/);
  });

  test("SOPS: plaintext refused; a browser-encrypted Secret to every recipient accepted; drift flags re-encryption", async () => {
    const { db, o, chart } = await setup();
    const scope = { kind: "environment" as const, value: "prod" };
    const target = await scopeTarget(db, o.id, chart.chartId, scope);
    expect(target.secretName).toBe("billing-secrets-env-prod");
    expect(target.namespace).toBe("billing");
    expect(target.recipients.map((r) => r.recipient).sort()).toEqual([prodKey, editorKey].sort());

    const plaintext = stringify({ apiVersion: "v1", kind: "Secret", metadata: { name: target.secretName, namespace: "billing" }, stringData: { "auth.password": "hunter2" } });
    await expect(saveChartSecret(db, o.id, { chartId: chart.chartId, scope, external: null, sops: { document: plaintext } }, "alice")).rejects.toThrow(/plaintext is never accepted/);

    const onlyProd = await encryptSecretManifest({ name: target.secretName, namespace: "billing", values: { "auth.password": "hunter2" }, recipients: [prodKey] });
    await expect(saveChartSecret(db, o.id, { chartId: chart.chartId, scope, external: null, sops: { document: onlyProd } }, "alice")).rejects.toThrow(/every required recipient/);

    const doc = await encryptSecretManifest({ name: target.secretName, namespace: "billing", values: { "auth.password": "hunter2", DB_URL: "postgres://x" }, recipients: target.recipients.map((r) => r.recipient) });
    await saveChartSecret(db, o.id, { chartId: chart.chartId, scope, external: null, sops: { document: doc } }, "alice");
    let tab = await getChartSecrets(db, o.id, chart.chartId);
    expect(tab.scopes[0]!.sops!.keys).toEqual(["DB_URL", "auth.password"]);
    expect(tab.scopes[0]!.needsReencryption).toBe(false);
    expect(JSON.stringify(tab)).not.toContain("hunter2");

    // A new key for the environment: the stored document now misses a recipient.
    await addAgeKey(db, o.id, { scope: { kind: "environment", value: "prod" }, name: "rotated", recipient: newKey }, "alice");
    tab = await getChartSecrets(db, o.id, chart.chartId);
    expect(tab.scopes[0]!.needsReencryption).toBe(true);
    expect(tab.scopes[0]!.missingRecipients).toEqual([newKey]);
  });

  test("values preview: Flux gets the encrypted Secret, valuesFrom and decryption", async () => {
    const { db, o, chart, c } = await setup();
    const scope = { kind: "environment" as const, value: "prod" };
    const target = await scopeTarget(db, o.id, chart.chartId, scope);
    const doc = await encryptSecretManifest({ name: target.secretName, namespace: "billing", values: { "auth.password": "pw", DB_URL: "postgres://x", MAPBOX_TOKEN: "pk.x" }, recipients: target.recipients.map((r) => r.recipient) });
    await saveChartSecret(db, o.id, { chartId: chart.chartId, scope, external: null, sops: { document: doc } }, "alice");

    const eff = await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: c.id });
    expect(eff.secretHolds).toEqual([]);
    expect(eff.secretDelivery).toEqual({ via: "git", summary: "In the Git change: 1 SOPS Secret (Flux decrypts)" });
    const secretFile = eff.delivery.find((f) => f.path.endsWith("secret-environment-prod.sops.yaml"))!;
    expect(secretFile.content).toBe(doc);
    const patch = parse(eff.delivery.find((f) => f.path.endsWith("values-patch.yaml"))!.content);
    expect(patch.spec.values.auth.existingSecret).toBe("billing-secrets-env-prod");
    expect(patch.spec.valuesFrom).toEqual([{ kind: "Secret", name: "billing-secrets-env-prod", valuesKey: "DB_URL", targetPath: "db.url" }, { kind: "Secret", name: "billing-secrets-env-prod", valuesKey: "MAPBOX_TOKEN", targetPath: "MAPBOX_TOKEN" }]);
    const ks = parseAllDocuments(eff.delivery.find((f) => f.path.endsWith(".flux.yaml"))!.content).map((d) => d.toJS());
    expect(ks.at(-1).spec.decryption).toEqual({ provider: "sops", secretRef: { name: "sops-age" } });
  });

  test("external: ExternalSecret from the environment's store reference; held without one", async () => {
    const { db, o, chart, c } = await setup();
    const scope = { kind: "environment" as const, value: "prod" };
    await saveChartSecret(db, o.id, { chartId: chart.chartId, scope, external: { keys: ["MAPBOX_TOKEN"] } }, "alice");
    let eff = await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: c.id });
    expect(eff.secretHolds[0]).toMatch(/no ExternalSecrets store registered/);

    await setStore(db, o.id, { kind: "SecretStore", nameTemplate: "{namespace}-secret-store", provider: "aws-secrets-manager", scope }, "alice");
    eff = await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: c.id });
    // Only MAPBOX_TOKEN has a value: the other declared keys still hold the target.
    expect(eff.secretHolds).toEqual([expect.stringMatching(/^Secret keys auth.password, DB_URL have no value for cluster prod-a \(environment prod\)/)]);
    await saveChartSecret(db, o.id, { chartId: chart.chartId, scope, external: { keys: ["MAPBOX_TOKEN", "DB_URL", "auth.password"] } }, "alice");
    eff = await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: c.id });
    expect(eff.secretHolds).toEqual([]);
    const es = parse(eff.delivery.find((f) => f.path.endsWith("externalsecret.yaml"))!.content);
    expect(es.spec.secretStoreRef).toEqual({ kind: "SecretStore", name: "billing-secret-store" });
    expect(es.spec.dataFrom[0].find.name.regexp).toBe("^billing/prod/(auth\\.password|DB_URL|MAPBOX_TOKEN)$");
  });

  test("argocd: values mode and SOPS without the plugin flag hold the target (nothing would deliver them)", async () => {
    const { db, o, chart, c } = await setup("argocd");
    const scope = { kind: "environment" as const, value: "prod" };
    const target = await scopeTarget(db, o.id, chart.chartId, scope);
    const doc = await encryptSecretManifest({ name: target.secretName, namespace: "billing", values: { "auth.password": "pw", DB_URL: "x", MAPBOX_TOKEN: "y" }, recipients: target.recipients.map((r) => r.recipient) });
    await saveChartSecret(db, o.id, { chartId: chart.chartId, scope, external: null, sops: { document: doc } }, "alice");
    let eff = await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: c.id });
    expect(eff.secretHolds.join("\n")).toMatch(/Argo CD can't read Secrets into Helm values \(DB_URL, MAPBOX_TOKEN\)/);
    expect(eff.secretHolds.join("\n")).toMatch(/no SOPS plugin/);
    await setClusterSettings(db, o.id, c.id, { decryptInCluster: true, readSecretsInCluster: false, argocdSopsPlugin: false }, "alice");
    eff = await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: c.id });
    expect(eff.secretHolds.join("\n")).toMatch(/no SOPS plugin/);
  });

  test("helm: the values preview says the agent applies the secrets before helm upgrade", async () => {
    const { db, o, chart, c } = await setup("helm");
    const scope = { kind: "environment" as const, value: "prod" };
    const target = await scopeTarget(db, o.id, chart.chartId, scope);
    const doc = await encryptSecretManifest({ name: target.secretName, namespace: "billing", values: { "auth.password": "pw", DB_URL: "x", MAPBOX_TOKEN: "y" }, recipients: target.recipients.map((r) => r.recipient) });
    await saveChartSecret(db, o.id, { chartId: chart.chartId, scope, external: null, sops: { document: doc } }, "alice");
    let eff = await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: c.id });
    expect(eff.secretHolds.join("\n")).toMatch(/decrypt secrets in-cluster/);
    await setClusterSettings(db, o.id, c.id, { decryptInCluster: true, readSecretsInCluster: false, argocdSopsPlugin: false }, "alice");
    eff = await effectiveValues(db, o.id, { chartId: chart.chartId, clusterId: c.id });
    expect(eff.secretHolds).toEqual([]);
    expect(eff.secretDelivery!.via).toBe("agent");
    expect(eff.secretDelivery!.summary).toMatch(/decrypts 1 SOPS Secret .* before helm upgrade/);
  });
});
