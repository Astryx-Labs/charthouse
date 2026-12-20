/**
 * Relations between things Charthouse tracks: the blast radius of moving a
 * chart to a version (releases by environment, CRDs that change, what can't
 * be rolled back; core/blast-radius) and a release's live resource tree as its
 * spoke agent reported it (core/resource-tree). Merged into the main contract
 * in ./index.ts.
 *
 * The agent sends status, Warning events and owner links only: never Secret or
 * ConfigMap data, env values, logs or release values.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

import { ChartCurrency, HealthState, RunningImageVersion } from "./live";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
});

const count = z.number().int().min(0).max(100_000_000);
const Severity = z.enum(["safe", "warning", "breaking"]);
const Driver = z.enum(["flux", "argocd", "helm", "managed"]);

// ---------------------------------------------------------------------------
// Live resources (agent → hub)

/** One container of a pod: readiness, restarts, why it waits, how it last ended (message truncated). */
export const ResourceContainer = z.object({
  name: z.string().max(253),
  ready: z.boolean(),
  restarts: count,
  waiting: z.string().max(64).nullable(),
  lastExitCode: z.number().int().nullable(),
  lastReason: z.string().max(64).nullable(),
  lastMessage: z.string().max(256).nullable(),
  lastFinishedAt: z.iso.datetime().nullable(),
});

/** A recent Warning event about one object. */
export const ResourceEvent = z.object({ reason: z.string().max(64), message: z.string().max(256), count, lastSeen: z.iso.datetime().nullable() });

/** One object a Helm release owns, as the agent saw it (core/resource-tree ReleaseResource). */
export const ReleaseResource = z.object({
  kind: z.string().max(63),
  name: z.string().max(253),
  namespace: z.string().max(253).nullable(),
  uid: z.string().max(64),
  /** metadata.ownerReferences uids. */
  owners: z.array(z.string().max(64)).max(10),
  status: z.object({
    desired: count.optional(),
    ready: count.optional(),
    phase: z.string().max(32).optional(),
    containers: z.array(ResourceContainer).max(10).optional(),
    revision: z.string().max(32).optional(),
    failed: count.optional(),
    detail: z.string().max(128).optional(),
  }),
  events: z.array(ResourceEvent).max(3),
});
export type ReleaseResource = z.infer<typeof ReleaseResource>;

/** A release's objects in tree order (core/resource-tree buildResourceTree). */
export const ReleaseTree = z.object({
  cluster: z.object({ id: z.uuid(), name: z.string(), driver: Driver }),
  release: z.object({
    namespace: z.string(),
    name: z.string(),
    chart: z.string(),
    version: z.string(),
    revision: z.number().int().nullable(),
    status: z.string(),
    managedBy: z.enum(["helm", "flux", "argocd"]),
  }),
  /** When the agent reported this snapshot; null when it never sent one (older agent, or resource tree turned off). */
  reportedAt: z.iso.datetime().nullable(),
  /** The release had more objects than the agent sends; unhealthy ones were kept first. */
  truncated: z.boolean(),
  health: HealthState,
  nodes: z.array(
    ReleaseResource.extend({
      depth: z.number().int(),
      parentUid: z.string().nullable(),
      health: HealthState,
      summary: z.string(),
      reason: z.string().nullable(),
    }),
  ),
  /** A failure looks like values setting a key this chart version removed: compare against the previous version's values. */
  valuesHint: z.object({ chartId: z.uuid(), chartVersionId: z.uuid(), againstVersionId: z.uuid().nullable(), message: z.string() }).nullable(),
  /** Images the release runs (agent-reported: spec image + digest from pod status), with scan state and CVE counts. Empty from older agents. */
  images: z
    .array(
      z.object({
        image: z.string(),
        display: z.string(),
        digest: z.string().nullable(),
        containers: z.array(z.string()),
        init: z.boolean(),
        status: z.enum(["scanned", "failed", "pending", "no_digest", "no_repository"]),
        /** Why it isn't scanned, or the scan's error. */
        reason: z.string().nullable(),
        counts: z.object({ kev: z.number().int(), critical: z.number().int(), high: z.number().int() }),
      }),
    )
    .default([]),
});
export type ReleaseTree = z.infer<typeof ReleaseTree>;

