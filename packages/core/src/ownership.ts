/**
 * Who owns a running release, for the rollout planner: Charthouse only upgrades, removes or installs over a
 * release it delivers. A release your GitOps repo applies (a Flux Kustomization or an Argo CD Application
 * that isn't Charthouse's) or one installed outside Git is held: delivering Charthouse's own layout next to
 * it would put a second object on the same release (two controllers fighting, a chart-source switch that can
 * reinstall, values dropped). The way through is adopting it first. Pure: no DB, no network.
 */
import type { ManagedBy, ReleaseOrigin } from "./adoption";

/** deliveryRef of a target held because Charthouse doesn't deliver its release (never delivered, left out of the wave's gate). */
export const OWNERSHIP_HOLD_REF = "hold:ownership";

/** The release to adopt: the adopt page's query. */
export type AdoptRef = { clusterId: string; namespace: string; name: string; managedBy: ManagedBy };

/** The adopt page for one release (`/rollouts/adopt?cluster=&ns=&name=&managedBy=`). */
export function adoptHref(r: AdoptRef): string {
  return `/rollouts/adopt?${new URLSearchParams({ cluster: r.clusterId, ns: r.namespace, name: r.name, managedBy: r.managedBy })}`;
}

/** What the planner would do to the release. */
export type OwnershipAction = "upgrade" | "remove" | "install";

/** Who applies the release, in words: "flux-system/app-billing-api in your GitOps repo". */
export function deliveredByWords(input: { by: "gitops" | "outside"; managedBy: ManagedBy; owner: ReleaseOrigin["owner"] | null | undefined }): string {
  if (input.by === "outside") return "installed outside Git (plain Helm)";
  const o = input.owner;
  if (o?.kind === "Application") return `delivered by the Argo CD Application ${o.namespace}/${o.name} in your GitOps repo`;
  if (o) return `delivered by ${o.namespace}/${o.name} in your GitOps repo`;
  return `delivered from your GitOps repo (${input.managedBy === "argocd" ? "an Argo CD Application" : "a Flux HelmRelease"} Charthouse doesn't write)`;
}

const KEEPS = "Adopt it first (keeps name, namespace, chart and values)";

/**
 * Why the planner holds a target whose release Charthouse doesn't deliver. Upgrades and removals:
 * "billing-api on k8s-prod is delivered by flux-system/app-billing-api in your GitOps repo, not by
 * Charthouse. Adopt it first (…), then upgrade." Installs: the release name/namespace is already taken.
 */
export function ownershipHoldReason(input: {
  action: OwnershipAction;
  cluster: string;
  release: { namespace: string; name: string; chart: string; version: string; managedBy: ManagedBy };
  by: "gitops" | "outside";
  owner: ReleaseOrigin["owner"] | null | undefined;
  /** Installs: the chart being installed (a release of another chart there can't be adopted onto it). */
  chart?: string;
}): string {
  const who = deliveredByWords({ by: input.by, managedBy: input.release.managedBy, owner: input.owner });
  const r = input.release;
  if (input.action === "install") {
    const head = `${r.namespace}/${r.name} already runs on ${input.cluster} (${r.chart} ${r.version}), ${who}, not by Charthouse: a new install would collide with it.`;
    return input.chart && input.chart !== r.chart ? `${head} Pick another release name or namespace.` : `${head} ${KEEPS}, then upgrade it.`;
  }
  return `${r.name} on ${input.cluster} ${input.by === "outside" ? "was" : "is"} ${who}, not by Charthouse. ${KEEPS}, then ${input.action === "remove" ? "remove it" : "upgrade"}.`;
}
