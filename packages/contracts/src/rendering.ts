/**
 * Contract for what the sandboxed renderer unlocks: rendered manifests of a chart version, the derived
 * chart dependency graph, rendered checks on plans (removed APIs, ownership conflicts, missing
 * dependencies) and the rendered object diff per plan target. Merged into the main contract in ./index.ts.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
});

export const RenderedObject = z.object({ apiVersion: z.string(), kind: z.string(), name: z.string(), namespace: z.string().nullable() });
export type RenderedObject = z.infer<typeof RenderedObject>;

/** core/object-diff ObjectDiff, as stored per plan target. */
export const ObjectDiff = z.object({
  added: z.number().int(),
  removed: z.number().int(),
  changed: z.number().int(),
  metadataOnly: z.number().int(),
  unchanged: z.number().int(),
  objects: z.array(
    z.object({
      apiVersion: z.string(),
      previousApiVersion: z.string().optional(),
      kind: z.string(),
      namespace: z.string().nullable(),
      name: z.string(),
      status: z.enum(["added", "removed", "changed"]),
      changes: z.array(z.object({ path: z.string(), kind: z.enum(["added", "removed", "changed"]), before: z.unknown().optional(), after: z.unknown().optional(), secret: z.literal(true).optional() })),
      changesTotal: z.number().int(),
      metadataOnly: z.number().int(),
    }),
  ),
  objectsTotal: z.number().int(),
});
export type ObjectDiff = z.infer<typeof ObjectDiff>;

/** A plan target's object diff, or why there is none. */
export const TargetObjectDiff = z.union([ObjectDiff.extend({ status: z.literal("ok") }), z.object({ status: z.enum(["not_configured", "failed", "unavailable"]), message: z.string() })]);
export type TargetObjectDiff = z.infer<typeof TargetObjectDiff>;

export const RenderedClusterCheck = z.object({
  clusterId: z.uuid(),
  name: z.string(),
  /** ok: rendered, nothing holds it. held: a rendered check holds it. not_rendered: couldn't render (see errors). */
  status: z.enum(["ok", "held", "not_rendered"]),
  rendered: z.number().int(),
  removedApis: z.array(z.object({ apiVersion: z.string(), kind: z.string(), name: z.string(), removedIn: z.string(), replacement: z.string().nullable(), removed: z.boolean() })),
  unservedApis: z.array(z.object({ apiVersion: z.string(), kind: z.string(), name: z.string() })),
  conflicts: z.array(z.object({ kind: z.string(), namespace: z.string().nullable(), name: z.string(), release: z.string() })),
  dependencies: z.array(z.object({ chart: z.string(), crd: z.string(), apiVersion: z.string(), kind: z.string(), installed: z.boolean() })),
  errors: z.array(z.string()),
  holds: z.array(z.string()),
});

export const RenderedChecks = z.object({
  configured: z.boolean(),
  message: z.string().nullable(),
  clusters: z.array(RenderedClusterCheck),
});
export type RenderedChecks = z.infer<typeof RenderedChecks>;

export const ChartDependencyEdge = z.object({ chart: z.string(), chartId: z.uuid().nullable(), crd: z.string(), apiVersion: z.string(), kind: z.string() });

export const RenderedManifests = z.object({
  status: z.enum(["ok", "failed", "not_configured"]),
  message: z.string().nullable(),
  cluster: z.object({ id: z.uuid(), name: z.string(), kubeVersion: z.string().nullable() }).nullable(),
  manifests: z.array(RenderedObject),
  errors: z.array(z.string()),
  cached: z.boolean(),
});
export type RenderedManifests = z.infer<typeof RenderedManifests>;

export const ChartDependencies = z.object({
  /** rendered: from a cached render of this version; templates: literal apiVersion/kind in template text (fallback). */
  source: z.enum(["rendered", "templates"]),
  dependsOn: z.array(ChartDependencyEdge),
  /** Charts in the catalog whose renders (or templates) use CRDs this chart ships. */
  usedBy: z.array(ChartDependencyEdge),
});
export type ChartDependencies = z.infer<typeof ChartDependencies>;

export const renderingContract = {
  rendering: {
    /** The chart version rendered with its default values against a cluster's Capabilities (or helm's defaults). */
    manifests: base.input(z.object({ chartVersionId: z.uuid(), clusterId: z.uuid().optional() })).output(RenderedManifests),
    /** Charts this version depends on (renders kinds whose CRDs they ship), and charts that depend on it. */
    dependencies: base.input(z.object({ chartVersionId: z.uuid() })).output(ChartDependencies),
  },
};
