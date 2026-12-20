/**
 * Kubernetes objects for the fake cluster (dev/fake-cluster.ts): Helm release secrets, CRDs, workloads and pods.
 * Kept from the TypeScript agent's test helpers for local demos; the Go agent's tests use internal/fakekube.
 */

export function helmReleaseSecret(o: { namespace: string; name: string; revision: number; chart: string; version: string; appVersion?: string; status?: string; values?: Record<string, unknown> }) {
  const release = {
    name: o.name,
    namespace: o.namespace,
    version: o.revision,
    info: { status: o.status ?? "deployed", last_deployed: "2026-12-01T10:00:00Z" },
    chart: { metadata: { name: o.chart, version: o.version, appVersion: o.appVersion } },
    config: o.values ?? {},
  };
  const helmB64 = Buffer.from(Bun.gzipSync(Buffer.from(JSON.stringify(release)))).toString("base64");
  return {
    metadata: { name: `sh.helm.release.v1.${o.name}.v${o.revision}`, namespace: o.namespace, labels: { owner: "helm", name: o.name, version: String(o.revision), status: o.status ?? "deployed" } },
    type: "helm.sh/release.v1",
    data: { release: Buffer.from(helmB64).toString("base64") },
  };
}

export function crdObject(o: { plural: string; group: string; kind: string; versions: { name: string; served: boolean; storage: boolean; schema?: unknown }[]; storedVersions?: string[]; scope?: string }) {
  return {
    metadata: { name: `${o.plural}.${o.group}`, uid: crypto.randomUUID(), resourceVersion: "12345", managedFields: [{ manager: "helm" }] },
    spec: { group: o.group, names: { kind: o.kind, plural: o.plural }, scope: o.scope ?? "Namespaced", versions: o.versions },
    status: { storedVersions: o.storedVersions ?? o.versions.filter((v) => v.storage).map((v) => v.name) },
  };
}

/** A Deployment / StatefulSet / DaemonSet a Helm release installed (annotated like Helm does), with `ready` of `replicas` ready. */
export function workloadObject(o: { kind?: "Deployment" | "StatefulSet" | "DaemonSet"; namespace: string; name: string; release?: { name: string; namespace: string }; labels?: Record<string, string>; replicas?: number; ready?: number; generation?: number; observedGeneration?: number }) {
  const replicas = o.replicas ?? 1;
  const ready = o.ready ?? replicas;
  const generation = o.generation ?? 1;
  const selector = { "app.kubernetes.io/name": o.name, ...(o.release ? { "app.kubernetes.io/instance": o.release.name } : {}) };
  const status =
    o.kind === "DaemonSet"
      ? { observedGeneration: o.observedGeneration ?? generation, desiredNumberScheduled: replicas, numberReady: ready, updatedNumberScheduled: replicas }
      : { observedGeneration: o.observedGeneration ?? generation, replicas, readyReplicas: ready, updatedReplicas: replicas };
  return {
    kind: o.kind ?? "Deployment",
    metadata: {
      name: o.name,
      namespace: o.namespace,
      generation,
      labels: { ...selector, ...o.labels },
      annotations: o.release ? { "meta.helm.sh/release-name": o.release.name, "meta.helm.sh/release-namespace": o.release.namespace } : {},
    },
    spec: { ...(o.kind === "DaemonSet" ? {} : { replicas }), selector: { matchLabels: selector }, template: { spec: { containers: [{ name: "app", image: "example/app:1.0", env: [{ name: "SECRET", value: "pod-env-secret" }] }] } } },
    status,
  };
}

/** A pod selected by `workloadObject` with the same name/release. */
export function podObject(o: { namespace: string; name: string; workload: string; release?: string; restarts?: number; waiting?: string }) {
  return {
    metadata: { name: o.name, namespace: o.namespace, labels: { "app.kubernetes.io/name": o.workload, ...(o.release ? { "app.kubernetes.io/instance": o.release } : {}) } },
    spec: { containers: [{ name: "app", image: "example/app:1.0" }] },
    status: { containerStatuses: [{ name: "app", restartCount: o.restarts ?? 0, ...(o.waiting ? { state: { waiting: { reason: o.waiting } } } : { state: { running: {} } }) }] },
  };
}
