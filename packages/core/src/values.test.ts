import { describe, expect, test } from "bun:test";

import { parse, parseAllDocuments } from "yaml";

import { applicableLayers, findSecretLikeValues, mergeValues, renderDelivery, type LayerScope } from "./values";

describe("mergeValues (Helm semantics)", () => {
  test("maps merge deeply, lists and scalars replace, null deletes", () => {
    const base = { replicaCount: 2, image: { repository: "app", tag: "" }, env: [{ name: "A" }], debug: true };
    const out = mergeValues(base, { replicaCount: 5, image: { tag: "1.2.3" }, env: [{ name: "B" }], debug: null });
    expect(out).toEqual({ replicaCount: 5, image: { repository: "app", tag: "1.2.3" }, env: [{ name: "B" }] });
    expect(base.image.tag).toBe(""); // inputs untouched
  });
});

describe("applicableLayers", () => {
  const layer = (kind: LayerScope["kind"], value: string) => ({ scope: { kind, value } as LayerScope });
  const cluster = { id: "c1", name: "prod-use1-a", environment: "prod", labels: { tier: "edge", team: "platform" } };

  test("environment, then labels by key, then the cluster; others left out", () => {
    const layers = [layer("cluster", "c1"), layer("label", "tier=edge"), layer("environment", "prod"), layer("label", "team=platform"), layer("environment", "staging"), layer("label", "tier=core"), layer("cluster", "c2")];
    expect(applicableLayers(layers, cluster).map((l) => `${l.scope.kind}:${l.scope.value}`)).toEqual(["environment:prod", "label:team=platform", "label:tier=edge", "cluster:c1"]);
  });
});

describe("findSecretLikeValues", () => {
  test("flags literal credentials, not references or empty values", () => {
    expect(findSecretLikeValues({ db: { password: "hunter2", passwordSecretRef: "" }, apiToken: "${API_TOKEN}", auth: [{ clientSecret: "abc" }] })).toEqual(["db.password", "auth[0].clientSecret"]);
  });
});

