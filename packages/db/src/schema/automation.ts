/**
 * Automation: API tokens for CI, notification channels and their delivery
 * queue, the periodic jobs the API runs (apps/api/src/jobs.ts), and the
 * per-rollout / per-chart / per-source opt-ins those jobs act on.
 *
 * Automation follows explicit rules only. It never approves a rollout, never
 * bypasses policies, approvals or freezes, and every action it takes is
 * recorded in `automation_log` with the rule that triggered it.
 */
import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { organization, user } from "./auth";
import { chartSources, charts, rollouts } from "./index";
import { organizationId } from "./tenant";

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => sql`now()`);

// ---------------------------------------------------------------------------
// API tokens

/**
 * A personal API token for CI and scripts (`Authorization: Bearer chk_…`).
 * Shown once at creation; only its sha256 is stored. It acts as its creator,
 * in the organization it was created for, with the creator's current role.
 */
export const apiTokens = pgTable(
  "api_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The first characters of the token (chk_ab12…), to recognise it in lists. Not enough to use it. */
    prefix: text("prefix").notNull(),
    /** sha256 (hex) of the whole token. */
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
    /**
     * Access level (core/access TOKEN_LEVELS): read, plan, deliver, publish. Tokens made before levels existed
     * became "legacy" (the migration's one-off default): their creator's access minus what no token may do.
     * No column default, so a new token always says its level.
     */
    level: text("level", { enum: ["read", "plan", "deliver", "publish", "legacy"] }).notNull(),
    /** Scope (core/access Scope): environment, labels, cluster; {} = the whole organization. */
    scope: jsonb("scope").$type<{ environment?: string | null; labels?: Record<string, string> | null; clusterId?: string | null }>().notNull().default({}),
  },
  (t) => [uniqueIndex("api_tokens_hash_key").on(t.tokenHash), index("api_tokens_user_idx").on(t.userId)],
);

// ---------------------------------------------------------------------------
// Notifications

/**
 * Where notifications go. The URL is a credential (anyone holding a Slack
 * incoming-webhook URL can post), so it isn't stored: `secretRef` names a
 * mounted secret with `url` (and, for generic webhooks, `secret`, the HMAC key).
 * Email channels have no secret: they store recipient addresses, and the SMTP
 * server and its credentials come from the API's environment (SMTP_*).
 */
export const notificationChannels = pgTable(
  "notification_channels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    name: text("name").notNull(),
    kind: text("kind", { enum: ["slack", "webhook", "email"] }).notNull(),
    /** Slack and webhook channels: the mounted secret. Null for email. */
    secretRef: text("secret_ref"),
    /** Email channels: who gets the messages. Addresses only, never SMTP credentials. */
    recipients: jsonb("recipients").$type<string[]>().notNull().default([]),
    /** Event types this channel receives (see packages/domain/src/notify.ts NOTIFY_EVENTS). */
    events: jsonb("events").$type<string[]>().notNull().default([]),
    enabled: boolean("enabled").notNull().default(true),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("notification_channels_org_name_key").on(t.organizationId, t.name)],
);

/** The outbox: one row per (event, channel), sent by the notifications job with retries and backoff. */
export const notificationDeliveries = pgTable(
  "notification_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => notificationChannels.id, { onDelete: "cascade" }),
    event: text("event").notNull(),
    /** The event as notify() received it: title, text, link, facts. Never credentials or release values. */
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status", { enum: ["pending", "sent", "failed"] }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    lastError: text("last_error"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("notification_deliveries_due_idx").on(t.status, t.nextAttemptAt), index("notification_deliveries_channel_idx").on(t.channelId)],
);

// ---------------------------------------------------------------------------
// Jobs

/**
 * Per-organization switch for a job (no row: on). Jobs are scheduled
 * installation-wide (job_state); each tick skips organizations that turned the
 * job off, so one organization's admins never pause another's automation.
 */
export const orgJobSettings = pgTable(
  "org_job_settings",
  {
    organizationId: organizationId(),
    jobName: text("job_name").notNull(),
    enabled: boolean("enabled").notNull(),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("org_job_settings_key").on(t.organizationId, t.jobName)],
);

