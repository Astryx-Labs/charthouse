/**
 * The topology map (packages/domain/src/topology.ts) and the promotions board
 * with its promote check (packages/domain/src/promotions.ts). Read-only:
 * promoting goes through the normal rollout planning (rollouts.plan / create).
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
});

const Driver = z.enum(["flux", "argocd", "helm", "managed"]);
const Health = z.enum(["healthy", "progressing", "degraded", "unknown"]);
const Severity = z.enum(["safe", "warning", "breaking"]);
const Promotion = z.object({ from: z.string().nullable(), minClusters: z.number().int(), minHours: z.number().int(), noFailures: z.boolean() });
const Freeze = z.object({ environment: z.string().nullable(), startsAt: z.iso.datetime(), endsAt: z.iso.datetime(), reason: z.string() });
const Shared = z.object({ name: z.string(), clusters: z.number().int() });
const envName = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "lowercase letters, digits and dashes");

export const Topology = z.object({
  generatedAt: z.iso.datetime(),
  /** The pipeline in order, with each stage's rules. */
  stages: z.array(
    z.object({
      name: z.string(),
      clusters: z.number().int(),
      /** null: the default rule (1, or 2 for breaking). */
      approvalsRequired: z.number().int().nullable(),
      bakeMinutes: z.number().int(),
      allowedDrivers: z.array(Driver).nullable(),
      promotion: Promotion.nullable(),
      /** Where the promotion evidence comes from, resolved; null: first stage or no policy. */
      promotionSource: z.string().nullable(),
      /** A freeze in force now. */
      frozen: z.object({ reason: z.string(), endsAt: z.iso.datetime() }).nullable(),
    }),
  ),
  /** Environments clusters use that aren't in the pipeline. */
  unstaged: z.array(z.object({ name: z.string(), clusters: z.number().int() })),
  clusters: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      environment: z.string().nullable(),
      region: z.string().nullable(),
      labels: z.record(z.string(), z.string()),
      driver: Driver,
      kubeVersion: z.string().nullable(),
      agentVersion: z.string().nullable(),
      lastSeenAt: z.iso.datetime().nullable(),
      /** From the last report: silent after an hour, never without one. */
      agent: z.enum(["reporting", "silent", "never"]),
      /** Worst release health (core/fleet clusterHealth). */
      health: Health,
      releaseCount: z.number().int(),
      crdCount: z.number().int(),
      /** Flux / Argo CD: the repo changes are proposed to and this cluster's directory in it. */
      gitops: z.object({ repoId: z.uuid(), repo: z.string(), branch: z.string(), path: z.string() }).nullable(),
    }),
  ),
  /** Label keys in use, the most used first. */
  labelKeys: z.array(z.string()),
  /** What more than one cluster has in common. */
  shared: z.object({ repos: z.array(Shared), reposInUse: z.number().int(), charts: z.array(Shared), crdGroups: z.array(Shared) }),
  /** Clusters running a chart or CRD matching the query, when one was given. */
  highlight: z
    .object({
      query: z.string(),
      matches: z.array(z.object({ clusterId: z.uuid(), items: z.array(z.object({ kind: z.enum(["chart", "crd"]), name: z.string() })) })),
    })
    .nullable(),
});
export type Topology = z.infer<typeof Topology>;

const CellVersion = z.object({
  version: z.string(),
  /** null: not in the catalog. */
  chartVersionId: z.uuid().nullable(),
  clusters: z.number().int(),
  healthy: z.number().int(),
  failing: z.number().int(),
  /** The latest deploy among the healthy clusters; null when none is healthy or no deploy time was reported. */
  runningSince: z.iso.datetime().nullable(),
});

