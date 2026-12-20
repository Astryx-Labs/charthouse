/**
 * Issues inbox triage state. Issues themselves are derived on read from what
 * Charthouse already knows (CRD drift, rollouts, agents, policies, commands,
 * automation, rendered checks: packages/domain/src/issues.ts); only what
 * people decide about them is stored here, keyed by the issue's stable key
 * (e.g. `drift:<clusterId>:<crd>`). A row is created the first time an issue
 * is listed (to remember when it was first seen) and removed once the issue
 * no longer derives, so a recurrence starts fresh.
 */
import { sql } from "drizzle-orm";
import { date, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { user } from "./auth";
import { organizationId } from "./tenant";

export const issueStates = pgTable(
  "issue_states",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    issueKey: text("issue_key").notNull(),
    /** snoozed: hidden until `snoozedUntil`, then open again (core/issues effectiveStatus). */
    status: text("status", { enum: ["open", "acknowledged", "snoozed"] }).notNull().default("open"),
    /** A member of the same organization (checked by the domain). */
    assigneeId: text("assignee_id").references(() => user.id, { onDelete: "set null" }),
    snoozedUntil: timestamp("snoozed_until", { withTimezone: true }),
    note: text("note"),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    /** Display name of whoever last changed the triage state; null until someone does. */
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  (t) => [uniqueIndex("issue_states_org_key").on(t.organizationId, t.issueKey)],
);

/**
 * One row per organization per day: active (not snoozed) issue counts, for the
 * Overview's trend. Written by the issue-snapshots job (the latest run of the
 * day wins); history only, nothing reads it to decide anything.
 */
export const issueSnapshots = pgTable(
  "issue_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** UTC day, YYYY-MM-DD. */
    day: date("day", { mode: "string" }).notNull(),
    critical: integer("critical").notNull().default(0),
    high: integer("high").notNull().default(0),
    medium: integer("medium").notNull().default(0),
    low: integer("low").notNull().default(0),
    /** The same counts per environment an issue touches (an issue on two environments counts in both). */
    byEnvironment: jsonb("by_environment").$type<Record<string, { critical: number; high: number; medium: number; low: number }>>().notNull().default({}),
    takenAt: timestamp("taken_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("issue_snapshots_org_day").on(t.organizationId, t.day)],
);

/**
 * The derived inbox per organization, materialised (domain issues.ts cachedIssues): what the sidebar badge,
 * search, the Overview and the Issues page read instead of deriving every source on each request. Refreshed by
 * the issue-cache job (every minute, and soon after `dirty_at` is set by a changed agent report or a rollout
 * event, at most once per 10 s per organization). Triage state stays in issue_states and is applied on read.
 */
export const issueCache = pgTable("issue_cache", {
  organizationId: organizationId().primaryKey(),
  /** DerivedIssue[] as JSON (dates as ISO strings). */
  issues: jsonb("issues").$type<unknown[]>().notNull(),
  computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
  /** Something the inbox derives from changed at this time; null or before computed_at: up to date. */
  dirtyAt: timestamp("dirty_at", { withTimezone: true }),
});
