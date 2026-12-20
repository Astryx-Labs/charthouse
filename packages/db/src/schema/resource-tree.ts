/**
 * Live resource trees: per cluster and release, the objects the release owns
 * as the spoke agent last reported them (kind, name, uid, owner uids, a status
 * summary and a few recent Warning events; core/resource-tree ReleaseResource).
 * Never object data, env values or logs. One row per (cluster, release),
 * replaced by each report. Scoped to the organization through its cluster.
 */
import { boolean, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { clusters } from "./index";

type Container = { name: string; ready: boolean; restarts: number; waiting: string | null; lastExitCode: number | null; lastReason: string | null; lastMessage: string | null; lastFinishedAt: string | null };
export type StoredReleaseResource = {
  kind: string;
  name: string;
  namespace: string | null;
  uid: string;
  owners: string[];
  status: { desired?: number; ready?: number; phase?: string; containers?: Container[]; revision?: string; failed?: number; detail?: string };
  events: { reason: string; message: string; count: number; lastSeen: string | null }[];
};

export const releaseResourceSnapshots = pgTable(
  "release_resource_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    managedBy: text("managed_by", { enum: ["helm", "flux", "argocd"] }).notNull(),
    namespace: text("namespace").notNull(),
    name: text("name").notNull(),
    resources: jsonb("resources").$type<StoredReleaseResource[]>().notNull(),
    /** The release had more objects than the agent sends. */
    truncated: boolean("truncated").notNull().default(false),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("release_resource_snapshots_key").on(t.clusterId, t.managedBy, t.namespace, t.name)],
);
