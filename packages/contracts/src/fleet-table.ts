/**
 * The fleet table at scale: filtered, sorted and paged on the server, and bulk
 * labels (saved views are the shared ones in ./lists.ts). Merged into the
 * `fleet` namespace of the main contract in ./index.ts.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

import { ListFilter, ListMeta } from "./lists";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  CONFLICT: { status: 409, message: "Already exists" },
});

const FleetDriver = z.enum(["flux", "argocd", "helm", "managed"]);
export const FleetHealth = z.enum(["healthy", "progressing", "degraded", "unknown"]);

/** Mirrors FleetFilter in @charthouse/core/fleet. */
export const FleetFilter = z.object({
  q: z.string().max(200).optional(),
  environment: z.string().max(63).optional(),
  driver: FleetDriver.optional(),
  region: z.string().max(63).optional(),
  /** key=value, or just key */
  label: z.string().max(127).optional(),
  drift: z.boolean().optional(),
  health: FleetHealth.optional(),
  chart: z.string().max(253).optional(),
  silent: z.boolean().optional(),
});
export type FleetFilter = z.infer<typeof FleetFilter>;

export const FleetSortKey = z.enum(["name", "environment", "region", "driver", "kubeVersion", "drift", "health", "releases", "lastSeen", "chartVersion"]);
export type FleetSortKey = z.infer<typeof FleetSortKey>;

const Drift = z.object({ in_sync: z.number().int(), behind: z.number().int(), ahead: z.number().int(), modified: z.number().int(), untracked: z.number().int() });

export const FleetTableRow = z.object({
  id: z.uuid(),
  name: z.string(),
  environment: z.string().nullable(),
  region: z.string().nullable(),
  labels: z.record(z.string(), z.string()),
  driver: FleetDriver,
  kubeVersion: z.string().nullable(),
  agentVersion: z.string().nullable(),
  lastSeenAt: z.iso.datetime().nullable(),
  releaseCount: z.number().int(),
  releasesBehind: z.number().int(),
  drift: Drift,
  /** Worst release health on the cluster (core/fleet clusterHealth). */
  health: FleetHealth,
  /** The filtered chart's version here (only with `filter.chart`). */
  chartVersion: z.string().nullable(),
});
export type FleetTableRow = z.infer<typeof FleetTableRow>;


export const FleetTable = z.object({
  rows: z.array(FleetTableRow),
  /** Matching the filter (all pages). */
  total: z.number().int(),
  /** Clusters in the organization. */
  clusters: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  /** Every matching cluster id, only when asked (`includeIds`): "select all N matching". */
  ids: z.array(z.uuid()).nullable(),
  /** Values present in the fleet, for the filter menus. */
  facets: z.object({ environments: z.array(z.string()), regions: z.array(z.string()), labels: z.array(z.string()), charts: z.array(z.string()) }),
  /** Value counts per facet of the shared filter (`listFilter`), with the other filters applied. */
  counts: ListMeta.facets,
});
export type FleetTable = z.infer<typeof FleetTable>;

export const LabelKey = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[A-Za-z0-9._/-]+$/, "letters, digits, dots, dashes, underscores and slashes");
export const LabelValue = z
  .string()
  .max(63)
  .regex(/^[A-Za-z0-9._-]*$/, "letters, digits, dots, dashes and underscores");

export const fleetTableProcedures = {
  /** The fleet table: filter, sort and page on the server; counts for every view tab. */
  table: base
    .input(
      z.object({
        filter: FleetFilter.default({}),
        /** The shared list filter (core/list-pages CLUSTERS), on top of `filter`. */
        listFilter: ListFilter.optional(),
        sort: FleetSortKey.default("name"),
        dir: z.enum(["asc", "desc"]).default("asc"),
        page: z.number().int().min(1).default(1),
        /** Up to 5000 for CSV export of everything matching. */
        pageSize: z.number().int().min(1).max(5000).default(50),
        includeIds: z.boolean().default(false),
      }),
    )
    .output(FleetTable),
  /** Set one label on many clusters (owners/admins). Existing value for the key is replaced. */
  addLabel: base
    .input(z.object({ clusterIds: z.array(z.uuid()).min(1).max(5000), key: LabelKey, value: LabelValue }))
    .output(z.object({ updated: z.number().int() })),
};
