import { describe, expect, test } from "bun:test";

import { boundResources, buildResourceTree, looksLikeRemovedValuesKey, resourceHealth, treeHealth, truncate, type ReleaseResource, type ResourceContainer } from "./resource-tree";

const container = (o: Partial<ResourceContainer> = {}): ResourceContainer => ({ name: "app", ready: true, restarts: 0, waiting: null, lastExitCode: null, lastReason: null, lastMessage: null, lastFinishedAt: null, ...o });
const res = (o: Partial<ReleaseResource> & { kind: string; name: string; uid: string }): ReleaseResource => ({ namespace: "edge", owners: [], status: {}, events: [], ...o });

const deploy = res({ kind: "Deployment", name: "traefik", uid: "d1", status: { desired: 3, ready: 2 } });
const rs = res({ kind: "ReplicaSet", name: "traefik-7d9f8c", uid: "rs1", owners: ["d1"], status: { desired: 3, ready: 2, revision: "14" } });
const oldRs = res({ kind: "ReplicaSet", name: "traefik-5b6c", uid: "rs0", owners: ["d1"], status: { desired: 0, ready: 0, revision: "13" } });
const pod = (name: string, uid: string, c: Partial<ResourceContainer> = {}, phase = "Running") => res({ kind: "Pod", name, uid, owners: ["rs1"], status: { phase, containers: [container(c)] } });
const svc = res({ kind: "Service", name: "traefik", uid: "s1", status: { detail: "LoadBalancer · 2 ports" } });

describe("buildResourceTree", () => {
  test("Deployment → ReplicaSet → Pod chains from owner uids, siblings by kind then name", () => {
    const nodes = buildResourceTree([svc, pod("traefik-7d9f8c-x2kqp", "p1"), rs, pod("traefik-7d9f8c-qq4lw", "p3", { waiting: "CrashLoopBackOff", restarts: 7, ready: false }), deploy, oldRs]);
    expect(nodes.map((n) => [n.depth, n.kind, n.name])).toEqual([
      [0, "Deployment", "traefik"],
      [1, "ReplicaSet", "traefik-5b6c"],
      [1, "ReplicaSet", "traefik-7d9f8c"],
      [2, "Pod", "traefik-7d9f8c-qq4lw"],
      [2, "Pod", "traefik-7d9f8c-x2kqp"],
      [0, "Service", "traefik"],
    ]);
    const bad = nodes.find((n) => n.uid === "p3")!;
    expect(bad).toMatchObject({ parentUid: "rs1", health: "degraded", summary: "CrashLoopBackOff · 7 restarts", reason: "app: CrashLoopBackOff" });
    expect(nodes.find((n) => n.uid === "rs1")).toMatchObject({ health: "progressing", summary: "2/3 ready · rev 14" });
    expect(nodes.find((n) => n.uid === "rs0")!.health).toBe("healthy");
    expect(nodes.find((n) => n.uid === "s1")!.summary).toBe("LoadBalancer · 2 ports");
    expect(treeHealth(nodes)).toBe("degraded");
  });

  test("objects whose owner isn't reported sit at the top; owner loops don't hang", () => {
    const orphan = pod("lost", "p9");
    const a = res({ kind: "Job", name: "a", uid: "a", owners: ["b"] });
    const b = res({ kind: "Job", name: "b", uid: "b", owners: ["a"] });
    const nodes = buildResourceTree([orphan, a, b]);
    expect(nodes).toHaveLength(3);
    expect(nodes.find((n) => n.uid === "p9")).toMatchObject({ depth: 0, parentUid: null });
    expect(nodes.filter((n) => n.depth === 0).length).toBeGreaterThanOrEqual(2);
  });

  test("an empty tree is unknown", () => {
    expect(treeHealth(buildResourceTree([]))).toBe("unknown");
  });
});

describe("resourceHealth", () => {
  test("pods", () => {
    expect(resourceHealth(pod("a", "1")).health).toBe("healthy");
    expect(resourceHealth(pod("a", "1", { ready: false })).health).toBe("progressing");
    expect(resourceHealth(pod("a", "1", { waiting: "ImagePullBackOff", ready: false })).health).toBe("degraded");
    expect(resourceHealth(pod("a", "1", {}, "Failed")).health).toBe("degraded");
    expect(resourceHealth(pod("a", "1", { waiting: "ContainerCreating", ready: false }, "Pending"))).toEqual({ health: "progressing", reason: "ContainerCreating" });
    expect(resourceHealth(pod("a", "1", {}, "Succeeded")).health).toBe("healthy");
  });
  test("jobs with failed pods are degraded", () => {
    expect(resourceHealth(res({ kind: "Job", name: "j", uid: "j", status: { failed: 2 } })).health).toBe("degraded");
  });
});

describe("bounds", () => {
  test("truncate collapses whitespace and cuts with an ellipsis", () => {
    expect(truncate("a\n  b", 10)).toBe("a b");
    expect(truncate("x".repeat(20), 5)).toBe("xxxx…");
    expect(truncate(undefined, 5)).toBeNull();
  });
  test("over the cap, non-pods and unhealthy pods are kept first, in their original order", () => {
    const pods = Array.from({ length: 5 }, (_, i) => pod(`p${i}`, `p${i}`, i === 4 ? { waiting: "CrashLoopBackOff", ready: false } : {}));
    const { resources, truncated } = boundResources([deploy, ...pods, svc], 4);
    expect(truncated).toBe(true);
    expect(resources.map((r) => r.uid)).toEqual(["d1", "p0", "p4", "s1"]);
    expect(boundResources([deploy], 4)).toEqual({ resources: [deploy], truncated: false });
  });
});

test("looksLikeRemovedValuesKey", () => {
  expect(looksLikeRemovedValuesKey(["field not found, line 12: providers.kubernetesGateway.experimentalChannel"])).toBe(true);
  expect(looksLikeRemovedValuesKey(["Back-off restarting failed container", null])).toBe(false);
});
