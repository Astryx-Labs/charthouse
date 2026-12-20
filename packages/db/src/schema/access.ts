/**
 * Roles and access (core/access.ts has the rules).
 *
 * - teams / team_members: people grouped to share bindings. A membership is
 *   added by hand, or by an SSO group mapping at sign-in (source "sso"; those
 *   are refreshed at each SSO sign-in, hand-added ones never are).
 * - role_bindings: a role (admin, operator, approver, viewer; never owner)
 *   within a scope (environment, cluster labels, one cluster; none = the whole
 *   organization) for a team or for one person. A person's access is the union
 *   of their organization role (Better Auth member.role, "member" reading as
 *   Operator) and every binding that reaches them.
 * - sso_group_mappings: an identity-provider group (the OIDC groups claim) →
 *   a team. Mapping a group never lets anyone in: sign-up stays invitation only.
 *
 * Everything is tenant data scoped by organization_id; every change is in the
 * audit log.
 */
import { boolean, index, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { user } from "./auth";
import { clusters } from "./index";
import { organizationId } from "./tenant";

export const teams = pgTable(
  "teams",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    name: text("name").notNull(),
    description: text("description"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("teams_org_name_key").on(t.organizationId, t.name)],
);

export const teamMembers = pgTable(
  "team_members",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    organizationId: organizationId(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** manual: added in Settings; sso: from a mapped identity-provider group at sign-in. */
    source: text("source", { enum: ["manual", "sso"] }).notNull().default("manual"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] }), index("team_members_org_user_idx").on(t.organizationId, t.userId)],
);

export const roleBindings = pgTable(
  "role_bindings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** Exactly one of team_id and user_id. */
    teamId: uuid("team_id").references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["admin", "operator", "approver", "viewer"] }).notNull(),
    /** Scope: every condition set must hold; none = the whole organization. */
    environment: text("environment"),
    labels: jsonb("labels").$type<Record<string, string>>(),
    clusterId: uuid("cluster_id").references(() => clusters.id, { onDelete: "cascade" }),
    /** Approver narrowed to security decisions (accept, not affected). */
    securityOnly: boolean("security_only").notNull().default(false),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("role_bindings_org_idx").on(t.organizationId), index("role_bindings_team_idx").on(t.teamId), index("role_bindings_user_idx").on(t.userId)],
);

export const ssoGroupMappings = pgTable(
  "sso_group_mappings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** The group as the identity provider sends it in the groups claim. */
    groupName: text("group_name").notNull(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("sso_group_mappings_key").on(t.organizationId, t.groupName, t.teamId)],
);
