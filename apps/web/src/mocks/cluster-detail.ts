/** Cluster detail for MOCK_API=1: prod-use1-a gets releases by who delivers them, CRDs, attention, rollouts and activity. */
import type { ClusterDetail, ClusterSummary, ReleaseTree } from "@charthouse/contracts";
import { releaseRollback } from "@charthouse/core/rollback";

const uid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const days = (n: number) => new Date(Date.UTC(2026, 11, 3) - n * 86_400_000).toISOString();

type Release = ClusterDetail["releases"][number];
type Crd = ClusterDetail["crds"][number];

/** What billing-api's pods run (agent-reported): the tags Flux image automation set, already 0.99.61's defaults. */
export const BILLING_API_IMAGES: NonNullable<Release["runningImages"]> = {
  version: "v0.99.61",
  mixed: false,
  images: ["ghcr.io/acme/billing-api:v0.99.61", "ghcr.io/acme/billing-api:v0.99.61-api"],
  digestOnly: false,
  differsFromChartDefaults: true,
  matchesLatestDefaults: true,
};

const healthy = (workloads: number, restarts = 0) => ({ state: "healthy" as const, reasons: [], workloads: { workloads, ready: workloads, restarts, crashLooping: 0, imagePullBackOff: 0 } });
const release = (name: string, namespace: string, chart: string, version: string, over: Partial<Release> = {}): Release => ({
  namespace,
  name,
  chart,
  version,
  artifact: null,
  appVersion: null,
  status: "deployed",
  managedBy: "flux",
  health: healthy(1),
  catalog: null,
  deliveredBy: { kind: "gitops" },
  rollback: null,
  runningImages: null,
  security: null,
  origin: null,
  drift: null,
  ...over,
});
const infra = (name: string) => ({ kind: "Kustomization" as const, name, namespace: "flux-system", path: `./infrastructure/${name.replace(/^infra-/, "")}`, prune: true, sourceUrl: "https://github.com/acme/infrastructure" });
const crd = (name: string, over: Partial<Crd> = {}): Crd => ({
  name,
  group: name.slice(name.indexOf(".") + 1),
  kind: "Thing",
  scope: "Namespaced",
  servedVersions: ["v1"],
  storageVersion: "v1",
  storedVersions: ["v1"],
  drift: "untracked",
  objects: null,
  ownedBy: null,
  expectedRevisionId: null,
  shippedBy: null,
  ...over,
});

