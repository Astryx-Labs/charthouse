/**
 * Preflight results: live custom resources on a cluster validated by its
 * spoke agent against a target CRD revision (a rollout's toVersion ships it).
 * Counts and field paths only; values never leave the cluster. One row per
 * (cluster, target revision), replaced by each check.
 */
import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { clusters, crdRevisions } from "./index";

export const preflightResults = pgTable(
  "preflight_results",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    crdRevisionId: uuid("crd_revision_id")
      .notNull()
      .references(() => crdRevisions.id, { onDelete: "cascade" }),
    /** metadata.name of the CRD, as the agent listed it. */
    crdName: text("crd_name").notNull(),
    liveVersion: text("live_version"),
    total: integer("total").notNull(),
    invalid: integer("invalid").notNull(),
    /** Most frequent failing field paths: [{ path, count }], at most 20. */
    paths: jsonb("paths").$type<{ path: string; count: number }[]>().notNull().default([]),
    /** Why nothing was checked, when nothing was. */
    error: text("error"),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("preflight_results_key").on(t.clusterId, t.crdRevisionId), index("preflight_results_revision_idx").on(t.crdRevisionId)],
);
