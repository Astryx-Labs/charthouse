import { describe, expect, test } from "bun:test";
import { parse, parseAllDocuments } from "yaml";

import { checkPathPrefix, parseNamespaces, renderBootstrap, type BootstrapInput } from "./bootstrap";
import { mergeFluxIndex } from "./flux-index";

const base: BootstrapInput = { driver: "flux", cluster: "k8s-prod", prefix: "charthouse", namespaces: [], sops: false, existingIndex: null, repo: { url: "https://github.com/acme/infra", branch: "main" } };
const byPath = (files: { path: string; content: string }[]) => Object.fromEntries(files.map((f) => [f.path, f.content]));

describe("renderBootstrap (Flux)", () => {
  test("a new cluster: an empty index and the Flux Kustomization", () => {
    const plan = renderBootstrap(base);
    expect(plan.files.map((f) => f.path)).toEqual(["charthouse/clusters/k8s-prod/kustomization.yaml", "charthouse/bootstrap/k8s-prod.yaml"]);
    const files = byPath(plan.files);
    expect(parse(files["charthouse/clusters/k8s-prod/kustomization.yaml"]!)).toEqual({ apiVersion: "kustomize.config.k8s.io/v1beta1", kind: "Kustomization", resources: [] });
    expect(parse(files["charthouse/bootstrap/k8s-prod.yaml"]!)).toEqual({
      apiVersion: "kustomize.toolkit.fluxcd.io/v1",
      kind: "Kustomization",
      metadata: { name: "charthouse-k8s-prod", namespace: "flux-system" },
      spec: { interval: "10m", path: "./charthouse/clusters/k8s-prod", prune: true, sourceRef: { kind: "GitRepository", name: "flux-system" } },
    });
    expect(plan.branch).toBe("charthouse/bootstrap-k8s-prod");
    expect(plan.name).toBe("charthouse-k8s-prod");
    expect(plan.rootLine).toContain("- ../../charthouse/bootstrap/k8s-prod.yaml");
    expect(plan.readyCommand).toBe("kubectl -n flux-system get kustomization charthouse-k8s-prod");
  });

  test("SOPS decryption when the organization has age keys", () => {
    const ks = parse(byPath(renderBootstrap({ ...base, sops: true }).files)["charthouse/bootstrap/k8s-prod.yaml"]!);
    expect(ks.spec.decryption).toEqual({ provider: "sops", secretRef: { name: "sops-age" } });
  });

  test("namespaces: files, listed in the index, never pruned", () => {
    const plan = renderBootstrap({ ...base, namespaces: ["charthouse-test", "apps"] });
    const files = byPath(plan.files);
    expect(parse(files["charthouse/clusters/k8s-prod/kustomization.yaml"]!).resources).toEqual(["../../namespaces/apps.yaml", "../../namespaces/charthouse-test.yaml"]);
    const ns = parse(files["charthouse/namespaces/charthouse-test.yaml"]!);
    expect(ns).toMatchObject({ apiVersion: "v1", kind: "Namespace", metadata: { name: "charthouse-test", annotations: { "kustomize.toolkit.fluxcd.io/prune": "disabled" } } });
  });

  test("merges an existing index instead of replacing it", () => {
    const existing = mergeFluxIndex(null, ["podinfo.flux.yaml"]);
    const plan = renderBootstrap({ ...base, existingIndex: existing, namespaces: ["apps"], seedEntries: ["ignored.flux.yaml"] });
    expect(parse(byPath(plan.files)["charthouse/clusters/k8s-prod/kustomization.yaml"]!).resources).toEqual(["../../namespaces/apps.yaml", "podinfo.flux.yaml"]);
  });

  test("a new index keeps .flux.yaml files already in the cluster directory", () => {
    const plan = renderBootstrap({ ...base, seedEntries: ["podinfo.flux.yaml"] });
    expect(parse(byPath(plan.files)["charthouse/clusters/k8s-prod/kustomization.yaml"]!).resources).toEqual(["podinfo.flux.yaml"]);
  });

  test("the repo root as prefix", () => {
    const plan = renderBootstrap({ ...base, prefix: "" });
    expect(plan.files.map((f) => f.path)).toEqual(["clusters/k8s-prod/kustomization.yaml", "bootstrap/k8s-prod.yaml"]);
    expect(parse(plan.files[1]!.content).spec.path).toBe("./clusters/k8s-prod");
  });

  test("refuses bad names", () => {
    expect(() => renderBootstrap({ ...base, cluster: "../x" })).toThrow();
    expect(() => renderBootstrap({ ...base, prefix: "../up" })).toThrow();
    expect(() => renderBootstrap({ ...base, namespaces: ["kube-system"] })).toThrow();
  });
});

