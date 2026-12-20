/**
 * A release's live resource tree from what the spoke agent reports: the
 * objects the release owns (kind, name, uid, owner uids, a status summary and
 * a few recent Warning events), turned into an indented tree
 * (Deployment → ReplicaSet → Pod, CronJob → Job → Pod) with a health verdict
 * per object.
 *
 * Pure, and shared by the agent (bounding what it sends), the hub (building
 * the tree) and the web (labels).
 */

export type ResourceHealth = "healthy" | "progressing" | "degraded" | "unknown";

export type ResourceContainer = {
  name: string;
  ready: boolean;
  restarts: number;
  /** state.waiting.reason (CrashLoopBackOff, ImagePullBackOff…). */
  waiting: string | null;
  lastExitCode: number | null;
  lastReason: string | null;
  /** lastState.terminated.message, truncated by the agent. */
  lastMessage: string | null;
  lastFinishedAt: string | null;
};

export type ResourceEvent = { reason: string; message: string; count: number; lastSeen: string | null };

export type ResourceStatus = {
  /** Desired and ready replicas (Deployment, StatefulSet, DaemonSet, ReplicaSet), or healthy/desired pods (PDB), or desired/current (HPA). */
  desired?: number;
  ready?: number;
  /** Pod phase. */
  phase?: string;
  containers?: ResourceContainer[];
  /** Deployment revision a ReplicaSet belongs to. */
  revision?: string;
  /** Jobs: failed pods. */
  failed?: number;
  /** Short kind-specific description: "LoadBalancer · 2 ports", "minAvailable 1". */
  detail?: string;
};

export type ReleaseResource = {
  kind: string;
  name: string;
  namespace: string | null;
  uid: string;
  owners: string[];
  status: ResourceStatus;
  events: ResourceEvent[];
};

export type ResourceNode = ReleaseResource & {
  depth: number;
  parentUid: string | null;
  health: ResourceHealth;
  /** One line for the tree row: "2/3 ready", "CrashLoopBackOff · 7 restarts". */
  summary: string;
  /** The reason behind a non-healthy verdict. */
  reason: string | null;
};

/** Bounds the agent applies before sending (and the contract enforces). */
export const RESOURCE_LIMITS = {
  objectsPerRelease: 150,
  objectsPerReport: 3000,
  eventsPerObject: 3,
  containersPerPod: 10,
  messageLength: 256,
  reasonLength: 64,
  detailLength: 128,
} as const;

