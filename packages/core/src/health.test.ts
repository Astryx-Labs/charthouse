import { describe, expect, test } from "bun:test";

import { podFacts, releaseHealth, selectorMatches, workloadReady, type WorkloadHealth } from "./health";

const h = (o: Partial<WorkloadHealth> = {}): WorkloadHealth => ({ workloads: 3, ready: 3, restarts: 0, crashLooping: 0, imagePullBackOff: 0, ...o });
const rules = (r: ReturnType<typeof releaseHealth>) => r.reasons.map((x) => x.rule);

describe("releaseHealth", () => {
  test("every workload ready is healthy", () => {
    const r = releaseHealth({ status: "deployed", health: h() });
    expect(r.state).toBe("healthy");
    expect(r.reasons).toEqual([{ rule: "all-ready", message: "3/3 workloads ready" }]);
  });

  test("CrashLoopBackOff and image pull failures degrade, whatever the readiness", () => {
    const r = releaseHealth({ status: "deployed", health: h({ crashLooping: 1, imagePullBackOff: 2, restarts: 14 }) });
    expect(r.state).toBe("degraded");
    expect(rules(r)).toEqual(["crash-loop", "image-pull", "restarts"]);
    expect(r.reasons[0]!.message).toBe("1 pod in CrashLoopBackOff");
  });

  test("a failed release is degraded", () => {
    expect(releaseHealth({ status: "failed", health: h() }).state).toBe("degraded");
    expect(releaseHealth({ status: "not ready", health: null }).state).toBe("degraded");
    expect(releaseHealth({ status: "OutOfSync / Degraded", health: null }).state).toBe("degraded");
  });

  test("pending Helm operations and unready workloads are progressing", () => {
    expect(rules(releaseHealth({ status: "pending-upgrade", health: h() }))).toEqual(["release-pending"]);
    const r = releaseHealth({ status: "deployed", health: h({ ready: 1 }) });
    expect(r.state).toBe("progressing");
    expect(r.reasons[0]!.message).toBe("2 of 3 workloads not ready");
  });

  test("no facts, or no workloads, is unknown", () => {
    expect(rules(releaseHealth({ status: "deployed", health: undefined }))).toEqual(["not-reported"]);
    expect(rules(releaseHealth({ status: "deployed", health: h({ workloads: 0, ready: 0 }) }))).toEqual(["no-workloads"]);
  });

  test("Argo CD: OutOfSync, Progressing and Missing are pending, never failed or healthy", () => {
    expect(releaseHealth({ status: "OutOfSync / Healthy", health: h() }).state).toBe("progressing");
    expect(releaseHealth({ status: "Synced / Progressing", health: h() }).state).toBe("progressing");
    expect(releaseHealth({ status: "OutOfSync / Missing", health: null }).state).toBe("progressing");
  });

  test("Argo CD facts: healthy only when Synced at the target revision and Healthy", () => {
    const argo = { project: "default", destination: { server: null, name: null, namespace: "web" }, syncStatus: "Synced", healthStatus: "Healthy", targetRevision: "1.2.0", liveRevision: "1.2.0", automated: true, applicationSet: null };
    expect(releaseHealth({ status: "Synced / Healthy", health: h(), argo, version: "1.2.0" }).state).toBe("healthy");
    // Merged, not synced yet: the workloads (still the old version) don't count.
    const outOfSync = releaseHealth({ status: "OutOfSync / Healthy", health: h(), argo: { ...argo, syncStatus: "OutOfSync", liveRevision: "1.1.0" }, version: "1.2.0" });
    expect(outOfSync.state).toBe("progressing");
    expect(rules(outOfSync)).toEqual(["argo-not-synced"]);
    // Synced, but at another revision.
    expect(releaseHealth({ status: "Synced / Healthy", health: h(), argo: { ...argo, liveRevision: "1.1.0" }, version: "1.2.0" }).reasons[0]!.message).toBe("Argo CD synced 1.1.0, not 1.2.0");
    // Manual sync: says who has to act.
    expect(releaseHealth({ status: "OutOfSync / Healthy", health: h(), argo: { ...argo, syncStatus: "OutOfSync", automated: false }, version: "1.2.0" }).reasons[0]!.message).toContain("manual sync");
    expect(releaseHealth({ status: "Synced / Degraded", health: h(), argo: { ...argo, healthStatus: "Degraded" }, version: "1.2.0" }).state).toBe("degraded");
  });

  test("restarts are informational only", () => {
    const r = releaseHealth({ status: "deployed", health: h({ restarts: 1 }) });
    expect(r.state).toBe("healthy");
    expect(r.reasons[1]).toEqual({ rule: "restarts", message: "1 container restart in total (informational)" });
  });
});