describe("renderBootstrap (Argo CD)", () => {
  test("an app-of-apps Application over the cluster directory", () => {
    const plan = renderBootstrap({ ...base, driver: "argocd" });
    expect(plan.files.map((f) => f.path)).toEqual(["charthouse/bootstrap/k8s-prod.yaml"]);
    const [app] = parseAllDocuments(plan.files[0]!.content).map((d) => d.toJS());
    expect(app).toEqual({
      apiVersion: "argoproj.io/v1alpha1",
      kind: "Application",
      metadata: { name: "charthouse-k8s-prod", namespace: "argocd" },
      spec: {
        project: "default",
        source: { repoURL: "https://github.com/acme/infra", targetRevision: "main", path: "charthouse/clusters/k8s-prod", directory: { include: "*.application.yaml" } },
        destination: { server: "https://kubernetes.default.svc", namespace: "argocd" },
        syncPolicy: { automated: { prune: true, selfHeal: true } },
      },
    });
    expect(plan.readyCommand).toBe("kubectl -n argocd get application charthouse-k8s-prod");
  });

  test("namespaces get their own Application on the target cluster, never deleted", () => {
    const plan = renderBootstrap({ ...base, driver: "argocd", namespaces: ["a", "b"] });
    const docs = parseAllDocuments(byPath(plan.files)["charthouse/bootstrap/k8s-prod.yaml"]!).map((d) => d.toJS());
    expect(docs[1]).toMatchObject({ metadata: { name: "charthouse-k8s-prod-namespaces" }, spec: { source: { path: "charthouse/namespaces", directory: { include: "{a.yaml,b.yaml}" } }, destination: { server: "https://kubernetes.default.svc" }, syncPolicy: { automated: { prune: false } } } });
    expect(parse(byPath(plan.files)["charthouse/namespaces/a.yaml"]!).metadata.annotations).toEqual({ "argocd.argoproj.io/sync-options": "Delete=false" });
  });

  test("per-cluster settings: Argo CD's namespace and project; namespaces go to the destination Argo CD knows the cluster by", () => {
    const argocd = { namespace: "gitops", project: "platform", destination: { kind: "name" as const, name: "k8s-prod" }, sync: { automated: false, prune: false, selfHeal: false } };
    const plan = renderBootstrap({ ...base, driver: "argocd", namespaces: ["a"], argocd });
    const docs = parseAllDocuments(byPath(plan.files)["charthouse/bootstrap/k8s-prod.yaml"]!).map((d) => d.toJS());
    // The app-of-apps creates Application objects next to Argo CD, whatever the destination.
    expect(docs[0]).toMatchObject({ metadata: { namespace: "gitops" }, spec: { project: "platform", destination: { server: "https://kubernetes.default.svc", namespace: "gitops" } } });
    expect(docs[1]).toMatchObject({ metadata: { namespace: "gitops" }, spec: { project: "platform", destination: { name: "k8s-prod" } } });
    expect(plan.readyCommand).toBe("kubectl -n gitops get application charthouse-k8s-prod");
    expect(plan.body).toContain("manual sync");
  });
});

describe("checkPathPrefix and parseNamespaces", () => {
  test("normalizes and validates the prefix", () => {
    expect(checkPathPrefix(" /charthouse/ ")).toEqual({ prefix: "charthouse" });
    expect(checkPathPrefix("fleet/prod")).toEqual({ prefix: "fleet/prod" });
    expect(checkPathPrefix("")).toEqual({ prefix: "" });
    for (const bad of ["../x", ".git", "a/./b", "Has Space", "a/b/c/d/e"]) expect("error" in checkPathPrefix(bad)).toBe(true);
  });

  test("namespaces: split, de-duplicated, sorted, reserved refused", () => {
    expect(parseNamespaces("b, a  b")).toEqual({ namespaces: ["a", "b"] });
    expect("error" in parseNamespaces("default")).toBe(true);
    expect("error" in parseNamespaces("Bad_Name")).toBe(true);
  });
});
