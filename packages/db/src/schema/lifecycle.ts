/**
 * Lifecycle staging (docs/smart-planning.md §5): the environment pipeline,
 * change freezes, and the fleet version policy per chart. Rules over these
 * live in @charthouse/core/lifecycle; packages/domain/src/policies.ts reads
 * and writes them.
 *
 * Environments and freezes belong to an organization; chart policies are
 * scoped through their chart.
 */
import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { charts } from "./index";
import { organizationId } from "./tenant";

/**
 * One stage of the pipeline versions travel through (dev → staging → prod).
 * Matched to clusters by `clusters.environment`. Seeded lazily from the
 * fleet's environments when none are configured.
 */
export const environments = pgTable(
  "environments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    name: text("name").notNull(),
    /** Lower is earlier. */
    rank: integer("rank").notNull(),
    /** Overrides the default approval rule; breaking CRD changes still add one. Null keeps the default. */
    approvalsRequired: integer("approvals_required"),
    /** Each wave in this environment stays healthy this long before the next can start. */
    bakeMinutes: integer("bake_minutes").notNull().default(0),
    /** Delivery drivers allowed here; null allows all. */
    allowedDrivers: jsonb("allowed_drivers").$type<("flux" | "argocd" | "helm" | "managed")[]>(),
    /** Promotion policy: evidence must come from this environment (null: the previous stage). */
    promotionFrom: text("promotion_from"),
    /** Null: no promotion policy. Otherwise healthy on at least this many clusters of the source... */
    promotionMinClusters: integer("promotion_min_clusters"),
    /** ...for at least this many hours... */
    promotionMinHours: integer("promotion_min_hours").notNull().default(0),
    /** ...with no failed target there. */
    promotionNoFailures: boolean("promotion_no_failures").notNull().default(true),
    /**
     * Keep current (packages/domain/src/keep-current.ts): Charthouse may merge its own keep-current pull requests
     * into this environment's GitOps repos, through the forge's merge API with the organization's credentials, and
     * only once the forge reports the required checks passing. Off by default; never for other rollouts.
     */
    autoMergeKeepCurrent: boolean("auto_merge_keep_current").notNull().default(false),
    updatedBy: text("updated_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  (t) => [uniqueIndex("environments_org_name_key").on(t.organizationId, t.name)],
);

/** A change freeze: no rollout may deliver into the environment (or any, when null) between startsAt and endsAt. */
export const freezes = pgTable(
  "freezes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** Null freezes every environment. */
    environment: text("environment"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    reason: text("reason").notNull(),
    createdBy: text("created_by").notNull(),
    createdByName: text("created_by_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("freezes_org_ends_idx").on(t.organizationId, t.endsAt)],
);

/** Fleet version policy for one chart: which versions may run, how far behind clusters may fall, and when lines reach end of life. */
export const chartPolicies = pgTable(
  "chart_policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => charts.id, { onDelete: "cascade" }),
    /** SemVer ranges a version must match one of; empty allows all. */
    allowedRanges: jsonb("allowed_ranges").$type<string[]>().notNull().default([]),
    /** SemVer ranges no version may match. */
    blockedRanges: jsonb("blocked_ranges").$type<string[]>().notNull().default([]),
    /** No cluster more than this many minors behind the newest approved version; null: no limit. */
    maxMinorSkew: integer("max_minor_skew"),
    /** Environments the skew rule applies to; empty: all. */
    skewEnvironments: jsonb("skew_environments").$type<string[]>().notNull().default([]),
    /** End of life per version line ("1" or "1.4"), ISO dates. */
    eol: jsonb("eol").$type<{ line: string; date: string }[]>().notNull().default([]),
    updatedBy: text("updated_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  (t) => [uniqueIndex("chart_policies_chart_key").on(t.chartId)],
);

/**
 * Keep current, per chart and environment (packages/domain/src/keep-current.ts, rules in
 * @charthouse/core/keep-current): when a newer version reaches the catalog, off does nothing, propose plans a
 * rollout that waits for approval, auto plans and (for non-breaking, no-CRD-change, scan-passing versions only)
 * approves it as the keep-current system actor and starts it. Only versions inside `follow` (patch | minor |
 * any) count. The environment's gates (approvals, bake, freezes, scan policies) apply as to any rollout.
 */
export const keepCurrentPolicies = pgTable(
  "keep_current_policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => charts.id, { onDelete: "cascade" }),
    environment: text("environment").notNull(),
    mode: text("mode", { enum: ["off", "propose", "auto"] }).notNull().default("off"),
    follow: text("follow", { enum: ["patch", "minor", "any"] }).notNull().default("minor"),
    updatedBy: text("updated_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  (t) => [uniqueIndex("keep_current_policies_chart_env_key").on(t.chartId, t.environment), index("keep_current_policies_org_idx").on(t.organizationId)],
);
