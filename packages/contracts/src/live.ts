/**
 * Live-object facts from the spoke agent: workload health per release, custom
 * resource counts per CRD, and preflight validation of live custom resources
 * against a rollout's target CRD revisions. Counts, names, versions and field
 * paths only: never object contents or values.
 */
import { z } from "zod";

const count = z.number().int().min(0).max(100_000_000);

/** What the agent observed about one release's Deployments, StatefulSets, DaemonSets and their pods. */
export const WorkloadHealth = z.object({
  workloads: count,
  ready: count,
  restarts: count,
  crashLooping: count,
  imagePullBackOff: count,
});
export type WorkloadHealth = z.infer<typeof WorkloadHealth>;

export const HealthState = z.enum(["healthy", "progressing", "degraded", "unknown"]);
export type HealthState = z.infer<typeof HealthState>;

/**
 * The image version a release runs (core/running-version), next to its chart version: values (e.g. Flux
 * image automation) can set image tags, so chart 0.99.58 can run images v0.99.61. null when the agent
 * reported no images for the release.
 */
export const RunningImageVersion = z.object({
  /** The tag (or version) the release's primary images share; null when mixed or digest-only. */
  version: z.string().nullable(),
  mixed: z.boolean(),
  /** The primary images (`registry/repository:tag`), for a tooltip. */
  images: z.array(z.string()),
  digestOnly: z.boolean(),
  /** Not the chart version's default images (values set them); null when the defaults aren't known. */
  differsFromChartDefaults: z.boolean().nullable(),
  /** Already the newest catalog version's default images; null when not behind or unknown. */
  matchesLatestDefaults: z.boolean().nullable(),
});
export type RunningImageVersion = z.infer<typeof RunningImageVersion>;

/**
 * Whether a release on an older chart version is really behind (core/chart-currency): latest; behind;
 * app-current (images already the newest version's defaults and the newer chart changes only image tags,
 * appVersion and version: not counted as behind; `basis` says whether chart files or only images were compared);
 * templates-behind (images current, templates/defaults still differ: counted as behind).
 */
export const ChartCurrency = z.object({
  state: z.enum(["latest", "behind", "app-current", "templates-behind"]),
  images: z.string().nullable(),
  basis: z.enum(["files", "images"]).nullable(),
  changedFiles: z.array(z.string()),
});
export type ChartCurrency = z.infer<typeof ChartCurrency>;

/** core/health releaseHealth: the verdict and the rules behind it. */
export const ReleaseHealth = z.object({
  state: HealthState,
  reasons: z.array(z.object({ rule: z.string(), message: z.string() })),
  workloads: WorkloadHealth.nullable(),
});
export type ReleaseHealth = z.infer<typeof ReleaseHealth>;

const PreflightPath = z.object({ path: z.string().max(512), count });

/** GET /api/agent/preflight: target CRD schemas this cluster's live objects should be checked against. */
export const AgentPreflightTargets = z.object({
  targets: z.array(
    z.object({
      crd: z.string(),
      group: z.string(),
      plural: z.string(),
      targetRevisionId: z.uuid(),
      /** The target revision's versions with their openAPIV3Schema. */
      versions: z.array(z.object({ name: z.string(), served: z.boolean(), storage: z.boolean(), schema: z.object({ openAPIV3Schema: z.record(z.string(), z.unknown()).optional() }).optional() })),
    }),
  ),
});
export type AgentPreflightTargets = z.infer<typeof AgentPreflightTargets>;

/** POST /api/agent/preflight: per CRD and target revision, how many live objects would fail and where. */
export const AgentPreflightResults = z.object({
  results: z
    .array(
      z.object({
        crd: z.string().max(253),
        targetRevisionId: z.uuid(),
        /** API version the live objects were listed at. */
        liveVersion: z.string().max(64).nullable(),
        total: count,
        invalid: count,
        /** Most frequent failing field paths, array indices folded (core/preflight). */
        paths: z.array(PreflightPath).max(20),
        /** Why nothing was checked (CRD not installed, list failed), when nothing was. */
        error: z.string().max(300).nullable().default(null),
      }),
    )
    .max(500),
});
export type AgentPreflightResults = z.infer<typeof AgentPreflightResults>;

/** A rollout's live object check, per cluster and CRD. */
export const RolloutPreflight = z.object({
  clusters: z.array(
    z.object({
      clusterId: z.uuid(),
      name: z.string(),
      crds: z.array(
        z.object({
          crd: z.string(),
          targetRevisionId: z.uuid(),
          total: z.number().int(),
          invalid: z.number().int(),
          paths: z.array(z.object({ path: z.string(), count: z.number().int() })),
          error: z.string().nullable(),
          checkedAt: z.string(),
        }),
      ),
    }),
  ),
});
export type RolloutPreflight = z.infer<typeof RolloutPreflight>;
