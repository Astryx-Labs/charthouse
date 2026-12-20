import { describe, expect, test } from "bun:test";

import { adoptedArgoSettings, argoDestination, argoGate, argoHelmRelease, argoSettings, argoSyncPolicy, argoTargetsCluster, checkArgoSettings, ARGO_DEFAULTS, IN_CLUSTER_SERVER, type ArgoAppFacts } from "./argocd";

describe("Argo CD cluster settings", () => {
  test("defaults fit Argo CD installed in the cluster: argocd, default project, in-cluster, automated", () => {
    const s = argoSettings(null);
    expect(s).toEqual(ARGO_DEFAULTS);
    expect(argoDestination(s, "web")).toEqual({ server: IN_CLUSTER_SERVER, namespace: "web" });
    expect(argoSyncPolicy(s)).toEqual({ automated: { prune: true, selfHeal: true }, syncOptions: ["ServerSideApply=true"] });
    expect(argoSettings({ project: "platform" }).namespace).toBe("argocd");
  });

  test("destination by name or server; manual sync has no automated block", () => {
    const named = argoSettings({ destination: { kind: "name", name: "prod-east" }, sync: { automated: false, prune: false, selfHeal: false } });
    expect(argoDestination(named, "web")).toEqual({ name: "prod-east", namespace: "web" });
    expect(argoSyncPolicy(named)).toEqual({ syncOptions: ["ServerSideApply=true"] });
    expect(argoDestination(argoSettings({ destination: { kind: "server", server: "https://10.0.0.1:6443" } }), "web")).toEqual({ server: "https://10.0.0.1:6443", namespace: "web" });
  });

  test("validation", () => {
    expect(checkArgoSettings(ARGO_DEFAULTS)).toBeNull();
    expect(checkArgoSettings({ ...ARGO_DEFAULTS, namespace: "Argo CD" })).toContain("namespace");
    expect(checkArgoSettings({ ...ARGO_DEFAULTS, destination: { kind: "server", server: "http://x" } })).toContain("https");
    expect(checkArgoSettings({ ...ARGO_DEFAULTS, sync: { automated: false, prune: true, selfHeal: false } })).toContain("automated");
  });

  test("which Applications deliver to the cluster", () => {
    const s = argoSettings({ destination: { kind: "name", name: "prod-east" } });
    expect(argoTargetsCluster({ server: IN_CLUSTER_SERVER, name: null }, s)).toBe(true);
    expect(argoTargetsCluster({ server: null, name: "prod-east" }, s)).toBe(true);
    expect(argoTargetsCluster({ server: null, name: "prod-west" }, s)).toBe(false);
    expect(argoTargetsCluster(null, s)).toBe(true);
  });
});

describe("identity", () => {
  test("the Helm release: helm.releaseName (default the Application name) in destination.namespace", () => {
    expect(argoHelmRelease({ metadata: { name: "web-prod", namespace: "argocd" }, spec: { destination: { namespace: "web" }, sources: [{ chart: "web", helm: { releaseName: "web" } }] } })).toEqual({ name: "web", namespace: "web" });
    expect(argoHelmRelease({ metadata: { name: "web-prod", namespace: "argocd" }, spec: { destination: { namespace: "web" }, source: { chart: "web" } } })).toEqual({ name: "web-prod", namespace: "web" });
  });
});

describe("argoGate", () => {
  const a: ArgoAppFacts = { project: "default", destination: { server: IN_CLUSTER_SERVER, name: null, namespace: "web" }, syncStatus: "Synced", healthStatus: "Healthy", targetRevision: "2.0.0", liveRevision: "2.0.0", automated: true, applicationSet: null };
  test("synced only at the version and Healthy", () => {
    expect(argoGate(a, "2.0.0").state).toBe("synced");
    expect(argoGate({ ...a, syncStatus: "OutOfSync" }, "2.0.0").state).toBe("pending");
    expect(argoGate({ ...a, liveRevision: "1.0.0" }, "2.0.0").state).toBe("pending");
    expect(argoGate({ ...a, healthStatus: "Progressing" }, "2.0.0").state).toBe("pending");
    expect(argoGate({ ...a, healthStatus: "Missing", syncStatus: "OutOfSync", liveRevision: null }, "2.0.0").state).toBe("pending");
    expect(argoGate({ ...a, healthStatus: "Degraded" }, "2.0.0").state).toBe("failed");
  });
});

describe("adoptedArgoSettings", () => {
  test("keeps name, namespace, project, destination, syncPolicy and other spec fields; drops bookkeeping annotations", () => {
    const s = adoptedArgoSettings(`apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: billing
  namespace: argocd-apps
  labels:
    team: payments
  annotations:
    argocd.argoproj.io/tracking-id: root:argoproj.io/Application:argocd/billing
    argocd-image-updater.argoproj.io/image-list: app=ghcr.io/acme/app
    notifications.argoproj.io/subscribe.on-sync-failed.slack: payments
spec:
  project: payments
  destination:
    name: in-cluster
    namespace: billing
  source:
    chart: billing
    repoURL: https://charts.acme.dev
    targetRevision: 1.0.0
  syncPolicy:
    automated:
      prune: false
  ignoreDifferences:
    - group: apps
      kind: Deployment
      jsonPointers: [/spec/replicas]
  revisionHistoryLimit: 3
`);
    expect(s).toEqual({
      applicationName: "billing",
      applicationNamespace: "argocd-apps",
      project: "payments",
      destination: { name: "in-cluster" },
      syncPolicy: { automated: { prune: false } },
      carriedSpec: { ignoreDifferences: [{ group: "apps", kind: "Deployment", jsonPointers: ["/spec/replicas"] }], revisionHistoryLimit: 3 },
      labels: { team: "payments" },
      annotations: { "notifications.argoproj.io/subscribe.on-sync-failed.slack": "payments" },
    });
    expect(adoptedArgoSettings("kind: HelmRelease\nmetadata:\n  name: x\n")).toBeNull();
  });
});
