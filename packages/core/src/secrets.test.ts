import { describe, expect, test } from "bun:test";

import { parse, parseAllDocuments } from "yaml";

import { checkExternalScope, checkKeySpecs, planSecrets, recipientDrift, requiredRecipients, secretDelivery, secretNameFor, type ClusterSecretFacts, type ScopeSecrets, type SecretKeySpec } from "./secrets";
import { renderDelivery } from "./values";

const AGE_PROD = `age1${"q".repeat(58)}`;
const AGE_EDGE = `age1${"p".repeat(58)}`;

const specs: SecretKeySpec[] = [
  { key: "auth.password", mode: "secret", valuePath: "auth.existingSecret" },
  { key: "db.url", mode: "values" },
];

const cluster = (over: Partial<ClusterSecretFacts> = {}): ClusterSecretFacts => ({
  id: "c1",
  name: "prod-use1-a",
  environment: "prod",
  labels: { tier: "edge" },
  driver: "flux",
  ageRecipients: [AGE_PROD],
  store: { kind: "SecretStore", nameTemplate: "{namespace}-secret-store", provider: "aws-secrets-manager" },
  decryptInCluster: false,
  readSecretsInCluster: false,
  argocdSopsPlugin: false,
  ...over,
});

const release = { name: "billing", namespace: "billing" };

const sopsScope = (label: string, scope: ScopeSecrets["scope"], keys: string[], recipients = [AGE_PROD], namespace = "billing"): ScopeSecrets => ({
  scope,
  label,
  external: null,
  sops: { name: secretNameFor("billing", scope), namespace, keys, recipients, document: `apiVersion: v1\nkind: Secret\nsops: {}\n# ${label}\n`, valuesDocument: null },
});

