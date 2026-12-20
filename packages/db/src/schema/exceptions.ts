/**
 * Exceptions ("accept with a reason", packages/domain/src/exceptions.ts, rules in packages/core/src/exceptions.ts):
 *
 *   exceptions          an organization's accepted findings: one rule at one scope (object, release on a cluster,
 *                       chart on every cluster), with a reason, an expiry and, for High and critical in production,
 *                       a second approver. Status (active, expires soon, expired, fixed) is computed on read.
 *                       `kind` is "misconfiguration", or "signature" (one digest through one environment's signature
 *                       requirement; never approved by its requester). CVE "not affected" decisions stay in
 *                       vulnerability_exceptions and are listed beside these through the same contract shape.
 *   exception_events    each acceptance's history: accepted, approved, renewed, revoked, expired.
 *   exception_policies  per organization: longest acceptance per severity, the second-approver rule, who may
 *                       accept chart-wide. No row: the defaults (core DEFAULT_EXCEPTION_POLICY).
 */
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { charts, clusters } from "./index";
import { organizationId } from "./tenant";

/** A renewal waiting for its second approver; the acceptance keeps applying until its current expiry meanwhile. */
export type PendingRenewal = { reasonKind: string; reason: string; expiresAt: string; requestedBy: string; requestedByName: string; requestedAt: string };

export const exceptions = pgTable(
  "exceptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** signature: lets one digest through one environment's signature requirement (scope "digest"; packages/domain/src/signatures.ts). */
    kind: text("kind", { enum: ["misconfiguration", "signature"] }).notNull().default("misconfiguration"),
    /** The misconfiguration rule (core/misconfig MisconfigRule); "signature" for signature exceptions. */
    rule: text("rule").notNull(),
    severity: text("severity", { enum: ["critical", "high", "medium", "low"] }).notNull(),
    scope: text("scope", { enum: ["object", "release", "chart", "digest"] }).notNull(),
    /** The chart's name (chart scope: what it covers; other scopes: the release's chart, for display; digest scope: the image as displayed). */
    chart: text("chart").notNull(),
    chartId: uuid("chart_id").references(() => charts.id, { onDelete: "cascade" }),
    /** object and release scope. */
    clusterId: uuid("cluster_id").references(() => clusters.id, { onDelete: "cascade" }),
    managedBy: text("managed_by", { enum: ["helm", "flux", "argocd"] }),
    namespace: text("namespace"),
    release: text("release"),
    /** object scope. */
    objectKind: text("object_kind"),
    objectName: text("object_name"),
    objectNamespace: text("object_namespace"),
    container: text("container"),
    /** digest scope (signature exceptions): the digest it lets through, and the image it was asked for. */
    digest: text("digest"),
    image: text("image"),
    reasonKind: text("reason_kind", { enum: ["compensating_control", "false_positive", "accepted_risk", "does_not_apply"] }).notNull(),
    reason: text("reason").notNull(),
    /** The cluster's environment (object/release scope); null for chart scope. */
    environment: text("environment"),
    /** Production was in scope when it was accepted (the second-approver rule looked at it). */
    production: boolean("production").notNull().default(false),
    secondApprover: boolean("second_approver").notNull().default(false),
    /** pending: waiting for its second approver. Expiry is never stored as a state: it's computed on read. */
    state: text("state", { enum: ["pending", "active", "revoked"] }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    requestedBy: text("requested_by").notNull(),
    requestedByName: text("requested_by_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    approvedBy: text("approved_by"),
    approvedByName: text("approved_by_name"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    soloOwner: boolean("solo_owner").notNull().default(false),
    pendingRenewal: jsonb("pending_renewal").$type<PendingRenewal>(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedByName: text("revoked_by_name"),
    revokeNote: text("revoke_note"),
    /** Set once when an expiry was recorded (history + audit), so it's recorded exactly once. */
    expiryRecordedAt: timestamp("expiry_recorded_at", { withTimezone: true }),
    /** When it stopped matching any finding (the fix landed); cleared when it matches again. */
    unmatchedSince: timestamp("unmatched_since", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("exceptions_org_rule_idx").on(t.organizationId, t.rule), index("exceptions_org_expires_idx").on(t.organizationId, t.expiresAt)],
);

export const exceptionEvents = pgTable(
  "exception_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    exceptionId: uuid("exception_id")
      .notNull()
      .references(() => exceptions.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["accepted", "approved", "renewal_requested", "renewed", "revoked", "expired"] }).notNull(),
    actorId: text("actor_id"),
    actorName: text("actor_name").notNull(),
    note: text("note"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("exception_events_exception_idx").on(t.exceptionId)],
);

export const exceptionPolicies = pgTable("exception_policies", {
  organizationId: organizationId().primaryKey(),
  maxDaysHigh: integer("max_days_high").notNull().default(90),
  maxDaysOther: integer("max_days_other").notNull().default(180),
  secondApprover: text("second_approver", { enum: ["high_in_production", "high_everywhere", "never"] }).notNull().default("high_in_production"),
  chartScope: text("chart_scope", { enum: ["admins", "members"] }).notNull().default("admins"),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