describe("renderDelivery", () => {
  const base = {
    cluster: { id: "c1", name: "prod-use1-a", environment: "prod", labels: {} },
    chart: { name: "billing-api", version: "0.2.0", repoUrl: null },
    release: { name: "billing-api", namespace: "billing" },
    layers: [
      { label: "environment prod", valuesYaml: "replicaCount: 4\n", values: { replicaCount: 4 } },
      { label: "cluster prod-use1-a", valuesYaml: "image:\n  tag: 1.2.3\n", values: { image: { tag: "1.2.3" } } },
    ],
    overrides: { replicaCount: 4, image: { tag: "1.2.3" } },
  };

  test("Flux: a version-pinned base (CRDs skipped) and a per-cluster Kustomize overlay patching values", () => {
    const files = renderDelivery({ ...base, driver: "flux" });
    expect(files.map((f) => f.path)).toEqual([
      "apps/billing-api/0.2.0/release/helmrelease.yaml",
      "apps/billing-api/0.2.0/release/helmrepository.yaml",
      "apps/billing-api/0.2.0/release/kustomization.yaml",
      "clusters/prod-use1-a/billing-api/kustomization.yaml",
      "clusters/prod-use1-a/billing-api/values-patch.yaml",
      "clusters/prod-use1-a/billing-api.flux.yaml",
    ]);
    const hr = parse(files[0]!.content);
    expect(hr.spec.install.crds).toBe("Skip");
    expect(parse(files[3]!.content).resources).toEqual(["../../../apps/billing-api/0.2.0/release"]);
    expect(parse(files[4]!.content).spec.values).toEqual({ replicaCount: 4, image: { tag: "1.2.3" } });
  });

  const crd = `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: widgets.example.com
spec:
  group: example.com
`;

  test("Flux with CRDs: CRDs under the version, applied by a Flux Kustomization the release depends on", () => {
    const files = renderDelivery({ ...base, driver: "flux", crds: [{ name: "widgets.example.com", manifest: crd }], repo: { url: "https://github.com/acme/infra", branch: "main", pathPrefix: "/fleet/" } });
    const paths = files.map((f) => f.path);
    expect(paths).toContain("fleet/apps/billing-api/0.2.0/crds/widgets.example.com.yaml");
    expect(parse(files.find((f) => f.path.endsWith("crds/kustomization.yaml"))!.content).resources).toEqual(["widgets.example.com.yaml"]);
    const [crdKs, releaseKs] = parseAllDocuments(files.at(-1)!.content).map((d) => d.toJS());
    expect(crdKs.spec).toMatchObject({ path: "./fleet/apps/billing-api/0.2.0/crds", prune: false });
    expect(releaseKs.spec.dependsOn).toEqual([{ name: "billing-api-crds" }]);
    expect(releaseKs.spec.path).toBe("./fleet/clusters/prod-use1-a/billing-api");
  });

  test("Argo CD: one value file per layer, applied in order by a multi-source Application", () => {
    const files = renderDelivery({ ...base, driver: "argocd" });
    const app = parse(files.at(-1)!.content);
    expect(app.spec.sources[0].helm.valueFiles).toEqual(["$values/apps/billing-api/values/environment-prod.yaml", "$values/apps/billing-api/values/cluster-prod-use1-a.yaml"]);
  });

  test("published to an OCI registry: Flux HelmRepository type oci with the pull secret; Argo CD source without the scheme", () => {
    const chart = { ...base.chart, repoUrl: "oci://ghcr.io/acme/charts", pullSecret: "ghcr-pull" };
    const repo = parse(renderDelivery({ ...base, chart, driver: "flux" }).find((f) => f.path.endsWith("helmrepository.yaml"))!.content);
    expect(repo.spec).toEqual({ interval: "1h", url: "oci://ghcr.io/acme/charts", type: "oci", secretRef: { name: "ghcr-pull" } });
    const app = parse(renderDelivery({ ...base, chart, driver: "argocd" }).at(-1)!.content);
    expect(app.spec.sources[0]).toMatchObject({ repoURL: "ghcr.io/acme/charts", chart: "billing-api", targetRevision: "0.2.0" });
  });

  test("Argo CD with CRDs and a repo: CRDs in sync wave -1 from the repo, chart skips them", () => {
    const files = renderDelivery({ ...base, driver: "argocd", crds: [{ name: "widgets.example.com", manifest: crd }], repo: { url: "https://github.com/acme/infra", branch: "main", pathPrefix: "" } });
    const crdFile = parse(files.find((f) => f.path === "apps/billing-api/0.2.0/crds/widgets.example.com.yaml")!.content);
    expect(crdFile.metadata.annotations["argocd.argoproj.io/sync-wave"]).toBe("-1");
    const app = parse(files.at(-1)!.content);
    expect(app.spec.sources[0].helm.skipCrds).toBe(true);
    expect(app.spec.sources[1]).toEqual({ repoURL: "https://github.com/acme/infra", targetRevision: "main", ref: "values" });
    expect(app.spec.sources[2].path).toBe("apps/billing-api/0.2.0/crds");
  });

  test("Argo CD defaults: Application <release>-<cluster> in argocd, project default, in-cluster destination, automated sync", () => {
    const app = parse(renderDelivery({ ...base, driver: "argocd" }).at(-1)!.content);
    expect(app.metadata).toEqual({ name: `${base.release.name}-prod-use1-a`, namespace: "argocd" });
    expect(app.spec.project).toBe("default");
    expect(app.spec.destination).toEqual({ server: "https://kubernetes.default.svc", namespace: base.release.namespace });
    expect(app.spec.syncPolicy).toEqual({ automated: { prune: true, selfHeal: true }, syncOptions: ["ServerSideApply=true"] });
    expect(app.spec.sources[0].helm.releaseName).toBe(base.release.name);
  });

  test("Argo CD per-cluster settings: namespace, project, destination by name, manual sync", () => {
    const cluster = { namespace: "gitops", project: "platform", destination: { kind: "name" as const, name: "prod-east" }, sync: { automated: false, prune: false, selfHeal: false } };
    const file = renderDelivery({ ...base, driver: "argocd", argocd: { cluster, release: null } }).at(-1)!;
    const app = parse(file.content);
    expect(app.metadata.namespace).toBe("gitops");
    expect(app.spec.project).toBe("platform");
    expect(app.spec.destination).toEqual({ name: "prod-east", namespace: base.release.namespace });
    expect(app.spec.syncPolicy).toEqual({ syncOptions: ["ServerSideApply=true"] });
    expect(file.note).toContain("manual sync");
    const server = renderDelivery({ ...base, driver: "argocd", argocd: { cluster: { ...cluster, destination: { kind: "server", server: "https://10.0.0.1:6443" } }, release: null } }).at(-1)!;
    expect(parse(server.content).spec.destination).toEqual({ server: "https://10.0.0.1:6443", namespace: base.release.namespace });
  });

  test("Argo CD adopted settings: the Application keeps its name, namespace, project, destination, sync policy and other spec fields", () => {
    const release = {
      applicationName: "billing",
      applicationNamespace: "argocd-apps",
      project: "payments",
      destination: { name: "in-cluster" },
      syncPolicy: { automated: { prune: false }, syncOptions: ["CreateNamespace=true"] },
      carriedSpec: { ignoreDifferences: [{ group: "apps", kind: "Deployment", jsonPointers: ["/spec/replicas"] }], revisionHistoryLimit: 3 },
      labels: { team: "payments" },
      annotations: { "notifications.argoproj.io/subscribe.on-sync-failed.slack": "payments" },
    };
    const app = parse(renderDelivery({ ...base, driver: "argocd", crds: [{ name: "widgets.example.com", manifest: crd }], argocd: { cluster: null, release } }).at(-1)!.content);
    expect(app.metadata).toEqual({ name: "billing", namespace: "argocd-apps", labels: { team: "payments" }, annotations: release.annotations });
    expect(app.spec.project).toBe("payments");
    expect(app.spec.destination).toEqual({ name: "in-cluster", namespace: base.release.namespace });
    expect(app.spec.ignoreDifferences).toEqual(release.carriedSpec.ignoreDifferences);
    expect(app.spec.revisionHistoryLimit).toBe(3);
    // Kept as adopted; server-side apply added for the CRDs.
    expect(app.spec.syncPolicy).toEqual({ automated: { prune: false }, syncOptions: ["CreateNamespace=true", "ServerSideApply=true"] });
  });

  test("CRD files are identical across drivers, so Flux and Argo CD clusters can share a repo and a wave", () => {
    const opts = { ...base, crds: [{ name: "widgets.example.com", manifest: crd }], repo: { url: "https://github.com/acme/infra", branch: "main", pathPrefix: "" } };
    const crdsOf = (driver: "flux" | "argocd") => renderDelivery({ ...opts, driver }).filter((f) => f.path.includes("/crds/"));
    expect(crdsOf("flux")).toEqual(crdsOf("argocd"));
  });

  test("Helm / Managed: the merged overrides for the agent", () => {
    const [f] = renderDelivery({ ...base, driver: "helm" });
    expect(parse(f!.content)).toEqual(base.overrides);
  });
});
