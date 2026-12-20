import { describe, expect, test } from "bun:test";

import { agentState, groupClusters, highlightClusters, labelKeys, sharedAcross, type TopologyCluster } from "./topology";

const c = (name: string, o: Partial<TopologyCluster> = {}): TopologyCluster => ({ id: name, name, environment: null, driver: "flux", repo: null, labels: {}, ...o });

describe("groupClusters", () => {
  const fleet = [
    c("prod-b", { environment: "prod", driver: "argocd", repo: "infra", labels: { team: "web" } }),
    c("prod-a", { environment: "prod", driver: "flux", repo: "infra", labels: { team: "pay" } }),
    c("lab", { environment: "homelab", driver: "helm" }),
    c("qa-1", { environment: "qa", driver: "managed" }),
    c("loose", { driver: "helm", labels: { team: "web" } }),
  ];

  test("by environment: every stage in pipeline order (empty ones too), then unstaged, then none", () => {
    const lanes = groupClusters(fleet, "environment", { stages: ["dev", "staging", "prod"] });
    expect(lanes.map((l) => [l.title, l.kind, l.clusters.map((x) => x.name)])).toEqual([
      ["dev", "stage", []],
      ["staging", "stage", []],
      ["prod", "stage", ["prod-a", "prod-b"]],
      ["qa", "unstaged", ["qa-1"]],
      ["homelab", "unstaged", ["lab"]],
      ["No environment", "none", ["loose"]],
    ]);
  });

  test("by driver: the drivers in use, always in the same order", () => {
    expect(groupClusters(fleet, "driver", { stages: [] }).map((l) => [l.title, l.clusters.length])).toEqual([
      ["Flux", 1],
      ["Argo CD", 1],
      ["Helm", 2],
      ["Managed", 1],
    ]);
  });

  test("by repo: repos alphabetically, clusters without one last", () => {
    expect(groupClusters(fleet, "repo", { stages: [] }).map((l) => [l.title, l.clusters.length])).toEqual([
      ["infra", 2],
      ["No GitOps repo", 3],
    ]);
  });

  test("by label: one lane per value of the key, unlabelled last", () => {
    expect(groupClusters(fleet, "label", { stages: [], labelKey: "team" }).map((l) => [l.title, l.clusters.map((x) => x.name)])).toEqual([
      ["team=pay", ["prod-a"]],
      ["team=web", ["loose", "prod-b"]],
      ["No team label", ["lab", "qa-1"]],
    ]);
  });

  test("labelKeys: most used first", () => {
    expect(labelKeys([{ labels: { a: "1", team: "x" } }, { labels: { team: "y" } }])).toEqual(["team", "a"]);
  });
});

describe("agentState", () => {
  const now = Date.parse("2026-12-04T12:00:00Z");
  test("reporting within the hour, silent after it, never without a report", () => {
    expect(agentState("2026-12-04T11:30:00Z", now)).toBe("reporting");
    expect(agentState(new Date("2026-12-04T10:30:00Z"), now)).toBe("silent");
    expect(agentState(null, now)).toBe("never");
  });
});

describe("sharedAcross", () => {
  test("only what two or more clusters have, most shared first", () => {
    const s = sharedAcross([
      { repo: "infra", charts: ["podinfo", "nginx", "nginx"], crdGroups: ["cert-manager.io"] },
      { repo: "infra", charts: ["podinfo"], crdGroups: ["cert-manager.io", "monitoring.coreos.com"] },
      { repo: "edge", charts: ["podinfo", "nginx"], crdGroups: [] },
    ]);
    expect(s.repos).toEqual([{ name: "infra", clusters: 2 }]);
    expect(s.reposInUse).toBe(2);
    expect(s.charts).toEqual([
      { name: "podinfo", clusters: 3 },
      { name: "nginx", clusters: 2 },
    ]);
    expect(s.crdGroups).toEqual([{ name: "cert-manager.io", clusters: 2 }]);
  });

  test("one cluster shares nothing", () => {
    expect(sharedAcross([{ repo: "infra", charts: ["a"], crdGroups: ["g"] }])).toEqual({ repos: [], reposInUse: 1, charts: [], crdGroups: [] });
  });
});

describe("highlightClusters", () => {
  const clusters = [
    { id: "a", charts: ["cert-manager", "podinfo"], crds: [{ name: "certificates.cert-manager.io", kind: "Certificate" }] },
    { id: "b", charts: ["podinfo"], crds: [] },
  ];

  test("charts and CRDs (by name or kind), exact matches first", () => {
    expect(highlightClusters("cert-manager", clusters).get("a")).toEqual([
      { kind: "chart", name: "cert-manager" },
      { kind: "crd", name: "certificates.cert-manager.io" },
    ]);
    expect(highlightClusters("certificate", clusters).get("a")).toEqual([{ kind: "crd", name: "certificates.cert-manager.io" }]);
    expect([...highlightClusters("PODINFO", clusters).keys()]).toEqual(["a", "b"]);
  });

  test("no match and a blank query leave clusters out", () => {
    expect(highlightClusters("redis", clusters).size).toBe(0);
    expect(highlightClusters("  ", clusters).size).toBe(0);
  });
});
