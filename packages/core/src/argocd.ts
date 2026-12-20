/**
 * Argo CD: per-cluster settings, the release identity an Application carries,
 * its sync state as a rollout gate, and the settings an adopted Application
 * keeps across Charthouse's upgrades. Pure: no I/O.
 *
 * Identity. An Application is a controller object (metadata.name/namespace in
 * Argo CD's namespace); the Helm release it renders is spec.source(s).helm.
 * releaseName (default: the Application's name) in destination.namespace.
 * Charthouse plans and matches on the Helm release; the Application's own name
 * stays stable across upgrades (Charthouse's default `<release>-<cluster>`, or
 * the adopted name, carried).
 *
 * Settings (per cluster): Argo CD's namespace, the AppProject, the destination
 * (Argo CD running in this cluster → https://kubernetes.default.svc; a cluster
 * Argo CD knows by name; or an API server URL) and the sync policy (automated,
 * with prune/selfHeal, or manual: then a person syncs each change and the
 * rollout waits for it). Defaults fit the common single cluster with Argo CD
 * installed in it.
 */
import { parse } from "yaml";

export const IN_CLUSTER_SERVER = "https://kubernetes.default.svc";

export type ArgoDestination = { kind: "in-cluster" } | { kind: "name"; name: string } | { kind: "server"; server: string };

export type ArgoClusterSettings = {
  /** The namespace Argo CD watches for Applications (where Charthouse writes them). */
  namespace: string;
  /** The AppProject Charthouse's Applications belong to. */
  project: string;
  destination: ArgoDestination;
  /** automated: Argo CD syncs each merged change itself; otherwise a person syncs it. */
  sync: { automated: boolean; prune: boolean; selfHeal: boolean };
};

export const ARGO_DEFAULTS: ArgoClusterSettings = {
  namespace: "argocd",
  project: "default",
  destination: { kind: "in-cluster" },
  sync: { automated: true, prune: true, selfHeal: true },
};

