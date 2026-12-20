/**
 * The global audit log and the fleet table's saved views.
 *
 * `audit_events` is append-only: the domain (packages/domain/src/audit.ts)
 * exposes record and list, never update or delete. Before/after snapshots
 * go through a sanitizer first, so secrets, tokens, values contents and
 * ciphertext never land here. The direct-delivery trail in `command_audit`
 * is shown through the same list rather than copied.
 */
import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { user } from "./auth";
import { clusters } from "./index";
import { organizationId } from "./tenant";

export type AuditActorKind = "person" | "automation" | "agent" | "token";

/** Where an event came from: request metadata and the policy that allowed it. Never credentials. */
export type AuditContext = { ip?: string | null; userAgent?: string | null; via?: string | null; policy?: string | null; [k: string]: unknown };

export const auditEvents = pgTable(
  "audit_events",
  {
    organizationId: organizationId(),
    id: uuid("id").primaryKey().defaultRandom(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    actorKind: text("actor_kind", { enum: ["person", "automation", "agent", "token"] }).notNull(),
    /** User id, token id, cluster id (agents) or job name (automation). */
    actorId: text("actor_id"),
    actorLabel: text("actor_label").notNull(),
    /** `<resource>.<verb>`: rollout.approve, cluster.register, token.revoke… */
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id"),
    resourceLabel: text("resource_label"),
    summary: text("summary").notNull(),
    before: jsonb("before").$type<Record<string, unknown>>(),
    after: jsonb("after").$type<Record<string, unknown>>(),
    context: jsonb("context").$type<AuditContext>().notNull().default({}),
    environment: text("environment"),
    clusterId: uuid("cluster_id").references(() => clusters.id, { onDelete: "set null" }),
  },
  (t) => [
    index("audit_events_org_occurred_idx").on(t.organizationId, t.occurredAt.desc(), t.id.desc()),
    index("audit_events_org_action_idx").on(t.organizationId, t.action),
    index("audit_events_org_resource_idx").on(t.organizationId, t.resourceType, t.resourceId),
  ],
);

/**
 * Legacy: fleet table filters saved per person. Migration 0038 copied them into saved_views (page "fleet");
 * nothing reads or writes this table now. Kept until a follow-up migration drops it.
 */
export const fleetViews = pgTable(
  "fleet_views",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The FleetFilter (packages/core/src/fleet.ts) the view applies. */
    filter: jsonb("filter").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("fleet_views_org_user_idx").on(t.organizationId, t.userId, t.createdAt)],
);
