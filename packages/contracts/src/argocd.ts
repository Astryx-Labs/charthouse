import { z } from "zod";

/**
 * Argo CD settings for one cluster (packages/core/src/argocd.ts): where Charthouse writes Applications, the
 * AppProject, the destination and the sync policy. Defaults (null): argocd, default, in-cluster, automated sync with
 * prune and self-heal.
 */
export const ArgoClusterSettings = z.object({
  /** The namespace Argo CD watches for Applications. */
  namespace: z
    .string()
    .min(1)
    .max(63)
    .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "a Kubernetes namespace"),
  project: z
    .string()
    .min(1)
    .max(253)
    .regex(/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/, "an AppProject name"),
  /** in-cluster: Argo CD runs in this cluster (server https://kubernetes.default.svc); name / server: how Argo CD knows the cluster. */
  destination: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("in-cluster") }),
    z.object({ kind: z.literal("name"), name: z.string().min(1).max(253) }),
    z.object({ kind: z.literal("server"), server: z.string().min(1).max(512) }),
  ]),
  /** automated: Argo CD syncs each merged change; otherwise a person syncs it and rollouts wait for that. */
  sync: z.object({ automated: z.boolean(), prune: z.boolean(), selfHeal: z.boolean() }),
});
export type ArgoClusterSettings = z.infer<typeof ArgoClusterSettings>;

/** What the agent reports about an Argo CD Application (newer agents): sync state, the live revision, where it delivers. */
export const AgentArgoApp = z.object({
  project: z.string().max(253).nullable(),
  destination: z.object({ server: z.string().max(512).nullable(), name: z.string().max(253).nullable(), namespace: z.string().max(253).nullable() }),
  /** status.sync.status: Synced, OutOfSync, Unknown. */
  syncStatus: z.string().max(64).nullable(),
  /** status.health.status: Healthy, Progressing, Degraded, Suspended, Missing, Unknown. */
  healthStatus: z.string().max(64).nullable(),
  /** The chart version the Application asks for (spec targetRevision). */
  targetRevision: z.string().max(128).nullable(),
  /** The chart version that is live (synced revision, else the last sync in status.history); null before the first sync. */
  liveRevision: z.string().max(128).nullable(),
  /** spec.syncPolicy.automated is set. */
  automated: z.boolean(),
  /** The ApplicationSet that generated it (metadata.ownerReferences), or null. */
  applicationSet: z.string().max(253).nullable(),
});
export type AgentArgoApp = z.infer<typeof AgentArgoApp>;

/** A Helm release's identity: the release name and the namespace it lives in. */
export const HelmReleaseId = z.object({ name: z.string().max(253), namespace: z.string().max(253) });
export type HelmReleaseId = z.infer<typeof HelmReleaseId>;
