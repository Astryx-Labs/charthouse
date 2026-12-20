/**
 * Rules over rendered manifests (what the sandboxed renderer, apps/renderer,
 * returns for a chart + values + a cluster's Capabilities). Pure: the domain
 * loads facts (rendered objects, a cluster's version and served APIs, the
 * catalog's CRDs) and these decide.
 *
 *   removedApis       apiVersions a Kubernetes version no longer serves (static table, below)
 *   unservedApis      apiVersions the cluster itself says it doesn't serve (agent's API resources)
 *   ownershipConflicts two releases rendering the same kind/namespace/name (Helm refuses at install)
 *   chartDependencies kinds a chart renders whose CRDs another chart in the catalog ships
 *   scanTemplateKinds fallback for the dependency graph when nothing was rendered: apiVersion/kind in template text
 */

/** One rendered object, by identity only (never its contents). */
export type RenderedObject = { apiVersion: string; kind: string; name: string; namespace: string | null };

/** Built-in kinds that aren't namespaced. Anything else defaults to the release namespace when metadata.namespace is empty. */
export const CLUSTER_SCOPED_KINDS: ReadonlySet<string> = new Set([
  "APIService",
  "CertificateSigningRequest",
  "ClusterRole",
  "ClusterRoleBinding",
  "ComponentStatus",
  "CSIDriver",
  "CSINode",
  "CustomResourceDefinition",
  "FlowSchema",
  "IngressClass",
  "MutatingAdmissionPolicy",
  "MutatingAdmissionPolicyBinding",
  "MutatingWebhookConfiguration",
  "Namespace",
  "Node",
  "PersistentVolume",
  "PodSecurityPolicy",
  "PriorityClass",
  "PriorityLevelConfiguration",
  "RuntimeClass",
  "StorageClass",
  "StorageVersionMigration",
  "ValidatingAdmissionPolicy",
  "ValidatingAdmissionPolicyBinding",
  "ValidatingWebhookConfiguration",
  "VolumeAttachment",
  "VolumeAttributesClass",
]);

/** `apps/v1` → { group: "apps", version: "v1" }; `v1` → { group: "", version: "v1" }. */
export function groupVersion(apiVersion: string): { group: string; version: string } {
  const i = apiVersion.lastIndexOf("/");
  return i < 0 ? { group: "", version: apiVersion } : { group: apiVersion.slice(0, i), version: apiVersion.slice(i + 1) };
}

/**
 * The identity of a parsed object: namespace from metadata, else the release namespace for namespaced kinds,
 * null for cluster-scoped ones. Returns null for anything that isn't a Kubernetes object.
 */
export function objectIdentity(value: unknown, releaseNamespace: string): RenderedObject | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as { apiVersion?: unknown; kind?: unknown; metadata?: { name?: unknown; namespace?: unknown } };
  if (typeof v.apiVersion !== "string" || typeof v.kind !== "string" || typeof v.metadata?.name !== "string") return null;
  const ns = typeof v.metadata.namespace === "string" && v.metadata.namespace ? v.metadata.namespace : CLUSTER_SCOPED_KINDS.has(v.kind) ? null : releaseNamespace;
  return { apiVersion: v.apiVersion, kind: v.kind, name: v.metadata.name, namespace: ns };
}

// ---------------------------------------------------------------------------
// Removed APIs

/** `kind: "*"`: every kind of that group/version. `replacement` null: removed with nothing to move to. */
export type RemovedApi = { apiVersion: string; kind: string; removedIn: string; replacement: string | null };

/**
 * apiVersions Kubernetes stopped serving, by the minor that removed them (the upstream deprecation guide).
 * Versioned with the code: add rows as Kubernetes removes more.
 */