export function clusterDetailMock(c: ClusterSummary): ClusterDetail {
  const base: ClusterDetail = { ...c, argocd: c.driver === "argocd" ? { namespace: "argocd", project: "default", destination: { kind: "in-cluster" }, sync: { automated: true, prune: true, selfHeal: true } } : null, gitopsRepo: null, bootstrap: null, releases: [], crds: [], vulnerabilities: null, attention: [], rollouts: [], activity: [] };
  if (c.id !== uid(0x601)) return base;
  const releases = [
    release("podinfo", "charthouse-test", "podinfo", "6.17.0", { catalog: { chartId: uid(0x101), chartVersionId: null, latestVersion: "6.17.0", latestVersionId: null, behind: false, currency: { state: "latest", images: null, basis: null, changedFiles: [] } }, deliveredBy: { kind: "charthouse", rolloutRef: "R-0003" }, origin: { chartUrl: "oci://ghcr.io/stefanprodan/charts/podinfo", owner: { kind: "Kustomization", name: "podinfo", namespace: "flux-system", path: "./charthouse/clusters/prod-use1-a/podinfo", prune: true, sourceUrl: "https://github.com/acme/infrastructure" }, pruneDisabled: false, helmRelease: { name: "podinfo", namespace: "charthouse-test" } } }),
    release("storefront", "storefront", "storefront", "7.21.1", { artifact: "b5ff5e1c9c7a", catalog: { chartId: uid(0x102), chartVersionId: null, latestVersion: "7.22.0", latestVersionId: null, behind: true, currency: { state: "behind", images: null, basis: null, changedFiles: [] } }, runningImages: { version: "7.21.1", mixed: false, images: ["ghcr.io/acme/storefront:7.21.1"], digestOnly: false, differsFromChartDefaults: false, matchesLatestDefaults: false }, health: healthy(3, 2), origin: { chartUrl: "oci://ghcr.io/acme/charts/storefront", owner: infra("infra-apps"), pruneDisabled: false, helmRelease: { name: "storefront", namespace: "storefront" } } }),
    // Flux image automation rewrites the HelmRelease's image tags: chart 0.99.58 runs the images of 0.99.61, and
    // 0.99.61 changes only image tags: app-current, not behind.
    release("billing-api", "billing-api", "billing-api", "0.99.58", {
      artifact: "f14ee80cbf59",
      appVersion: "v0.99.58",
      catalog: { chartId: uid(0x207), chartVersionId: uid(0x333), latestVersion: "0.99.61", latestVersionId: uid(0x331), behind: false, currency: { state: "app-current", images: "v0.99.61", basis: "files", changedFiles: [] } },
      runningImages: BILLING_API_IMAGES,
      health: healthy(2),
      drift: { kinds: ["outside"], severity: "warning" },
      origin: { chartUrl: "oci://ghcr.io/acme/charts/billing-api", owner: infra("infra-apps"), pruneDisabled: false, helmRelease: { name: "billing-api", namespace: "billing-api" } },
    }),
    release("external-secrets", "external-secrets", "external-secrets", "0.20.4", { health: healthy(3, 10), origin: { chartUrl: "https://charts.external-secrets.io", owner: infra("infra-controllers"), pruneDisabled: false, helmRelease: { name: "external-secrets", namespace: "external-secrets" } } }),
    release("cilium", "kube-system", "cilium", "1.18.1", { managedBy: "helm", deliveredBy: { kind: "outside" } }),
  ];
  const crds = [
    ...["clustersecretstores", "externalsecrets", "secretstores"].map((p) => crd(`${p}.external-secrets.io`, { shippedBy: { kind: "running", name: "external-secrets", version: "0.20.4", chartId: null } })),
    ...["ciliumnodes", "ciliumendpoints"].map((p) =>
      crd(`${p}.cilium.io`, { servedVersions: ["v2", "v2alpha1"], storageVersion: "v2", storedVersions: ["v2", "v2alpha1"], shippedBy: { kind: "running", name: "cilium", version: "1.18.1", chartId: null } }),
    ),
    crd("helmreleases.helm.toolkit.fluxcd.io", { shippedBy: { kind: "source", name: "Flux", version: null, chartId: null } }),
    crd("certificates.cert-manager.io"),
    crd("riders.storefront.example.com", { drift: "behind", objects: 42, shippedBy: { kind: "release", name: "storefront", version: "7.21.1", chartId: uid(0x102) }, ownedBy: { release: "storefront", namespace: "storefront", chart: "storefront", version: "7.21.1" } }),
  ];
  const out: ClusterDetail = {
    ...base,
    releaseCount: releases.length,
    releasesBehind: 2,
    drift: { in_sync: 0, behind: 1, ahead: 0, modified: 0, untracked: crds.length - 1 },
    gitopsRepo: { id: uid(0x701), name: "infrastructure", url: "https://github.com/acme/infrastructure", baseBranch: "main", clusterPath: "charthouse/clusters/prod-use1-a" },
    bootstrap: { name: "charthouse-prod-use1-a", prUrl: null, mergedAt: days(2), readyAt: days(2) },
    releases,
    crds,
    vulnerabilities: { kev: 1, critical: 3, high: 12, medium: 20, low: 4, releasesScanned: 2 },
    attention: [
      { kind: "drift", tone: "warning", message: "billing-api (billing) drifted from what Charthouse delivered: changed outside Charthouse", release: { namespace: "billing", name: "billing-api", managedBy: "flux" } },
      { kind: "security", tone: "breaking", message: "1 known-exploited CVE and 3 critical CVEs in running images (from the latest scans)" },
      { kind: "drift", tone: "warning", message: "CRDs drifted from what the running charts ship: 1 behind" },
      { kind: "stability", tone: "warning", message: "external-secrets restarted 10 times (external-secrets)", release: { namespace: "external-secrets", name: "external-secrets", managedBy: "flux" } },
      { kind: "coverage", tone: "info", message: "2 releases run charts Charthouse doesn't have: no upgrade path, CRD diff or scan for them", charts: ["cilium", "external-secrets"] },
    ],
    rollouts: [
      {
        ref: "R-0003",
        kind: "upgrade",
        status: "done",
        chart: "podinfo",
        chartId: uid(0x101),
        toVersion: "6.17.0",
        fromVersion: "6.16.0",
        releaseNamespace: "charthouse-test",
        releaseName: "podinfo",
        wave: 1,
        targetStatus: "healthy",
        prUrl: "https://github.com/acme/infrastructure/pull/48",
        prState: "merged",
        createdAt: days(1),
        updatedAt: days(1),
      },
    ],
    activity: [
      { at: days(1), source: "rollout", actor: "agent", message: "podinfo 6.17.0 healthy on prod-use1-a", tone: "safe", rolloutRef: "R-0003" },
      { at: days(1), source: "rollout", actor: "Alice", message: "Wave 1 delivered: PR #48", tone: "info", rolloutRef: "R-0003" },
      { at: days(3), source: "audit", actor: "Alice", message: "Rotated the agent token", tone: "info", rolloutRef: null },
    ],
  };
  // Rollback availability as the API derives it (core/rollback releaseRollback).
  return { ...out, releases: out.releases.map((r) => ({ ...r, rollback: releaseRollback(r, out.rollouts) })) };
}