describe("checkKeySpecs / checkExternalScope", () => {
  test("secret mode needs a value path; paths are dotted identifiers", () => {
    expect(checkKeySpecs(specs)).toEqual([]);
    expect(checkKeySpecs([{ key: "auth.password", mode: "secret" }])[0]).toMatch(/value path/);
    expect(checkKeySpecs([{ key: "a b", mode: "values" }])[0]).toMatch(/dotted/);
    expect(checkKeySpecs([{ key: "a", mode: "values" }, { key: "a.b", mode: "values" }])).toEqual(["a.b is inside a"]);
  });
  test("external scopes: KEY names and templates, no values", () => {
    expect(checkExternalScope({ keys: ["MAPBOX_TOKEN"], prefixTemplate: "{chart}/{environment}/" })).toEqual([]);
    expect(checkExternalScope({ keys: [] }).length).toBe(1);
    expect(checkExternalScope({ keys: ["A"], prefixTemplate: "{app}/" })[0]).toMatch(/unknown variable \{app\}/);
    expect(checkExternalScope({ keys: ["A"], overrides: { B: { property: "p" } } })[0]).toMatch(/isn't listed/);
  });
});

describe("planSecrets", () => {
  test("precedence: env then cluster; secret names and valuesFrom per winner (flux)", () => {
    const env = sopsScope("environment prod", { kind: "environment", value: "prod" }, ["auth.password", "db.url"]);
    const clusterScope = sopsScope("cluster prod-use1-a", { kind: "cluster", value: "c1" }, ["db.url"]);
    const plan = planSecrets({ chart: "billing", specs, scopes: [clusterScope, env], cluster: cluster(), release });
    expect(plan.holds).toEqual([]);
    expect(plan.sopsDecryptor).toBe("flux");
    expect(plan.sopsDocs.map((d) => d.label)).toEqual(["environment prod", "cluster prod-use1-a"]);
    expect(plan.secretNames).toEqual({ auth: { existingSecret: "billing-secrets-env-prod" } });
    expect(plan.valuesFrom).toEqual([{ name: "billing-secrets-cluster-c1", key: "db.url", targetPath: "db.url" }]);
    expect(plan.agent).toBeNull();
  });

  test("holds: not encrypted for this cluster, wrong namespace, no key", () => {
    const env = sopsScope("environment prod", { kind: "environment", value: "prod" }, ["db.url"], [AGE_EDGE], "other");
    const plan = planSecrets({ chart: "billing", specs, scopes: [env], cluster: cluster(), release });
    expect(plan.holds.join("\n")).toMatch(/not encrypted for this cluster/);
    expect(plan.holds.join("\n")).toMatch(/namespace other/);
    expect(planSecrets({ chart: "billing", specs, scopes: [env], cluster: cluster({ ageRecipients: [] }), release }).holds[0]).toMatch(/No SOPS age key/);
  });

  test("external on AWS (one store per namespace): SecretStore <ns>-secret-store, dataFrom find by regexp with rewrite", () => {
    const envSpecs: SecretKeySpec[] = [
      { key: "MAPBOX_TOKEN", mode: "values", valuePath: "env.MAPBOX_TOKEN" },
      { key: "DB_PASSWORD", mode: "secret", valuePath: "db.existingSecret" },
      { key: "API.KEY", mode: "values" },
    ];
    const scope: ScopeSecrets = { scope: { kind: "environment", value: "prod" }, label: "environment prod", external: { keys: ["MAPBOX_TOKEN", "DB_PASSWORD", "API.KEY"] }, sops: null };
    const plan = planSecrets({ chart: "storefront", specs: envSpecs, scopes: [scope], cluster: cluster(), release: { name: "storefront", namespace: "storefront" } });
    expect(plan.holds).toEqual([]);
    expect(plan.externalVia).toBe("git");
    expect(parse(plan.externalSecret!)).toEqual({
      apiVersion: "external-secrets.io/v1",
      kind: "ExternalSecret",
      metadata: { name: "storefront-secrets", namespace: "storefront", labels: { "app.kubernetes.io/managed-by": "charthouse" } },
      spec: {
        refreshInterval: "1h",
        secretStoreRef: { kind: "SecretStore", name: "storefront-secret-store" },
        target: { name: "storefront-secrets", creationPolicy: "Owner", deletionPolicy: "Retain" },
        dataFrom: [
          {
            find: { conversionStrategy: "Default", decodingStrategy: "None", name: { regexp: "^storefront/prod/(API\\.KEY|DB_PASSWORD|MAPBOX_TOKEN)$" } },
            rewrite: [{ regexp: { source: "storefront/prod/(.*)", target: "$1" } }],
          },
        ],
      },
    });
    expect(plan.secretNames).toEqual({ db: { existingSecret: "storefront-secrets" } });
    expect(plan.valuesFrom).toEqual([
      { name: "storefront-secrets", key: "API.KEY", targetPath: "API.KEY" },
      { name: "storefront-secrets", key: "MAPBOX_TOKEN", targetPath: "env.MAPBOX_TOKEN" },
    ]);
  });

  test("external: pinned property becomes a data entry; Azure Key Vault names from the template", () => {
    const scope: ScopeSecrets = { scope: { kind: "environment", value: "prod" }, label: "environment prod", external: { keys: ["DB_PASSWORD", "auth.password"], overrides: { "auth.password": { remoteKey: "shared/auth", property: "password" } } }, sops: null };
    const aws = parse(planSecrets({ chart: "billing", specs, scopes: [scope], cluster: cluster(), release }).externalSecret!);
    expect(aws.spec.data).toEqual([{ secretKey: "auth.password", remoteRef: { key: "shared/auth", property: "password" } }]);
    expect(aws.spec.dataFrom[0].find.name.regexp).toBe("^billing/prod/(DB_PASSWORD)$");

    const az = parse(planSecrets({ chart: "billing", specs, scopes: [scope], cluster: cluster({ store: { kind: "SecretStore", nameTemplate: "{namespace}-azure", provider: "azure-keyvault" } }), release }).externalSecret!);
    expect(az.spec.secretStoreRef).toEqual({ kind: "SecretStore", name: "billing-azure" });
    expect(az.spec.dataFrom).toBeUndefined();
    expect(az.spec.data).toEqual([
      { secretKey: "auth.password", remoteRef: { key: "shared/auth", property: "password" } },
      { secretKey: "DB_PASSWORD", remoteRef: { key: "billing-prod-db-password" } },
    ]);
  });

  test("external holds: no store, no environment for {environment}", () => {
    const scope: ScopeSecrets = { scope: { kind: "cluster", value: "c1" }, label: "cluster prod-use1-a", external: { keys: ["DB_PASSWORD"] }, sops: null };
    expect(planSecrets({ chart: "billing", specs, scopes: [scope], cluster: cluster({ store: null }), release }).holds[0]).toMatch(/no ExternalSecrets store registered/);
    expect(planSecrets({ chart: "billing", specs, scopes: [scope], cluster: cluster({ environment: null }), release }).holds[0]).toMatch(/no environment/);
  });

  test("argocd: values mode held without plugin; sops without plugin is held (nothing would deliver it)", () => {
    const env = sopsScope("environment prod", { kind: "environment", value: "prod" }, ["auth.password", "db.url"]);
    const plan = planSecrets({ chart: "billing", specs, scopes: [env], cluster: cluster({ driver: "argocd" }), release });
    expect(plan.sopsDecryptor).toBe("agent");
    expect(plan.holds.join("\n")).toMatch(/Argo CD can't read Secrets into Helm values \(db.url\)/);
    expect(plan.holds.join("\n")).toMatch(/no SOPS plugin/);
    expect(plan.agent).toBeNull();
    const secretOnly = sopsScope("environment prod", { kind: "environment", value: "prod" }, ["auth.password"]);
    const secretSpecs = specs.filter((s) => s.mode === "secret");
    const still = planSecrets({ chart: "billing", specs: secretSpecs, scopes: [secretOnly], cluster: cluster({ driver: "argocd", decryptInCluster: true }), release });
    expect(still.holds.join("\n")).toMatch(/no SOPS plugin/);
    const ok = planSecrets({ chart: "billing", specs: secretSpecs, scopes: [secretOnly], cluster: cluster({ driver: "argocd", argocdSopsPlugin: true }), release });
    expect(ok.holds).toEqual([]);
    expect(ok.sopsDecryptor).toBe("argocd-plugin");
    expect(ok.agent).toBeNull();
  });

  test("declared keys without a value hold the target, the same for every driver", () => {
    const secretOnly = sopsScope("environment prod", { kind: "environment", value: "prod" }, ["auth.password"]);
    for (const driver of ["flux", "argocd", "helm", "managed"] as const) {
      const plan = planSecrets({ chart: "billing", specs, scopes: [secretOnly], cluster: cluster({ driver, decryptInCluster: true, argocdSopsPlugin: driver === "argocd" }), release });
      expect(plan.holds).toContain("Secret key db.url has no value for cluster prod-use1-a (environment prod): set it on the chart's Secrets tab (External Secrets or SOPS) for this environment or cluster, then re-deliver");
      // No scope covers the cluster at all: every declared key is missing.
      const none = planSecrets({ chart: "billing", specs, scopes: [sopsScope("environment staging", { kind: "environment", value: "staging" }, ["auth.password", "db.url"])], cluster: cluster({ driver }), release });
      expect(none.holds).toEqual([expect.stringMatching(/^Secret keys auth.password, db.url have no value for cluster prod-use1-a/)]);
    }
    // A chart without declared keys or scopes: nothing to hold.
    expect(planSecrets({ chart: "billing", specs: [], scopes: [], cluster: cluster(), release }).holds).toEqual([]);
  });

  test("secretDelivery: the agent for helm / managed, Git for flux / argocd", () => {
    const env: ScopeSecrets = { ...sopsScope("environment prod", { kind: "environment", value: "prod" }, ["auth.password"]), external: { keys: ["db.url"] } };
    const helm = planSecrets({ chart: "billing", specs, scopes: [env], cluster: cluster({ driver: "managed", decryptInCluster: true, readSecretsInCluster: true }), release });
    const d = secretDelivery(helm, "managed")!;
    expect(d.via).toBe("agent");
    expect(d.summary).toMatch(/applies the ExternalSecret/);
    expect(d.summary).toMatch(/decrypts 1 SOPS Secret/);
    expect(d.summary).toMatch(/before helm upgrade/);
    const flux = planSecrets({ chart: "billing", specs, scopes: [env], cluster: cluster(), release });
    expect(secretDelivery(flux, "flux")).toEqual({ via: "git", summary: "In the Git change: ExternalSecret and 1 SOPS Secret (Flux decrypts)" });
    expect(secretDelivery(planSecrets({ chart: "billing", specs: [], scopes: [], cluster: cluster(), release }), "flux")).toBeNull();
  });

  test("helm: agent payload with sops, ExternalSecret and values; read opt-in for external values", () => {
    const env: ScopeSecrets = { ...sopsScope("environment prod", { kind: "environment", value: "prod" }, ["auth.password"]), external: { keys: ["db.url"] } };
    const held = planSecrets({ chart: "billing", specs, scopes: [env], cluster: cluster({ driver: "helm", decryptInCluster: true }), release });
    expect(held.holds.join("\n")).toMatch(/read secrets in-cluster/);
    const plan = planSecrets({ chart: "billing", specs, scopes: [env], cluster: cluster({ driver: "helm", decryptInCluster: true, readSecretsInCluster: true }), release });
    expect(plan.holds).toEqual([]);
    expect(plan.externalVia).toBe("agent");
    expect(plan.agent!.externalSecret).toContain("ExternalSecret");
    expect(plan.agent!.sopsSecrets).toHaveLength(1);
    expect(plan.agent!.values).toEqual([{ secret: "billing-secrets", key: "db.url", targetPath: "db.url" }]);
  });

  test("recipients and drift", () => {
    const clusters = [
      { id: "c1", name: "a", environment: "prod", labels: {}, ageRecipients: [AGE_PROD] },
      { id: "c2", name: "b", environment: "staging", labels: {}, ageRecipients: [AGE_EDGE] },
    ];
    expect(requiredRecipients({ kind: "environment", value: "prod" }, clusters, [])).toEqual([AGE_PROD]);
    expect(recipientDrift([AGE_PROD], [AGE_PROD, AGE_EDGE])).toEqual({ missing: [AGE_EDGE], extra: [], needsReencryption: true });
    expect(recipientDrift([AGE_PROD], [AGE_PROD]).needsReencryption).toBe(false);
  });
});

describe("renderDelivery with secrets", () => {
  const base = {
    cluster: { id: "c1", name: "prod-use1-a", environment: "prod", labels: {} },
    chart: { name: "billing", version: "1.0.0", repoUrl: "oci://r/charts" },
    release,
    layers: [],
    overrides: { replicaCount: 2 },
  };
  const env = sopsScope("environment prod", { kind: "environment", value: "prod" }, ["auth.password", "db.url"]);

  test("Flux: encrypted Secret in the overlay, valuesFrom, secret names, decryption on the Kustomization", () => {
    const secrets = planSecrets({ chart: "billing", specs, scopes: [env], cluster: cluster(), release });
    const files = renderDelivery({ ...base, driver: "flux", secrets });
    const paths = files.map((f) => f.path);
    expect(paths).toContain("clusters/prod-use1-a/billing/secret-environment-prod.sops.yaml");
    expect(files.find((f) => f.path.endsWith(".sops.yaml"))!.content).toBe(env.sops!.document);
    expect(parse(files.find((f) => f.path.endsWith("billing/kustomization.yaml"))!.content).resources).toContain("secret-environment-prod.sops.yaml");
    const patch = parse(files.find((f) => f.path.endsWith("values-patch.yaml"))!.content);
    expect(patch.spec.values).toEqual({ replicaCount: 2, auth: { existingSecret: "billing-secrets-env-prod" } });
    expect(patch.spec.valuesFrom).toEqual([{ kind: "Secret", name: "billing-secrets-env-prod", valuesKey: "db.url", targetPath: "db.url" }]);
    const ks = parseAllDocuments(files.at(-1)!.content).map((d) => d.toJS());
    expect(ks.at(-1).spec.decryption).toEqual({ provider: "sops", secretRef: { name: "sops-age" } });
  });

  test("Argo CD: ExternalSecret as an extra source, secret names as a value file", () => {
    const scope: ScopeSecrets = { scope: { kind: "environment", value: "prod" }, label: "environment prod", external: { keys: ["auth.password"] }, sops: null };
    const secrets = planSecrets({ chart: "billing", specs, scopes: [scope], cluster: cluster({ driver: "argocd" }), release });
    const files = renderDelivery({ ...base, driver: "argocd", secrets });
    expect(files.map((f) => f.path)).toContain("clusters/prod-use1-a/billing-secrets/externalsecret.yaml");
    const app = parse(files.at(-1)!.content);
    expect(app.spec.sources.at(-1).path).toBe("clusters/prod-use1-a/billing-secrets");
    expect(app.spec.sources[0].helm.valueFiles).toEqual(["$values/clusters/prod-use1-a/billing.secret-names.yaml"]);
  });

  test("Argo CD with the plugin flag: KSOPS generator and helm-secrets value files", () => {
    const withValues: ScopeSecrets = { ...env, sops: { ...env.sops!, valuesDocument: "db:\n  url: ENC[...]\nsops: {}\n" } };
    const secrets = planSecrets({ chart: "billing", specs, scopes: [withValues], cluster: cluster({ driver: "argocd", argocdSopsPlugin: true }), release });
    expect(secrets.holds).toEqual([]);
    const files = renderDelivery({ ...base, driver: "argocd", secrets });
    expect(parse(files.find((f) => f.path.endsWith("billing-secrets/kustomization.yaml"))!.content).generators).toEqual(["./secret-generator.yaml"]);
    const app = parse(files.at(-1)!.content);
    expect(app.spec.sources[0].helm.valueFiles.at(-1)).toBe("secrets://$values/clusters/prod-use1-a/billing-secret-values/secret-environment-prod.sops.yaml");
  });

  test("Helm: secret names merged into the values the agent passes", () => {
    const secrets = planSecrets({ chart: "billing", specs: [specs[0]!], scopes: [env], cluster: cluster({ driver: "helm", decryptInCluster: true }), release });
    const [file] = renderDelivery({ ...base, driver: "helm", secrets });
    expect(parse(file!.content)).toEqual({ replicaCount: 2, auth: { existingSecret: "billing-secrets-env-prod" } });
    expect(file!.note).toMatch(/signed command/);
  });
});