export const REMOVED_APIS: readonly RemovedApi[] = [
  // 1.16
  ...["Deployment", "DaemonSet", "ReplicaSet"].map((kind) => ({ apiVersion: "extensions/v1beta1", kind, removedIn: "1.16", replacement: "apps/v1" })),
  { apiVersion: "extensions/v1beta1", kind: "NetworkPolicy", removedIn: "1.16", replacement: "networking.k8s.io/v1" },
  { apiVersion: "extensions/v1beta1", kind: "PodSecurityPolicy", removedIn: "1.16", replacement: "policy/v1beta1" },
  { apiVersion: "apps/v1beta1", kind: "*", removedIn: "1.16", replacement: "apps/v1" },
  { apiVersion: "apps/v1beta2", kind: "*", removedIn: "1.16", replacement: "apps/v1" },
  // 1.22
  { apiVersion: "extensions/v1beta1", kind: "Ingress", removedIn: "1.22", replacement: "networking.k8s.io/v1" },
  { apiVersion: "networking.k8s.io/v1beta1", kind: "*", removedIn: "1.22", replacement: "networking.k8s.io/v1" },
  { apiVersion: "admissionregistration.k8s.io/v1beta1", kind: "*", removedIn: "1.22", replacement: "admissionregistration.k8s.io/v1" },
  { apiVersion: "apiextensions.k8s.io/v1beta1", kind: "*", removedIn: "1.22", replacement: "apiextensions.k8s.io/v1" },
  { apiVersion: "apiregistration.k8s.io/v1beta1", kind: "*", removedIn: "1.22", replacement: "apiregistration.k8s.io/v1" },
  { apiVersion: "authentication.k8s.io/v1beta1", kind: "*", removedIn: "1.22", replacement: "authentication.k8s.io/v1" },
  { apiVersion: "authorization.k8s.io/v1beta1", kind: "*", removedIn: "1.22", replacement: "authorization.k8s.io/v1" },
  { apiVersion: "certificates.k8s.io/v1beta1", kind: "*", removedIn: "1.22", replacement: "certificates.k8s.io/v1" },
  { apiVersion: "coordination.k8s.io/v1beta1", kind: "*", removedIn: "1.22", replacement: "coordination.k8s.io/v1" },
  { apiVersion: "rbac.authorization.k8s.io/v1beta1", kind: "*", removedIn: "1.22", replacement: "rbac.authorization.k8s.io/v1" },
  { apiVersion: "scheduling.k8s.io/v1beta1", kind: "*", removedIn: "1.22", replacement: "scheduling.k8s.io/v1" },
  ...["CSIDriver", "CSINode", "StorageClass", "VolumeAttachment"].map((kind) => ({ apiVersion: "storage.k8s.io/v1beta1", kind, removedIn: "1.22", replacement: "storage.k8s.io/v1" })),
  // 1.25
  { apiVersion: "batch/v1beta1", kind: "CronJob", removedIn: "1.25", replacement: "batch/v1" },
  { apiVersion: "discovery.k8s.io/v1beta1", kind: "*", removedIn: "1.25", replacement: "discovery.k8s.io/v1" },
  { apiVersion: "events.k8s.io/v1beta1", kind: "*", removedIn: "1.25", replacement: "events.k8s.io/v1" },
  { apiVersion: "autoscaling/v2beta1", kind: "*", removedIn: "1.25", replacement: "autoscaling/v2" },
  { apiVersion: "policy/v1beta1", kind: "PodDisruptionBudget", removedIn: "1.25", replacement: "policy/v1" },
  { apiVersion: "policy/v1beta1", kind: "PodSecurityPolicy", removedIn: "1.25", replacement: null },
  { apiVersion: "node.k8s.io/v1beta1", kind: "*", removedIn: "1.25", replacement: "node.k8s.io/v1" },
  // 1.26
  { apiVersion: "flowcontrol.apiserver.k8s.io/v1beta1", kind: "*", removedIn: "1.26", replacement: "flowcontrol.apiserver.k8s.io/v1" },
  { apiVersion: "autoscaling/v2beta2", kind: "*", removedIn: "1.26", replacement: "autoscaling/v2" },
  // 1.27
  { apiVersion: "storage.k8s.io/v1beta1", kind: "CSIStorageCapacity", removedIn: "1.27", replacement: "storage.k8s.io/v1" },
  // 1.29
  { apiVersion: "flowcontrol.apiserver.k8s.io/v1beta2", kind: "*", removedIn: "1.29", replacement: "flowcontrol.apiserver.k8s.io/v1" },
  // 1.32
  { apiVersion: "flowcontrol.apiserver.k8s.io/v1beta3", kind: "*", removedIn: "1.32", replacement: "flowcontrol.apiserver.k8s.io/v1" },
];

