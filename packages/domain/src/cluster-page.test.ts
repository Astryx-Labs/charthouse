import { describe, expect, test } from "bun:test";

import { AGENT_STALE_MS, clusterAttention, crdShippedBy, deliveredBy, type DeliveryTarget } from "./cluster-page";

const t = (over: Partial<DeliveryTarget>): DeliveryTarget => ({
  ref: "R-0001",
  kind: "upgrade",
  chart: "podinfo",
  releaseNamespace: "apps",
  releaseName: "podinfo",
  status: "healthy",
  createdAt: new Date("2026-12-01T10:00:00Z"),
  ...over,
});
const podinfo = { namespace: "apps", name: "podinfo", chart: "podinfo", managedBy: "flux" as const };

describe("deliveredBy", () => {
  test("a rollout that reached the release makes it Charthouse's, newest first", () => {
    expect(deliveredBy(podinfo, [t({}), t({ ref: "R-0003", createdAt: new Date("2026-12-03T10:00:00Z"), status: "failed" })])).toEqual({ kind: "charthouse", rolloutRef: "R-0003" });
  });

  test("proposals, held and pending targets don't count", () => {
    for (const status of ["pending", "delivered", "held"] as const) expect(deliveredBy(podinfo, [t({ status })])).toEqual({ kind: "gitops" });
  });

  test("only the same namespace, name and chart match", () => {
    expect(deliveredBy(podinfo, [t({ releaseNamespace: "other" }), t({ releaseName: "podinfo-2" }), t({ chart: "podinfo-fork" })])).toEqual({ kind: "gitops" });
  });

  test("a removal that reached it after the install hands it back", () => {
    const targets = [t({}), t({ ref: "R-0002", kind: "remove", createdAt: new Date("2026-12-02T10:00:00Z") })];
    expect(deliveredBy(podinfo, targets)).toEqual({ kind: "gitops" });
    expect(deliveredBy({ ...podinfo, managedBy: "helm" }, targets)).toEqual({ kind: "outside" });
  });

  test("without a rollout: Flux / Argo CD is the repo's, plain Helm is outside Git", () => {
    expect(deliveredBy({ ...podinfo, managedBy: "argocd" }, [])).toEqual({ kind: "gitops" });
    expect(deliveredBy({ ...podinfo, managedBy: "helm" }, [])).toEqual({ kind: "outside" });
  });

  test("without a rollout: applied by Charthouse's own Kustomization is Charthouse's; the repo's own isn't", () => {
    const owner = (name: string, path: string) => ({ chartUrl: null, owner: { kind: "Kustomization", name, namespace: "flux-system", path, prune: true, sourceUrl: null } });
    expect(deliveredBy({ ...podinfo, origin: owner("podinfo", "./charthouse/clusters/prod/podinfo") }, [])).toEqual({ kind: "charthouse" });
    expect(deliveredBy({ ...podinfo, origin: owner("app-podinfo", "./apps/podinfo") }, [])).toEqual({ kind: "gitops" });
    // A removal that reached it still hands it back, whatever applies it now.
    expect(deliveredBy({ ...podinfo, origin: owner("podinfo", "./charthouse/clusters/prod/podinfo") }, [t({ kind: "remove" })])).toEqual({ kind: "gitops" });
  });

  test("a direct cluster's Helm release delivered by a rollout is Charthouse's", () => {
    expect(deliveredBy({ ...podinfo, managedBy: "helm" }, [t({})])).toEqual({ kind: "charthouse", rolloutRef: "R-0001" });
  });
});

