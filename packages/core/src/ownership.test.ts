import { describe, expect, test } from "bun:test";

import { ownedByCharthouseObject, type ReleaseOrigin } from "./adoption";
import { adoptHref, deliveredByWords, ownershipHoldReason } from "./ownership";

const release = { namespace: "billing-api", name: "billing-api", chart: "billing-api", version: "0.99.58", managedBy: "flux" as const };
const ks = (name: string, path: string | null): ReleaseOrigin["owner"] => ({ kind: "Kustomization", name, namespace: "flux-system", path, prune: true, sourceUrl: null });

describe("ownership holds", () => {
  test("the R-0005 reason: delivered by the repo's own Kustomization, adopt first", () => {
    expect(ownershipHoldReason({ action: "upgrade", cluster: "k8s-prod", release, by: "gitops", owner: ks("app-billing-api", "./apps/billing-api") })).toBe(
      "billing-api on k8s-prod is delivered by flux-system/app-billing-api in your GitOps repo, not by Charthouse. Adopt it first (keeps name, namespace, chart and values), then upgrade.",
    );
  });

  test("Argo CD, unknown owner, outside Git, removals", () => {
    expect(deliveredByWords({ by: "gitops", managedBy: "argocd", owner: { kind: "Application", name: "web", namespace: "argocd", path: null, prune: null, sourceUrl: null } })).toBe("delivered by the Argo CD Application argocd/web in your GitOps repo");
    expect(deliveredByWords({ by: "gitops", managedBy: "flux", owner: null })).toBe("delivered from your GitOps repo (a Flux HelmRelease Charthouse doesn't write)");
    expect(ownershipHoldReason({ action: "upgrade", cluster: "edge", release: { ...release, managedBy: "helm" }, by: "outside", owner: null })).toBe(
      "billing-api on edge was installed outside Git (plain Helm), not by Charthouse. Adopt it first (keeps name, namespace, chart and values), then upgrade.",
    );
    expect(ownershipHoldReason({ action: "remove", cluster: "edge", release, by: "gitops", owner: null })).toMatch(/then remove it\.$/);
  });

  test("installs: the name/namespace is taken; another chart can't be adopted onto it", () => {
    const same = ownershipHoldReason({ action: "install", cluster: "prod", release, by: "gitops", owner: ks("app-billing-api", null), chart: "billing-api" });
    expect(same).toMatch(/^billing-api\/billing-api already runs on prod \(billing-api 0\.99\.58\), delivered by flux-system\/app-billing-api in your GitOps repo, not by Charthouse: a new install would collide with it\. Adopt it first/);
    expect(ownershipHoldReason({ action: "install", cluster: "prod", release, by: "outside", owner: null, chart: "other" })).toMatch(/Pick another release name or namespace\.$/);
  });

  test("adopt link", () => {
    expect(adoptHref({ clusterId: "c1", namespace: "apps", name: "web", managedBy: "flux" })).toBe("/rollouts/adopt?cluster=c1&ns=apps&name=web&managedBy=flux");
  });

  test("Charthouse's own object: flux-system/<release> at …/clusters/<cluster>/<chart>, or the charthouse- app-of-apps", () => {
    const r = { name: "billing-api", chart: "billing-api" };
    expect(ownedByCharthouseObject(r, { chartUrl: null, owner: ks("billing-api", "./charthouse/clusters/k8s-prod/billing-api") })).toBe(true);
    expect(ownedByCharthouseObject(r, { chartUrl: null, owner: ks("billing-api", "./clusters/k8s-prod/billing-api/") })).toBe(true);
    // The repo's own Kustomization: another name, or Charthouse's name with another path.
    expect(ownedByCharthouseObject(r, { chartUrl: null, owner: ks("app-billing-api", "./charthouse/clusters/k8s-prod/billing-api") })).toBe(false);
    expect(ownedByCharthouseObject(r, { chartUrl: null, owner: ks("billing-api", "./apps/billing-api") })).toBe(false);
    expect(ownedByCharthouseObject(r, { chartUrl: null, owner: ks("billing-api", null) })).toBe(false);
    expect(ownedByCharthouseObject(r, { chartUrl: null, owner: { kind: "Application", name: "charthouse-prod", namespace: "argocd", path: null, prune: null, sourceUrl: null } })).toBe(true);
    expect(ownedByCharthouseObject(r, { chartUrl: null, owner: { kind: "Application", name: "web", namespace: "argocd", path: null, prune: null, sourceUrl: null } })).toBe(false);
    expect(ownedByCharthouseObject(r, null)).toBe(false);
  });
});