/** A small live-object snapshot for a mock release: Deployment → ReplicaSet → Pod, and its image. */
export function releaseTreeMock(c: ClusterSummary, r: Release): ReleaseTree {
  const at = days(0);
  const ready = r.health.workloads?.ready ?? 1;
  const node = (kind: string, name: string, depth: number, parentUid: string | null, summary: string) => ({
    kind,
    name,
    namespace: r.namespace,
    uid: `${kind}-${name}`.toLowerCase(),
    owners: parentUid ? [parentUid] : [],
    status: {},
    events: [],
    depth,
    parentUid,
    health: r.health.state,
    summary,
    reason: null,
  });
  return {
    cluster: { id: c.id, name: c.name, driver: c.driver },
    release: { namespace: r.namespace, name: r.name, chart: r.chart, version: r.version, revision: 3, status: r.status, managedBy: r.managedBy },
    reportedAt: at,
    truncated: false,
    health: r.health.state,
    nodes: [
      node("Deployment", r.name, 0, null, `${ready}/${ready} ready`),
      node("ReplicaSet", `${r.name}-7d9f8c`, 1, `deployment-${r.name}`, `${ready}/${ready} ready`),
      node("Pod", `${r.name}-7d9f8c-x2k4q`, 2, `replicaset-${r.name}-7d9f8c`, "Running"),
      node("Service", r.name, 0, null, "ClusterIP"),
    ],
    valuesHint: null,
    images: [
      {
        image: `ghcr.io/acme/${r.chart}:${r.version}`,
        display: `ghcr.io/acme/${r.chart}:${r.version}`,
        digest: `sha256:${"c".repeat(64)}`,
        containers: [r.name],
        init: false,
        status: "scanned",
        reason: null,
        counts: { kev: r.name === "external-secrets" ? 1 : 0, critical: 1, high: 3 },
      },
    ],
  };
}