describe("crdShippedBy", () => {
  const running = [
    { chart: "external-secrets", version: "0.20.4", inCatalog: false },
    { chart: "cilium", version: "1.18.1", inCatalog: false },
    { chart: "podinfo", version: "6.17.0", inCatalog: true },
  ];

  test("a catalog chart that ships the CRD wins", () => {
    expect(crdShippedBy({ name: "widgets.example.com" }, [{ chart: "widgets", chartId: "c1" }], running)).toEqual({ kind: "catalog", name: "widgets", version: null, chartId: "c1" });
  });

  test("a running chart not imported, by its name in the API group", () => {
    expect(crdShippedBy({ name: "clustergenerators.generators.external-secrets.io", group: "generators.external-secrets.io" }, [], running)).toEqual({ kind: "running", name: "external-secrets", version: "0.20.4", chartId: null });
    expect(crdShippedBy({ name: "ciliumnodes.cilium.io" }, [], running)?.name).toBe("cilium");
  });

  test("known installers by group, else unknown", () => {
    expect(crdShippedBy({ name: "helmreleases.helm.toolkit.fluxcd.io" }, [], running)).toEqual({ kind: "source", name: "Flux", version: null, chartId: null });
    expect(crdShippedBy({ name: "addons.k3s.cattle.io" }, [], running)?.name).toBe("k3s");
    expect(crdShippedBy({ name: "certificates.cert-manager.io" }, [], running)).toBeNull();
  });
});

describe("clusterAttention", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const base = { lastSeenAt: new Date(now.getTime() - 30_000), releases: [], drift: { behind: 0, ahead: 0, modified: 0 }, vulnerabilities: null };
  const rel = (name: string, over: Partial<{ inCatalog: boolean; chart: string; health: { workloads: number; restarts: number; crashLooping: number } | null }> = {}) => ({
    namespace: "apps",
    name,
    chart: name,
    managedBy: "flux" as const,
    inCatalog: true,
    health: { workloads: 1, restarts: 0, crashLooping: 0 },
    ...over,
  });

  test("a healthy, covered, reporting cluster needs nothing", () => {
    expect(clusterAttention({ ...base, releases: [rel("podinfo")], vulnerabilities: { critical: 0, kev: 0 } }, now)).toEqual([]);
  });

  test("agent never reported, or stale", () => {
    expect(clusterAttention({ ...base, lastSeenAt: null }, now).map((x) => x.kind)).toEqual(["agent"]);
    const stale = clusterAttention({ ...base, lastSeenAt: new Date(now.getTime() - AGENT_STALE_MS - 3_600_000) }, now);
    expect(stale[0]!.message).toContain("2 hours ago");
  });

  test("coverage lists each missing chart once", () => {
    const items = clusterAttention({ ...base, releases: [rel("es-a", { chart: "external-secrets", inCatalog: false }), rel("es-b", { chart: "external-secrets", inCatalog: false }), rel("cilium", { inCatalog: false }), rel("podinfo")] }, now);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "coverage", charts: ["cilium", "external-secrets"] });
    expect(items[0]!.message).toStartWith("3 releases run charts");
  });

  test("restarts at the threshold and crash loops", () => {
    const items = clusterAttention({ ...base, releases: [rel("calm", { health: { workloads: 1, restarts: 4, crashLooping: 0 } }), rel("busy", { health: { workloads: 3, restarts: 10, crashLooping: 0 } }), rel("loop", { health: { workloads: 1, restarts: 7, crashLooping: 1 } })] }, now);
    expect(items.map((x) => [x.kind, x.tone, x.release?.name])).toEqual([
      ["stability", "warning", "busy"],
      ["stability", "breaking", "loop"],
    ]);
  });

  test("critical / exploited CVEs and drift", () => {
    const items = clusterAttention({ ...base, vulnerabilities: { critical: 3, kev: 1 }, drift: { behind: 2, ahead: 0, modified: 0 } }, now);
    expect(items.map((x) => [x.kind, x.tone])).toEqual([
      ["security", "breaking"],
      ["drift", "warning"],
    ]);
    expect(items[0]!.message).toBe("1 known-exploited CVE and 3 critical CVEs in running images (from the latest scans)");
    expect(clusterAttention({ ...base, drift: { behind: 0, ahead: 1, modified: 0 } }, now)[0]!.tone).toBe("breaking");
  });
});