/** `v1.29.3-eks-1a2b`, `1.28+`, `v1.33.5` → { major, minor }; null when it doesn't look like a Kubernetes version. */
export function parseKubeVersion(v: string | null | undefined): { major: number; minor: number } | null {
  const m = v?.trim().match(/^v?(\d+)\.(\d+)/);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

const atLeast = (have: { major: number; minor: number }, want: string) => {
  const w = parseKubeVersion(want)!;
  return have.major > w.major || (have.major === w.major && have.minor >= w.minor);
};

export type RemovedApiFinding = {
  object: RenderedObject;
  removedIn: string;
  replacement: string | null;
  /** true: the cluster's version no longer serves it (hold). false: still served here, removed in a later version (a note). */
  removed: boolean;
};

/** The table row for an apiVersion + kind, if Kubernetes removed it. */
export function removedApiFor(apiVersion: string, kind: string): RemovedApi | null {
  return REMOVED_APIS.find((r) => r.apiVersion === apiVersion && r.kind === kind) ?? REMOVED_APIS.find((r) => r.apiVersion === apiVersion && r.kind === "*") ?? null;
}

/** Objects using an apiVersion from the table. With no (parseable) kube version, everything found counts as removed: false. */
export function removedApis(objects: readonly RenderedObject[], kubeVersion: string | null | undefined): RemovedApiFinding[] {
  const kv = parseKubeVersion(kubeVersion);
  const out: RemovedApiFinding[] = [];
  for (const object of objects) {
    const row = removedApiFor(object.apiVersion, object.kind);
    if (row) out.push({ object, removedIn: row.removedIn, replacement: row.replacement, removed: !!kv && atLeast(kv, row.removedIn) });
  }
  return out;
}

/**
 * Objects whose apiVersion the cluster doesn't serve, judged from the group/versions its agent reported.
 * `served` null: the agent didn't report API resources, so nothing can be said (returns []).
 */
export function unservedApis(objects: readonly RenderedObject[], served: readonly string[] | null | undefined): RenderedObject[] {
  if (!served?.length) return [];
  const set = new Set(served.map((s) => s.split("/").length === 3 ? s.slice(0, s.lastIndexOf("/")) : s));
  return objects.filter((o) => !set.has(o.apiVersion));
}

// ---------------------------------------------------------------------------
// Ownership conflicts

export type ReleaseRef = { namespace: string; name: string };
export type ReleaseObjects = { release: ReleaseRef; objects: readonly RenderedObject[] };
export type OwnershipConflict = { kind: string; namespace: string | null; name: string; releases: ReleaseRef[] };

/** kind/namespace/name, ignoring the group version: the same Deployment under apps/v1 and extensions/v1beta1 is one object. */
const objectKey = (o: RenderedObject) => `${o.kind}\u0000${o.namespace ?? ""}\u0000${o.name}`;
const releaseKey = (r: ReleaseRef) => `${r.namespace}/${r.name}`;

/** Objects two or more different releases render (Helm refuses to install the second). */
export function ownershipConflicts(releases: readonly ReleaseObjects[]): OwnershipConflict[] {
  const owners = new Map<string, { object: RenderedObject; releases: Map<string, ReleaseRef> }>();
  for (const r of releases) {
    for (const o of r.objects) {
      const k = objectKey(o);
      let e = owners.get(k);
      if (!e) owners.set(k, (e = { object: o, releases: new Map() }));
      e.releases.set(releaseKey(r.release), r.release);
    }
  }
  return [...owners.values()]
    .filter((e) => e.releases.size > 1)
    .map((e) => ({ kind: e.object.kind, namespace: e.object.namespace, name: e.object.name, releases: [...e.releases.values()] }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || (a.namespace ?? "").localeCompare(b.namespace ?? "") || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Chart dependencies (derived from what a chart renders)

/** A CRD in the catalog and the charts that ship it. */
export type CatalogCrd = { name: string; group: string; kind: string; versions: readonly string[]; charts: readonly string[] };
export type ChartDependency = { chart: string; crd: string; apiVersion: string; kind: string; objects: number };

/**
 * Kinds `chart` renders whose CRD another chart in the catalog ships: "renders Certificate (cert-manager.io/v1),
 * shipped by cert-manager". A CRD the chart ships itself isn't a dependency. One entry per (chart, apiVersion, kind).
 */
export function chartDependencies(chart: string, objects: readonly Pick<RenderedObject, "apiVersion" | "kind">[], catalog: readonly CatalogCrd[]): ChartDependency[] {
  const byKind = new Map<string, CatalogCrd>();
  for (const c of catalog) byKind.set(`${c.group}\u0000${c.kind}`, c);
  const out = new Map<string, ChartDependency>();
  for (const o of objects) {
    const { group } = groupVersion(o.apiVersion);
    const crd = byKind.get(`${group}\u0000${o.kind}`);
    if (!crd || crd.charts.includes(chart)) continue;
    for (const owner of crd.charts) {
      const k = `${owner}\u0000${o.apiVersion}\u0000${o.kind}`;
      const e = out.get(k);
      if (e) e.objects++;
      else out.set(k, { chart: owner, crd: crd.name, apiVersion: o.apiVersion, kind: o.kind, objects: 1 });
    }
  }
  return [...out.values()].sort((a, b) => a.chart.localeCompare(b.chart) || a.kind.localeCompare(b.kind));
}

/**
 * apiVersion/kind pairs written literally in template text (option C of the rendering decision): a fallback for
 * the dependency graph when nothing has been rendered. Templated values (`{{ ... }}`) are skipped.
 */
export function scanTemplateKinds(text: string): { apiVersion: string; kind: string }[] {
  const out = new Map<string, { apiVersion: string; kind: string }>();
  for (const doc of text.split(/^---\s*$/m)) {
    const api = doc.match(/^apiVersion:\s*["']?([A-Za-z0-9.\-/]+)["']?\s*$/m)?.[1];
    const kind = doc.match(/^kind:\s*["']?([A-Za-z0-9]+)["']?\s*$/m)?.[1];
    if (api && kind) out.set(`${api}/${kind}`, { apiVersion: api, kind });
  }
  return [...out.values()];
}
