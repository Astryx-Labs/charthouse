/**
 * Release drift (packages/domain/src/release-drift.ts, rules in packages/core/src/release-drift.ts):
 *
 *   release_drift    one row per (cluster, release) that currently drifts from its baseline (the newest
 *                    last_known_good row): the findings, worst severity, a digest of the drift state, since when,
 *                    and the snooze (until, reason, the state it was snoozed in) and any restore planned from it.
 *                    Recomputed from agent reports, Git checks and actions; deleted when the release is back in sync.
 *   drift_settings   per environment (defaults for its clusters) or per cluster (overrides): look for drift,
 *                    compare live objects, the response, custom ignore rules. Null columns inherit.
 */
import { boolean, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { clusters } from "./index";
import { organizationId } from "./tenant";

export type DriftFindingRow = { kind: "version" | "values" | "outside" | "git" | "objects" | "paused"; severity: "breaking" | "warning" | "notice"; title: string; detail: string; fact: string };

export const releaseDrift = pgTable(
  "release_drift",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    releaseNamespace: text("release_namespace").notNull(),
    releaseName: text("release_name").notNull(),
    chart: text("chart").notNull(),
    managedBy: text("managed_by", { enum: ["helm", "flux", "argocd"] }).notNull(),
    findings: jsonb("findings").$type<DriftFindingRow[]>().notNull(),
    severity: text("severity", { enum: ["breaking", "warning", "notice"] }).notNull(),
    stateDigest: text("state_digest").notNull(),
    /** When it started drifting (kept while it keeps drifting, whatever else changes). */
    since: timestamp("since", { withTimezone: true }).notNull().defaultNow(),
    /** When the drift state last changed. */
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
    snoozedUntil: timestamp("snoozed_until", { withTimezone: true }),
    snoozeReason: text("snooze_reason"),
    snoozedBy: text("snoozed_by"),
    /** The state digest when snoozed: a different state ends the snooze. */
    snoozeDigest: text("snooze_digest"),
    /** A restore rollout planned from this drift (by a person, or "Notify and plan a restore"), and the state it was planned for. */
    restoreRef: text("restore_ref"),
    restoreDigest: text("restore_digest"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("release_drift_key").on(t.clusterId, t.releaseNamespace, t.releaseName), index("release_drift_org_idx").on(t.organizationId)],
);

export type DriftIgnoreRuleRow = { id: string; kind?: string | null; path: string; namespace?: string | null; label?: string | null; note?: string | null };

export const driftSettings = pgTable(
  "drift_settings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    scope: text("scope", { enum: ["environment", "cluster"] }).notNull(),
    /** The environment's name, or the cluster's id. */
    scopeId: text("scope_id").notNull(),
    enabled: boolean("enabled"),
    compareObjects: boolean("compare_objects"),
    response: text("response", { enum: ["notify", "notify_and_plan", "track"] }),
    ignoreRules: jsonb("ignore_rules").$type<DriftIgnoreRuleRow[]>().notNull().default([]),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("drift_settings_key").on(t.organizationId, t.scope, t.scopeId)],
);
