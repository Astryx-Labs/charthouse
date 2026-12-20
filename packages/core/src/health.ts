/**
 * Release health from what the spoke agent observes about a release's
 * workloads (Deployments, StatefulSets, DaemonSets) and their pods. Each
 * verdict carries the rules that produced it, so a gate can say exactly why
 * it held.
 *
 *   degraded     the release itself failed, or a pod is in CrashLoopBackOff
 *                or can't pull its image (Argo CD: the Application is Degraded)
 *   progressing  a Helm operation is pending, some workloads aren't ready yet,
 *                or (Argo CD) the Application isn't Synced at the version yet:
 *                OutOfSync, Progressing, Missing, or waiting for a manual sync
 *   healthy      every workload is fully rolled out
 *   unknown      no workload facts (an older agent) or no workloads at all
 *
 * Restarts are reported but don't change the verdict: a restart spike needs
 * history (two reports), which a single observation doesn't have.
 */
import { argoGate, argoStatusPending, type ArgoAppFacts } from "./argocd";

export type WorkloadHealth = {
  /** Deployments + StatefulSets + DaemonSets that belong to the release. */
  workloads: number;
  /** Of those: observed generation current and every desired replica ready. */
  ready: number;
  /** Sum of container restart counts across the workloads' pods. */
  restarts: number;
  /** Pods with a container waiting in CrashLoopBackOff. */
  crashLooping: number;
  /** Pods with a container waiting in ImagePullBackOff or ErrImagePull. */
  imagePullBackOff: number;
};

export type HealthState = "healthy" | "progressing" | "degraded" | "unknown";
export type HealthRule = "release-failed" | "crash-loop" | "image-pull" | "release-pending" | "argo-not-synced" | "workloads-not-ready" | "no-workloads" | "not-reported" | "all-ready" | "restarts";
export type HealthReason = { rule: HealthRule; message: string };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Release statuses (Helm, Flux, Argo CD as the agent reports them) that mean the last operation failed. Argo CD's
 * Missing (not created yet) and OutOfSync are on their way, not failed: releasePending.
 */
export function releaseFailed(status: string): boolean {
  return /fail|degraded|not ready/i.test(status);
}

/** In-flight states: Helm's pending-*, uninstalling; Argo CD's OutOfSync, Progressing, Missing ("<sync> / <health>"). */
export function releasePending(status: string): boolean {
  return /^pending|progressing|uninstalling/i.test(status) || argoStatusPending(status);
}

/**
 * `argo` (Argo CD Applications, newer agents), with `version` the version a rollout waits for (default: the one
 * the Application asks for): the Application must be Synced at that revision and Healthy before its workloads
 * decide (core/argocd argoGate). Never healthy from an unsynced Application.
 */
export function releaseHealth(input: { status: string; health: WorkloadHealth | null | undefined; argo?: ArgoAppFacts | null; version?: string }): { state: HealthState; reasons: HealthReason[] } {
  const { status, health } = input;
  const degraded: HealthReason[] = [];
  const gate = input.argo ? argoGate(input.argo, input.version ?? input.argo.targetRevision ?? "") : null;
  if (gate?.state === "failed") degraded.push({ rule: "release-failed", message: gate.message });
  else if (releaseFailed(status)) degraded.push({ rule: "release-failed", message: `Release status is "${status}"` });
  if (health?.crashLooping) degraded.push({ rule: "crash-loop", message: `${plural(health.crashLooping, "pod")} in CrashLoopBackOff` });
  if (health?.imagePullBackOff) degraded.push({ rule: "image-pull", message: `${plural(health.imagePullBackOff, "pod")} can't pull an image` });

  const restarts: HealthReason[] = health?.restarts ? [{ rule: "restarts", message: `${plural(health.restarts, "container restart")} in total (informational)` }] : [];
  if (degraded.length) return { state: "degraded", reasons: [...degraded, ...restarts] };

  if (gate?.state === "pending") return { state: "progressing", reasons: [{ rule: "argo-not-synced", message: gate.message }, ...restarts] };
  if (releasePending(status)) return { state: "progressing", reasons: [{ rule: "release-pending", message: `Release status is "${status}"` }, ...restarts] };
  if (!health) return { state: "unknown", reasons: [{ rule: "not-reported", message: "The agent didn't report workloads for this release (agent older than workload health)" }] };
  if (health.workloads === 0) return { state: "unknown", reasons: [{ rule: "no-workloads", message: "No Deployments, StatefulSets or DaemonSets found for this release" }, ...restarts] };
  if (health.ready < health.workloads) {
    return { state: "progressing", reasons: [{ rule: "workloads-not-ready", message: `${health.workloads - health.ready} of ${plural(health.workloads, "workload")} not ready` }, ...restarts] };
  }
  return { state: "healthy", reasons: [{ rule: "all-ready", message: `${health.ready}/${plural(health.workloads, "workload")} ready` }, ...restarts] };
}