/** Stored settings (null: never set) with the defaults filled in. */
export function argoSettings(stored: Partial<ArgoClusterSettings> | null | undefined): ArgoClusterSettings {
  if (!stored) return structuredClone(ARGO_DEFAULTS);
  return {
    namespace: stored.namespace || ARGO_DEFAULTS.namespace,
    project: stored.project || ARGO_DEFAULTS.project,
    destination: stored.destination ?? { ...ARGO_DEFAULTS.destination },
    sync: { ...ARGO_DEFAULTS.sync, ...stored.sync },
  };
}

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const PROJECT = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/** Why these settings can't be saved, or null. */
export function checkArgoSettings(s: ArgoClusterSettings): string | null {
  if (!DNS_LABEL.test(s.namespace)) return `Argo CD namespace "${s.namespace}": lowercase letters, digits and dashes (a Kubernetes namespace)`;
  if (!PROJECT.test(s.project)) return `AppProject "${s.project}": lowercase letters, digits, dots and dashes`;
  if (s.destination.kind === "name" && !/^[A-Za-z0-9]([-A-Za-z0-9._@:]{0,251}[A-Za-z0-9])?$/.test(s.destination.name)) return `Destination name${s.destination.name ? ` "${s.destination.name}"` : ""}: the cluster's name in Argo CD (argocd cluster list)`;
  if (s.destination.kind === "server" && !/^https:\/\/[^\s/?#]+(\/[^\s?#]*)?$/.test(s.destination.server)) return `Destination server${s.destination.server ? ` "${s.destination.server}"` : ""}: the API server URL Argo CD knows the cluster by (https://…)`;
  if (!s.sync.automated && (s.sync.prune || s.sync.selfHeal)) return "Prune and self-heal apply only to automated sync";
  return null;
}

/** An Application's spec.destination for a release in `namespace`. */
export function argoDestination(s: ArgoClusterSettings, namespace: string): Record<string, string> {
  if (s.destination.kind === "name") return { name: s.destination.name, namespace };
  return { server: s.destination.kind === "server" ? s.destination.server : IN_CLUSTER_SERVER, namespace };
}

/** An Application's spec.syncPolicy from the cluster's settings. */
export function argoSyncPolicy(s: ArgoClusterSettings): Record<string, unknown> {
  return {
    ...(s.sync.automated ? { automated: { prune: s.sync.prune, selfHeal: s.sync.selfHeal } } : {}),
    syncOptions: ["ServerSideApply=true"],
  };
}

/** One line for plans and the Settings tab. */
export function describeArgoSettings(s: ArgoClusterSettings): string {
  const dest = s.destination.kind === "in-cluster" ? "this cluster (in-cluster)" : s.destination.kind === "name" ? `cluster "${s.destination.name}"` : s.destination.server;
  const sync = s.sync.automated ? `automated sync${s.sync.prune ? ", prune" : ""}${s.sync.selfHeal ? ", self-heal" : ""}` : "manual sync";
  return `Applications in ${s.namespace}, project ${s.project}, destination ${dest}, ${sync}`;
}

/**
 * Does an Application with this destination deliver to the cluster these settings describe? In-cluster
 * destinations always do (the agent reads the cluster Argo CD runs in); an older agent that reports none: yes.
 */
export function argoTargetsCluster(dest: { server: string | null; name: string | null } | null | undefined, s: ArgoClusterSettings): boolean {
  if (!dest || (!dest.server && !dest.name)) return true;
  if (dest.server === IN_CLUSTER_SERVER || dest.name === "in-cluster") return true;
  if (s.destination.kind === "name") return dest.name === s.destination.name;
  if (s.destination.kind === "server") return (dest.server ?? "").replace(/\/+$/, "") === s.destination.server.replace(/\/+$/, "");
  return false;
}

// ---------------------------------------------------------------------------
// Sync state

/** What the agent reports about an Application (contracts AgentReport release.argo). */
export type ArgoAppFacts = {
  project: string | null;
  destination: { server: string | null; name: string | null; namespace: string | null };
  /** status.sync.status: Synced, OutOfSync, Unknown. */
  syncStatus: string | null;
  /** status.health.status: Healthy, Progressing, Degraded, Suspended, Missing, Unknown. */
  healthStatus: string | null;
  /** The chart version the Application asks for (spec targetRevision). */
  targetRevision: string | null;
  /** The chart version that is live: the synced revision, else the last sync in status.history; null before the first sync. */
  liveRevision: string | null;
  /** spec.syncPolicy.automated is set. */
  automated: boolean;
  /** The ApplicationSet that generated it (ownerReferences), or null. */
  applicationSet: string | null;
};

export type ArgoGate = { state: "synced" | "pending" | "failed"; message: string };

/**
 * An Application as a rollout gate for `version`: synced at that revision (then the workloads decide), still on
 * its way (OutOfSync, Progressing, Missing, an older live revision, or waiting for a manual sync), or failed
 * (Degraded). Never "synced" from an unsynced state.
 */
export function argoGate(a: ArgoAppFacts, version: string): ArgoGate {
  const manual = a.automated ? "" : " (manual sync: a person syncs it in Argo CD)";
  if (/degraded/i.test(a.healthStatus ?? "")) return { state: "failed", message: `Argo CD reports the Application Degraded` };
  if (a.syncStatus !== "Synced") return { state: "pending", message: `Argo CD reports ${a.syncStatus ?? "no sync status"}${manual}` };
  if (a.liveRevision !== version) return { state: "pending", message: `Argo CD synced ${a.liveRevision ?? "an unknown revision"}, not ${version}${manual}` };
  if (a.healthStatus !== "Healthy") return { state: "pending", message: `Argo CD reports ${a.healthStatus ?? "no health"} at ${version}` };
  return { state: "synced", message: `Argo CD reports Synced at ${version} and Healthy` };
}

/** Argo CD statuses ("<sync> / <health>") that mean the change hasn't landed yet. */
export function argoStatusPending(status: string): boolean {
  return /outofsync|progressing|missing|unknown/i.test(status) && /\//.test(status);
}

// ---------------------------------------------------------------------------
// Adoption: what an adopted Application keeps

/** The settings an adopted Application keeps on every upgrade Charthouse renders. Names and settings only. */
export type ArgoReleaseSettings = {
  applicationName: string;
  applicationNamespace: string;
  project: string;
  /** spec.destination without namespace (the release namespace): server or name. */
  destination: { server?: string; name?: string };
  /** spec.syncPolicy as adopted (null: none, manual sync). */
  syncPolicy: Record<string, unknown> | null;
  /** Other spec fields carried as they are (ignoreDifferences, revisionHistoryLimit, info, …). */
  carriedSpec: Record<string, unknown>;
  /** metadata labels and annotations carried (Argo CD's own tracking and kubectl's annotations left out). */
  labels: Record<string, string>;
  annotations: Record<string, string>;
};

/** Spec fields Charthouse renders itself: never carried. */
const ARGO_OWN = new Set(["source", "sources", "destination", "project", "syncPolicy"]);
/** Annotations Charthouse never carries (controller bookkeeping; Image Updater's are carried separately, keep-current). */
const DROPPED_ANNOTATION = /^(argocd\.argoproj\.io\/tracking-id|argocd\.argoproj\.io\/refresh|kubectl\.kubernetes\.io\/|argocd-image-updater\.argoproj\.io\/)/;

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown): Record<string, string> => (isMap(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string")) as Record<string, string> : {});

/** The settings to keep from an adopted Application's text, or null when it isn't a readable Application. */
export function adoptedArgoSettings(text: string): ArgoReleaseSettings | null {
  let app: { kind?: unknown; metadata?: { name?: unknown; namespace?: unknown; labels?: unknown; annotations?: unknown }; spec?: Record<string, unknown> };
  try {
    app = parse(text);
  } catch {
    return null;
  }
  if (app?.kind !== "Application" || typeof app.metadata?.name !== "string") return null;
  const spec = app.spec ?? {};
  const dest = isMap(spec.destination) ? spec.destination : {};
  const carriedSpec = Object.fromEntries(Object.entries(spec).filter(([k]) => !ARGO_OWN.has(k)).map(([k, v]) => [k, structuredClone(v)]));
  return {
    applicationName: app.metadata.name,
    applicationNamespace: typeof app.metadata.namespace === "string" && app.metadata.namespace ? app.metadata.namespace : ARGO_DEFAULTS.namespace,
    project: typeof spec.project === "string" && spec.project ? spec.project : ARGO_DEFAULTS.project,
    destination: typeof dest.name === "string" && dest.name ? { name: dest.name } : { server: typeof dest.server === "string" && dest.server ? dest.server : IN_CLUSTER_SERVER },
    syncPolicy: isMap(spec.syncPolicy) ? structuredClone(spec.syncPolicy) : null,
    carriedSpec,
    labels: strings(app.metadata.labels),
    annotations: Object.fromEntries(Object.entries(strings(app.metadata.annotations)).filter(([k]) => !DROPPED_ANNOTATION.test(k))),
  };
}

/** The Helm release an Application renders: helm.releaseName (default: its name) in destination.namespace (default: its own namespace). */
export function argoHelmRelease(app: { metadata?: { name?: string; namespace?: string }; spec?: { destination?: { namespace?: string }; source?: { chart?: string; helm?: { releaseName?: string } }; sources?: { chart?: string; helm?: { releaseName?: string } }[] } }): { name: string; namespace: string } {
  const src = [app.spec?.source, ...(app.spec?.sources ?? [])].find((s) => s?.chart);
  return { name: src?.helm?.releaseName || app.metadata?.name || "", namespace: app.spec?.destination?.namespace || app.metadata?.namespace || ARGO_DEFAULTS.namespace };
}

/**
 * The release Charthouse plans, matches and renders against, from an observed release that carries both
 * identities: Argo CD → the Helm release (the Application is a controller object in Argo CD's namespace); Flux and
 * Helm → the object itself (the HelmRelease Charthouse renders under that name, or the Helm release). Release
 * columns absent (older rows): the object's own.
 */
export function releaseKeyOf(r: { managedBy: string; name: string; namespace: string; releaseName?: string | null; releaseNamespace?: string | null }): { name: string; namespace: string } {
  return r.managedBy === "argocd" && r.releaseName && r.releaseNamespace ? { name: r.releaseName, namespace: r.releaseNamespace } : { name: r.name, namespace: r.namespace };
}

/** The refusal for an Application an ApplicationSet generates (its generator would overwrite or delete the moved copy). */
export function applicationSetRefusal(appSet: string): string {
  return `The Application is generated by the ApplicationSet ${appSet}: the ApplicationSet controller would overwrite or delete any copy Charthouse moves. Edit the generator (or its template) instead, or exclude this Application from it and commit it as a plain Application, then plan again.`;
}