/** Cut a string to `max` characters (with an ellipsis), collapsing whitespace. */
export function truncate(s: string | null | undefined, max: number): string | null {
  if (s === null || s === undefined) return null;
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const STUCK = new Set(["CrashLoopBackOff", "ImagePullBackOff", "ErrImagePull", "CreateContainerConfigError", "CreateContainerError", "InvalidImageName", "RunContainerError"]);
const WORKLOADS = new Set(["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet"]);

/** Health of one object from its own status (children aren't rolled in, except at the release root). */
export function resourceHealth(r: ReleaseResource): { health: ResourceHealth; reason: string | null } {
  const s = r.status;
  if (r.kind === "Pod") {
    const stuck = s.containers?.find((c) => c.waiting && STUCK.has(c.waiting));
    if (stuck) return { health: "degraded", reason: `${stuck.name}: ${stuck.waiting}` };
    if (s.phase === "Failed") return { health: "degraded", reason: "pod failed" };
    if (s.phase === "Succeeded") return { health: "healthy", reason: null };
    if (s.phase === "Pending") return { health: "progressing", reason: s.containers?.find((c) => c.waiting)?.waiting ?? "pending" };
    if (s.phase === "Running") {
      const notReady = s.containers?.filter((c) => !c.ready) ?? [];
      return notReady.length ? { health: "progressing", reason: `${notReady.length} container${notReady.length === 1 ? "" : "s"} not ready` } : { health: "healthy", reason: null };
    }
    return { health: "unknown", reason: s.phase ? `phase ${s.phase}` : null };
  }
  if (WORKLOADS.has(r.kind) && s.desired !== undefined) {
    const ready = s.ready ?? 0;
    if (ready < s.desired) return { health: "progressing", reason: `${ready}/${s.desired} ready` };
    return { health: "healthy", reason: null };
  }
  if (r.kind === "Job" && (s.failed ?? 0) > 0) return { health: "degraded", reason: `${s.failed} failed pod${s.failed === 1 ? "" : "s"}` };
  if (r.kind === "PodDisruptionBudget" && s.desired !== undefined && (s.ready ?? 0) < s.desired) return { health: "progressing", reason: `${s.ready ?? 0}/${s.desired} healthy pods` };
  return { health: "healthy", reason: null };
}

/** The tree row's one-liner. */
export function resourceSummary(r: ReleaseResource): string {
  const s = r.status;
  const parts: string[] = [];
  if (r.kind === "Pod") {
    const stuck = s.containers?.find((c) => c.waiting);
    const restarts = (s.containers ?? []).reduce((n, c) => n + c.restarts, 0);
    parts.push(stuck?.waiting ?? s.phase ?? "unknown");
    if (restarts) parts.push(`${restarts} restart${restarts === 1 ? "" : "s"}`);
  } else if (r.kind === "ReplicaSet") {
    if (s.desired !== undefined) parts.push(`${s.ready ?? 0}/${s.desired} ready`);
    if (s.revision) parts.push(`rev ${s.revision}`);
  } else if (WORKLOADS.has(r.kind) && s.desired !== undefined) {
    parts.push(`${s.ready ?? 0}/${s.desired} ready`);
  }
  if (s.detail) parts.push(s.detail);
  return parts.join(" · ");
}

const KIND_ORDER = ["Deployment", "StatefulSet", "DaemonSet", "CronJob", "Job", "ReplicaSet", "Pod", "Service", "Ingress", "HorizontalPodAutoscaler", "PodDisruptionBudget", "ConfigMap", "ServiceAccount"];
const kindRank = (k: string) => {
  const i = KIND_ORDER.indexOf(k);
  return i < 0 ? KIND_ORDER.length : i;
};
const H_RANK: Record<ResourceHealth, number> = { healthy: 0, unknown: 1, progressing: 2, degraded: 3 };

/**
 * Flatten owned objects into tree order: each object under its first owner
 * that's in the set (others at the top), siblings by kind then name. Objects
 * whose owner chain loops are placed at the top once.
 */
export function buildResourceTree(resources: ReleaseResource[]): ResourceNode[] {
  const byUid = new Map(resources.map((r) => [r.uid, r]));
  const parentOf = new Map<string, string | null>();
  for (const r of resources) parentOf.set(r.uid, r.owners.find((o) => o !== r.uid && byUid.has(o)) ?? null);
  // Break cycles: walk up; if we come back to the start, detach it.
  for (const r of resources) {
    const seen = new Set<string>([r.uid]);
    let p = parentOf.get(r.uid) ?? null;
    while (p) {
      if (seen.has(p)) {
        parentOf.set(r.uid, null);
        break;
      }
      seen.add(p);
      p = parentOf.get(p) ?? null;
    }
  }
  const children = new Map<string | null, ReleaseResource[]>();
  for (const r of resources) {
    const p = parentOf.get(r.uid) ?? null;
    children.set(p, [...(children.get(p) ?? []), r]);
  }
  for (const list of children.values()) list.sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  const out: ResourceNode[] = [];
  const visit = (parent: string | null, depth: number) => {
    for (const r of children.get(parent) ?? []) {
      const { health, reason } = resourceHealth(r);
      out.push({ ...r, depth, parentUid: parent, health, reason, summary: resourceSummary(r) });
      visit(r.uid, depth + 1);
    }
  };
  visit(null, 0);
  return out;
}

/** The release root's verdict: the worst object in its tree. */
export function treeHealth(nodes: ResourceNode[]): ResourceHealth {
  if (!nodes.length) return "unknown";
  return nodes.reduce<ResourceHealth>((w, n) => (H_RANK[n.health] > H_RANK[w] ? n.health : w), "healthy");
}

/**
 * A failure that looks like the release's values set a key the chart no longer
 * has (a removed values key the app or a template rejects). Cheap and textual:
 * it only decides whether to offer a values comparison.
 */
export function looksLikeRemovedValuesKey(texts: (string | null | undefined)[]): boolean {
  return texts.some((t) => !!t && /(field not found|unknown field|unknown key|no such key|unrecognized (field|key|option)|has no field|cannot unmarshal|is not allowed|additional propert)/i.test(t));
}

/** Kinds kept when a release has more objects than the agent may send: everything else before pods, unhealthy pods before healthy ones. */
export function boundResources(resources: ReleaseResource[], max: number = RESOURCE_LIMITS.objectsPerRelease): { resources: ReleaseResource[]; truncated: boolean } {
  if (resources.length <= max) return { resources, truncated: false };
  const rank = (r: ReleaseResource) => (r.kind !== "Pod" ? 0 : resourceHealth(r).health === "healthy" ? 2 : 1);
  const kept = resources
    .map((r, i) => ({ r, i, k: rank(r) }))
    .sort((a, b) => a.k - b.k || a.i - b.i)
    .slice(0, max)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.r);
  return { resources: kept, truncated: true };
}