// ---------------------------------------------------------------------------
// One workload / one pod, from the fields the agent reads

export type WorkloadObject = {
  kind: "Deployment" | "StatefulSet" | "DaemonSet";
  metadata: { generation?: number };
  spec?: { replicas?: number };
  status?: { observedGeneration?: number; readyReplicas?: number; updatedReplicas?: number; desiredNumberScheduled?: number; numberReady?: number; updatedNumberScheduled?: number };
};

/**
 * Fully rolled out: the controller has seen the current generation, and every
 * desired replica (or scheduled DaemonSet pod) is ready and updated.
 */
export function workloadReady(w: WorkloadObject): boolean {
  const s = w.status ?? {};
  if (w.metadata.generation !== undefined && (s.observedGeneration ?? 0) < w.metadata.generation) return false;
  if (w.kind === "DaemonSet") {
    const desired = s.desiredNumberScheduled ?? 0;
    return (s.numberReady ?? 0) >= desired && (s.updatedNumberScheduled ?? desired) >= desired;
  }
  const desired = w.spec?.replicas ?? 1;
  return (s.readyReplicas ?? 0) >= desired && (s.updatedReplicas ?? desired) >= desired;
}

type ContainerStatus = { restartCount?: number; state?: { waiting?: { reason?: string } } };
export type PodObject = { status?: { containerStatuses?: ContainerStatus[]; initContainerStatuses?: ContainerStatus[] } };

/** Restarts and stuck-container reasons of one pod. */
export function podFacts(p: PodObject): { restarts: number; crashLooping: boolean; imagePullBackOff: boolean } {
  const all = [...(p.status?.initContainerStatuses ?? []), ...(p.status?.containerStatuses ?? [])];
  const reasons = all.map((c) => c.state?.waiting?.reason);
  return {
    restarts: all.reduce((n, c) => n + (c.restartCount ?? 0), 0),
    crashLooping: reasons.includes("CrashLoopBackOff"),
    imagePullBackOff: reasons.some((r) => r === "ImagePullBackOff" || r === "ErrImagePull"),
  };
}

export type LabelSelector = { matchLabels?: Record<string, string>; matchExpressions?: { key: string; operator: string; values?: string[] }[] };

/** Kubernetes label selector semantics. An empty selector matches nothing here (workloads always have one). */
export function selectorMatches(sel: LabelSelector | undefined, labels: Record<string, string> = {}): boolean {
  const ml = Object.entries(sel?.matchLabels ?? {});
  const me = sel?.matchExpressions ?? [];
  if (!ml.length && !me.length) return false;
  if (!ml.every(([k, v]) => labels[k] === v)) return false;
  return me.every((e) => {
    const has = Object.hasOwn(labels, e.key);
    switch (e.operator) {
      case "In":
        return has && (e.values ?? []).includes(labels[e.key]!);
      case "NotIn":
        return !has || !(e.values ?? []).includes(labels[e.key]!);
      case "Exists":
        return has;
      case "DoesNotExist":
        return !has;
      default:
        return false;
    }
  });
}