export const PromotionBoard = z.object({
  generatedAt: z.iso.datetime(),
  stages: z.array(
    z.object({
      name: z.string(),
      clusters: z.number().int(),
      approvalsRequired: z.number().int().nullable(),
      bakeMinutes: z.number().int(),
      promotion: Promotion.nullable(),
      /** Where evidence for this stage comes from (the policy's source, else the stage before); null for the first stage. */
      evidenceFrom: z.string().nullable(),
      /** The stage has a promotion policy, so the evidence must be met. */
      evidenceRequired: z.boolean(),
      frozen: Freeze.nullable(),
    }),
  ),
  stagesWithClusters: z.number().int(),
  /** Settings → Automation: the promotions job proposes plans when evidence is met (organization-wide). */
  autoPromotion: z.boolean(),
  rows: z.array(
    z.object({
      chartId: z.uuid(),
      chart: z.string(),
      newest: z.object({ chartVersionId: z.uuid(), version: z.string() }).nullable(),
      cells: z.array(z.object({ environment: z.string(), versions: z.array(CellVersion) })),
      /** Clusters running the chart outside the pipeline (no environment, or one not in it). */
      outsidePipeline: z.number().int(),
      steps: z.array(
        z.object({
          from: z.string(),
          to: z.string(),
          required: z.boolean(),
          candidate: z.object({ version: z.string(), chartVersionId: z.uuid() }).nullable(),
          verdict: z.enum(["ready", "held"]).nullable(),
          reasons: z.array(z.string()),
          evidence: z.object({ qualified: z.number().int(), needed: z.number().int(), readyAt: z.string().nullable() }).nullable(),
        }),
      ),
      status: z.enum(["ready", "held", "current"]),
      /** Something runs a version older than the newest in the catalog. */
      behind: z.boolean(),
    }),
  ),
  counts: z.object({ all: z.number().int(), ready: z.number().int(), held: z.number().int(), behind: z.number().int() }),
});
export type PromotionBoard = z.infer<typeof PromotionBoard>;

export const PromotionCheck = z.object({
  chart: z.object({ id: z.uuid(), name: z.string() }),
  version: z.object({ id: z.uuid(), version: z.string() }),
  environment: z.string(),
  stage: z.object({ approvalsRequired: z.number().int().nullable(), bakeMinutes: z.number().int(), allowedDrivers: z.array(Driver).nullable(), promotion: Promotion.nullable() }),
  /** Health of this version in the source stage; null for the first stage. */
  source: z
    .object({
      from: z.string(),
      required: z.boolean(),
      clusters: z.number().int(),
      onVersion: z.number().int(),
      healthy: z.number().int(),
      failing: z.number().int(),
      runningSince: z.iso.datetime().nullable(),
    })
    .nullable(),
  /** The promotion policy's verdict, when the stage has one. */
  evidence: z
    .object({
      environment: z.string(),
      from: z.string().nullable(),
      allowed: z.boolean(),
      reasons: z.array(z.string()),
      policy: z.object({ minClusters: z.number().int(), minHours: z.number().int(), noFailures: z.boolean() }).nullable(),
      needed: z.number().int(),
      qualified: z.number().int(),
      readyAt: z.string().nullable(),
      clusters: z.array(z.object({ clusterId: z.uuid(), name: z.string(), version: z.string().nullable(), healthySince: z.string().nullable(), failed: z.boolean(), failure: z.string().nullable() })),
    })
    .nullable(),
  freezes: z.object({ active: z.array(Freeze), upcoming: z.array(Freeze) }),
  scan: z.object({ decision: z.enum(["pass", "warn", "block"]), summary: z.string(), blocking: z.array(z.string()), moreBlocking: z.number().int(), warnings: z.array(z.string()) }),
  fleetPolicy: z.object({ blocked: z.array(z.string()), warnings: z.array(z.string()) }),
  heldTargets: z.array(z.object({ clusterId: z.uuid(), reason: z.string() })),
  approvals: z.number().int(),
  crds: z.object({
    worst: Severity.nullable(),
    moving: z.number().int(),
    changed: z.array(z.object({ name: z.string(), kind: z.string(), status: z.enum(["added", "changed", "removed"]), severity: Severity, summary: z.string() })),
    cantRollBack: z.array(z.string()),
  }),
  compareAgainst: z.object({ chartVersionId: z.uuid(), version: z.string() }).nullable(),
  targets: z.array(z.object({ clusterId: z.uuid(), name: z.string(), driver: Driver, repo: z.string().nullable(), runs: z.string().nullable(), moves: z.boolean() })),
});
export type PromotionCheck = z.infer<typeof PromotionCheck>;

export const topologyContract = {
  topology: {
    /** Every cluster with its stage, driver, repo and agent state; what clusters share; and, with `highlight`, which run a matching chart or CRD. */
    map: base.input(z.object({ highlight: z.string().max(200).optional() }).default({})).output(Topology),
  },
  promotions: {
    /** Catalog charts × pipeline stages: what runs where and what has earned the next stage. */
    board: base.input(z.object({}).default({})).output(PromotionBoard),
    /** What promoting a version into an environment will meet, before it's planned. */
    check: base.input(z.object({ chartId: z.uuid(), chartVersionId: z.uuid(), environment: envName })).output(PromotionCheck),
  },
};
