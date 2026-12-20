/**
 * The release Charthouse plans, matches and renders against, from an observed release (db schema observedReleases
 * keeps both identities: the controller object as namespace/name, the Helm release as release_namespace/release_name).
 *
 * - argocd: the Helm release (helm.releaseName in destination.namespace). The Application is a controller object in
 *   Argo CD's namespace; its own name is kept stable by the renderer (core/values, core/argocd), so rollout targets
 *   name the Helm release and match it on every report.
 * - flux, helm: the object (the HelmRelease Charthouse renders under that name and namespace; the Helm release).
 *
 * Rollout targets (release_name/release_namespace) hold this key; every comparison between a target and an observed
 * release goes through it. core/argocd releaseKeyOf is the same rule for rows already loaded.
 */
import { schema } from "@charthouse/db";
import { sql } from "drizzle-orm";

export { releaseKeyOf } from "@charthouse/core/argocd";

const { observedReleases } = schema;

/** SQL expressions for the key, usable in select, where and order by. */
export const releaseKey = {
  name: sql<string>`(case when ${observedReleases.managedBy} = 'argocd' then ${observedReleases.releaseName} else ${observedReleases.name} end)`,
  namespace: sql<string>`(case when ${observedReleases.managedBy} = 'argocd' then ${observedReleases.releaseNamespace} else ${observedReleases.namespace} end)`,
};