/** Each periodic job's schedule and last outcome, shared by every API replica. */
export const jobState = pgTable("job_state", {
  name: text("name").primaryKey(),
  description: text("description").notNull().default(""),
  intervalSeconds: integer("interval_seconds").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull().defaultNow(),
  lastStartedAt: timestamp("last_started_at", { withTimezone: true }),
  lastFinishedAt: timestamp("last_finished_at", { withTimezone: true }),
  lastStatus: text("last_status", { enum: ["ok", "failed"] }),
  lastMessage: text("last_message"),
  updatedBy: text("updated_by"),
  updatedAt: updatedAt(),
});

/** Every action automation took (or declined to take, once), with the rule behind it. */
export const automationLog = pgTable(
  "automation_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** auto-advance, auto-start, promotion, source-sync, auto-publish, notify… */
    rule: text("rule").notNull(),
    /** What it acted on: a rollout ref, chart name and version, source name. */
    subject: text("subject").notNull(),
    message: text("message").notNull(),
    outcome: text("outcome", { enum: ["done", "skipped", "failed"] }).notNull().default("done"),
    createdAt: createdAt(),
  },
  (t) => [index("automation_log_org_created_idx").on(t.organizationId, t.createdAt)],
);

/**
 * What the transition notifications (packages/domain/src/notify-events.ts) have
 * already announced per organization: one row per condition that is currently
 * true (`kev:<cve>`, `crit:<cve>`, `silent:<clusterId>`, `drift:<clusterId>:<crd>`),
 * plus a `baseline` row once the organization's first pass recorded what was
 * already true without notifying. A condition notifies when its row is created;
 * the row goes when the condition does, so a recurrence notifies again.
 */
export const notifyMarks = pgTable(
  "notify_marks",
  {
    organizationId: organizationId(),
    key: text("key").notNull(),
    /** What it was about, for the "resolved" message (a cluster name). */
    subject: text("subject"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.key] })],
);

/** "Once per X" memory: promotion proposals made, violations notified, refusals recorded. */
export const automationMarks = pgTable("automation_marks", {
  key: text("key").primaryKey(),
  detail: text("detail"),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------------------
// Opt-ins

/** Per-rollout automation, set by a person. Auto-advance never starts a rollout unless autoStart is set too. */
export const rolloutAutomation = pgTable("rollout_automation", {
  rolloutId: uuid("rollout_id")
    .primaryKey()
    .references(() => rollouts.id, { onDelete: "cascade" }),
  autoAdvance: boolean("auto_advance").notNull().default(false),
  autoStart: boolean("auto_start").notNull().default(false),
  /** Why auto-advance stopped (a refusal); cleared when a person turns it on again. */
  stoppedReason: text("stopped_reason"),
  stoppedAt: timestamp("stopped_at", { withTimezone: true }),
  updatedBy: text("updated_by").notNull(),
  updatedAt: updatedAt(),
});

/** Per-chart automation: authored charts can push every published version to registries. */
export const chartAutomation = pgTable("chart_automation", {
  chartId: uuid("chart_id")
    .primaryKey()
    .references(() => charts.id, { onDelete: "cascade" }),
  autoPublishRegistryIds: jsonb("auto_publish_registry_ids").$type<string[]>().notNull().default([]),
  updatedBy: text("updated_by").notNull(),
  updatedAt: updatedAt(),
});

/** Per-source sync of a classic Helm repo: how often, and which versions to import. */
export const sourceSync = pgTable("source_sync", {
  sourceId: uuid("source_id")
    .primaryKey()
    .references(() => chartSources.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(true),
  intervalMinutes: integer("interval_minutes").notNull().default(360),
  /** Only import versions in this SemVer range (null: any newer stable version). */
  versionRange: text("version_range"),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  lastResult: text("last_result"),
  lastError: text("last_error"),
  updatedBy: text("updated_by"),
  updatedAt: updatedAt(),
});