// ---------------------------------------------------------------------------
// Blast radius

export const BlastRadius = z.object({
  chart: z.object({ id: z.uuid(), name: z.string() }),
  /** Published versions, newest first, for the target picker. */
  versions: z.array(z.object({ id: z.uuid(), version: z.string() })),
  /** null when the chart has no published version. */
  target: z.object({ id: z.uuid(), version: z.string() }).nullable(),
  totals: z.object({
    releases: z.number().int(),
    clusters: z.number().int(),
    moving: z.number().int(),
    environments: z.array(z.string()),
    crdsChanged: z.number().int(),
    crdsRemoved: z.number().int(),
    crdsTotal: z.number().int(),
    worst: Severity.nullable(),
    customObjects: z.number().int().nullable(),
    affectedObjects: z.number().int().nullable(),
    cantRollBack: z.number().int(),
  }),
  /** The newest catalog version (what "behind" compares to; the target may be another version). */
  latest: z.object({ id: z.uuid(), version: z.string() }).nullable().default(null),
  versionsNow: z.array(z.object({ version: z.string(), releases: z.number().int(), move: z.enum(["moves", "already", "newer"]), inCatalog: z.boolean(), chartVersionId: z.uuid().nullable() })),
  environments: z.array(
    z.object({
      name: z.string().nullable(),
      clusters: z.array(
        z.object({
          clusterId: z.uuid(),
          cluster: z.string(),
          driver: Driver,
          direct: z.boolean(),
          namespace: z.string(),
          name: z.string(),
          managedBy: z.enum(["helm", "flux", "argocd"]),
          version: z.string(),
          health: HealthState,
          move: z.enum(["moves", "already", "newer"]),
          /** The image version it runs (agent-reported images), next to the chart version; null when no images were reported. */
          runningImages: RunningImageVersion.nullable().default(null),
          /** Against the newest catalog version (core/chart-currency); null from older APIs. */
          currency: ChartCurrency.nullable().default(null),
          /** Who delivers it (cluster-page deliveredBy): only Charthouse's releases are upgraded here; the rest are adopted first. */
          deliveredBy: z.enum(["charthouse", "gitops", "outside"]).nullable().default(null),
        }),
      ),
    }),
  ),
  crds: z.array(
    z.object({
      name: z.string(),
      kind: z.string(),
      status: z.enum(["added", "changed", "removed"]),
      severity: Severity,
      summary: z.string(),
      fromVersions: z.array(z.string()),
      releases: z.number().int(),
      storageChange: z.boolean(),
      objects: z.number().int().nullable(),
    }),
  ),
  unchangedCrds: z.number().int(),
  cantRollBack: z.array(
    z.object({
      kind: z.enum(["direct-crds", "storage-version", "not-graded"]),
      clusters: z.array(z.object({ clusterId: z.uuid(), name: z.string() })),
      crd: z.string().nullable(),
      message: z.string(),
    }),
  ),
});
export type BlastRadius = z.infer<typeof BlastRadius>;

export const relationsContract = {
  relations: {
    /** What moving every release of a chart to a version touches: releases by environment, changed CRDs, custom objects, what can't be rolled back. Default target: the newest published version. */
    blastRadius: base.input(z.object({ chartId: z.uuid(), toVersionId: z.uuid().optional() })).output(BlastRadius),
    /** A release's live objects (Deployment → ReplicaSet → Pod…) with status and recent Warning events, from the cluster's last agent report. Read-only. */
    releaseTree: base
      .input(z.object({ clusterId: z.uuid(), namespace: z.string().min(1).max(253), name: z.string().min(1).max(253), managedBy: z.enum(["helm", "flux", "argocd"]).optional() }))
      .output(ReleaseTree),
  },
};