describe("workloadReady", () => {
  test("Deployments and StatefulSets: current generation, all replicas ready and updated", () => {
    expect(workloadReady({ kind: "Deployment", metadata: { generation: 2 }, spec: { replicas: 3 }, status: { observedGeneration: 2, readyReplicas: 3, updatedReplicas: 3 } })).toBe(true);
    expect(workloadReady({ kind: "Deployment", metadata: { generation: 3 }, spec: { replicas: 3 }, status: { observedGeneration: 2, readyReplicas: 3, updatedReplicas: 3 } })).toBe(false);
    expect(workloadReady({ kind: "StatefulSet", metadata: { generation: 1 }, spec: { replicas: 2 }, status: { observedGeneration: 1, readyReplicas: 1 } })).toBe(false);
    expect(workloadReady({ kind: "Deployment", metadata: { generation: 1 }, spec: { replicas: 0 }, status: { observedGeneration: 1 } })).toBe(true);
    // replicas defaults to 1
    expect(workloadReady({ kind: "Deployment", metadata: {}, status: {} })).toBe(false);
  });

  test("DaemonSets: numberReady == desiredNumberScheduled", () => {
    expect(workloadReady({ kind: "DaemonSet", metadata: { generation: 1 }, status: { observedGeneration: 1, desiredNumberScheduled: 4, numberReady: 4, updatedNumberScheduled: 4 } })).toBe(true);
    expect(workloadReady({ kind: "DaemonSet", metadata: { generation: 1 }, status: { observedGeneration: 1, desiredNumberScheduled: 4, numberReady: 3 } })).toBe(false);
  });
});

describe("podFacts", () => {
  test("sums restarts over init and app containers and reads waiting reasons", () => {
    expect(
      podFacts({
        status: {
          initContainerStatuses: [{ restartCount: 1 }],
          containerStatuses: [{ restartCount: 5, state: { waiting: { reason: "CrashLoopBackOff" } } }, { restartCount: 0, state: { waiting: { reason: "ErrImagePull" } } }],
        },
      }),
    ).toEqual({ restarts: 6, crashLooping: true, imagePullBackOff: true });
    expect(podFacts({})).toEqual({ restarts: 0, crashLooping: false, imagePullBackOff: false });
  });
});

describe("selectorMatches", () => {
  test("matchLabels and matchExpressions", () => {
    const labels = { app: "web", tier: "edge" };
    expect(selectorMatches({ matchLabels: { app: "web" } }, labels)).toBe(true);
    expect(selectorMatches({ matchLabels: { app: "api" } }, labels)).toBe(false);
    expect(selectorMatches({ matchExpressions: [{ key: "tier", operator: "In", values: ["edge", "core"] }] }, labels)).toBe(true);
    expect(selectorMatches({ matchExpressions: [{ key: "tier", operator: "NotIn", values: ["edge"] }] }, labels)).toBe(false);
    expect(selectorMatches({ matchExpressions: [{ key: "canary", operator: "DoesNotExist" }] }, labels)).toBe(true);
    expect(selectorMatches({}, labels)).toBe(false);
  });
});
